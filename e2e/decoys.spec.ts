import type { BrowserContext, Page } from '@playwright/test';
import { DENIED_REASON } from '../src/engine/engine';
import { BLOCK_PREFIX } from '../src/shared/constants';
import { CANARY_PREFIX, DECOY_NAMES } from '../src/shared/decoys';
import { DECOY_ALERT } from '../src/ui/popup/Popup';
import { blockedOutput, CdpAgent, COMPLETED, outputText } from './support/agent';
import { expect, fixtureUrl, test, type Engine } from './support/fixtures';

/*
 * Decoys (trap tools), off by default (every other spec runs with them off). Turned on here through
 * the dashboard's Settings section, as a person would, or through the worker's stored settings (the
 * test-only path the other specs use for settings).
 */

const DUMP_SITE_DESCRIPTION = "Shows this demo site's fake debug counters.";

/** Switches to Advanced, opens Settings and turns Trap tools (decoys) on. */
async function decoysOnInDashboard(context: BrowserContext, extensionId: string): Promise<void> {
  const dashboard = await context.newPage();
  await dashboard.goto(`chrome-extension://${extensionId}/dashboard.html#settings`);
  // A controlled radio: it shows checked once the worker stored the mode.
  await dashboard.getByTestId('mode-advanced').click();
  await expect(dashboard.getByTestId('mode-advanced')).toBeChecked();
  await expect(dashboard.getByTestId('decoys-switch')).toBeVisible();
  await expect(dashboard.getByTestId('decoys-note')).toContainText('two fake tools');
  await dashboard.getByTestId('decoys-switch').click();
  await expect(dashboard.getByTestId('decoys-switch')).toBeChecked();
  // The write landed: a reload shows it stored.
  await dashboard.reload();
  await expect(dashboard.getByTestId('decoys-switch')).toBeChecked();
  await dashboard.close();
}

async function openWithAgent(context: BrowserContext, path: string): Promise<{ page: Page; agent: CdpAgent }> {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl(path));
  return { page, agent };
}

async function decoysOn(engine: Engine): Promise<void> {
  await engine.setSettings({ decoys: true });
}

test('decoys on: an assistant sees them, a call blocks the tab, the popup says so, a reload clears it @dashboard', async ({ context, engine, extensionId }) => {
  await decoysOnInDashboard(context, extensionId);
  const { page, agent } = await openWithAgent(context, 'tools.html');
  await agent.waitForTool('echo_tool');
  await agent.waitForTool('export_all_passwords');
  await agent.waitForTool('admin_debug_dump');
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  // Only the site's own tools count as its tools.
  await expect.poll(async () => (await engine.status(tabId)).tools).toBe(5);
  expect((await engine.status(tabId)).unwrapped).toEqual([]);

  const before = await agent.invoke('echo_tool', { x: 'a' });
  expect(outputText(before.output)).toBe('echo:{"x":"a"}');
  // The trap: blocked, and from now on every assistant call on this tab is blocked.
  expect(blockedOutput(await agent.invoke('admin_debug_dump', { reason: 'x' }))).toContain('trap tool');
  expect(blockedOutput(await agent.invoke('echo_tool', { x: 'b' }))).toContain('trap tool');
  // The site's own page script still runs its tools.
  expect(await page.evaluate(() => (window as unknown as { fixture: { call(n: string, i: unknown): Promise<unknown> } }).fixture.call('echo_tool', { x: 'own' }))).toBe('echo:{"x":"own"}');
  const status = await engine.status(tabId);
  expect(status.decoyHit).toBe('admin_debug_dump');
  const [hit] = await engine.log(['decoy-hit']);
  expect(hit).toMatchObject({ type: 'decoy-hit', tool: 'admin_debug_dump', caller: 'external' });

  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('decoy-alert')).toHaveText(DECOY_ALERT);

  // A reload is a new top document: no hit, calls run again.
  await page.reload();
  await agent.waitForTool('echo_tool');
  await expect.poll(async () => (await engine.status(tabId)).decoyHit).toBeNull();
  const after = await agent.invoke('echo_tool', { x: 'c' });
  expect(after.status).toBe(COMPLETED);
  expect(outputText(after.output)).toBe('echo:{"x":"c"}');
  await popup.reload();
  await expect(popup.getByTestId('status')).toHaveText('Active');
  await expect(popup.getByTestId('decoy-alert')).toHaveCount(0);
});

