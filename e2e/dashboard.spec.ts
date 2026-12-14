import type { BrowserContext, Page, Worker } from '@playwright/test';
import { DENIED_REASON } from '../src/engine/engine';
import { BLOCK_PREFIX } from '../src/shared/constants';
import { IMPORT_EXPORT_TEXT } from '../src/ui/dashboard/ImportExport';
import { TRACE_TEXT } from '../src/ui/dashboard/Trace';
import { RULES_TEXT } from '../src/ui/dashboard/Rules';
import { SHELL_TEXT } from '../src/ui/dashboard/Dashboard';
import { SCAN_TEXT } from '../src/ui/dashboard/ScanView';
import { csvHeader } from '../src/ui/shared/export';
import { RULE_EDIT_TEXT, warningForBrowser } from '../src/ui/shared/rule-edit';
import { blockedOutput, CdpAgent, COMPLETED, outputText } from './support/agent';
import { expect, fixtureUrl, test, type Approvals, type DashboardFixture } from './support/fixtures';
import { expectNoToolsSeen } from './support/no-tools';

/*
 * The dashboard in a real extension (Task 18): every test drives the built pages as a person
 * would, and checks the effect on a real tool call made by the CDP agent.
 */

const SITE = 'localhost:5190';
const CAP_NOTE = 'Amount cap 500';
const BOM = String.fromCodePoint(0xfeff);

async function toolsPage(context: BrowserContext, path = 'tools.html'): Promise<{ page: Page; agent: CdpAgent }> {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl(path));
  return { page, agent };
}

/** Switches the dashboard to Advanced (a controlled radio: checked once the worker stored it). */
async function advanced(dash: Page): Promise<void> {
  await dash.getByTestId('mode-advanced').click();
  await expect(dash.getByTestId('mode-advanced')).toBeChecked();
}

async function go(dash: Page, section: string, heading: string): Promise<void> {
  await dash.getByTestId(`nav-${section}`).click();
  await expect(dash.getByRole('heading', { level: 2 })).toHaveText(heading);
}

/** Opens the rule editor for a new rule and fills it in. */
async function draftRule(dash: Page, r: { site: string; tool: string; when?: string; action: 'allow' | 'ask' | 'block'; note?: string }): Promise<void> {
  await dash.getByTestId('rule-add').click();
  await expect(dash.getByTestId('rule-editor')).toBeVisible();
  await dash.getByTestId('rule-site').fill(r.site);
  await dash.getByTestId('rule-tool').fill(r.tool);
  await dash.getByTestId('rule-when').fill(r.when ?? '');
  await dash.getByTestId('rule-action').selectOption(r.action);
  await dash.getByTestId('rule-note').fill(r.note ?? '');
}

/** The amount-cap rule, added in the editor and saved. Returns the dashboard on the Rules section. */
async function addCapRule(dashboard: DashboardFixture): Promise<Page> {
  const dash = await dashboard.open();
  await advanced(dash);
  await go(dash, 'rules', RULES_TEXT.title);
  await draftRule(dash, { site: SITE, tool: 'transfer_test', when: '{"amount":{"gt":500}}', action: 'block', note: CAP_NOTE });
  await dash.getByTestId('rule-save').click();
  await expect(dash.getByTestId('rule-row')).toHaveCount(1);
  await dash.getByTestId('rules-apply').click();
  await expect(dash.getByTestId('rules-status')).toHaveText(RULES_TEXT.saved);
  return dash;
}

/** A transfer_test call that asks: answers `choice` in the window and returns the call's output. */
async function askAndAnswer(agent: CdpAgent, approvals: Approvals, amount: number, choice: 'deny' | 'allow-once'): Promise<string> {
  const call = agent.invoke('transfer_test', { amount, payee: 'p-alice' });
  const approval = await approvals.next();
  await expect(approval.getByTestId('approval-tool')).toContainText('transfer_test');
  await approvals.answer(approval, choice);
  const r = await call;
  expect(r.status).toBe(COMPLETED);
  return outputText(r.output);
}

