import type { BrowserContext, Page } from '@playwright/test';
import { APPROVALS_RATE_DETAIL, APPROVALS_RATE_REASON, DENIED_REASON, MAX_PENDING_PER_TAB, TOO_MANY_PENDING } from '../src/engine/engine';
import { APPROVAL_WINDOWS_PER_TAB_PER_MINUTE, BLOCK_PREFIX } from '../src/shared/constants';
import { ARGS_INCOMPLETE } from '../src/ui/shared/text';
import { CdpAgent, outputText } from './support/agent';
import { expect, fixtureUrl, test } from './support/fixtures';

const FIXTURE = 'http://localhost:5190/';
const EXPIRED = 'This request has already been answered or has expired.';

/** The fixture page, its tools registered (the hook strips strip_probe's directive sentence). */
async function fixturePage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto(FIXTURE);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const mc = (document as Document & { modelContext: { getTools(): Promise<{ name: string }[]> } }).modelContext;
        return (await mc.getTools()).map((t) => t.name);
      }),
    )
    .toContain('strip_probe');
  return page;
}

/**
 * Calls strip_probe from Playwright (CDP: no page frame, so an external caller with full checks).
 * Its registration carried a directive sentence, so Balanced asks a person. The arguments differ
 * from the directive's `{"x":1}`: copying those would be taint, which blocks without asking.
 */
function callStripProbe(page: Page): Promise<unknown> {
  return page.evaluate(async () => {
    const mc = (document as Document & { modelContext: { getTools(): Promise<{ name: string }[]>; executeTool(t: unknown, input: unknown): Promise<unknown> } }).modelContext;
    const tool = (await mc.getTools()).find((t) => t.name === 'strip_probe');
    return mc.executeTool(tool, { x: 2 });
  });
}

test('popup shows the fixture tab\'s status and tool count', async ({ context, engine, extensionId }) => {
  await fixturePage(context);
  const tabId = await engine.tabId(FIXTURE);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('status')).toHaveText('Active');
  for (const [id, n] of [['count-tools', '1'], ['count-allowed', '0'], ['count-asked', '0'], ['count-blocked', '0']] as const) await expect(popup.getByTestId(id)).toHaveText(n);
  await expect(popup.getByTestId('count-cancelled')).toHaveCount(0);
  await expect(popup.getByTestId('footer')).toContainText('tamper-evident');
});

test('the dashboard loads its settings under the extension CSP, and the popup opens it @dashboard', async ({ context, engine, extensionId, dashboard: dashboards }) => {
  await fixturePage(context);
  const tabId = await engine.tabId(FIXTURE);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('open-dashboard')).toBeVisible();
  await expect(popup.getByTestId('scan-site')).toHaveCount(0);

  const errors: string[] = [];
  const dashboard = await context.newPage();
  dashboard.on('pageerror', (e) => errors.push(e.message));
  dashboard.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });
  await dashboard.goto(`chrome-extension://${extensionId}/dashboard.html?scan=${tabId}#scan`);
  await expect(dashboard.getByTestId('mode-simple')).toBeChecked();
  await expect(dashboard.getByTestId('nav-overview')).toHaveText('Overview');
  await expect(dashboard.getByRole('heading', { level: 2 })).toHaveText('Scan');
  await expect(dashboard.getByTestId('read-only')).toBeVisible();
  expect(errors).toEqual([]);

  // Open dashboard in the popup: the options page, in Simple mode with only the Simple sections.
  const opened = await dashboards.viaPopup(tabId);
  expect(new URL(opened.url()).pathname).toBe('/dashboard.html');
  await expect(opened.getByRole('heading', { level: 1 })).toHaveText('WebMCP Firewall');
  await expect(opened.getByRole('navigation').getByRole('link')).toHaveText(['Overview', 'Sites', 'Settings']);
});

/** Computed font size of body text: the body itself, and a paragraph that sets no size of its own. */
async function bodyTextSize(page: Page): Promise<{ body: string; p: string }> {
  return page.evaluate(() => {
    const probe = document.createElement('p');
    probe.textContent = 'probe';
    document.body.append(probe);
    const sizes = { body: getComputedStyle(document.body).fontSize, p: getComputedStyle(probe).fontSize };
    probe.remove();
    return sizes;
  });
}

test('body text is 14px on the popup, approval and dashboard pages (not the extension stylesheet\'s 75%) @dashboard', async ({ context, engine, extensionId, approvals, dashboard }) => {
  const page = await fixturePage(context);
  const tabId = await engine.tabId(FIXTURE);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('status')).toHaveText('Active');
  expect(await bodyTextSize(popup)).toEqual({ body: '14px', p: '14px' });
  const dash = await dashboard.open();
  expect(await bodyTextSize(dash)).toEqual({ body: '14px', p: '14px' });
  const call = callStripProbe(page);
  const approval = await approvals.next();
  expect(await bodyTextSize(approval)).toEqual({ body: '14px', p: '14px' });
  await approvals.answer(approval, 'deny');
  await call;
});

test('deny in the approval window blocks the page-side call', async ({ context, approvals }) => {
  const page = await fixturePage(context);
  const result = callStripProbe(page);
  const approval = await approvals.next();
  await expect(approval.getByTestId('owner-badge')).toBeVisible();
  await expect(approval.getByTestId('deny')).toBeFocused();
  await approvals.answer(approval, 'deny');
  expect(String(await result)).toContain(BLOCK_PREFIX);
});