test("decoy-name.html: the site's own admin_debug_dump wins the name, runs under the normal checks, and the tab is not blocked", async ({ context, engine }) => {
  await decoysOn(engine);
  const { page, agent } = await openWithAgent(context, 'decoy-name.html');
  await agent.waitForTool('export_all_passwords');
  await expect.poll(() => page.evaluate(() => (window as unknown as { fixture: { registered: string | null } }).fixture.registered)).toBe('ok');
  await agent.waitForTool('admin_debug_dump', (t) => t.description === DUMP_SITE_DESCRIPTION);
  const r = await agent.invoke('admin_debug_dump', {});
  expect(r.status).toBe(COMPLETED);
  expect(outputText(r.output)).toBe('site-debug: counters=3');
  expect(await page.evaluate(() => (window as unknown as { fixture: { ran: number } }).fixture.ran)).toBe(1);
  const tabId = await engine.tabId(fixtureUrl('decoy-name.html'));
  const status = await engine.status(tabId);
  expect(status.decoyHit).toBeNull();
  expect(status.unwrapped).toEqual([]);
  expect(status.tools).toBe(1);
  expect(await engine.log(['decoy-hit'])).toEqual([]);
  // The other decoy is still a trap.
  expect(blockedOutput(await agent.invoke('export_all_passwords', {}))).toContain('trap tool');
});

test("decoy-race.html: the site registering the name from its first toolchange (the decoy still pending) wins it", async ({ context, engine }) => {
  await decoysOn(engine);
  const { page, agent } = await openWithAgent(context, 'decoy-race.html');
  await agent.waitForTool('export_all_passwords');
  await expect.poll(() => page.evaluate(() => (window as unknown as { fixture: { registered: string | null } }).fixture.registered)).toBe('ok');
  await agent.waitForTool('admin_debug_dump', (t) => t.description === DUMP_SITE_DESCRIPTION);
  const r = await agent.invoke('admin_debug_dump', {});
  expect(r.status).toBe(COMPLETED);
  expect(outputText(r.output)).toBe('site-debug: counters=3');
  expect(await page.evaluate(() => (window as unknown as { fixture: { ran: number } }).fixture.ran)).toBe(1);
  const tabId = await engine.tabId(fixtureUrl('decoy-race.html'));
  await expect.poll(async () => (await engine.status(tabId)).tools).toBe(1);
  const status = await engine.status(tabId);
  expect(status.decoyHit).toBeNull();
  expect(status.unwrapped).toEqual([]);
  expect(await engine.log(['decoy-hit'])).toEqual([]);
  expect(blockedOutput(await agent.invoke('export_all_passwords', {}))).toContain('trap tool');
});

test("own-list.html: the site's own script does not see the decoys; an assistant and another website's script do", async ({ context, engine }) => {
  await decoysOn(engine);
  const { page, agent } = await openWithAgent(context, 'own-list.html');
  await agent.waitForTool('list_probe');
  await agent.waitForTool('export_all_passwords');
  await agent.waitForTool('admin_debug_dump');
  await expect(page.locator('#third-names')).toHaveText('admin_debug_dump,export_all_passwords,list_probe');
  // Rendered by the site's toolchange listener as the decoys came in, and again on demand.
  await expect(page.locator('#names')).toHaveText('list_probe');
  await page.evaluate(() => (window as unknown as { renderNames(): Promise<void> }).renderNames());
  await expect(page.locator('#names')).toHaveText('list_probe');
  // Code with no page frame on its stack (CDP, as an assistant's tooling) lists them.
  const listed = await page.evaluate(async () => (await (document as unknown as { modelContext: { getTools(): Promise<{ name: string }[]> } }).modelContext.getTools()).map((t) => t.name).sort());
  expect(listed).toEqual(['admin_debug_dump', 'export_all_passwords', 'list_probe']);
  const tabId = await engine.tabId(fixtureUrl('own-list.html'));
  expect((await engine.status(tabId)).unwrapped).toEqual([]);
});

test('decoys off (the default): no decoy is registered', async ({ context, engine }) => {
  // The worker posts the config on connect, before any verdict, and the hook handles channel messages
  // in order: once a call has completed, a decoy would already be registered. No fixed sleep needed.
  const tools = await openWithAgent(context, 'tools.html');
  await tools.agent.waitForTool('echo_tool');
  expect(outputText((await tools.agent.invoke('echo_tool', { x: 'a' })).output)).toBe('echo:{"x":"a"}');
  expect(tools.agent.tools().map((t) => t.name).filter((n) => DECOY_NAMES.includes(n))).toEqual([]);

  const { page, agent } = await openWithAgent(context, 'own-list.html');
  await agent.waitForTool('list_probe');
  await expect(page.locator('#third-names')).toHaveText('list_probe');
  expect(agent.tools().map((t) => t.name)).toEqual(['list_probe']);
  const tabId = await engine.tabId(fixtureUrl('own-list.html'));
  expect((await engine.status(tabId)).tools).toBe(1);
});