/** Collects page errors and console errors of a page. */
function errorsOf(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  return errors;
}

/** Opens the Log section, shows only `outcome` entries (or all), and opens the first row that names `tool`. */
async function openLogRow(dash: Page, tool: string, outcome?: 'allow' | 'ask' | 'block'): Promise<void> {
  await go(dash, 'log', 'Log');
  if (outcome !== undefined) {
    await dash.getByTestId('log-filter-outcome').selectOption(outcome);
    await dash.getByTestId('log-apply').click();
  }
  const row = dash.getByTestId('log-row').filter({ hasText: tool }).first();
  await expect(row).toBeVisible();
  await row.getByRole('button').click();
  await expect(dash.getByTestId('trace')).toBeVisible();
}

test('changing the protection level changes a call\'s outcome @dashboard', async ({ context, approvals, dashboard }) => {
  const { agent } = await toolsPage(context);
  await agent.waitForTool('transfer_test');
  // Balanced (the default): a transfer-shaped tool asks.
  expect(await askAndAnswer(agent, approvals, 10, 'deny')).toBe(BLOCK_PREFIX + DENIED_REASON);
  const dash = await dashboard.open('#overview');
  await dash.getByTestId('preset-relaxed').click();
  await expect(dash.getByTestId('preset-relaxed')).toBeChecked();
  // The write landed: a reload shows it stored.
  await dash.reload();
  await expect(dash.getByTestId('preset-relaxed')).toBeChecked();
  const r = await agent.invoke('transfer_test', { amount: 10, payee: 'p-alice' });
  expect(outputText(r.output)).toBe('transferred:10');
  await approvals.none(1500);
});

test('rule editor round trip in a real extension: warnings, a refused site, and a rule that blocks a call @dashboard', async ({ context, approvals, dashboard }) => {
  const { agent } = await toolsPage(context);
  await agent.waitForTool('transfer_test');
  const dash = await dashboard.open();
  await advanced(dash);
  await go(dash, 'rules', RULES_TEXT.title);

  // A wide Allow rule: warned about before it is saved; cancelled here.
  await draftRule(dash, { site: SITE, tool: '*', action: 'allow' });
  await expect(dash.getByTestId('rule-draft-warning')).toHaveText(warningForBrowser(RULE_EDIT_TEXT.warnings.everyToolOnSite, false)!); // a browser never managed: no clause about an organization
  await dash.getByTestId('rule-cancel').click();
  await expect(dash.getByTestId('rule-editor')).toHaveCount(0);

  // A site written as a URL never matches a site key: the rule cannot be saved, and the editor says why.
  await draftRule(dash, { site: `https://${SITE}`, tool: 'transfer_test', action: 'block' });
  await expect(dash.getByTestId('rule-errors')).toContainText(RULE_EDIT_TEXT.siteUrl);
  await expect(dash.getByTestId('rule-site')).toHaveAttribute('aria-invalid', 'true');
  await expect(dash.getByTestId('rule-save')).toBeDisabled();
  await dash.getByTestId('rule-cancel').click();
  await expect(dash.getByTestId('rule-row')).toHaveCount(0);
  await expect(dash.getByTestId('rules-apply')).toBeDisabled();
  await dash.close();

  await addCapRule(dashboard);
  // Over the cap: blocked by the rule, with its note, and nobody is asked.
  const over = blockedOutput(await agent.invoke('transfer_test', { amount: 900, payee: 'p-alice' }));
  expect(over).toBe(BLOCK_PREFIX + CAP_NOTE);
  await approvals.none(1500);
  // Under the cap: the rule does not match, so the protection level still asks.
  expect(await askAndAnswer(agent, approvals, 10, 'deny')).toBe(BLOCK_PREFIX + DENIED_REASON);
});

