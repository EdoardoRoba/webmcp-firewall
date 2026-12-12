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
 * except `pre`, which scrolls on purpose). Tasks 4 to 7 add their surfaces through `checkSurface`.
 */
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { FAIL_OPEN_MS } from '../src/shared/constants';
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
