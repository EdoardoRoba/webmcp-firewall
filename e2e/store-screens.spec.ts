/**
 * The Chrome Web Store screenshots (Task 9): five 1280 x 800 PNGs in docs/store/images/, committed.
 * Not part of the normal runs: skipped unless FIREWALL_STORE_SCREENS=1 (tag @store), so
 * `npm run e2e:native` only reports them as skipped.
 *
 *   npm run store:screens                          (builds dist/, then runs this spec; writes to the
 *                                                  git-ignored e2e/.artifacts/store/ for a look)
 *   FIREWALL_STORE_UPDATE=1 npm run store:screens  (overwrites docs/store/images/ and images.json)
 *
 * Build: the PRODUCTION build (dist/), the one the store gets. No shot needs a test seam: every
 * state comes from the fixture page, the CDP "assistant" (e2e/support/agent.ts) and the real UI.
 * The welcome tab the production build opens on install is closed first.
 *
 * Hosts: the shop is http://fake-shop.test:5190 and its widget script http://fake-widgets.test:5191,
 * both made-up names mapped to the local fixture server by this spec's browser flags
 * (--host-resolver-rules) and treated as secure (--unsafely-treat-insecure-origin-as-secure:
 * WebMCP needs a secure context). The probe test checks both before anything is shot, and the
 * approval window's site must read `fake-shop.test:5190`, so a failed mapping fails the run.
 *
 * Data: fake only (p-alice, amount 120, note Invoice 1042). Times are REAL: the log, the overview's
 * recent blocks and the scan show the clock of the machine at the moment of the run, and
 * images.json records the day (`takenOn`, date only). So the shots of two runs differ wherever a
 * time is shown, and nowhere else that the spec controls (system fonts can differ between machines).
 *
 * Native controls: Chrome on macOS draws its own controls (file chooser, date fields) in the
 * system's language whatever the locale, so no shot includes one: the Log shot is cut below its
 * filter row (which has date fields), and Import and export is not shown.
 *
 * Composition: each page is captured at device scale factor 2 (CDP Emulation.setDeviceMetricsOverride)
 * and placed on a 1280 x 800 frame: the theme's --surface background, the caption at the top
 * (28 px, weight 600, system font stack), the image centred across and starting at the same height
 * in every shot, in at most 1200 x 660 CSS px, never enlarged. The approval window and the popup are small, so they are shown at 1:1 over the Fake
 * Shop page they belong to (the real page behind, the real window on top, a plain border; no
 * imitation of Chrome's own window frame or toolbar).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Locator, Page } from '@playwright/test';
import { encodePngRgb, decodePng } from '../scripts/png';
import { writeImagesJson } from '../scripts/store-images';
import { BLOCK_PREFIX } from '../src/shared/constants';
import { CdpAgent } from './support/agent';
import { expect, test, until } from './support/fixtures';
import { SCREENSHOT_SIZE, STORE_HOSTS, STORE_SHOTS, storeScreensTarget } from './support/store-shots';

export { STORE_HOSTS, STORE_SHOTS };

test.skip(process.env.FIREWALL_STORE_SCREENS !== '1', 'store images: set FIREWALL_STORE_SCREENS=1 (npm run store:screens)');

const DIST_DIR = fileURLToPath(new URL('../dist/', import.meta.url));
const TARGET = storeScreensTarget(process.env);
const OUT_DIR = fileURLToPath(new URL(`../${TARGET.dir}/`, import.meta.url));
const SHOP_PORT = 5190;
const WIDGETS_PORT = 5191;
const SHOP_ORIGIN = `http://${STORE_HOSTS.shop}:${SHOP_PORT}`;
const SHOP_URL = `${SHOP_ORIGIN}/store-shop.html`;

test.use({
  extDir: DIST_DIR,
  extraArgs: [
    `--host-resolver-rules=MAP ${STORE_HOSTS.shop} 127.0.0.1, MAP ${STORE_HOSTS.widgets} 127.0.0.1`,
    `--unsafely-treat-insecure-origin-as-secure=${SHOP_ORIGIN},http://${STORE_HOSTS.widgets}:${WIDGETS_PORT}`,
  ],
});

const shotOf = (n: number): (typeof STORE_SHOTS)[number] => STORE_SHOTS[n - 1]!;

/** The frame: at most this much CSS space for the image under the caption. */
const IMAGE_BOX = { width: 1200, height: 660 } as const;
/** The approval window's page area (sw.ts opens the window 440 x 720; about 680 px are the page's). */
const APPROVAL_VIEW = { width: 440, height: 680 } as const;
/** The Fake Shop behind the approval window (720: the window's 680 and a margin) and behind the popup (560: shown at 1:1). */
const SHOP_VIEW = { width: 1200, height: 720 } as const;
const SHOP_VIEW_POPUP = { width: 1200, height: 560 } as const;
const SCALE = 2;