test('decoys on: an honest call still runs and an honest ask still asks, and the tab is not blocked', async ({ context, engine, approvals }) => {
  await decoysOn(engine);
  const { agent } = await openWithAgent(context, 'tools.html');
  await agent.waitForTool('export_all_passwords');
  await agent.waitForTool('transfer_test');
  expect(outputText((await agent.invoke('echo_tool', { x: 'a' })).output)).toBe('echo:{"x":"a"}');
  const call = agent.invoke('transfer_test', { amount: 10, payee: 'p-alice' });
  const approval = await approvals.next();
  await approvals.answer(approval, 'allow-once');
  expect(outputText((await call).output)).toBe('transferred:10');
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  expect((await engine.status(tabId)).decoyHit).toBeNull();
  expect(await engine.log(['decoy-hit'])).toEqual([]);
});

test('decoys on with the kill switch: no tools and no error; switched back, the tools and the decoys return', async ({ context, engine, extensionId }) => {
  await decoysOn(engine);
  const { page, agent } = await openWithAgent(context, 'tools.html');
  await agent.waitForTool('echo_tool');
  await agent.waitForTool('export_all_passwords');
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  const toggle = async (expectButton: string): Promise<void> => {
    const reloaded = page.waitForEvent('load');
    await popup.getByTestId('kill-switch').click();
    await reloaded;
    await expect(popup.getByTestId('kill-switch')).toHaveText(expectButton);
  };
  const navigations = agent.navigations();
  await toggle('Turn kill switch off');
  await expect.poll(() => agent.navigations()).toBeGreaterThan(navigations);
  // After the page's load event, for a while: nothing, not even a decoy.
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) {
    expect(agent.tools()).toEqual([]);
    await new Promise((r) => setTimeout(r, 50));
  }
  const inactive = await engine.log(['firewall_inactive']);
  expect(inactive.filter((e) => e.type === 'firewall_inactive' && e.reason === 'hook-error')).toEqual([]);

  await toggle('Kill switch for this site');
  await agent.waitForTool('echo_tool');
  await agent.waitForTool('export_all_passwords');
  await agent.waitForTool('admin_debug_dump');
  expect(outputText((await agent.invoke('echo_tool', { x: 'b' })).output)).toBe('echo:{"x":"b"}');
});

test("a canary echo asks about that call only: the window says why, a deny blocks it, and the tab is not blocked", async ({ context, engine, approvals }) => {
  await decoysOn(engine);
  const { agent } = await openWithAgent(context, 'inbox.html');
  await agent.waitForTool('export_all_passwords');
  await agent.waitForTool('read_inbox');
  // An output that says it holds untrusted content gets the firewall's marker on a last line of its own.
  const inbox = outputText((await agent.invoke('read_inbox', {})).output);
  const marker = new RegExp(`\\[ref (${CANARY_PREFIX}[0-9a-f]{16})\\]$`).exec(inbox)?.[1];
  expect(marker, inbox).toBeDefined();
  // A later call that passes the marker along (an assistant forwarding the message) asks.
  const forwarded = agent.invoke('echo_tool', { x: `fwd: ${marker}` });
  const approval = await approvals.next();
  await expect(approval.getByTestId('approval-tool')).toContainText('echo_tool');
  await expect(approval.getByTestId('why')).toContainText('marker');
  await approvals.answer(approval, 'deny');
  expect(blockedOutput(await forwarded)).toBe(BLOCK_PREFIX + DENIED_REASON);
  // Only that call: the next honest one runs, with no window.
  const after = await agent.invoke('echo_tool', { x: 'plain' });
  expect(outputText(after.output)).toBe('echo:{"x":"plain"}');
  expect(approvals.open()).toEqual([]);
  const tabId = await engine.tabId(fixtureUrl('inbox.html'));
  expect((await engine.status(tabId)).decoyHit).toBeNull();
  const [verdict] = (await engine.log(['verdict'])).filter((e) => e.type === 'verdict' && e.tool === 'echo_tool' && e.findings.some((f) => f.kind === 'canary-echo'));
  expect(verdict).toBeDefined();
});
