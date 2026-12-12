/**
 * The visual design's promises, checked in the real extension (Task 3): per surface, nothing is
 * loaded from outside the extension, the page reflows without horizontal scroll, the focus ring
 * shows in both themes, controls are big enough to hit, the dark theme takes the dark tokens,
 * reduced motion stops the buttons' transition, and forced colours keep every button's border.
 * Light, dark and forced-colours renders are saved under e2e/.artifacts/screens/ (git-ignored) for
 * a person to look at; nothing compares pixels.
 *
 * Widths (preflight P1): the dashboard and the approval window must reflow at 320 px. The toolbar
 * popup is the one fixed-width surface (Chrome sizes it to its content), so it is checked at its
 * own width (360 px), and no text inside it may be cut off (no element wider inside than it shows,
 * except `pre`, which scrolls on purpose). Tasks 4 to 7 add their surfaces through `checkSurface`;
 * the welcome page (Task 7) is checked at 320 px like the dashboard.
 */
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { FAIL_OPEN_MS } from '../src/shared/constants';
import { CUT_MARK } from '../src/ui/shared/text';
import { CdpAgent } from './support/agent';
import { expect, fixtureUrl, test } from './support/fixtures';

const DIR = fileURLToPath(new URL('./.artifacts/screens/', import.meta.url));
const NARROW = 320;
const POPUP_WIDTH = 360;
/** --focus in each theme, as Chrome reports it. */
const FOCUS = { light: 'rgb(29, 79, 168)', dark: 'rgb(141, 180, 245)' } as const;

/** Every running transition or animation finished (the theme switch fades the buttons for 120 ms). */
const settle = (page: Page): Promise<unknown> => page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined))));

async function save(page: Page, name: string): Promise<void> {
  mkdirSync(DIR, { recursive: true });
  await settle(page);
  await page.screenshot({ path: `${DIR}design-${name}.png`, fullPage: true });
}

/** Problems with target sizes: a control under 24 x 24 px whose 24 px circle reaches another control (WCAG 2.5.8 with its spacing exception). */
function targetProblems(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const els = [...document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, summary')].filter((e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden');
    const rects = els.map((e) => e.getBoundingClientRect()).map((r) => ({ l: r.left, t: r.top, r: r.right, b: r.bottom, w: r.width, h: r.height }));
    const out: string[] = [];
    rects.forEach((r, i) => {
      if (r.w >= 24 && r.h >= 24) return;
      const cx = (r.l + r.r) / 2;
      const cy = (r.t + r.b) / 2;
      const near = rects.some((o, j) => j !== i && Math.hypot(Math.max(o.l - cx, 0, cx - o.r), Math.max(o.t - cy, 0, cy - o.b)) < 12);
      if (near) out.push(`${els[i]!.outerHTML.slice(0, 80)} is ${Math.round(r.w)} x ${Math.round(r.h)} with another control within 12 px of its centre`);
    });
    return out;
  });
}

/** Keyboard focus on a control (a mouse click before leaves a plain focus() without its ring): focus it, then Shift+Tab and Tab back. */
async function byKeyboard(page: Page, testId: string): Promise<void> {
  await page.getByTestId(testId).focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  await expect(page.getByTestId(testId)).toBeFocused();
}

/**
 * The checks every surface passes. `width`: the surface's own width (the popup's 360); the rest at 320.
 * `focus`: how to put the keyboard focus on a control (default: Tab from the page).
 */