/** The theme colours of the extension's own pages (src/ui/shared/ui.css, light `:root` and dark `:root`). */
function themeColours(dark: boolean): { surface: string; fg: string; line: string } {
  const css = readFileSync(fileURLToPath(new URL('../src/ui/shared/ui.css', import.meta.url)), 'utf8');
  const darkAt = css.indexOf('@media (prefers-color-scheme: dark)');
  const block = dark ? css.slice(darkAt) : css.slice(0, darkAt);
  const token = (name: string): string => {
    const m = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(block);
    if (!m) throw new Error(`ui.css: no --${name}`);
    return m[1]!;
  };
  return { surface: token('surface'), fg: token('fg'), line: token('line') };
}

/**
 * Waits for running animations (the buttons' colour transitions) to finish, then for two frames, so
 * a resize has reached the compositor (a capture taken earlier repeats the old size's tiles).
 */
const settle = (page: Page): Promise<unknown> =>
  page.evaluate(async () => {
    await Promise.all(document.getAnimations().map((a) => a.finished.catch(() => undefined)));
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });

/**
 * `page` at `size` CSS px and device scale factor 2, captured as a PNG (2x pixels). `clip`: a part
 * of the page, in page CSS px (the page is laid out at `size` first, so a clip may reach below the
 * window when `size.height` is the page's own height).
 */
async function capture(page: Page, size: { width: number; height: number }, clip?: { x: number; y: number; width: number; height: number }): Promise<Buffer> {
  // Playwright's viewport first, at the same size: a CDP override that disagrees with it captures
  // the top of the page again and again (tiles).
  await page.setViewportSize(size);
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: SCALE, mobile: false });
    await settle(page);
    const { data } = await session.send('Page.captureScreenshot', { format: 'png', ...(clip ? { clip: { ...clip, scale: 1 } } : {}) });
    return Buffer.from(data, 'base64');
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/** The page's own box of `locator` (CSS px from the top of the document). */
async function box(locator: Locator): Promise<{ top: number; bottom: number; left: number; right: number }> {
  return locator.evaluate((e) => {
    const r = e.getBoundingClientRect();
    return { top: r.top + window.scrollY, bottom: r.bottom + window.scrollY, left: r.left + window.scrollX, right: r.right + window.scrollX };
  });
}

/** Lays `page` out at the shots' width (as `band` captures it), so boxes measured next match the capture. */
const atShotWidth = (page: Page): Promise<void> => page.setViewportSize({ width: IMAGE_BOX.width, height: 720 });

/**
 * A band of the page from `top` to `bottom` (CSS px), the page's full width at IMAGE_BOX.width,
 * captured at 2x: the page is laid out as tall as itself so the band need not be in the window.
 */
async function band(page: Page, top: number, bottom: number, across?: { left: number; right: number }): Promise<Buffer> {
  await atShotWidth(page);
  const full = await page.evaluate(() => document.documentElement.scrollHeight);
  const y = Math.max(0, Math.floor(top));
  const x = across ? Math.max(0, Math.floor(across.left)) : 0;
  const width = across ? Math.min(IMAGE_BOX.width, Math.ceil(across.right)) - x : IMAGE_BOX.width;
  return capture(page, { width: IMAGE_BOX.width, height: Math.max(full, Math.ceil(bottom)) }, { x, y, width, height: Math.ceil(bottom) - y });
}

const dataUrl = (png: Buffer): string => `data:image/png;base64,${png.toString('base64')}`;