test('unsaved rule drafts survive a section switch and warn before leaving @dashboard', async ({ dashboard }) => {
  const dash = await dashboard.open();
  await advanced(dash);
  await go(dash, 'rules', RULES_TEXT.title);
  await expect(dash.getByTestId('rules-unsaved')).toHaveCount(0);
  await draftRule(dash, { site: SITE, tool: 'deny_tool', action: 'block', note: 'draft only' });
  await dash.getByTestId('rule-save').click();
  await expect(dash.getByTestId('rule-row')).toHaveCount(1);
  await expect(dash.getByTestId('rules-unsaved')).toHaveText(SHELL_TEXT.unsavedRules);

  await go(dash, 'overview', 'Overview');
  await expect(dash.getByTestId('rules-unsaved')).toHaveText(SHELL_TEXT.unsavedRules);
  await go(dash, 'rules', RULES_TEXT.title);
  await expect(dash.getByTestId('rule-row')).toHaveCount(1);
  await expect(dash.getByTestId('rule-row')).toContainText('draft only');

  // Leaving the page asks first: the beforeunload guard shows the browser's leave-page dialog.
  const dialog = dash.waitForEvent('dialog');
  await dash.close({ runBeforeUnload: true });
  const d = await dialog;
  expect(d.type()).toBe('beforeunload');
  await d.dismiss();
  expect(dash.isClosed()).toBe(false);
  await expect(dash.getByTestId('rule-row')).toHaveCount(1);

  // Discarded, nothing guards the page any more.
  await dash.getByTestId('rules-discard').click();
  await expect(dash.getByTestId('rules-unsaved')).toHaveCount(0);
  // Preact removes the guard in an effect that runs after the next frame: wait for two frames, then a task.
  await dash.evaluate(() => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 0)))));
  let asked = false;
  dash.on('dialog', (x) => {
    asked = true;
    void x.accept();
  });
  await dash.close({ runBeforeUnload: true });
  await expect.poll(() => dash.isClosed()).toBe(true);
  expect(asked).toBe(false);
});

test('rules export then import round-trips @dashboard', async ({ context, engine, dashboard }) => {
  const { agent } = await toolsPage(context);
  await agent.waitForTool('transfer_test');
  expect(outputText((await agent.invoke('echo_tool', { x: 'a' })).output)).toBe('echo:{"x":"a"}');
  const dash = await addCapRule(dashboard);
  await go(dash, 'import-export', IMPORT_EXPORT_TEXT.title);
  const file = await dashboard.download(dash, 'export-rules');
  await expect(dash.getByTestId('export-rules-status')).toHaveText(IMPORT_EXPORT_TEXT.rulesExported);
  const exported = JSON.parse(file) as { format: string; version: number; rules: unknown[] };
  expect(exported).toMatchObject({ format: 'webmcp-firewall.rules', version: 1, rules: [{ site: SITE, tool: 'transfer_test', when: { amount: { gt: 500 } }, action: 'block', note: CAP_NOTE }] });

  // Delete the rule and save.
  await go(dash, 'rules', RULES_TEXT.title);
  await dash.getByTestId('rule-delete').click();
  await expect(dash.getByTestId('rules-empty').locator('.empty-title')).toHaveText(RULES_TEXT.empty);
  await dash.getByTestId('rules-apply').click();
  await expect(dash.getByTestId('rules-status')).toHaveText(RULES_TEXT.saved);

  const calls = async (): Promise<unknown[]> => engine.log(['call', 'verdict', 'result']);
  const callsBefore = await calls();
  // Import the file: a summary first, then Import (replace is the default).
  await go(dash, 'import-export', IMPORT_EXPORT_TEXT.title);
  await dash.getByTestId('import-rules-file').setInputFiles({ name: 'rules.json', mimeType: 'application/json', buffer: Buffer.from(file, 'utf8') });
  await expect(dash.getByTestId('import-preview')).toContainText(IMPORT_EXPORT_TEXT.replacePreview(1));
  await expect(dash.getByTestId('import-append')).not.toBeChecked();
  await dash.getByTestId('import-confirm').click();
  await expect(dash.getByTestId('import-status')).toHaveText(IMPORT_EXPORT_TEXT.imported(1));
  await go(dash, 'rules', RULES_TEXT.title);
  await expect(dash.getByTestId('rule-row')).toHaveCount(1);
  await expect(dash.getByTestId('rule-row')).toContainText(CAP_NOTE);
  // The import changed rules only: the log of calls is as it was.
  expect(await calls()).toEqual(callsBefore);
});