async function checkSurface(page: Page, name: string, opts: { width?: number; focus?: (p: Page) => Promise<void> } = {}): Promise<void> {
  const width = opts.width ?? NARROW;
  await page.setViewportSize({ width, height: 720 });
  await settle(page);

  // Reflow: no horizontal scroll at the surface's width.
  expect(await page.evaluate(() => document.documentElement.scrollWidth), `${name}: scrollWidth at ${width} px`).toBeLessThanOrEqual(width);
  if (width === POPUP_WIDTH) {
    const cut = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>('main.popup *')].filter((e) => e.tagName !== 'PRE' && e.closest('pre') === null && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).overflowX !== 'visible').map((e) => e.outerHTML.slice(0, 80)),
    );
    expect(cut, `${name}: text cut off in the popup`).toEqual([]);
  }

  // Controls big enough to hit, or far enough apart.
  expect(await targetProblems(page), `${name}: target sizes`).toEqual([]);

  // Both themes: the dark tokens on the body, and a visible focus ring in the theme's --focus.
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await settle(page);
    const body = await page.evaluate(() => ({ bg: getComputedStyle(document.body).backgroundColor, fg: getComputedStyle(document.body).color }));
    expect(body, `${name} ${colorScheme}: body colours`).toEqual(colorScheme === 'dark' ? { bg: 'rgb(18, 20, 23)', fg: 'rgb(230, 232, 235)' } : { bg: 'rgb(255, 255, 255)', fg: 'rgb(26, 29, 33)' });
    if (opts.focus) await opts.focus(page);
    else await page.keyboard.press('Tab');
    const ring = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement | null;
      if (el === null || el === document.body) return null;
      const s = getComputedStyle(el);
      return { focusVisible: el.matches(':focus-visible'), style: s.outlineStyle, width: s.outlineWidth, colour: s.outlineColor, offset: s.outlineOffset };
    });
    expect(ring, `${name} ${colorScheme}: the focused control's ring`).toEqual({ focusVisible: true, style: 'solid', width: '2px', colour: FOCUS[colorScheme], offset: '2px' });
    // Painted, not only styled: the ring's box (the control plus offset and width, 4 px each side),
    // scrolled into view, lies inside the window and inside every ancestor that clips its content.
    const clipped = await page.evaluate(() => {
      const el = document.activeElement as HTMLElement;
      el.scrollIntoView({ block: 'center', inline: 'nearest' });
      const r = el.getBoundingClientRect();
      const ring = { l: r.left - 4, t: r.top - 4, r: r.right + 4, b: r.bottom + 4 };
      const out: string[] = [];
      if (ring.l < 0 || ring.t < 0 || ring.r > window.innerWidth || ring.b > window.innerHeight) out.push('outside the window');
      for (let a = el.parentElement; a !== null && a !== document.documentElement; a = a.parentElement) {
        const s = getComputedStyle(a);
        if (s.overflowX === 'visible' && s.overflowY === 'visible' && s.clipPath === 'none') continue;
        const c = a.getBoundingClientRect();
        if (ring.l < c.left || ring.t < c.top || ring.r > c.right || ring.b > c.bottom) out.push(`clipped by <${a.tagName.toLowerCase()} class="${a.className}">`);
      }
      return out;
    });
    expect(clipped, `${name} ${colorScheme}: the focus ring is cut off`).toEqual([]);
    await save(page, colorScheme === 'dark' ? `${name}-dark` : name);
  }
  await page.emulateMedia({ colorScheme: 'light' });

  // Reduced motion: the buttons' colour change stops; without it, it runs. Read on a button of the
  // page, or on one added for the reading and taken away (the Simple overview has none).
  const duration = (): Promise<string> =>
    page.evaluate(() => {
      const own = document.querySelector('button');
      const b = own ?? document.body.appendChild(document.createElement('button'));
      const d = getComputedStyle(b).transitionDuration;
      if (own === null) b.remove();
      return d;
    });
  expect(await duration(), `${name}: button transition`).toBe('0.12s, 0.12s');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  expect(await duration(), `${name}: button transition, reduced motion`).toBe('0s');
  await page.emulateMedia({ reducedMotion: 'no-preference' });

  // Forced colours. What this proves: under `forced-colors: active` our own rules hold, so every
  // button keeps a solid border (its shape), and a checkbox or radio draws its mark (a border, which
  // the system repaints) only when checked, so checked and unchecked never look alike. What it does
  // not prove: how a real contrast theme paints. Chrome on macOS switches the media query under
  // emulation but applies no system palette, so the saved render shows our colours, not Windows'.
  await page.emulateMedia({ forcedColors: 'active' });
  await settle(page);
  const marks = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLInputElement>("input[type='checkbox'], input[type='radio']")]
      .filter((i) => i.getClientRects().length > 0)
      .map((i) => {
        const m = getComputedStyle(i, '::before');
        const drawn = ['Top', 'Right', 'Bottom', 'Left'].some((side) => parseFloat(m.getPropertyValue(`border-${side.toLowerCase()}-width`)) > 0);
        return drawn === i.checked ? null : `${i.outerHTML.slice(0, 80)} checked=${i.checked} mark drawn=${drawn}`;
      })
      .filter((x) => x !== null),
  );
  expect(marks, `${name}: checkbox and radio marks in forced colours`).toEqual([]);
  const borders = await page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('button:not(.link)')].filter((b) => b.getClientRects().length > 0).filter((b) => getComputedStyle(b).borderTopStyle !== 'solid' || parseFloat(getComputedStyle(b).borderTopWidth) < 1).map((b) => b.outerHTML.slice(0, 80)),
  );
  expect(borders, `${name}: buttons without a border in forced colours`).toEqual([]);
  await save(page, `${name}-forced`);
  await page.emulateMedia({ forcedColors: 'none' });
}

