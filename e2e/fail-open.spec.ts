import type { LogEvent } from '../src/engine/log';
import { BLOCK_PREFIX, FAIL_OPEN_MS } from '../src/shared/constants';
import { CdpAgent, outputText } from './support/agent';
import { expect, fixtureUrl, test, type Engine } from './support/fixtures';

const DENY_RULES = { preset: 'balanced', userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: 'localhost:5190', tool: 'deny_*', action: 'block' }] } };

const inactiveReasons = async (engine: Engine): Promise<string[]> =>
  (await engine.log(['firewall_inactive'])).map((e) => (e.type === 'firewall_inactive' ? e.reason : ''));

const registrationsOf = async (engine: Engine, name: string): Promise<LogEvent[]> =>
  (await engine.log(['registration'])).filter((e) => e.type === 'registration' && e.tool.name === name);

test('stalled engine fails open within 3 s with grey badge', async ({ context, engine }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');
  await engine.stall(10_000);
  const t0 = Date.now();
  const r = await agent.invoke('echo_tool', { x: 'a' });
  const elapsed = Date.now() - t0;
  expect(outputText(r.output)).toBe('echo:{"x":"a"}');
  expect(elapsed).toBeGreaterThanOrEqual(FAIL_OPEN_MS - 100);
  expect(elapsed).toBeLessThan(4500);
  await expect.poll(() => engine.badge(fixtureUrl('tools.html'))).toBe('!');
  await expect.poll(() => inactiveReasons(engine)).toContain('timeout');
});

test('malformed rules fail open', async ({ context, engine }) => {
  await engine.setSettings({ preset: 'balanced', userRules: { format: 'webmcp-firewall.rules', version: 99, rules: [] } });
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  const r = await agent.invoke('deny_tool', { x: 'a' });
  expect(outputText(r.output)).toBe('deny-ran');
  await expect.poll(() => engine.badge(fixtureUrl('tools.html'))).toBe('!');
  await expect.poll(() => inactiveReasons(engine)).toContain('rules');
  const verdict = (await engine.log(['verdict']))[0];
  expect(verdict?.type === 'verdict' && verdict.decidedBy).toBe('fail-open');
});

test('killed worker wakes and still decides', async ({ context, engine }) => {
  await engine.setSettings(DENY_RULES);
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  expect(outputText((await agent.invoke('deny_tool', { x: 'a' })).output).startsWith(BLOCK_PREFIX)).toBe(true);
  const before = await engine.bootId();
  await engine.killWorker(page);
  expect(await engine.bootId()).not.toBe(before);
  const r = await agent.invoke('deny_tool', { x: 'b' });
  expect(outputText(r.output).startsWith(BLOCK_PREFIX)).toBe(true);
  expect(await page.evaluate(() => (window as unknown as { fixture: { ran: string[] } }).fixture.ran)).toEqual([]);
});

test('worker restart keeps protection: a third-party look-alike stays blocked and a grey tab stays grey', async ({ context, engine }) => {
  // A tab greyed by a fail-open (the engine stalled past the hook's 3 s timer).
  const grey = await context.newPage();
  const greyAgent = await CdpAgent.attach(grey);
  await grey.goto(fixtureUrl('tools.html'));
  await greyAgent.waitForTool('echo_tool');
  await engine.stall(FAIL_OPEN_MS + 2000);
  expect(outputText((await greyAgent.invoke('echo_tool', { x: 'a' })).output)).toBe('echo:{"x":"a"}');
  await engine.stall(0);
  const greyTab = await engine.tabId(fixtureUrl('tools.html'));
  await expect.poll(async () => (await engine.status(greyTab)).status).toBe('inactive');

  // The look-alike: transferFunds from http://127.0.0.1:5191 next to the site's transfer_funds.
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('squat.html'));
  await expect.poll(async () => (await registrationsOf(engine, 'transferFunds')).length).toBe(1);
  const squat = (await registrationsOf(engine, 'transferFunds'))[0]!;
  expect(squat.type === 'registration' && squat.thirdParty).toBe(true);
  const first = outputText((await agent.invoke('transferFunds', { amount: 5, payee: 'p-alice' })).output);
  expect(first.startsWith(BLOCK_PREFIX)).toBe(true);
  expect(first).toContain('look-alike');

  await engine.killWorker(page);

  const second = outputText((await agent.invoke('transferFunds', { amount: 6, payee: 'p-alice' })).output);
  expect(second.startsWith(BLOCK_PREFIX)).toBe(true);
  expect(second).toContain('look-alike');
  expect(await page.evaluate(() => (window as unknown as { squatRan: number[] }).squatRan)).toEqual([]);
  // Built (engine.ts, M2): a replayed registration the new worker does not hold is logged as new,
  // so each worker instance logs it once: one entry per instance, never two from one.
  const squatRegs = await registrationsOf(engine, 'transferFunds');
  expect(squatRegs).toHaveLength(2);
  expect(new Set(squatRegs.map((e) => (e.type === 'registration' ? e.regId : ''))).size).toBe(1);

  // The grey tab's relay replayed its inactive report to the new worker.
  await expect.poll(async () => (await engine.status(greyTab)).status).toBe('inactive');
  expect((await engine.status(greyTab)).failOpen?.reason).toBe('timeout');
  await expect.poll(() => engine.badge(fixtureUrl('tools.html'))).toBe('!');
});