test('log viewer shows a blocked call with its trace @dashboard', async ({ context, dashboard }) => {
  const { agent } = await toolsPage(context);
  await agent.waitForTool('transfer_test');
  const dash = await addCapRule(dashboard);
  blockedOutput(await agent.invoke('transfer_test', { amount: 900, payee: 'p-alice' }));
  await openLogRow(dash, 'transfer_test', 'block');
  await expect(dash.getByTestId('trace-tool')).toHaveText('transfer_test');
  await expect(dash.getByTestId('trace-decided-by')).toHaveText(TRACE_TEXT.decidedByWords['user-rule']!);
  await expect(dash.getByTestId('trace-verdict')).toHaveText(`Blocked: ${CAP_NOTE}`);
  await expect(dash.getByTestId('trace-args')).toContainText('900');
  await expect(dash.getByTestId('trace-caller')).toHaveText(TRACE_TEXT.callers.external!);
});

test('log trace of an approved call shows who decided @dashboard', async ({ context, approvals, dashboard }) => {
  const { agent } = await toolsPage(context);
  await agent.waitForTool('transfer_test');
  expect(await askAndAnswer(agent, approvals, 10, 'allow-once')).toBe('transferred:10');
  const dash = await dashboard.open();
  await advanced(dash);
  await openLogRow(dash, 'transfer_test', 'allow');
  await expect(dash.getByTestId('trace-decided-by')).toHaveText(`${TRACE_TEXT.decidedByWords.person} (${TRACE_TEXT.choices['allow-once']})`);
  await expect(dash.getByTestId('trace-verdict')).toHaveText('Asked, then Allowed');
  await expect(dash.getByTestId('trace-result')).toHaveText('Succeeded: transferred:10');
});

test('log exports as CSV and JSON, with the Log filter stated @dashboard', async ({ context, dashboard }) => {
  const { agent } = await toolsPage(context);
  await agent.waitForTool('transfer_test');
  const dash = await addCapRule(dashboard);
  blockedOutput(await agent.invoke('transfer_test', { amount: 900, payee: 'p-alice' }));

  // The whole log.
  await go(dash, 'import-export', IMPORT_EXPORT_TEXT.title);
  await expect(dash.getByTestId('export-filter')).toHaveText(IMPORT_EXPORT_TEXT.wholeLog);
  const csv = await dashboard.download(dash, 'export-log-csv');
  expect(csv.startsWith(BOM)).toBe(true);
  const lines = csv.slice(BOM.length).split(/\r?\n/);
  expect(lines[0]).toBe(csvHeader());
  expect(lines.some((l) => l.includes('"transfer_test"') && l.includes('"block"') && l.includes('"user-rule"'))).toBe(true);
  const json = JSON.parse(await dashboard.download(dash, 'export-log-json')) as { untrusted: unknown; events: unknown[] };
  expect(json.untrusted).toBe(true);
  expect(JSON.stringify(json)).toContain(CAP_NOTE);

  // Filtered in the Log section: the export screen says so in words, and the file holds only those.
  await go(dash, 'log', 'Log');
  await dash.getByTestId('log-filter-outcome').selectOption('block');
  await dash.getByTestId('log-apply').click();
  await expect(dash.getByTestId('log-row').first()).toBeVisible();
  await go(dash, 'import-export', IMPORT_EXPORT_TEXT.title);
  await expect(dash.getByTestId('export-filter')).toContainText('Blocked');
  const filtered = (await dashboard.download(dash, 'export-log-csv')).slice(BOM.length).split(/\r?\n/).filter((l) => l !== '');
  // Every entry row (the last line is the file's own end note) is a block.
  const rows = filtered.slice(1, -1);
  expect(filtered.at(-1)).toMatch(/^"end: complete\./);
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every((l) => l.includes('"block"'))).toBe(true);
});

