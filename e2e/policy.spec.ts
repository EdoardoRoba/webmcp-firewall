/**
 * Task 10: the organization's (managed) policy end to end in a real browser, through the test seam
 * (`__fwTest.setManaged` replaces only the worker's raw read of chrome.storage.managed and runs the
 * same handler a real onChanged event runs; `__fwTest.realManaged` is the real read). No real policy
 * folder or preference of this machine is touched. Fresh profile per test (the fixtures).
 *
 * Tests the brief lists that an earlier spec already proves in full are not repeated here:
 * - `kill-switch site: tools off and the switch locked`: policy-kill-switch.spec.ts, first test.
 * - the protection level shown locked in the Overview, and its removal with the dashboard open:
 *   policy-ui.spec.ts, first test (this file adds the worker's refusal and the log retention).
 * - a never-managed popup and every dashboard section in Simple and Advanced: policy-ui.spec.ts,
 *   third test (this file adds the approval window).
 */
import type { BrowserContext, Page } from '@playwright/test';
import { POLICY_KILL_SWITCH_RULE_ID } from '../src/engine/killswitch';
import { POLICY_READ_TEXT } from '../src/engine/policy';
import { DEFAULT_SETTINGS } from '../src/engine/settings';
import { BLOCK_PREFIX, GREY_DENY_REASON, POLICY_NOT_READ_DETAIL, STORAGE_KEYS } from '../src/shared/constants';
import { LOCKED_TEXT } from '../src/shared/locks';
import { POLICY_NOTICE, USER_OVERRIDE_OFF } from '../src/ui/dashboard/shell-text';
import { DECIDED_BY_LABELS } from '../src/ui/dashboard/log-text';
import { POLICY_TEXT } from '../src/ui/dashboard/PolicyView';
import { RULES_TEXT } from '../src/ui/dashboard/Rules';
import { SETTINGS_TEXT } from '../src/ui/dashboard/SettingsView';
import { TRACE_TEXT } from '../src/ui/dashboard/Trace';
import { POPUP_POLICY_NOTICE } from '../src/ui/popup/Popup';
import { CdpAgent, COMPLETED, outputText } from './support/agent';
import { expect, fixtureUrl, test, until, type Approvals } from './support/fixtures';

const SITE = 'localhost:5190';
const ORG = /organi[sz]ation/i;
const DAY_MS = 86_400_000;

async function toolsPage(context: BrowserContext): Promise<{ page: Page; agent: CdpAgent }> {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('transfer_test');
  return { page, agent };
}

async function call(agent: CdpAgent, tool: string, args: Record<string, unknown>): Promise<string> {
  const r = await agent.invoke(tool, args);
  expect(r.status).toBe(COMPLETED);
  return outputText(r.output);
}

/** A call that must ask: answers `choice` in its window and returns the call's output. */
async function asks(agent: CdpAgent, approvals: Approvals, tool: string, args: Record<string, unknown>, choice: 'deny' | 'allow-once' = 'deny'): Promise<string> {
  const pending = agent.invoke(tool, args);
  await approvals.answer(await approvals.next(), choice);
  return outputText((await pending).output);
}

async function advanced(dash: Page): Promise<void> {
  await dash.getByTestId('mode-advanced').click();
  await expect(dash.getByTestId('mode-advanced')).toBeChecked();
}

async function go(dash: Page, section: string): Promise<void> {
  await dash.getByTestId(`nav-${section}`).click();
  await expect(dash.getByTestId(`nav-${section}`)).toHaveAttribute('aria-current', 'page');
}

const ECHO_BLOCK_RULES = JSON.stringify({ format: 'webmcp-firewall.rules', version: 1, rules: [{ site: SITE, tool: 'echo_tool', action: 'block', note: 'Blocked by policy test' }] });

test('unmanaged: the real managed area answers empty @policy', async ({ engine }) => {
  expect(await engine.realManaged()).toEqual({});
  const state = await engine.policy();
  expect(state).toMatchObject({ managed: false, policy: {}, readError: null });
  expect(typeof state.readAt).toBe('number');
});

