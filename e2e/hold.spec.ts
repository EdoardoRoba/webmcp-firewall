import { APPROVAL_TIMEOUT_MS, BLOCK_PREFIX, TIMEOUT_REASON } from '../src/shared/constants';
import { CdpAgent, outputText } from './support/agent';
import { expect, fixtureUrl, test } from './support/fixtures';

// Long holds: each test waits out a real 2-minute-scale delay. Run with `--grep @slow`.
test.describe.configure({ timeout: 240_000 });

const HOLD_RULES = { preset: 'balanced', userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: 'localhost:5190', tool: 'hold_tool', action: 'allow' }] } };
/** When the person answers in the late-answer test: well inside the 2-minute approval timeout. */
const LATE_ANSWER_MS = 110_000;

test('page tool held 150 s completes via CDP @slow', async ({ context, engine }) => {
  test.slow();
  await engine.setSettings(HOLD_RULES);
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  const t0 = Date.now();
  const r = await agent.invoke('hold_tool', { ms: 150_000 }, { timeoutMs: 200_000 });
  expect(outputText(r.output)).toBe('held:150000');
  expect(Date.now() - t0).toBeGreaterThanOrEqual(150_000);
  const verdict = (await engine.log(['verdict']))[0];
  expect(verdict?.type === 'verdict' && verdict.decidedBy).toBe('user-rule');
  expect(await engine.log(['firewall_inactive'])).toEqual([]);
});

test('unanswered approval denies after 2 minutes @slow', async ({ context, engine, approvals }) => {
  test.slow();
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('transfer_test');
  const t0 = Date.now();
  const result = agent.invoke('transfer_test', { amount: 5, payee: 'p-alice' }, { timeoutMs: 200_000 });
  const approval = await approvals.next();
  const r = await result;
  const elapsed = Date.now() - t0;
  expect(outputText(r.output)).toBe(BLOCK_PREFIX + TIMEOUT_REASON);
  expect(elapsed).toBeGreaterThanOrEqual(APPROVAL_TIMEOUT_MS);
  expect(elapsed).toBeLessThan(130_000);
  await expect.poll(() => approval.isClosed()).toBe(true);
  const verdict = (await engine.log(['verdict'])).find((v) => v.type === 'verdict' && v.outcome === 'block');
  expect(verdict?.type === 'verdict' && verdict.decidedBy).toBe('timeout');
  expect(await page.evaluate(() => (window as unknown as { fixture: { ran: string[] } }).fixture.ran)).toEqual([]);
});

test('approval answered late completes via CDP @slow', async ({ context, engine, approvals }) => {
  test.slow();
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('transfer_test');
  const t0 = Date.now();
  const result = agent.invoke('transfer_test', { amount: 5, payee: 'p-alice' }, { timeoutMs: 200_000 });
  const approval = await approvals.next();
  // The person takes their time: the scenario, not a synchronisation.
  await approval.waitForTimeout(LATE_ANSWER_MS - (Date.now() - t0));
  await approvals.answer(approval, 'allow-once');
  const r = await result;
  expect(Date.now() - t0).toBeGreaterThanOrEqual(LATE_ANSWER_MS);
  expect(outputText(r.output)).toBe('transferred:5');
  const verdict = (await engine.log(['verdict'])).find((v) => v.type === 'verdict' && v.outcome === 'allow');
  expect(verdict?.type === 'verdict' && verdict.decidedBy).toBe('person');
  expect(await engine.log(['firewall_inactive'])).toEqual([]);
});