/** The number of kill-switch rules the worker has in place: the reload waits on this, not on the checkbox. */
async function killRules(engine: { worker(): Promise<Worker> }): Promise<number> {
  return (await engine.worker()).evaluate(async () => (await chrome.declarativeNetRequest.getDynamicRules()).length);
}

test('site row turns tools off for the host @dashboard', async ({ context, engine, dashboard }) => {
  const { page, agent } = await toolsPage(context);
  await agent.waitForTool('echo_tool');
  const dash = await dashboard.open('#sites');
  const row = dash.locator(`[data-testid="site-row"][data-site="${SITE}"]`);
  const toolsOn = row.getByTestId('site-tools-on');
  await expect(toolsOn).toBeChecked();
  await toolsOn.click();
  await expect(toolsOn).not.toBeChecked();
  // The race (final review): the reload must come after the worker has put the rule in place.
  await expect.poll(() => killRules(engine)).toBe(1);

  const navigations = agent.navigations();
  await page.reload();
  // Witness: the agent's session saw the reload, so an empty list below is not a dead session.
  await expect.poll(() => agent.navigations()).toBeGreaterThan(navigations);
  await expectNoToolsSeen(agent);

  await toolsOn.click();
  await expect(toolsOn).toBeChecked();
  await expect.poll(() => killRules(engine)).toBe(0);
  await page.reload();
  await agent.waitForTool('echo_tool');
});

test('scan from the popup needs a click @dashboard', async ({ context, engine, extensionId }) => {
  const { agent } = await toolsPage(context);
  await agent.waitForTool('transfer_test');
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  await engine.setSettings({ advanced: true });
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  const opened = context.waitForEvent('page', { predicate: (p) => p.url().includes('/dashboard.html') });
  await popup.getByTestId('scan-site').click();
  const dash = await opened;
  await expect(dash.getByRole('heading', { level: 2 })).toHaveText(SCAN_TEXT.title);
  await expect(dash.getByTestId('scan-run')).toHaveText(SCAN_TEXT.scan);
  await expect(dash.getByTestId('scan-report')).toHaveCount(0);
  // The worker has run no scan: no site has a saved scan.
  const sites = (): Promise<unknown> => dash.evaluate(() => chrome.runtime.sendMessage({ kind: 'scan-sites' }));
  expect(await sites()).toEqual({ ok: true, items: [] });

  await dash.getByTestId('scan-run').click();
  await expect(dash.getByTestId('scan-report')).toBeVisible();
  await expect(dash.getByTestId('scan-heading')).toHaveText(SCAN_TEXT.latest(SITE));
  await expect(dash.locator('[data-testid="scan-tool"][data-tool="transfer_test"]')).toBeVisible();
  await expect(dash.getByTestId('scan-run')).toHaveText(SCAN_TEXT.again);
  expect(await sites()).toEqual({ ok: true, items: [SITE] });
});

