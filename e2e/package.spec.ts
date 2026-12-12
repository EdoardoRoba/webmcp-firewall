/**
 * The store package itself, loaded as a person would get it (Task 8b) @package.
 *
 * `npm run package` makes a fresh production build and `release/webmcp-firewall-<version>.zip`;
 * this spec unzips THAT file into a temporary folder and loads the folder in Chrome for Testing
 * with a fresh profile. Nothing here uses the test build or its hooks: the production bundle has
 * no `__fwTest`, so everything is driven through the page, the CDP agent and the real UI.
 *
 * What it shows: the package loads with no manifest warning, no manifest error and no worker
 * error; the production `onInstalled` listener opens exactly one welcome tab (a `--load-extension`
 * install has `installType: 'development'`, reason `install`); a call that asks opens one approval
 * window and Deny blocks it, and a harmless call goes through; every icon the manifest names
 * loads; and no request goes anywhere but the extension and the local fixture site.
 *
 * Not tagged @smoke: CI's e2e job runs only @smoke. It is in the local non-slow set
 * (`npm run e2e:native -- --grep-invert @slow`).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, expect, type BrowserContext, type Page, type Worker } from '@playwright/test';
import { DENIED_REASON } from '../src/engine/engine';
import { BLOCK_PREFIX } from '../src/shared/constants';
import { packageVersion } from '../scripts/extension-files';
import { checkPackage } from '../scripts/package-check';
import { packageFileName, RELEASE_DIR } from '../scripts/package';
import { readZip } from '../scripts/zip';
import { CdpAgent, COMPLETED, outputText } from './support/agent';
import { launchWithExtension, PROFILES_DIR } from './support/browser';
import { FIXTURE_ORIGIN, fixtureUrl, until } from './support/fixtures';

test.describe.configure({ mode: 'serial' });

let extDir = '';
let zipPath = '';

test.beforeAll(() => {
  // A fresh production build and the package, as the release workflow makes them (no network).
  execFileSync('npm', ['run', 'package'], { stdio: ['ignore', 'pipe', 'inherit'] });
  zipPath = join(RELEASE_DIR, packageFileName(packageVersion()));
  mkdirSync(PROFILES_DIR, { recursive: true });
  extDir = mkdtempSync(join(PROFILES_DIR, 'package-'));
  // The system unzip, an independent reader, where there is one; else the repository's own.
  try {
    execFileSync('unzip', ['-q', zipPath, '-d', extDir]);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    for (const entry of readZip(readFileSync(zipPath))) {
      mkdirSync(dirname(join(extDir, entry.path)), { recursive: true });
      writeFileSync(join(extDir, entry.path), entry.data);
    }
  }
});

test.afterAll(() => {
  if (extDir !== '') rmSync(extDir, { recursive: true, force: true });
});

/** What `chrome.developerPrivate` (the chrome://extensions page's own API) says about the extension. */
interface ExtensionInfo {
  installWarnings?: string[];
  manifestErrors?: { message: string }[];
  runtimeErrors?: { message: string }[];
  runtimeWarnings?: string[];
  errorCollection?: { isActive: boolean; isEnabled: boolean };
  state?: string;
}

type DevPrivate = {
  getExtensionInfo(id: string, cb: (info: ExtensionInfo) => void): void;
  updateProfileConfiguration(update: { inDeveloperMode: boolean }, cb: () => void): void;
  reload(id: string, opts: { failQuietly: boolean; populateErrorForUnpacked: boolean }, cb: (error?: { error: string }) => void): void;
};

/**
 * On chrome://extensions: optionally turns on developer mode (Chrome collects manifest warnings and
 * worker errors only then) and reloads the extension (so its manifest is read again with the
 * collection on; a load error comes back), then gives Chrome's view of the extension.
 */
async function extensionInfo(context: BrowserContext, id: string, opts: { devModeReload?: boolean } = {}): Promise<{ info: ExtensionInfo; reloadError: string | null }> {
  const page = await context.newPage();
  try {
    await page.goto('chrome://extensions/');
    return await page.evaluate(
      async ([extId, reload]) => {
        const dp = (chrome as unknown as { developerPrivate: DevPrivate }).developerPrivate;
        let reloadError: string | null = null;
        if (reload) {
          await new Promise<void>((r) => dp.updateProfileConfiguration({ inDeveloperMode: true }, r));
          reloadError = await new Promise<string | null>((r) => dp.reload(extId, { failQuietly: false, populateErrorForUnpacked: true }, (e) => r(e ? e.error : null)));
        }
        const info = await new Promise<ExtensionInfo>((r) => dp.getExtensionInfo(extId, r));
        return { info, reloadError };
      },
      [id, opts.devModeReload === true] as const,
    );
  } finally {
    await page.close();
  }
}

