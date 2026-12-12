import type { Page, Worker } from '@playwright/test';
import { POLICY_KILL_SWITCH_RULE_ID } from '../src/engine/killswitch';
import { KILL_SWITCH_NOT_APPLIED_ISSUE } from '../src/engine/policy';
import { LOCKED_TEXT } from '../src/shared/locks';
import { CdpAgent } from './support/agent';
import { expect, fixtureUrl, test, type Engine } from './support/fixtures';

// Task 5: the organization's kill-switch sites, end to end through the policy seam
// (`__fwTest.setManaged` replaces only the worker's raw managed read; no real policy folder or
// preference of this machine is touched). The rule Chrome holds is read back with the real
// `chrome.declarativeNetRequest.getDynamicRules()`.

const SITE = 'localhost:5190';
/** How long the agent must see no tools after the reload. */
const NO_TOOLS_MS = 1500;

type Rule = chrome.declarativeNetRequest.Rule;
const dynamicRules = async (worker: Worker): Promise<Rule[]> => worker.evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
const policyRules = async (engine: Engine): Promise<Rule[]> => (await dynamicRules(await engine.worker())).filter((r) => r.id === POLICY_KILL_SWITCH_RULE_ID);
const policyDomains = async (engine: Engine): Promise<string[] | null> => (await policyRules(engine))[0]?.condition.requestDomains ?? null;

/** The page's own registerTool outcome: 'ok' or the rejection's name. */
const tryRegister = (page: Page): Promise<string> =>
  page.evaluate(async () => {
    const mc = (document as Document & { modelContext: { registerTool(d: unknown): Promise<unknown> } }).modelContext;
    try {
      await mc.registerTool({ name: 'late_tool', description: 'Registered after load.', inputSchema: { type: 'object', properties: {} }, execute: () => 'late' });
      return 'ok';
    } catch (e) {
      return (e as Error).name;
    }
  });

/** Reloads and checks the page exposes no tools (witnessed by the agent's session seeing the reload). */
async function expectNoTools(page: Page, agent: CdpAgent): Promise<void> {
  const navigations = agent.navigations();
  await page.reload();
  await expect.poll(() => agent.navigations()).toBeGreaterThan(navigations);
  const deadline = Date.now() + NO_TOOLS_MS;
  while (Date.now() < deadline) {
    expect(agent.tools()).toEqual([]);
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(await tryRegister(page)).toBe('NotAllowedError');
}

test("the organization's kill-switch sites: no tools, the popup and dashboard locked, the worker refuses; removed live, the tools come back", async ({ context, engine, extensionId, dashboard }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');
  const tabId = await engine.tabId(fixtureUrl('tools.html'));

  const state = await engine.setManaged({ killSwitchSites: ['localhost'] });
  expect(state).toMatchObject({ managed: true, policy: { killSwitchSites: ['localhost'] }, readError: null, confirmed: true });
  // Chrome holds exactly one rule: the organization's, with the policy's host.
  expect(await dynamicRules(await engine.worker())).toMatchObject([{ id: POLICY_KILL_SWITCH_RULE_ID, condition: { requestDomains: ['localhost'] } }]);
  await expectNoTools(page, agent);
  expect(await engine.badge(fixtureUrl('tools.html'))).toBe('off');

  // The popup: off, set by the organization, and its switch cannot turn the tools on.
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('status')).toHaveText('Kill switch on for this site');
  await expect(popup.getByTestId('kill-switch-locked')).toHaveText(LOCKED_TEXT);
  await expect(popup.getByTestId('kill-switch')).toBeDisabled();
  await expect(popup.getByTestId('kill-switch-via')).toHaveCount(0);
  // The worker refuses whatever an extension page sends (the popup's own channel), for the host and a subdomain.
  const ask = (req: unknown) => popup.evaluate((r) => chrome.runtime.sendMessage(r), req);
  expect(await ask({ kind: 'kill-switch', tabId, on: false })).toEqual({ ok: false, error: 'locked' });
  expect(await ask({ kind: 'kill-switch-host', host: 'localhost', on: false })).toEqual({ ok: false, error: 'locked' });
  expect(await ask({ kind: 'kill-switch-host', host: 'sub.localhost', on: false })).toEqual({ ok: false, error: 'locked' });
  expect(await ask({ kind: 'settings-reset' })).toMatchObject({ ok: true });
  expect(await policyDomains(engine)).toEqual(['localhost']);
  expect(await engine.log(['kill-switch'])).toEqual([]);

  // The dashboard's Sites row: off and locked.
  const dash = await dashboard.open('#sites');
  const row = dash.locator(`[data-testid="site-row"][data-site="${SITE}"]`);
  await expect(row.getByTestId('site-tools-on')).not.toBeChecked();
  await expect(row.getByTestId('site-tools-on')).toBeDisabled();
  await expect(row.getByTestId('locked-note')).toHaveText(LOCKED_TEXT);

  // The administrator removes the field: the confirmed sync removes the rule, and after a reload the tools are back.
  expect(await engine.setManaged({})).toMatchObject({ managed: false, policy: {}, readError: null, confirmed: true });
  expect(await policyRules(engine)).toEqual([]);
  await page.reload();
  await agent.waitForTool('echo_tool');
  expect(await tryRegister(page)).toBe('ok');
  await engine.setManaged(undefined);
});