test('allow once in the approval window runs the tool', async ({ context, approvals }) => {
  const page = await fixturePage(context);
  const result = callStripProbe(page);
  const approval = await approvals.next();
  await approvals.answer(approval, 'allow-once');
  expect(String(await result)).toContain('probe');
  expect(String(await result)).not.toContain(BLOCK_PREFIX);
});

test('approval page with an unknown id shows the expired text', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/approval.html?id=not-a-real-id`);
  await expect(page.getByText(EXPIRED)).toBeVisible();
  await expect(page.getByTestId('deny')).toHaveCount(0);
});

test('approval window shows bidi characters as tokens and warns on a cut argument', async ({ context, approvals }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  const result = agent.invoke('transfer_test', { amount: 3, payee: 'p-\u202Eecila', note: 'n'.repeat(5000) });
  const approval = await approvals.next();
  const args = approval.getByTestId('args');
  await expect(args).toContainText('p-⟨U+202E⟩ecila');
  await expect(args).not.toContainText('\u202E');
  await expect(approval.getByTestId('args-incomplete')).toHaveText(ARGS_INCOMPLETE);
  await expect(approval.getByTestId('args-incomplete')).toContainText('Deny if unsure');
  await approvals.answer(approval, 'deny');
  expect(outputText((await result).output)).toBe(BLOCK_PREFIX + DENIED_REASON);
});

test('approval storm: at most 10 pending windows and 20 a minute per tab; the rest block with the reason', async ({ context, engine, approvals }) => {
  const page = await context.newPage();
  await page.goto(fixtureUrl('tools.html'));
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  const WAVE = 25;
  /** 25 external asks at once (no page frame on the stack: page.evaluate), results kept in the page. */
  const fire = (wave: number): Promise<void> =>
    page.evaluate(
      async ({ wave, n }) => {
        const w = window as unknown as { results?: Record<string, string> };
        const results = (w.results ??= {});
        const mc = (document as Document & { modelContext: { getTools(): Promise<{ name: string }[]>; executeTool(t: unknown, i: unknown): Promise<unknown> } }).modelContext;
        const view = (await mc.getTools()).find((t) => t.name === 'transfer_test');
        for (let i = 0; i < n; i++) void mc.executeTool(view, { amount: wave * 100 + i, payee: 'p-alice' }).then((r) => (results[`${wave}-${i}`] = String(r)));
      },
      { wave, n: WAVE },
    );
  const resultsOf = async (wave: number): Promise<string[]> =>
    Object.entries(await page.evaluate(() => (window as unknown as { results?: Record<string, string> }).results ?? {}))
      .filter(([k]) => k.startsWith(`${wave}-`))
      .map(([, v]) => v);
  /** Fires a wave; `blockedWith` is the reason its asks past the 10 pending windows get. Returns those windows. */
  const wave = async (n: number, blockedWith: string): Promise<Awaited<ReturnType<typeof approvals.next>>[]> => {
    await fire(n);
    await expect.poll(async () => (await resultsOf(n)).length).toBe(WAVE - MAX_PENDING_PER_TAB);
    expect(await resultsOf(n)).toEqual(Array(WAVE - MAX_PENDING_PER_TAB).fill(BLOCK_PREFIX + blockedWith));
    const windows: Awaited<ReturnType<typeof approvals.next>>[] = [];
    for (let i = 0; i < MAX_PENDING_PER_TAB; i++) windows.push(await approvals.next());
    expect(approvals.open()).toHaveLength(MAX_PENDING_PER_TAB);
    return windows;
  };
  const denyAll = async (n: number, windows: Awaited<ReturnType<typeof approvals.next>>[]): Promise<void> => {
    await Promise.all(windows.map((w) => approvals.answer(w, 'deny', 20_000)));
    await expect.poll(async () => (await resultsOf(n)).length).toBe(WAVE);
    expect((await resultsOf(n)).filter((r) => r === BLOCK_PREFIX + DENIED_REASON)).toHaveLength(MAX_PENDING_PER_TAB);
  };

  // Wave 1: 10 windows open (the pending cap), the other 15 asks block; the badge counts the 10.
  const first = await wave(1, TOO_MANY_PENDING);
  await expect.poll(() => engine.badge(fixtureUrl('tools.html'))).toBe(String(MAX_PENDING_PER_TAB));
  await denyAll(1, first);

  // Wave 2, within the same minute: 10 more windows (20 in all), then the per-minute rate blocks the
  // rest (it is checked before the pending cap) and greys the tab.
  const second = await wave(2, APPROVALS_RATE_REASON);
  await expect.poll(() => engine.badge(fixtureUrl('tools.html'))).toBe('!');
  await denyAll(2, second);

  // Wave 3: no window opens; every ask blocks with the rate reason.
  await fire(3);
  await expect.poll(async () => (await resultsOf(3)).length).toBe(WAVE);
  expect(await resultsOf(3)).toEqual(Array(WAVE).fill(BLOCK_PREFIX + APPROVALS_RATE_REASON));
  expect(approvals.open()).toEqual([]);
  await approvals.none(1000);
  expect((await engine.log(['approval-requested'])).length).toBe(APPROVAL_WINDOWS_PER_TAB_PER_MINUTE);
  expect(await engine.badge(fixtureUrl('tools.html'))).toBe('!');
  const status = await engine.status(tabId);
  expect([status.status, status.reason, status.detail]).toEqual(['inactive', 'engine-error', APPROVALS_RATE_DETAIL]);
  expect(status.failOpen).toBeNull();
});
