/**
 * The welcome page on first install (Task 7), as far as the test build's seam allows.
 *
 * Every e2e profile is a fresh install of the unpacked test build (reason `install`, install type
 * `development`), so the test build's `onInstalled` listener only records the reason
 * (`__fwTest.__fwInstalls`) and opens nothing: a welcome tab in every profile would disturb every other
 * spec. `__fwTest.onInstalled(reason)` runs the production handler with the production chrome.*
 * calls. An administrator's forced install (`installType: 'admin'`) cannot be made here; the unit
 * table (tests/unit/install.test.ts) covers it.
 */
import { expect, fixtureUrl, test } from './support/fixtures';

type Hooks = {
  __fwTest: { __fwInstalls: string[]; onInstalled(reason: string): Promise<void> };
};

test('the test build hears the install once, opens no tab, and a restarted worker does not hear it again', async ({ context, engine, extensionId }) => {
  const welcomeUrl = `chrome-extension://${extensionId}/welcome.html`;
  const worker = await engine.worker();
  await expect.poll(() => worker.evaluate(() => (globalThis as unknown as Hooks).__fwTest.__fwInstalls)).toEqual(['install']);
  // management.getSelf needs no permission: it answers in this build, with the unpacked install type.
  expect(await worker.evaluate(async () => (await chrome.management.getSelf()).installType)).toBe('development');
  expect(context.pages().map((p) => p.url())).not.toContain(welcomeUrl);

  // A page with the relay, whose port reconnects and so starts the next worker instance.
  const page = await context.newPage();
  await page.goto(fixtureUrl(''));
  await engine.killWorker(page);
  // A new worker instance: onInstalled is not fired again, and nothing in memory carries over.
  expect(await (await engine.worker()).evaluate(() => (globalThis as unknown as Hooks).__fwTest.__fwInstalls)).toEqual([]);
  expect(context.pages().map((p) => p.url())).not.toContain(welcomeUrl);
});

test('the production handler opens welcome.html on install and nothing on an update; the page loads nothing from outside the extension', async ({ context, engine, extensionId, dashboard }) => {
  const base = `chrome-extension://${extensionId}/`;
  const welcomeUrl = `${base}welcome.html`;
  const welcomes = () => context.pages().filter((p) => !p.isClosed() && p.url() === welcomeUrl);
  const worker = await engine.worker();

  await worker.evaluate(() => (globalThis as unknown as Hooks).__fwTest.onInstalled('update'));
  await worker.evaluate(() => (globalThis as unknown as Hooks).__fwTest.onInstalled('chrome_update'));
  expect(welcomes()).toEqual([]);

  const opened = context.waitForEvent('page', {
    predicate: (p) => p.url() === welcomeUrl || p.url() === '' || p.url() === 'about:blank',
  });
  await worker.evaluate(() => (globalThis as unknown as Hooks).__fwTest.onInstalled('install'));
  await opened;
  await expect.poll(() => welcomes().length).toBe(1);
  const welcome = welcomes()[0]!;
  await welcome.waitForLoadState('load');
  await expect(welcome.getByRole('heading', { level: 1 })).toHaveText('Welcome to WebMCP Firewall');
  await expect(welcome.getByTestId('welcome-level')).toHaveText('Balanced (recommended). You can change it at any time in the dashboard.');
  // A fresh profile is never managed: nothing about an organization.
  await expect(welcome.getByTestId('welcome-does-note')).toHaveText('Other levels ask more or less often.');
  expect(await welcome.locator('main').innerText()).not.toMatch(/organi[sz]ation/i);
  await expect(welcome).toHaveTitle('WebMCP Firewall');

  // Nothing outside the extension: loaded again with the request watch in place from the start,
  // the page asks only for its own document, script and stylesheet.
  const before = dashboard.extensionPageRequests().length;
  await welcome.reload({ waitUntil: 'load' });
  await expect(welcome.getByTestId('welcome-level')).toBeVisible();
  const made = dashboard.extensionPageRequests().slice(before);
  expect(made).toContain(welcomeUrl);
  expect(made.some((u) => u.endsWith('.js'))).toBe(true);
  expect(made.some((u) => u.endsWith('.css'))).toBe(true);
  expect(made.filter((u) => !u.startsWith(base))).toEqual([]);
  expect(dashboard.foreignRequests()).toEqual([]);

  // Open the dashboard: the options page opens.
  const dash = context.waitForEvent('page', {
    predicate: (p) => p.url().startsWith(`${base}dashboard.html`),
  });
  await welcome.getByTestId('welcome-open-dashboard').click();
  await expect((await dash).getByRole('heading', { level: 1 })).toBeVisible();
});

// The real guard is tests/unit/manifest.test.ts: the manifest has no web_accessible_resources (or
// externally_connectable), so no page can embed or fetch any extension page. This only shows it in Chrome.
test('a web page cannot load the welcome page (it is not a web-accessible resource)', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto('http://localhost:5190/');
  const loaded = await page.evaluate(async (url) => {
    try {
      const r = await fetch(url);
      return r.ok;
    } catch {
      return false;
    }
  }, `chrome-extension://${extensionId}/welcome.html`);
  expect(loaded).toBe(false);
});