test('policy protection level is applied and locked; the worker refuses a direct write @policy @smoke', async ({ dashboard, engine }) => {
  await engine.setManaged({ preset: 'strict' });
  const dash = await dashboard.open('#overview');
  await expect(dash.getByTestId('preset-strict')).toBeChecked();
  await expect(dash.getByTestId('preset-strict')).toBeDisabled();
  await expect(dash.getByTestId('preset-relaxed')).toBeDisabled();
  await expect(dash.getByTestId('locked-note')).toHaveText(LOCKED_TEXT);
  // What a page sends past the disabled control (the dashboard's own channel).
  const answer = await dash.evaluate(async () => {
    const got = (await chrome.runtime.sendMessage({ kind: 'settings-get' })) as { settings: { rev: number } };
    return chrome.runtime.sendMessage({ kind: 'settings-write', baseRev: got.settings.rev, patch: { preset: 'relaxed' } });
  });
  expect(answer).toMatchObject({ ok: false, error: 'locked' });
  expect((await engine.policy()).policy.preset).toBe('strict');
  await engine.setManaged(undefined);
});

test('grey cases denied: no window, blocked, and the Log trace names the organization @policy', async ({ context, dashboard, engine, approvals }) => {
  const { agent } = await toolsPage(context);
  await engine.setManaged({ greyCaseAction: 'deny' });
  const out = await call(agent, 'transfer_test', { amount: 10, payee: 'p-alice' });
  expect(out.startsWith(BLOCK_PREFIX)).toBe(true);
  expect(out).toContain(GREY_DENY_REASON);
  await approvals.none(1500);

  const dash = await dashboard.open();
  await advanced(dash);
  await go(dash, 'log');
  const row = dash.getByTestId('log-row').filter({ hasText: 'transfer_test' }).first();
  await expect(row).toBeVisible();
  await row.getByRole('button').click();
  await expect(dash.getByTestId('trace-decided-by')).toHaveText(TRACE_TEXT.decidedByWords.policy!);
  await expect(dash.getByTestId('trace-decided-by')).toContainText(DECIDED_BY_LABELS.policy!);
  await engine.setManaged(undefined);
});

test('live change blocks the next call, and an open dashboard lists the rule without a reload @policy', async ({ context, dashboard, engine }) => {
  const { page, agent } = await toolsPage(context);
  expect(await call(agent, 'echo_tool', { x: 'a' })).toBe('echo:{"x":"a"}');
  const dash = await dashboard.open();
  await advanced(dash);
  await go(dash, 'rules');
  await expect(dash.getByTestId('managed-rules')).toHaveCount(0);
  await dash.evaluate(() => ((window as unknown as { marker: number }).marker = 1));
  const navigations = agent.navigations();

  await engine.setManaged({ rules: ECHO_BLOCK_RULES });
  const out = await call(agent, 'echo_tool', { x: 'b' });
  expect(out.startsWith(BLOCK_PREFIX)).toBe(true);
  expect(out).toContain('Blocked by policy test');
  expect(agent.navigations()).toBe(navigations);
  expect(page.url()).toBe(fixtureUrl('tools.html'));

  const managed = dash.getByTestId('managed-rules');
  await expect(managed.getByRole('heading')).toHaveText(RULES_TEXT.managedTitle);
  await expect(managed.getByTestId('managed-rule-row')).toHaveCount(1);
  await expect(managed.getByTestId('managed-rule-row')).toContainText('Blocked by policy test');
  expect(await dash.evaluate(() => (window as unknown as { marker?: number }).marker)).toBe(1);
  await engine.setManaged(undefined);
});