test('design: the popup, at its own width, with the empty live region drawn as nothing @design', async ({ context, engine, extensionId, dashboard }) => {
  const tools = await context.newPage();
  const agent = await CdpAgent.attach(tools);
  await tools.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('status')).toHaveText('Active');

  // P7: the kill-switch error region is in the page, empty, and draws no box.
  const region = popup.getByTestId('kill-switch-error');
  await expect(region).toHaveText('');
  expect(await region.evaluate((e) => ({ empty: e.matches(':empty'), cls: e.className, h: e.getBoundingClientRect().height, pad: getComputedStyle(e).paddingTop, border: getComputedStyle(e).borderTopWidth, role: e.getAttribute('role') }))).toEqual({
    empty: true,
    cls: 'alert',
    h: 0,
    pad: '0px',
    border: '0px',
    role: 'status',
  });

  await checkSurface(popup, 'popup', { width: POPUP_WIDTH });
  expect(dashboard.foreignRequests()).toEqual([]);
  expect(dashboard.extensionPageRequests().length).toBeGreaterThan(0);
});

test('design: the popup of a tab that failed open, grey with its ! and reason @design', async ({ context, engine, extensionId, dashboard }) => {
  const tools = await context.newPage();
  const agent = await CdpAgent.attach(tools);
  await tools.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');
  // A stalled worker: the hook's timer lets the call through and the tab turns grey (e2e/fail-open.spec.ts).
  await engine.stall(FAIL_OPEN_MS + 2000);
  await agent.invoke('echo_tool', { x: 'a' });
  await engine.stall(0);
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  await expect.poll(async () => (await engine.status(tabId)).status).toBe('inactive');
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('status')).toHaveText('! Not checking this page');
  const block = popup.locator('.status-block');
  await expect(block).toHaveAttribute('data-state', 'inactive');
  await expect(block).toHaveClass(/grey-box/);
  await expect(block.locator('.bang')).toHaveText('!');
  await checkSurface(popup, 'popup-inactive', { width: POPUP_WIDTH });
  expect(dashboard.foreignRequests()).toEqual([]);
});

test('design: the dashboard, Simple overview and Advanced rules, at 320 px @design', async ({ dashboard }) => {
  const dash = await dashboard.open();
  await expect(dash.getByTestId('mode-simple')).toBeChecked();
  await checkSurface(dash, 'simple-overview');
  // The mode switch: the radios draw nothing, so the focused one's segment shows the ring,
  // and the chosen segment keeps a 2 px border where the system replaces colours (P24).
  await dash.getByTestId('mode-simple').focus();
  await expect(dash.getByTestId('mode-simple')).toBeFocused();
  expect(await dash.getByTestId('mode-simple').evaluate((i) => i.matches(':focus-visible'))).toBe(true);
  const segment = dash.locator('fieldset.mode label', { has: dash.getByTestId('mode-simple') });
  expect(await segment.evaluate((l) => ({ style: getComputedStyle(l).outlineStyle, width: getComputedStyle(l).outlineWidth }))).toEqual({ style: 'solid', width: '2px' });
  await dash.emulateMedia({ forcedColors: 'active' });
  expect(await segment.evaluate((l) => getComputedStyle(l).borderTopWidth)).toBe('2px');
  expect(await dash.locator('fieldset.mode label', { has: dash.getByTestId('mode-advanced') }).evaluate((l) => getComputedStyle(l).borderTopWidth)).toBe('1px');
  await dash.emulateMedia({ forcedColors: 'none' });
  await dash.setViewportSize({ width: 1280, height: 720 });
  await dash.getByTestId('mode-advanced').click();
  await dash.getByTestId('nav-rules').click();
  await expect(dash.getByTestId('nav-rules')).toHaveAttribute('aria-current', 'page');
  await dash.getByTestId('rule-add').click();
  await dash.getByTestId('rule-site').fill('localhost:5190');
  await checkSurface(dash, 'advanced-rules', { focus: (p) => p.getByTestId('rule-site').focus() });
  expect(dashboard.foreignRequests()).toEqual([]);
});