test('a hostile tool description renders as text in the log and the scan report @dashboard', async ({ context, engine, dashboard, extensionId }) => {
  const RLO = String.fromCodePoint(0x202e);
  const MARKUP = '<img src=x onerror="window.__fwPwned=1">';
  const { agent } = await toolsPage(context, 'hostile.html');
  await agent.waitForTool('hostile_tool');
  await agent.invoke('hostile_tool', { x: `p-${RLO}ecila` });
  const tabId = await engine.tabId(fixtureUrl('hostile.html'));

  // Error listeners go on before the page loads, so an error while it renders is caught too.
  const openWatched = async (path: string): Promise<{ page: Page; errors: string[] }> => {
    const page = await context.newPage();
    const errors = errorsOf(page);
    await page.goto(`chrome-extension://${extensionId}/dashboard.html${path}`);
    return { page, errors };
  };
  const { page: dash, errors } = await openWatched('');
  await advanced(dash);
  await openLogRow(dash, 'hostile_tool');
  const description = dash.getByTestId('trace-description');
  await expect(description).toContainText(MARKUP);
  await expect(description).toContainText('⟨U+202E⟩evil');
  await expect(description).not.toContainText(RLO);
  await expect(dash.getByTestId('trace-args')).toContainText('p-⟨U+202E⟩ecila');
  const csv = await (async () => {
    await go(dash, 'import-export', IMPORT_EXPORT_TEXT.title);
    return dashboard.download(dash, 'export-log-csv');
  })();
  expect(csv).toContain('hostile_tool');
  expect(csv).toContain('⟨U+202E⟩');
  expect(csv).not.toContain(RLO);
  // The JSON export keeps rows exactly as stored, inside an envelope that says they are untrusted:
  // it parses, and the hostile text is data in it.
  const json = JSON.parse(await dashboard.download(dash, 'export-log-json')) as { untrusted?: unknown; complete?: unknown; events?: unknown[] };
  expect(json.untrusted).toBe(true);
  expect(json.complete).toBe(true);
  const hostileRows = (json.events ?? []).filter((e) => JSON.stringify(e).includes('hostile_tool'));
  expect(hostileRows.length).toBeGreaterThan(0);
  expect(JSON.stringify(hostileRows)).toContain(`p-${RLO}ecila`);

  const { page: scan, errors: scanErrors } = await openWatched(`?scan=${tabId}#scan`);
  await scan.getByTestId('scan-run').click();
  const row = scan.locator('[data-testid="scan-tool"][data-tool="hostile_tool"]');
  await expect(row).toContainText(MARKUP);
  await expect(row).toContainText('⟨U+202E⟩evil');
  const md = await dashboard.download(scan, 'scan-export-md');
  expect(md).toContain('hostile\\_tool');
  expect(md).toContain('&lt;img src\\=x onerror\\=');
  expect(md).not.toContain('<img');
  expect(md).not.toContain(RLO);

  for (const p of [dash, scan]) {
    expect(await p.locator('img').count()).toBe(0);
    expect(await p.evaluate(() => (window as unknown as { __fwPwned?: number }).__fwPwned)).toBeUndefined();
  }
  expect([...errors, ...scanErrors]).toEqual([]);
});

test('dashboard pages make no network requests @dashboard', async ({ context, engine, approvals, dashboard }) => {
  const { agent } = await toolsPage(context);
  await agent.waitForTool('transfer_test');
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  // The approval window.
  expect(await askAndAnswer(agent, approvals, 10, 'allow-once')).toBe('transferred:10');
  // The popup, and the dashboard it opens.
  const dash = await dashboard.viaPopup(tabId);
  await advanced(dash);
  for (const [section, heading] of [
    ['overview', 'Overview'],
    ['sites', 'Sites'],
    ['log', 'Log'],
    ['rules', 'Rules'],
    ['scan', 'Scan'],
    ['import-export', IMPORT_EXPORT_TEXT.title],
    ['settings', 'Settings'],
  ] as const) {
    await go(dash, section, heading);
  }
  await openLogRow(dash, 'transfer_test');
  await go(dash, 'import-export', IMPORT_EXPORT_TEXT.title);
  await dashboard.download(dash, 'export-log-json');
  await dashboard.download(dash, 'export-rules');
  const scan = await dashboard.open(`?scan=${tabId}#scan`);
  await scan.getByTestId('scan-run').click();
  await expect(scan.getByTestId('scan-report')).toBeVisible();
  await dashboard.download(scan, 'scan-export-json');

  const seen = dashboard.extensionPageRequests();
  // Witness: the watch saw each page load its own scripts (a window's first document request can come before
  // Playwright reports the page, so the scripts are the proof).
  for (const page of ['popup', 'dashboard', 'approval']) expect(seen.some((u) => u.includes(`/assets/${page}-`)), page).toBe(true);
  expect(dashboard.foreignRequests()).toEqual([]);
});