test('broken policy keeps the last valid protection level, visibly @policy', async ({ context, dashboard, engine, extensionId, approvals }) => {
  const { agent } = await toolsPage(context);
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  await engine.setManaged({ preset: 'strict' });
  const broken = await engine.setManaged({ preset: 'turbo' });
  expect(broken.policy.preset).toBe('strict');
  expect(broken.issues).toMatchObject([{ field: 'preset', kept: 'last-valid' }]);
  // Strict still decides: echo_tool (allowed under Balanced) asks.
  expect((await asks(agent, approvals, 'echo_tool', { x: 'a' })).startsWith(BLOCK_PREFIX)).toBe(true);

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('policy-notice')).toHaveText(POPUP_POLICY_NOTICE);

  const dash = await dashboard.open();
  await expect(dash.getByTestId('policy-notice')).toContainText(POLICY_NOTICE);
  await expect(dash.getByTestId('preset-strict')).toBeChecked();
  await advanced(dash);
  await go(dash, 'policy');
  const issue = dash.getByTestId('policy-field-preset').getByTestId('policy-issue');
  await expect(issue).toContainText(POLICY_TEXT.issue(broken.issues[0]!.error));
  await expect(issue).toContainText(POLICY_TEXT.keptLast);

  // One `policy` row per change, newest first.
  const rows = await engine.log(['policy']);
  expect(rows).toHaveLength(2);
  expect(rows.map((r) => (r.type === 'policy' ? [r.fields, r.issues.length > 0] : null))).toEqual([
    [['preset'], true],
    [['preset'], false],
  ]);
  await engine.setManaged(undefined);
});

// The brief asked for `policy-notice` here. Task 6's ruling (src/ui/shared/policy.ts, `policyShown`)
// is that a browser that has never had a policy shows nothing about one, a failed read included (a
// private person is never told about an organization); this test holds that ruling. Nothing is
// loosened: there was no policy to keep.
test('unreadable policy with none before: unmanaged, Balanced decides, and a never-managed popup says nothing @policy', async ({ context, engine, extensionId, approvals }) => {
  const { agent } = await toolsPage(context);
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  const state = await engine.setManaged(undefined, { fail: true });
  expect(state).toMatchObject({ managed: false, policy: {}, everManaged: false });
  expect(state.readError?.startsWith(POLICY_READ_TEXT.readFailed)).toBe(true);
  // Balanced: echo_tool runs, transfer_test asks.
  expect(await call(agent, 'echo_tool', { x: 'a' })).toBe('echo:{"x":"a"}');
  await approvals.none(300);
  expect((await asks(agent, approvals, 'transfer_test', { amount: 10, payee: 'p-alice' }, 'allow-once'))).toBe('transferred:10');

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('counts')).toBeVisible();
  await expect(popup.getByTestId('policy-notice')).toHaveCount(0);
  expect(await popup.locator('body').innerText()).not.toMatch(ORG);
  await engine.setManaged(undefined);
});

test("disableUserOverride: a person's allow rule does not lift an ask @policy", async ({ context, dashboard, engine, approvals }) => {
  const { agent } = await toolsPage(context);
  const dash = await dashboard.open();
  await advanced(dash);
  await go(dash, 'rules');
  await dash.getByTestId('rule-add').click();
  await dash.getByTestId('rule-site').fill(SITE);
  await dash.getByTestId('rule-tool').fill('transfer_test');
  await dash.getByTestId('rule-action').selectOption('allow');
  await dash.getByTestId('rule-save').click();
  await expect(dash.getByTestId('rule-row')).toHaveCount(1);
  await dash.getByTestId('rules-apply').click();
  await expect(dash.getByTestId('rules-status')).toHaveText(RULES_TEXT.saved);
  // The person's rule works: no window.
  expect(await call(agent, 'transfer_test', { amount: 10, payee: 'p-alice' })).toBe('transferred:10');
  await approvals.none(300);

  await engine.setManaged({ disableUserOverride: true });
  expect((await asks(agent, approvals, 'transfer_test', { amount: 11, payee: 'p-alice' })).startsWith(BLOCK_PREFIX)).toBe(true);
  // The Rules editor: locked, and says why the person's rule is not used.
  await expect(dash.getByTestId('user-override-off')).toHaveText(USER_OVERRIDE_OFF);
  await expect(dash.getByTestId('rule-add')).toBeDisabled();
  await expect(dash.getByTestId('rule-edit')).toBeDisabled();
  await engine.setManaged(undefined);
});