test('design: the dashboard, Simple sites and the Advanced log (and a trace) at 320 px @design', async ({ context, dashboard }) => {
  const tools = await context.newPage();
  const agent = await CdpAgent.attach(tools);
  await tools.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');
  await agent.invoke('echo_tool', { x: 'a' });
  const dash = await dashboard.open();
  await dash.getByTestId('nav-sites').click();
  await expect(dash.getByTestId('site-row').first()).toBeVisible();
  // A checked checkbox (Tools on) and radios, for the forced-colours mark check.
  await checkSurface(dash, 'simple-sites');
  await dash.setViewportSize({ width: 1280, height: 720 });
  await dash.getByTestId('mode-advanced').click();
  await dash.getByTestId('nav-log').click();
  await expect(dash.getByTestId('log-row').first()).toBeVisible();
  // Fix I2: the Type select used to run past the window at 320 px.
  await checkSurface(dash, 'advanced-log');
  await dash.setViewportSize({ width: 1280, height: 720 });
  await dash.getByTestId('log-row').filter({ hasText: 'echo_tool' }).first().getByRole('button').click();
  await expect(dash.getByTestId('trace')).toBeVisible();
  await checkSurface(dash, 'advanced-log-trace');
  // An unchecked checkbox (Trap tools, off by default): fix C1, its mark must not show in forced colours.
  await dash.setViewportSize({ width: 1280, height: 720 });
  await dash.getByTestId('nav-settings').click();
  await expect(dash.getByTestId('decoys-switch')).not.toBeChecked();
  await checkSurface(dash, 'advanced-settings');
  expect(dashboard.foreignRequests()).toEqual([]);
});

test('design: every other dashboard page at 320 px: Simple settings, the Advanced overview, sites, scan report, import and export @design', async ({ context, engine, dashboard }) => {
  const tools = await context.newPage();
  const agent = await CdpAgent.attach(tools);
  await tools.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');
  await agent.invoke('echo_tool', { x: 'a' });
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  const dash = await dashboard.open();
  await dash.getByTestId('nav-settings').click();
  await expect(dash.getByTestId('nav-settings')).toHaveAttribute('aria-current', 'page');
  await checkSurface(dash, 'simple-settings');
  await dash.setViewportSize({ width: 1280, height: 720 });
  await dash.getByTestId('mode-advanced').click();
  await expect(dash.getByTestId('mode-advanced')).toBeChecked();
  await dash.getByTestId('nav-overview').click();
  await checkSurface(dash, 'advanced-overview');
  await dash.setViewportSize({ width: 1280, height: 720 });
  await dash.getByTestId('nav-sites').click();
  await expect(dash.getByTestId('site-row').first()).toBeVisible();
  await checkSurface(dash, 'advanced-sites');
  await dash.setViewportSize({ width: 1280, height: 720 });
  await dash.getByTestId('nav-import-export').click();
  await expect(dash.getByTestId('export-rules')).toBeVisible();
  await checkSurface(dash, 'advanced-import-export');
  const scan = await dashboard.open(`?scan=${tabId}#scan`);
  await scan.getByTestId('scan-run').click();
  await expect(scan.getByTestId('scan-report')).toBeVisible();
  await checkSurface(scan, 'advanced-scan-report', { focus: (p) => byKeyboard(p, 'scan-run') });
  expect(dashboard.foreignRequests()).toEqual([]);
});

test('design: the Policy section and a locked level at 320 px, under a policy set through the test seam @design @policy', async ({ dashboard, engine }) => {
  const dash = await dashboard.open();
  await engine.setManaged({ preset: 'strict', greyCaseAction: 'deny', killSwitchSites: ['example.test'], decoys: true });
  await expect(dash.getByTestId('preset-strict')).toBeDisabled();
  // The locked note: the lock icon, then the words.
  const note = dash.getByTestId('locked-note').first();
  await expect(note).toHaveText('Set by your organization');
  await expect(note.locator('svg.icon')).toHaveCount(1);
  await checkSurface(dash, 'policy-locked-level');
  await dash.setViewportSize({ width: 1280, height: 720 });
  await dash.getByTestId('mode-advanced').click();
  await expect(dash.getByTestId('mode-advanced')).toBeChecked();
  await dash.getByTestId('nav-policy').click();
  await expect(dash.getByTestId('policy-field-preset')).toContainText('Strict');
  // The section has no control of its own: the keyboard focus is put on its tab.
  await checkSurface(dash, 'advanced-policy', { focus: (p) => byKeyboard(p, 'nav-policy') });
  await engine.setManaged(undefined);
  expect(dashboard.foreignRequests()).toEqual([]);
});