test('a broken list (one bad entry) after a valid one keeps the hosts off', async ({ context, engine }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');

  await engine.setManaged({ killSwitchSites: ['localhost'] });
  const broken = await engine.setManaged({ killSwitchSites: ['localhost', 'https://bad.example.test/'] });
  expect(broken.issues).toMatchObject([{ field: 'killSwitchSites', kept: 'last-valid' }]);
  expect(broken.policy.killSwitchSites).toEqual(['localhost']);
  expect(await policyDomains(engine)).toEqual(['localhost']);
  await expectNoTools(page, agent);
  // Both entries broken: still nothing removed.
  await engine.setManaged({ killSwitchSites: 'localhost' });
  expect(await policyDomains(engine)).toEqual(['localhost']);
  await engine.setManaged(undefined);
});

/**
 * What Chrome 158 does with host forms the policy model accepts. Each one is tried on its own
 * beside `localhost`: either Chrome installs it (the rule holds it), or it refuses the whole update,
 * the earlier rule stays and the `policy` row carries KILL_SWITCH_NOT_APPLIED_ISSUE. Never silently
 * dropped. What happened is recorded as `chrome-dnr` annotations of the test (reporters show them).
 */
test("Chrome holds exactly one organization rule with the policy's hosts; edge host forms and 1,000 hosts", async ({ context, engine, extensionId }) => {
  const note = (description: string): void => void test.info().annotations.push({ type: 'chrome-dnr', description });
  const forms = ['-a.test', 'a-.test', 'xn--bcher-kva.test', 'xn--a.test', '_dmarc.test', '192.0.2.1'];
  const accepted: string[] = [];
  for (const h of forms) {
    await engine.setManaged({ killSwitchSites: ['localhost'] });
    expect(await policyDomains(engine)).toEqual(['localhost']);
    const rowsBefore = (await engine.log(['policy'])).length;
    await engine.setManaged({ killSwitchSites: ['localhost', h] });
    const domains = await policyDomains(engine);
    expect(await policyRules(engine)).toHaveLength(1);
    if (domains !== null && domains.includes(h)) {
      accepted.push(h);
      note(`${h} installed (requestDomains ${JSON.stringify(domains)})`);
    } else {
      // Refused: the earlier rule stays, and the refusal is logged.
      expect(domains).toEqual(['localhost']);
      const rows = await engine.log(['policy']);
      expect(rows.length).toBeGreaterThan(rowsBefore);
      expect(rows[0]).toMatchObject({ type: 'policy', issues: expect.arrayContaining([KILL_SWITCH_NOT_APPLIED_ISSUE]) });
      note(`${h} refused by updateDynamicRules; the earlier rule stayed and the policy row says ${KILL_SWITCH_NOT_APPLIED_ISSUE}`);
    }
  }

  // Every accepted form together, and the person's own switch beside it: one organization rule, one of the person's.
  await engine.setManaged({ killSwitchSites: ['localhost', ...accepted] });
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  expect(await popup.evaluate(() => chrome.runtime.sendMessage({ kind: 'kill-switch-host', host: 'person.example.test', on: true }))).toEqual({ ok: true });
  const all = await dynamicRules(await engine.worker());
  expect(all.filter((r) => r.id === POLICY_KILL_SWITCH_RULE_ID)).toHaveLength(1);
  expect([...(await policyDomains(engine))!].sort()).toEqual(['localhost', ...accepted].sort());
  expect(all.filter((r) => r.id !== POLICY_KILL_SWITCH_RULE_ID)).toMatchObject([{ condition: { requestDomains: ['person.example.test'] } }]);
  expect(all.find((r) => r.id !== POLICY_KILL_SWITCH_RULE_ID)!.id).toBeGreaterThan(POLICY_KILL_SWITCH_RULE_ID);

  // The policy's most hosts (1,000) in one rule.
  const many = Array.from({ length: 1000 }, (_v, i) => `h${i}.example.test`);
  const state = await engine.setManaged({ killSwitchSites: many });
  expect(state.issues).toEqual([]);
  expect(await policyRules(engine)).toHaveLength(1);
  expect(await policyDomains(engine)).toHaveLength(1000);
  note('a 1,000-host policy rule was installed');
  await engine.setManaged(undefined);
});