/** Clicks `testId` in an approval window until the window closes (it ignores clicks for 500 ms after it shows). */
async function answer(p: Page, testId: string): Promise<void> {
  const closed = p.waitForEvent('close', { timeout: 10_000 });
  let done = false;
  void closed.then(
    () => (done = true),
    () => (done = true),
  );
  while (!done) {
    await p.getByTestId(testId).click({ timeout: 1000 }).catch(() => undefined);
    await Promise.race([closed, new Promise((r) => setTimeout(r, 150))]).catch(() => undefined);
  }
  await closed;
}

test('the packaged extension loads clean, opens one welcome tab, gates a call and talks only to itself @package', async () => {
  const zip = readFileSync(zipPath);
  // The package as it is on disk: clean, and holding the very files loaded below.
  expect(checkPackage(readZip(zip), packageVersion())).toEqual([]);

  const launched = await launchWithExtension(extDir);
  const { context, extensionId } = launched;
  try {
    const base = `chrome-extension://${extensionId}/`;
    const swUrl = `${base}sw.js`;
    const welcomeUrl = `${base}welcome.html`;
    // Every request from now on: pages (the welcome tab, the approval window), frames and the worker.
    const requests: string[] = [];
    context.on('request', (r) => requests.push(r.url()));
    const consoleErrors: string[] = [];
    const watchWorker = (w: Worker): void => {
      w.on('console', (msg) => {
        if (msg.type() === 'error' || msg.type() === 'warning') consoleErrors.push(`worker: ${msg.text()}`);
      });
    };
    for (const w of context.serviceWorkers()) watchWorker(w);
    context.on('serviceworker', watchWorker);
    // Every page that ever shows the welcome page, and every error of an extension page.
    const welcomed = new Set<Page>();
    const watchPage = (p: Page): void => {
      if (p.url() === welcomeUrl) welcomed.add(p);
      p.on('framenavigated', (f) => {
        if (f === p.mainFrame() && f.url() === welcomeUrl) welcomed.add(p);
      });
      p.on('pageerror', (e) => consoleErrors.push(`${p.url()}: ${e.message}`));
      p.on('console', (msg) => {
        if (msg.type() === 'error' && p.url().startsWith(base)) consoleErrors.push(`${p.url()}: ${msg.text()}`);
      });
    };
    for (const p of context.pages()) watchPage(p);
    context.on('page', watchPage);

    // The production worker: no test hooks, the package's version, the unpacked install type.
    const first = launched.worker;
    expect(first.url()).toBe(swUrl);
    expect(await first.evaluate(() => typeof (globalThis as Record<string, unknown>).__fwTest)).toBe('undefined');
    const m = await first.evaluate(() => chrome.runtime.getManifest());
    expect(m.version).toBe(packageVersion());
    expect(m.version_name).toBeUndefined();
    expect(await first.evaluate(async () => (await chrome.management.getSelf()).installType)).toBe('development');

    // The production onInstalled listener (reason `install`) opens the welcome page.
    const welcome = await until(() => context.pages().find((p) => !p.isClosed() && p.url() === welcomeUrl), 'the welcome tab', 10_000);
    welcomed.add(welcome);
    await welcome.waitForLoadState('load');
    await expect(welcome.getByRole('heading', { level: 1 })).toHaveText('Welcome to WebMCP Firewall');
    // Loaded again with the request watch in place from the start (the tab may have loaded before it).
    await welcome.reload({ waitUntil: 'load' });
    await expect(welcome.getByTestId('welcome-level')).toBeVisible();

    // Chrome collects manifest warnings and worker errors only in developer mode: turn it on and
    // load the package again (reason `update`, which opens nothing), with collection on from the start.
    const reload = await extensionInfo(context, extensionId, { devModeReload: true });
    expect(reload.reloadError).toBeNull();
    const worker = await until(() => context.serviceWorkers().find((w) => w.url() === swUrl && w !== first), 'the reloaded worker', 10_000);
    expect(await worker.evaluate(() => typeof (globalThis as Record<string, unknown>).__fwTest)).toBe('undefined');

    // Every icon the manifest names loads from the package, as a PNG; the worker can set each one.
    const iconPaths = [...new Set([...Object.values(m.icons ?? {}), ...Object.values((m.action?.default_icon ?? {}) as Record<string, string>), 'icons/grey-16.png', 'icons/grey-32.png'])];
    expect(iconPaths.length).toBeGreaterThanOrEqual(6);
    const icons = await worker.evaluate(
      (paths) =>
        Promise.all(
          paths.map(async (p) => {
            const r = await fetch(`/${p}`);
            const b = new Uint8Array(await r.arrayBuffer());
            const png = b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 ? 'png' : 'not png';
            const set = await chrome.action.setIcon({ path: { 16: p } }).then(
              () => 'set',
              (e: unknown) => String(e),
            );
            return `${p} ${r.status} ${png} ${set}`;
          }),
        ),
      iconPaths,
    );
    expect(icons).toEqual(iconPaths.map((p) => `${p} 200 png set`));
    await worker.evaluate(() => chrome.action.setIcon({ path: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' } }));

    // A call on the fixture site: transfer_test asks on Balanced (one approval window; Deny blocks
    // it and the tool never runs); echo_tool, a harmless tool, goes through without a window.
    const page = await context.newPage();
    const agent = await CdpAgent.attach(page);
    await page.goto(fixtureUrl('tools.html'));
    await agent.waitForTool('transfer_test');
    const approvalPrefix = `${base}approval.html`;
    const approvalsOpen = (): Page[] => context.pages().filter((p) => !p.isClosed() && p.url().startsWith(approvalPrefix));
    const call = agent.invoke('transfer_test', { amount: 120, payee: 'p-alice' });
    const approval = await until(() => approvalsOpen()[0], 'an approval window', 10_000);
    await expect(approval.getByRole('heading', { level: 1 })).toHaveText('A tool call needs your approval');
    await expect(approval.getByTestId('approval-tool')).toContainText('transfer_test');
    expect(approvalsOpen()).toHaveLength(1);
    await answer(approval, 'deny');
    const denied = await call;
    expect(denied.status).toBe(COMPLETED);
    expect(outputText(denied.output)).toBe(BLOCK_PREFIX + DENIED_REASON);
    expect(await page.evaluate(() => (window as unknown as { fixture: { ran: string[] } }).fixture.ran)).not.toContain('transfer_test');
    const echoed = await agent.invoke('echo_tool', { x: 'p-alice' });
    expect(outputText(echoed.output)).toBe('echo:{"x":"p-alice"}');
    expect(approvalsOpen()).toEqual([]);

    // Exactly one welcome tab ever: the install opened it, the reload (an update) did not.
    expect(welcomed.size).toBe(1);

    // Chrome's own view: enabled, collecting errors, and no install warning, manifest error or
    // worker error; nor any console error in the worker or an extension page.
    const { info } = await extensionInfo(context, extensionId);
    expect(info.state).toBe('ENABLED');
    expect(info.errorCollection?.isEnabled).toBe(true);
    expect(info.installWarnings ?? []).toEqual([]);
    expect((info.manifestErrors ?? []).map((e) => e.message)).toEqual([]);
    expect((info.runtimeErrors ?? []).map((e) => e.message)).toEqual([]);
    expect(info.runtimeWarnings ?? []).toEqual([]);
    expect(consoleErrors).toEqual([]);

    // Nothing but the extension, the local fixture site and Chrome's own extensions page.
    const own = [base, `${FIXTURE_ORIGIN}/`, 'chrome://extensions/', 'chrome://resources/', 'chrome://theme/', 'data:'];
    expect(requests.filter((u) => !own.some((o) => u.startsWith(o)))).toEqual([]);
    expect(requests.some((u) => u.startsWith(`${FIXTURE_ORIGIN}/tools.html`))).toBe(true);
    // The watch saw the extension pages load (a new window's own document request comes before
    // Playwright attaches to it; its scripts and stylesheet do not), the worker and the site.
    expect(requests.some((u) => u.startsWith(`${base}assets/approval-`))).toBe(true);
    expect(requests).toContain(welcomeUrl);
    expect(requests.some((u) => u.startsWith(`${base}assets/welcome-`))).toBe(true);
    expect(requests).toContain(`${base}icons/icon-128.png`);
  } finally {
    await context.close();
  }
});