test('the start window: a policy that arrives after an empty first read decides, and nothing is pruned before it @policy', async ({ context, engine, approvals }) => {
  // The person keeps the log 7 days; a 30-day-old row is there.
  await engine.setSettings({ ...DEFAULT_SETTINGS, logRetentionDays: 7 });
  const old = Date.now() - 30 * DAY_MS;
  await engine.appendLog({ t: old, tabId: null, origin: null, person: true, type: 'pins-migrated', migrated: 0, dropped: 1, discarded: false });
  const hasOld = async (): Promise<boolean> => (await engine.log(['pins-migrated'])).some((r) => r.t === old);
  expect(await hasOld()).toBe(true);

  // A new worker starts in this browser session, before any policy event: its first managed read is
  // the real, empty area (the seam holds no override). That read is not taken as delivered.
  const { page, agent } = await toolsPage(context);
  await engine.killWorker(page);
  // Its first read may still be out (POLICY_READ_TEXT.notReadYet): wait until it has answered.
  const first = await until(async () => {
    const s = await engine.policy();
    return s.readError === null ? s : undefined;
  }, 'the restarted worker has read the managed area');
  expect(first).toMatchObject({ managed: false, confirmed: false });
  expect(await hasOld()).toBe(true);

  // The organization's policy arrives: the first decision uses Strict; its retention (365) keeps the row.
  await engine.setManaged({ preset: 'strict', logRetentionDays: 365 });
  // Read again once the policy is in force: the confirmed policy's retention did not prune it.
  expect(await hasOld()).toBe(true);
  expect((await asks(agent, approvals, 'echo_tool', { x: 'a' })).startsWith(BLOCK_PREFIX)).toBe(true);
  expect(await hasOld()).toBe(true);

  // The control: removed, the person's 7 days apply and the row goes (so it was prunable all along).
  await engine.setManaged({});
  await expect.poll(hasOld).toBe(false);
  await engine.setManaged(undefined);
});

test('the start-up grey heals without a reload once the policy arrives (the worker wires the heal) @policy', async ({ context, engine, worker }) => {
  // A profile that has had a policy (the flag the worker keeps), then a new worker of this browser
  // session whose first read is the real, empty managed area: not confirmed yet.
  await worker.evaluate(([key]) => chrome.storage.local.set({ [key]: true }), [STORAGE_KEYS.policyEverManaged] as const);
  const { page, agent } = await toolsPage(context);
  await engine.killWorker(page);
  const first = await until(async () => {
    const s = await engine.policy();
    return s.readError === null ? s : undefined;
  }, 'the restarted worker has read the managed area');
  expect(first).toMatchObject({ managed: false, confirmed: false, everManaged: true });

  // A tool call in that window: the person's settings apply and the tab greys as some checks off.
  expect(await call(agent, 'echo_tool', { x: 'a' })).toBe('echo:{"x":"a"}');
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  expect(await engine.status(tabId)).toMatchObject({ status: 'inactive', detail: POLICY_NOT_READ_DETAIL, failOpen: null });

  // The policy arrives: the grey clears on its own, with no reload.
  await engine.setManaged({ preset: 'relaxed' });
  await expect.poll(async () => (await engine.status(tabId)).status).not.toBe('inactive');
  expect((await engine.status(tabId)).detail).toBeUndefined();
  expect(await engine.badge(fixtureUrl('tools.html'))).not.toBe('!');
  await engine.setManaged(undefined);
});

test('kill-switch hosts in the real rule: one organization rule with exactly the policy hosts @policy', async ({ engine }) => {
  const hosts = ['localhost', '-a.test', 'xn--bcher-kva.test', 'a.b.example.test'];
  const state = await engine.setManaged({ killSwitchSites: hosts });
  expect(state.issues).toEqual([]);
  const rules = await (await engine.worker()).evaluate(() => chrome.declarativeNetRequest.getDynamicRules());
  const org = rules.filter((r) => r.id === POLICY_KILL_SWITCH_RULE_ID);
  expect(org).toHaveLength(1);
  expect(rules).toHaveLength(1);
  expect([...(org[0]!.condition.requestDomains ?? [])].sort()).toEqual([...hosts].sort());
  await engine.setManaged(undefined);
});

