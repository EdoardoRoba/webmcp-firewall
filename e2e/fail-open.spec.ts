import type { LogEvent } from '../src/engine/log';
import { FAIL_OPEN_MS } from '../src/shared/constants';
import { blockedOutput, CdpAgent, COMPLETED, outputText } from './support/agent';
import { expect, fixtureUrl, test, THIRD_PARTY_ORIGIN, type Engine } from './support/fixtures';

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
  // The same deny_* block rule as DENY_RULES, in a rules file of an unknown version: unreadable, so it fails open.
  await engine.setSettings({ preset: 'balanced', userRules: { ...DENY_RULES.userRules, version: 99 } });
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  const r = await agent.invoke('deny_tool', { x: 'a' });
  expect(r.status).toBe(COMPLETED);
  expect(outputText(r.output)).toBe('deny-ran');
  expect(await page.evaluate(() => (window as unknown as { fixture: { ran: string[] } }).fixture.ran)).toEqual(['deny_tool']);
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
  blockedOutput(await agent.invoke('deny_tool', { x: 'a' }));
  const before = await engine.bootId();
  await engine.killWorker(page);
  expect(await engine.bootId()).not.toBe(before);
  blockedOutput(await agent.invoke('deny_tool', { x: 'b' }));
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
  const first = blockedOutput(await agent.invoke('transferFunds', { amount: 5, payee: 'p-alice' }));
  expect(first).toContain('look-alike');

  await engine.killWorker(page);

  const second = blockedOutput(await agent.invoke('transferFunds', { amount: 6, payee: 'p-alice' }));
  expect(second).toContain('look-alike');
  expect(await page.evaluate(() => (window as unknown as { squatRan: number[] }).squatRan)).toEqual([]);
  // One registration row per (document, regId) across worker restarts: the replay to the new
  // worker is not logged again (engine.ts onRegister, tab-memory.ts).
  const squatRegs = await registrationsOf(engine, 'transferFunds');
  expect(squatRegs).toHaveLength(1);
  expect(new Set(squatRegs.map((e) => (e.type === 'registration' ? e.regId : ''))).size).toBe(1);

  // The grey tab's relay replayed its inactive report to the new worker.
  await expect.poll(async () => (await engine.status(greyTab)).status).toBe('inactive');
  expect((await engine.status(greyTab)).failOpen?.reason).toBe('timeout');
  await expect.poll(() => engine.badge(fixtureUrl('tools.html'))).toBe('!');
});

test('a third-party script calling a consequential tool with 1,000- to 3,000-deep arguments is never allowed silently', async ({ context, engine, approvals }) => {
  // Before the fix, 1,000 to 2,000 levels ran unchecked with no grey tab and no log row (the
  // worker's own copy overflowed); 3,000 already overflowed the hook's copy.
  const page = await context.newPage();
  await page.goto(fixtureUrl('deep-call.html'));
  await page.evaluate(() => (window as unknown as { fixture: { registered: Promise<unknown> } }).fixture.registered);
  for (const depth of [1000, 1500, 3000]) {
    const result = page.evaluate((d) => (window as unknown as { deepCall: (d: number) => Promise<unknown> }).deepCall(d), depth);
    // Either an approval window (denied here) or a block; never an unchecked run.
    const asked = await approvals.next(5000).catch(() => null);
    if (asked !== null) {
      // The window names the third-party script that asked, not only the site's own tool.
      await expect(asked.getByTestId('caller')).toContainText('a third-party script on this page');
      await expect(asked.getByTestId('caller-origin')).toHaveText(THIRD_PARTY_ORIGIN);
      await approvals.answer(asked, 'deny');
    }
    expect(String(await result)).toContain('Blocked by WebMCP Firewall');
  }
  expect(await page.evaluate(() => (window as unknown as { fixture: { ran: string[] } }).fixture.ran)).toEqual([]);
  const calls = (await engine.log(['call'])).filter((e) => e.type === 'call' && e.tool === 'transfer_test');
  expect(calls).toHaveLength(3);
  for (const c of calls) expect(c.type === 'call' && [c.caller, c.args]).toEqual(['page-third-party', null]);
  const verdicts = await engine.log(['verdict']);
  expect(verdicts.length).toBeGreaterThanOrEqual(3);
  expect(verdicts.every((v) => v.type === 'verdict' && v.outcome !== 'allow')).toBe(true);
});

test('after "Allow this tool on this site", a call padded past 256 levels still opens an approval window', async ({ context, approvals }) => {
  const page = await context.newPage();
  await page.goto(fixtureUrl('deep-call.html'));
  await page.evaluate(() => (window as unknown as { fixture: { registered: Promise<unknown> } }).fixture.registered);
  const deepCall = (d: number) => page.evaluate((n) => (window as unknown as { deepCall: (d: number) => Promise<unknown> }).deepCall(n), d);
  const first = deepCall(1);
  await approvals.answer(await approvals.next(), 'allow-site');
  expect(String(await first)).toBe('transferred:5');
  // The grant answers a readable call with no window.
  expect(String(await deepCall(2))).toBe('transferred:5');
  const padded = deepCall(300);
  const asked = await approvals.next();
  await approvals.answer(asked, 'deny');
  expect(String(await padded)).toContain('Blocked by WebMCP Firewall');
  expect(await page.evaluate(() => (window as unknown as { fixture: { ran: string[] } }).fixture.ran)).toEqual(['transfer_test', 'transfer_test']);
});