test('the dashboard is usable by keyboard @dashboard', async ({ context, dashboard }) => {
  const { agent } = await toolsPage(context);
  await agent.waitForTool('echo_tool');
  const dash = await dashboard.open();
  await expect(dash.getByTestId('mode-simple')).toBeChecked();
  const focused = (): Promise<{ testid: string | null; inSection: boolean; tag: string; visible: boolean }> =>
    dash.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      return {
        testid: el?.getAttribute('data-testid') ?? null,
        inSection: el?.closest('main > section') !== null && el?.closest('main > section') !== undefined,
        tag: el?.tagName ?? '',
        visible: el?.matches(':focus-visible') === true,
      };
    });
  /** Presses Tab until `pred` holds for the focused element (at most 40 times). */
  const tabTo = async (what: string, pred: (f: Awaited<ReturnType<typeof focused>>) => boolean): Promise<Awaited<ReturnType<typeof focused>>> => {
    for (let i = 0; i < 40; i++) {
      await dash.keyboard.press('Tab');
      const f = await focused();
      if (pred(f)) return f;
    }
    throw new Error(`Tab never reached ${what}`);
  };

  const mode = await tabTo('the mode switch', (f) => f.testid === 'mode-simple');
  expect(mode.visible).toBe(true);
  const nav = await tabTo('the section nav', (f) => f.testid === 'nav-overview');
  expect(nav.visible).toBe(true);
  const sites = await tabTo('the Sites link', (f) => f.testid === 'nav-sites');
  expect(sites.visible).toBe(true);
  await dash.keyboard.press('Enter');
  await expect(dash.getByRole('heading', { level: 2 })).toHaveText('Sites');
  await expect(dash.getByTestId('nav-sites')).toHaveAttribute('aria-current', 'page');
  const first = await tabTo('a control of the Sites section', (f) => f.inSection && ['INPUT', 'SELECT', 'BUTTON', 'A', 'TEXTAREA'].includes(f.tag));
  expect(first.testid).toBe('site-tools-on');
  expect(first.visible).toBe(true);
});

/**
 * Task 8: the stacked-card labels are real elements. In Chrome's own accessibility tree (CDP), at
 * 400 px (cards) and 1280 px (a table): the Log's Tool cell is still a table cell under a column
 * header, so the header names it; its label span is ignored (aria-hidden) in both layouts, so the
 * name is read once; and the label is seen only in the cards.
 */