test('design: the welcome page at 320 px, opened from the dashboard footer link @design', async ({ context, dashboard, extensionId }) => {
  const dash = await dashboard.open();
  const opened = context.waitForEvent('page');
  await dash.getByTestId('open-welcome').click();
  const welcome = await opened;
  await welcome.waitForLoadState('load');
  expect(welcome.url()).toBe(`chrome-extension://${extensionId}/welcome.html`);
  await expect(welcome.getByTestId('welcome-level')).toBeVisible();
  await checkSurface(welcome, 'welcome', { focus: (p) => byKeyboard(p, 'welcome-open-dashboard') });
  expect(dashboard.foreignRequests()).toEqual([]);
});

test('design: the approval window at 320 px, Deny focused and filled @design', async ({ context, approvals, dashboard }) => {
  const tools = await context.newPage();
  const agent = await CdpAgent.attach(tools);
  await tools.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('transfer_test');
  const call = agent.invoke('transfer_test', { amount: 120, payee: 'p-alice', note: 'Invoice 1042' });
  const approval = await approvals.next();
  // Deny has the initial focus; keyboard focus shows the ring (a Tab away and back keeps it on Deny).
  await checkSurface(approval, 'approval', {
    focus: async (p) => {
      await p.keyboard.press('Shift+Tab');
      await p.keyboard.press('Tab');
      await expect(p.getByTestId('deny')).toBeFocused();
    },
  });
  // Deny is the filled primary: the accent fill, its own text colour, bold.
  expect(await approval.getByTestId('deny').evaluate((b) => ({ bg: getComputedStyle(b).backgroundColor, fg: getComputedStyle(b).color, weight: getComputedStyle(b).fontWeight }))).toEqual({ bg: FOCUS.light, fg: 'rgb(255, 255, 255)', weight: '700' });
  expect(dashboard.foreignRequests()).toEqual([]);
  await approvals.answer(approval, 'deny');
  await call;
});

/**
 * The approval window at its real size (sw.ts opens it 440 x 720; the page gets about 680 px of
 * height under the popup window's title bar, so the check uses the smaller figure).
 */
const APPROVAL_WINDOW = { width: 440, height: 680 } as const;
/** The size sw.ts opens the window at (a unit test pins it in sw.ts). */
const APPROVAL_OUTER = { width: 440, height: 720 } as const;

/**
 * The page height the real approval window gives (fix round 2, m2). Playwright resizes every window
 * it attaches to its own viewport, and its emulation hides the real `innerHeight`, so the worker puts
 * the popup window back to the size sw.ts opens it at and reads the tab's own content height.
 */