test('a never-managed profile shows no organization text in an approval window @policy', async ({ context, approvals }) => {
  const { agent } = await toolsPage(context);
  const pending = agent.invoke('transfer_test', { amount: 10, payee: 'p-alice' });
  const win = await approvals.next();
  await expect(win.getByTestId('approval-tool')).toContainText('transfer_test');
  expect(await win.evaluate(() => document.body.textContent ?? '')).not.toMatch(ORG);
  await approvals.answer(win, 'deny');
  expect(outputText((await pending).output).startsWith(BLOCK_PREFIX)).toBe(true);
});

test("policy removal while the dashboard is open restores the person's protection level and log retention @policy", async ({ dashboard, engine }) => {
  const dash = await dashboard.open('#overview');
  await dash.getByTestId('preset-relaxed').click();
  await expect(dash.getByTestId('preset-relaxed')).toBeChecked();
  await go(dash, 'settings');
  // The field shows the stored value first (filled before that, the draft would be replaced).
  await expect(dash.getByTestId('log-retention')).toHaveValue(String(DEFAULT_SETTINGS.logRetentionDays));
  await dash.getByTestId('log-retention').fill('7');
  await dash.getByTestId('log-retention-save').click();
  await expect(dash.getByTestId('log-retention-message')).toHaveText(SETTINGS_TEXT.saved);
  await expect(dash.getByTestId('log-retention')).toHaveValue('7');

  await engine.setManaged({ preset: 'strict', logRetentionDays: 365 });
  await expect(dash.getByTestId('log-retention')).toHaveValue('365');
  await expect(dash.getByTestId('log-retention')).toBeDisabled();
  await go(dash, 'overview');
  await expect(dash.getByTestId('preset-strict')).toBeChecked();
  await expect(dash.getByTestId('preset-strict')).toBeDisabled();

  await engine.setManaged({});
  await expect(dash.getByTestId('preset-relaxed')).toBeChecked();
  await expect(dash.getByTestId('preset-relaxed')).toBeEnabled();
  await go(dash, 'settings');
  await expect(dash.getByTestId('log-retention')).toHaveValue('7');
  await expect(dash.getByTestId('log-retention')).toBeEnabled();
  const stored = await dash.evaluate(async () => ((await chrome.runtime.sendMessage({ kind: 'settings-get' })) as { settings: { preset: string; logRetentionDays: number } }).settings);
  expect(stored).toMatchObject({ preset: 'relaxed', logRetentionDays: 7 });
  await engine.setManaged(undefined);
});

test('worker restart: the organization still blocks grey cases, and a broken value after it keeps the last valid one @policy', async ({ context, engine, approvals }) => {
  const { page, agent } = await toolsPage(context);
  await engine.setManaged({ greyCaseAction: 'deny' });
  const blocked = async (amount: number): Promise<void> => {
    const out = await call(agent, 'transfer_test', { amount, payee: 'p-alice' });
    expect(out.startsWith(BLOCK_PREFIX)).toBe(true);
    expect(out).toContain(GREY_DENY_REASON);
  };
  await blocked(10);

  // A new worker instance reads the managed area again.
  await engine.killWorker(page);
  await blocked(11);
  await approvals.none(300);

  // The value breaks, then the worker restarts: the last valid value of this browser session
  // (chrome.storage.session) is still used.
  expect(await engine.setManaged({ greyCaseAction: 'sometimes' })).toMatchObject({ policy: { greyCaseAction: 'deny' }, issues: [{ field: 'greyCaseAction', kept: 'last-valid' }] });
  await engine.killWorker(page);
  expect(await engine.policy()).toMatchObject({ policy: { greyCaseAction: 'deny' }, issues: [{ field: 'greyCaseAction', kept: 'last-valid' }] });
  await blocked(12);
  await approvals.none(300);
  await engine.setManaged(undefined);
});