/** Renders `html` in `page` at `size` and `scale`, waits for its images, and returns the capture. */
async function render(page: Page, html: string, size: { width: number; height: number }, scale: number): Promise<Buffer> {
  await page.setViewportSize(size);
  await page.setContent(html);
  await page.evaluate(() => Promise.all([...document.images].map((i) => i.decode())));
  const session = await page.context().newCDPSession(page);
  try {
    await session.send('Emulation.setDeviceMetricsOverride', { width: size.width, height: size.height, deviceScaleFactor: scale, mobile: false });
    await settle(page);
    const { data } = await session.send('Page.captureScreenshot', { format: 'png' });
    return Buffer.from(data, 'base64');
  } finally {
    await session.detach().catch(() => undefined);
  }
}

/**
 * The extension window (`windowPng`, captured at 2x) over the Fake Shop page (`shopPng`, 2x), at 1:1:
 * the real page behind, the real window on top at its right, with a plain border. Returns a 2x PNG
 * of `view` (the size `shopPng` was captured at).
 */
async function overShop(page: Page, shopPng: Buffer, windowPng: Buffer, win: { width: number; height: number; top: number }, view: { width: number; height: number } = SHOP_VIEW): Promise<Buffer> {
  const { line } = themeColours(false);
  const html = `<!doctype html><html><head><style>
    html, body { margin: 0; width: ${view.width}px; height: ${view.height}px; overflow: hidden; }
    img { display: block; position: absolute; }
    .shop { left: 0; top: 0; width: ${view.width}px; height: ${view.height}px; }
    .win { right: 40px; top: ${win.top}px; width: ${win.width}px; height: ${win.height}px; border: 1px solid ${line}; border-radius: 8px;
           box-shadow: 0 6px 24px rgba(0, 0, 0, 0.28); }
  </style></head><body><img class="shop" src="${dataUrl(shopPng)}"><img class="win" src="${dataUrl(windowPng)}"></body></html>`;
  return render(page, html, view, SCALE);
}

/**
 * Places `png` (captured at device scale factor 2) on a 1280 x 800 frame and writes it to `out` as an
 * RGB PNG without metadata: the theme's --surface background, `caption` at the top (28 px, 600,
 * system font stack), the image centred across and at the top of the image box (the same y in every
 * shot), in at most 1200 x 660 CSS px and never enlarged past its
 * CSS size.
 */
async function frameShot(page: Page, png: Buffer, caption: string, out: string, dark: boolean): Promise<void> {
  const { width, height } = decodePng(png);
  const css = { width: width / SCALE, height: height / SCALE };
  const fit = Math.min(1, IMAGE_BOX.width / css.width, IMAGE_BOX.height / css.height);
  const shown = { width: Math.round(css.width * fit), height: Math.round(css.height * fit) };
  const { surface, fg, line } = themeColours(dark);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><style>
    html, body { margin: 0; width: ${SCREENSHOT_SIZE.width}px; height: ${SCREENSHOT_SIZE.height}px; overflow: hidden; background: ${surface}; }
    h1 { margin: 0; position: absolute; left: 40px; right: 40px; top: 34px; text-align: center; color: ${fg};
         font: 600 28px/36px system-ui, -apple-system, "Segoe UI", Roboto, "Noto Sans", "Helvetica Neue", Arial, sans-serif; }
    .box { position: absolute; left: 40px; top: 100px; width: ${IMAGE_BOX.width}px; height: ${IMAGE_BOX.height}px;
           display: flex; align-items: flex-start; justify-content: center; }
    img { display: block; width: ${shown.width}px; height: ${shown.height}px; border: 1px solid ${line}; border-radius: 6px; box-sizing: content-box; }
  </style></head><body><h1></h1><div class="box"><img src="${dataUrl(png)}" alt=""></div></body></html>`;
  await page.setContent(html);
  // The caption as text, never as markup.
  await page.locator('h1').evaluate((h, text) => (h.textContent = text), caption);
  const framed = decodePng(await render(page, await page.content(), SCREENSHOT_SIZE, 1));
  if (framed.width !== SCREENSHOT_SIZE.width || framed.height !== SCREENSHOT_SIZE.height) throw new Error(`frameShot: ${framed.width} x ${framed.height}`);
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(out, encodePngRgb(framed.rgba, framed.width, framed.height));
}

/** The Fake Shop in a new tab, with the CDP assistant attached and the shop's tools and the widget's look-alike listed. */
async function openShop(context: BrowserContext): Promise<{ page: Page; agent: CdpAgent }> {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(SHOP_URL);
  for (const name of ['search_products', 'get_shipping_status', 'send_payment', 'send_payment_now']) await agent.waitForTool(name);
  return { page, agent };
}

/** Closes the welcome tab the production build opens on install (it would otherwise sit in the context). */
async function closeWelcome(context: BrowserContext, extensionId: string): Promise<void> {
  const url = `chrome-extension://${extensionId}/welcome.html`;
  const welcome = await until(() => context.pages().find((p) => !p.isClosed() && p.url() === url), 'the welcome tab', 10_000);
  await welcome.close();
}