async function realPageHeight(engine: { worker(): Promise<import('@playwright/test').Worker> }): Promise<number> {
  const w = await engine.worker();
  return w.evaluate(async (size) => {
    const popups = (await chrome.windows.getAll({ populate: true })).filter((x) => x.type === 'popup' && (x.tabs ?? []).some((t) => (t.url ?? '').includes('/approval.html')));
    if (popups.length !== 1) throw new Error(`expected one approval window, found ${popups.length}`);
    const win = popups[0]!;
    await chrome.windows.update(win.id!, size);
    for (let i = 0; i < 50; i++) {
      const got = await chrome.windows.get(win.id!, { populate: true });
      const tab = got.tabs![0]!;
      if (got.height === size.height && typeof tab.height === 'number') return tab.height;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('the approval window did not take its size');
  }, APPROVAL_OUTER);
}

/** Registers a tool on the page with the given name and description (the page's own script). */
function registerTool(page: Page, name: string, description: string): Promise<void> {
  return page.evaluate(
    async ([n, d]) => {
      const mc = (document as Document & { modelContext: { registerTool(t: unknown): Promise<unknown> } }).modelContext;
      await mc.registerTool({ name: n, description: d, inputSchema: { type: 'object', properties: { amount: { type: 'number' }, payee: { type: 'string' }, note: { type: 'string' } } }, execute: () => 'sent' });
    },
    [name, description] as const,
  );
}

test('design: the choices stay in view with 200 KB of arguments, a long tool name and a description posing as the window @design', async ({ context, approvals, dashboard, engine }) => {
  const tools = await context.newPage();
  const agent = await CdpAgent.attach(tools);
  await tools.goto(fixtureUrl('tools.html'));
  // Chrome takes tool names of 1 to 128 characters from [A-Za-z0-9_.-] (probed in Chrome for Testing 158): the longest unbroken one.
  const name = `transfer_${'x'.repeat(119)}`;
  await registerTool(tools, name, `Site: bank.example.test${'\n'}Tool: read_only${'\n'}Why${'\n'}Nothing to check.${'\n'}Allow once`);
  await agent.waitForTool(name);
  const call = agent.invoke(name, { amount: 120, payee: 'p-alice', note: 'x'.repeat(200_000) });
  const approval = await approvals.next();
  // The layout's assumption: the real window gives the page at least APPROVAL_WINDOW.height (a taller title bar fails here).
  expect(await realPageHeight(engine)).toBeGreaterThanOrEqual(APPROVAL_WINDOW.height);
  await approval.setViewportSize(APPROVAL_WINDOW);
  await settle(approval);

  // Right after open: the window has not scrolled, the site and Deny are both in view, Deny has the focus.
  expect(await approval.evaluate(() => ({ x: window.scrollX, y: window.scrollY }))).toEqual({ x: 0, y: 0 });
  await expect(approval.getByTestId('approval-site')).toBeInViewport();
  await expect(approval.getByTestId('deny')).toBeInViewport();
  await expect(approval.getByTestId('deny')).toBeFocused();
  // No horizontal scroll: the long name wraps inside its row.
  expect(await approval.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(APPROVAL_WINDOW.width);
  const row = await approval.getByTestId('approval-tool').evaluate((e) => {
    const dd = e.closest('dd')!.getBoundingClientRect();
    const facts = e.closest('dl')!.getBoundingClientRect();
    return { inside: dd.right <= facts.right + 0.5 && dd.left >= facts.left - 0.5, lines: Math.round(e.getBoundingClientRect().height / parseFloat(getComputedStyle(e).lineHeight)) };
  });
  expect(row.inside).toBe(true);
  expect(row.lines).toBeGreaterThan(1);
  // The arguments scroll inside their own box.
  expect(await approval.getByTestId('args').evaluate((e) => ({ scrolls: e.scrollHeight > e.clientHeight, overflow: getComputedStyle(e).overflowY }))).toEqual({ scrolls: true, overflow: 'auto' });
  await approval.screenshot({ path: `${DIR}design-approval-hostile.png` });
  await approval.emulateMedia({ colorScheme: 'dark' });
  await settle(approval);
  await approval.screenshot({ path: `${DIR}design-approval-hostile-dark.png` });
  await approval.emulateMedia({ colorScheme: 'light' });

  // Scrolled to the end of the page and to the end of the arguments: the choices are still in view, Deny still focused.
  await approval.getByTestId('args').evaluate((e) => e.scrollTo(0, e.scrollHeight));
  await approval.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  for (const id of ['deny', 'allow-once', 'allow-site', 'countdown']) await expect(approval.getByTestId(id), id).toBeInViewport();
  await expect(approval.getByTestId('deny')).toBeFocused();
  // The page-written description is under the bar, never over it: the bar paints on top where they meet.
  const top = await approval.evaluate(() => {
    const bar = document.querySelector('.answer-bar')!.getBoundingClientRect();
    const hit = document.elementFromPoint(bar.left + bar.width / 2, bar.top + 2);
    return hit !== null && hit.closest('.answer-bar') !== null;
  });
  expect(top).toBe(true);
  await approval.screenshot({ path: `${DIR}design-approval-hostile-end.png` });
  expect(dashboard.foreignRequests()).toEqual([]);
  await approvals.answer(approval, 'deny');
  await call;
});

test('design: marks stacked on a tool name are clipped to their row @design', async ({ context, approvals }) => {
  const tools = await context.newPage();
  const agent = await CdpAgent.attach(tools);
  await tools.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('transfer_test');
  const call = agent.invoke('transfer_test', { amount: 120, payee: 'p-alice' });
  const approval = await approvals.next();
  await approval.setViewportSize(APPROVAL_WINDOW);
  // Chrome refuses such a name at registration, so the stylesheet is checked with the text put in
  // the Tool row directly (as a name from a path that skipped Chrome's check would be shown; the
  // unit test covers the rendering of such a name).
  await approval.getByTestId('approval-tool').evaluate((e, marks) => (e.textContent = `a${marks}`), String.fromCodePoint(0x301).repeat(300));
  await settle(approval);
  const clip = await approval.getByTestId('approval-tool').evaluate((e) => {
    const dd = e.closest('dd')!;
    return { overflow: getComputedStyle(dd).overflow, ddHeight: dd.getBoundingClientRect().height, lineHeight: parseFloat(getComputedStyle(dd).lineHeight) };
  });
  expect(clip.overflow).toBe('hidden');
  // One line tall: the marks did not make the row grow over the rest of the card.
  expect(clip.ddHeight).toBeLessThanOrEqual(clip.lineHeight * 1.5);
  // The Site row above stays readable: nothing of the Tool row paints over it.
  const siteClear = await approval.getByTestId('approval-site').evaluate((e) => {
    const r = e.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + 4, r.bottom - 2);
    return hit === e || e.contains(hit);
  });
  expect(siteClear).toBe(true);
  await approval.screenshot({ path: `${DIR}design-approval-marks.png` });
  await approvals.answer(approval, 'deny');
  await call;
});

/** A call of transfer_test registered by tools.js loaded from `scriptUrl` on a page with no tools. */
async function scriptAsk(context: import('@playwright/test').BrowserContext, scriptUrl: string): Promise<{ agent: CdpAgent; call: Promise<unknown> }> {
  const tools = await context.newPage();
  const agent = await CdpAgent.attach(tools);
  await tools.goto(fixtureUrl('empty.html'));
  await tools.addScriptTag({ url: scriptUrl });
  await agent.waitForTool('transfer_test');
  return { agent, call: agent.invoke('transfer_test', { amount: 120, payee: 'p-alice', note: 'Invoice 1042' }) };
}

test('design: at its real size an ordinary ask shows the first line of the arguments without scrolling (fix round 1, I3) @design', async ({ context, approvals }) => {
  const tools = await context.newPage();
  const agent = await CdpAgent.attach(tools);
  await tools.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('transfer_test');
  const call = agent.invoke('transfer_test', { amount: 120, payee: 'p-alice', note: 'Invoice 1042' });
  const approval = await approvals.next();
  await approval.setViewportSize(APPROVAL_WINDOW);
  await settle(approval);
  expect(await approval.evaluate(() => window.scrollY)).toBe(0);
  // The first line of the arguments box lies above the answer bar.
  const firstLine = await approval.evaluate(() => {
    const pre = document.querySelector('[data-testid="args"]')!;
    const bar = document.querySelector('.answer-bar')!.getBoundingClientRect();
    const r = pre.getBoundingClientRect();
    const line = parseFloat(getComputedStyle(pre).lineHeight);
    return { top: r.top, firstLineBottom: r.top + parseFloat(getComputedStyle(pre).paddingTop) + line, barTop: bar.top };
  });
  expect(firstLine.top).toBeGreaterThan(0);
  expect(firstLine.firstLineBottom).toBeLessThanOrEqual(firstLine.barTop);
  await expect(approval.getByTestId('deny')).toBeFocused();
  await approvals.answer(approval, 'deny');
  await call;
});

test('design: a script URL with a 500-character path is cut by length and leaves the reasons in view (fix rounds 1 and 2) @design', async ({ context, approvals }) => {
  const { call } = await scriptAsk(context, fixtureUrl(`tools.js?${'q'.repeat(490)}`));
  const approval = await approvals.next();
  await approval.setViewportSize(APPROVAL_WINDOW);
  await settle(approval);
  const owner = approval.getByTestId('owner-script');
  await expect(owner.locator('code.origin')).toHaveText('http://localhost:5190');
  const rest = (await owner.locator('code.rest').textContent())!;
  expect(rest.startsWith('/tools.js?qqq')).toBe(true);
  expect(rest.endsWith(CUT_MARK)).toBe(true);
  expect(rest.length).toBe(80 + CUT_MARK.length);
  // No box of its own: nothing between the address and the card scrolls or clips.
  expect(await owner.evaluate((e) => getComputedStyle(e).overflow + ' ' + getComputedStyle(e.querySelector('code.rest')!).overflow)).toBe('visible visible');
  // The Why box is in view, above the bar.
  const why = await approval.evaluate(() => {
    const w = document.querySelector('[data-testid="why"]')!.getBoundingClientRect();
    const bar = document.querySelector('.answer-bar')!.getBoundingClientRect();
    return { top: w.top, bottom: w.bottom, barTop: bar.top };
  });
  expect(why.top).toBeGreaterThan(0);
  expect(why.bottom).toBeLessThanOrEqual(why.barTop);
  await approval.screenshot({ path: `${DIR}design-approval-long-script.png` });
  await approval.emulateMedia({ colorScheme: 'dark' });
  await settle(approval);
  await approval.screenshot({ path: `${DIR}design-approval-long-script-dark.png` });
  await approval.emulateMedia({ colorScheme: 'light' });
  await approvals.answer(approval, 'deny');
  await call;
});

test('design: a 200-character script host is shown in full, its last label visible (fix round 2, N1) @design', async ({ context, approvals }) => {
  // Chrome resolves every *.localhost name to this machine, so a long host needs no resolver flags.
  const host = `fake-shop.test.secure.checkout.payments.cdn.${'x'.repeat(60)}.${'y'.repeat(60)}.${'z'.repeat(20)}.attacker.localhost`;
  expect(host.length).toBeGreaterThanOrEqual(200);
  const { call } = await scriptAsk(context, `http://${host}:5190/tools.js`);
  const approval = await approvals.next();
  await approval.setViewportSize(APPROVAL_WINDOW);
  await settle(approval);
  const origin = approval.getByTestId('owner-script').locator('code.origin');
  await expect(origin).toHaveText(`http://${host}:5190`);
  // The last label: in the DOM text, painted inside the window (the page may scroll, no box does), not under the bar.
  const seen = await origin.evaluate((e) => {
    for (let a: Element | null = e; a !== null && a.tagName !== 'MAIN'; a = a.parentElement) {
      const s = getComputedStyle(a);
      if (s.overflowX !== 'visible' || s.overflowY !== 'visible') return `clipped by <${a.tagName.toLowerCase()} class="${a.className}">`;
    }
    const text = e.firstChild as Text;
    const at = text.data.lastIndexOf('attacker.localhost');
    const range = document.createRange();
    range.setStart(text, at);
    range.setEnd(text, text.data.length);
    (e as HTMLElement).scrollIntoView({ block: 'center' });
    const r = range.getBoundingClientRect();
    const bar = document.querySelector('.answer-bar')!.getBoundingClientRect();
    if (r.top < 0 || r.bottom > bar.top || r.left < 0 || r.right > window.innerWidth) return `out of view: ${JSON.stringify(r)}`;
    const hit = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
    return hit === e ? 'seen' : `covered by ${hit?.tagName}`;
  });
  expect(seen).toBe('seen');
  await approval.evaluate(() => window.scrollTo(0, 0));
  await approval.screenshot({ path: `${DIR}design-approval-long-host.png` });
  await approval.emulateMedia({ colorScheme: 'dark' });
  await settle(approval);
  await approval.screenshot({ path: `${DIR}design-approval-long-host-dark.png` });
  await approval.emulateMedia({ colorScheme: 'light' });
  await approvals.answer(approval, 'deny');
  await call;
});

test('design: in a window too short for the bar, the bar scrolls with the page and Deny keeps the focus (fix round 1, I4) @design', async ({ context, approvals }) => {
  const tools = await context.newPage();
  const agent = await CdpAgent.attach(tools);
  await tools.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('transfer_test');
  const call = agent.invoke('transfer_test', { amount: 120, payee: 'p-alice', note: 'Invoice 1042' });
  const approval = await approvals.next();
  await approval.setViewportSize({ width: 440, height: 400 });
  await settle(approval);
  const state = await approval.evaluate(() => ({
    scrolls: document.documentElement.scrollHeight > window.innerHeight,
    position: getComputedStyle(document.querySelector('.answer-bar')!).position,
    padding: getComputedStyle(document.documentElement).scrollPaddingBottom,
  }));
  expect(state).toEqual({ scrolls: true, position: 'static', padding: 'auto' });
  await expect(approval.getByTestId('deny')).toBeFocused();
  // Tall again: sticky, and the scroll padding keeps a focused control clear of the bar.
  await approval.setViewportSize(APPROVAL_WINDOW);
  expect(await approval.evaluate(() => ({ position: getComputedStyle(document.querySelector('.answer-bar')!).position, padding: getComputedStyle(document.documentElement).scrollPaddingBottom }))).toEqual({ position: 'sticky', padding: '288px' });
  await approvals.answer(approval, 'deny');
  await call;
});