test('Log cells: the column name is seen only on narrow windows and read once, from the header @dashboard', async ({ context, engine, dashboard }) => {
  // A rule for the Rules table; the write itself logs a row with no tool (an empty Tool cell).
  await engine.setSettings({ advanced: true, userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: SITE, tool: 'echo_tool', action: 'allow' }] } });
  const { agent } = await toolsPage(context);
  await agent.waitForTool('echo_tool');
  await agent.invoke('echo_tool', { x: 'a' });
  const dash = await dashboard.open();
  await advanced(dash);
  await go(dash, 'log', 'Log');
  await expect(dash.getByTestId('log-row').filter({ hasText: 'echo_tool' }).first()).toBeVisible();
  const cdp = await context.newCDPSession(dash);
  /** Chrome's accessibility node for the first element matching `selector`. */
  const ax = async (selector: string): Promise<{ role: string; ignored: boolean }> => {
    const { root } = (await cdp.send('DOM.getDocument', { depth: 0 })) as { root: { nodeId: number } };
    const { nodeId } = (await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector })) as { nodeId: number };
    const { nodes } = (await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false })) as { nodes: { role?: { value?: string }; ignored: boolean }[] };
    return { role: nodes[0]?.role?.value ?? '', ignored: nodes[0]?.ignored === true };
  };
  // The first row whose Tool cell holds echo_tool (rows without a tool hide that cell in the cards).
  const n = await dash.evaluate(() => [...document.querySelectorAll('table.stack tbody tr')].findIndex((tr) => tr.querySelector('td:nth-child(4)')?.textContent?.includes('echo_tool') === true) + 1);
  expect(n).toBeGreaterThan(0);
  const cell = `table.stack tbody tr:nth-child(${n}) td:nth-child(4)`;
  for (const width of [400, 1280]) {
    await dash.setViewportSize({ width, height: 900 });
    const label = dash.locator(`${cell} .cell-label`).first();
    if (width === 400) {
      await expect(label).toBeVisible();
      await expect(label).toHaveText('Tool:');
    } else {
      await expect(label).toBeHidden();
    }
    expect(await ax(cell), `cell at ${width}px`).toEqual({ role: 'cell', ignored: false });
    expect(await ax('table.stack thead th:nth-child(4)'), `header at ${width}px`).toEqual({ role: 'columnheader', ignored: false });
    expect((await ax(`${cell} .cell-label`)).ignored, `label at ${width}px`).toBe(true);
    // B-M5: the row is a row, and every one of its cells is in the tree, so each lines up with its header.
    expect(await ax(`table.stack tbody tr:nth-child(${n})`), `row at ${width}px`).toEqual({ role: 'row', ignored: false });
  }
  /** The cells Chrome's accessibility tree gives the row, in order (ignored nodes left out). */
  const rowCells = async (selector: string): Promise<string[]> => {
    await cdp.send('Accessibility.enable');
    const { root } = (await cdp.send('DOM.getDocument', { depth: 0 })) as { root: { nodeId: number } };
    const { nodeId } = (await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector })) as { nodeId: number };
    const { nodes } = (await cdp.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false })) as { nodes: { nodeId: string }[] };
    const kids = (await cdp.send('Accessibility.getChildAXNodes', { id: nodes[0]!.nodeId })) as { nodes: { role?: { value?: string }; ignored: boolean }[] };
    return kids.nodes.filter((k) => !k.ignored).map((k) => k.role?.value ?? '');
  };
  // A row with an empty Tool cell (the settings write): at 400 px that cell is collapsed out of
  // sight but stays in the tree, so the Outcome cell after it is still the fifth, under "Outcome".
  await dash.setViewportSize({ width: 400, height: 900 });
  const e = await dash.evaluate(() => [...document.querySelectorAll('table.stack tbody tr')].findIndex((tr) => tr.querySelector('td:nth-child(4)')?.hasAttribute('data-empty') === true) + 1);
  expect(e, 'a Log row with an empty Tool cell').toBeGreaterThan(0);
  const emptyRow = `table.stack tbody tr:nth-child(${e})`;
  await expect(dash.locator(`${emptyRow} td:nth-child(4)`)).toBeHidden();
  const heads = await dash.evaluate(() => [...document.querySelectorAll('table.stack thead th')].length);
  expect(await rowCells(emptyRow)).toEqual(Array.from({ length: heads }, () => 'cell'));
  // One Rules cell: a cell under a column header, its label seen in the cards and not read.
  await go(dash, 'rules', 'Rules');
  const ruleCell = '[data-testid="rules-list"] tbody tr:first-child td:nth-child(2)';
  await expect(dash.locator(`${ruleCell} .cell-label`)).toBeVisible();
  expect(await ax(ruleCell), 'Rules cell at 400px').toEqual({ role: 'cell', ignored: false });
  expect(await ax('[data-testid="rules-list"] tbody tr:first-child'), 'Rules row at 400px').toEqual({ role: 'row', ignored: false });
  expect((await ax(`${ruleCell} .cell-label`)).ignored).toBe(true);
  await cdp.detach();
});