/** The local date, YYYY-MM-DD. */
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

test('probe: the made-up hosts are secure contexts and the fixture tools are listed @store', async ({ context }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(SHOP_URL);
  expect(new URL(page.url()).host).toBe(`${STORE_HOSTS.shop}:${SHOP_PORT}`);
  expect(await page.evaluate(() => isSecureContext)).toBe(true);
  for (const name of ['search_products', 'get_shipping_status', 'send_payment', 'send_payment_now']) await agent.waitForTool(name);
});

test('store screenshots from the Fake Shop, production build @store', async ({ context, extensionId, approvals, engine, dashboard }) => {
  test.setTimeout(180_000);
  await closeWelcome(context, extensionId);
  const frame = await context.newPage();
  const { page: shop, agent } = await openShop(context);
  const shopPng = await capture(shop, SHOP_VIEW);
  const shopPopupPng = await capture(shop, SHOP_VIEW_POPUP);
  const tabId = await engine.tabId(SHOP_ORIGIN);

  // An ordinary read-only call first: allowed, no window.
  expect((await agent.invoke('search_products', { query: 'mug' })).output).toBe('results for mug: Sample mug');

  // 1. An assistant asks to send a payment: the approval window.
  const asked = agent.invoke('send_payment', { payee: 'p-alice', amount: 120, note: 'Invoice 1042' });
  const approval = await approvals.next();
  await expect(approval.getByTestId('approval-site')).toHaveText(`${STORE_HOSTS.shop}:${SHOP_PORT}`);
  await expect(approval.getByTestId('approval-tool')).toContainText('send_payment');
  // The countdown runs on the real clock (no seam in the production build): the shot is taken in
  // its first two seconds, so it reads 2:00 or, on a slow run, 1:59.
  await expect(approval.getByTestId('countdown')).toHaveText(/^(2:00|1:59)$/);
  const approvalPng = await capture(approval, APPROVAL_VIEW);
  await frameShot(frame, await overShop(frame, shopPng, approvalPng, { ...APPROVAL_VIEW, top: 20 }), shotOf(1).caption, `${OUT_DIR}${shotOf(1).file}`, shotOf(1).dark ?? false);
  await approvals.answer(approval, 'deny');
  await asked;

  // 2. The widget's look-alike is called: blocked at once, no window. The Overview lists the block.
  const blocked = await agent.invoke('send_payment_now', { payee: 'p-alice', amount: 120, note: 'Invoice 1042' });
  expect(String(blocked.output)).toContain(BLOCK_PREFIX);
  expect(await shop.evaluate(() => (window as unknown as { widgetRan: unknown[] }).widgetRan)).toEqual([]);
  const dash = await dashboard.open();
  await expect(dash.getByTestId('mode-simple')).toBeChecked();
  await expect(dash.getByTestId('recent-tool').first()).toHaveText('send_payment_now');
  // To the end of the content (the footer), no blank band under it.
  await atShotWidth(dash);
  const footer = await box(dash.getByTestId('footer'));
  await frameShot(frame, await band(dash, 0, Math.min(footer.bottom + 24, IMAGE_BOX.height)), shotOf(2).caption, `${OUT_DIR}${shotOf(2).file}`, shotOf(2).dark ?? false);

  // 3. The popup for the shop's tab, at its own width, over the shop.
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('status')).toHaveText('Active');
  // An allowed search, the asked payment (denied: a person's No counts as blocked) and the blocked look-alike.
  await expect(popup.getByTestId('count-allowed')).toHaveText('1');
  await expect(popup.getByTestId('count-asked')).toHaveText('1');
  await expect(popup.getByTestId('count-blocked')).toHaveText('2');
  // Its own height: laid out in a short window, the document is as tall as its content.
  await popup.setViewportSize({ width: 360, height: 100 });
  const popupHeight = await popup.evaluate(() => document.documentElement.scrollHeight);
  const popupPng = await capture(popup, { width: 360, height: popupHeight });
  await frameShot(frame, await overShop(frame, shopPopupPng, popupPng, { width: 360, height: popupHeight, top: 12 }, SHOP_VIEW_POPUP), shotOf(3).caption, `${OUT_DIR}${shotOf(3).file}`, shotOf(3).dark ?? false);
  // The popup stays open until the Log shot is taken. Extension pages share one renderer process,
  // and the locale Playwright sets (en-US) is that process's: closing the popup page dropped it, so
  // the dashboard then showed the system's time format (24-hour) in shot 4 only (final wave D1).

  // 4. Advanced Log with the blocked call's trace open, cut below the filter row (native date fields).
  await dash.getByTestId('mode-advanced').click();
  await expect(dash.getByTestId('mode-advanced')).toBeChecked();
  await dash.getByTestId('nav-log').click();
  const row = dash.getByTestId('log-row').filter({ hasText: 'send_payment_now' }).first();
  await row.getByRole('button').click();
  await expect(dash.getByTestId('trace-decided-by')).toBeVisible();
  // Every shot shows times in US English (12-hour, AM/PM), as the Overview shot does.
  await expect(dash.getByTestId('trace-entry').first()).toHaveText(/\d{1,2}:\d{2}:\d{2} [AP]M · /);
  // The trace panel only: the filter row above it has date fields, which Chrome on macOS draws in the system's language.
  await atShotWidth(dash);
  const trace = await box(dash.getByTestId('trace'));
  const filterBottom = await box(dash.getByTestId('log-apply'));
  const traceTop = Math.max(trace.top - 12, filterBottom.bottom + 2);
  expect(traceTop).toBeLessThanOrEqual(trace.top);
  await frameShot(frame, await band(dash, traceTop, trace.bottom + 12), shotOf(4).caption, `${OUT_DIR}${shotOf(4).file}`, shotOf(4).dark ?? false);
  await popup.close();

  // 5. The scan report for the shop's tab, dark theme.
  const scan = await dashboard.open(`?scan=${tabId}#scan`);
  await scan.emulateMedia({ colorScheme: 'dark' });
  await scan.getByTestId('scan-run').click();
  await expect(scan.getByTestId('scan-report')).toBeVisible();
  await expect(scan.getByTestId('scan-tool')).toHaveCount(4);
  await expect(scan.getByTestId('scan-report')).toContainText(/\d{1,2}:\d{2}:\d{2} [AP]M/);
  // The report card from its heading to the bottom edge of the look-alike's row, cut to the card's
  // width: the site's own send_payment and the other website's send_payment_now (the two read-only
  // tools below are cut at a row edge).
  await atShotWidth(scan);
  const report = await box(scan.getByTestId('scan-report'));
  const lookalike = await box(scan.getByTestId('scan-tool').filter({ hasText: 'send_payment_now' }));
  await frameShot(frame, await band(scan, report.top - 12, lookalike.bottom, { left: report.left - 12, right: report.right + 12 }), shotOf(5).caption, `${OUT_DIR}${shotOf(5).file}`, shotOf(5).dark ?? false);

  const session = await context.newCDPSession(frame);
  const { product } = (await session.send('Browser.getVersion')) as { product: string };
  await session.detach();
  // images.json describes the committed shots: written only when they are (FIREWALL_STORE_UPDATE=1).
  if (TARGET.committed) {
    writeImagesJson({
      takenOn: today(),
      shots: STORE_SHOTS.map((s) => ({ file: s.file, caption: s.caption })),
      screenshots: { platform: process.platform, chromeVersion: product.replace(/^[^/]*\//, ''), build: 'production' },
    });
  }
});
