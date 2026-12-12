import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { test as base, expect, type BrowserContext, type Page, type Worker } from '@playwright/test';
import type { StatusView } from '../../src/engine/engine';
import type { LogEvent } from '../../src/engine/log';
import type { PolicyState } from '../../src/engine/policy';
import { STORAGE_KEYS } from '../../src/shared/constants';
import type { RecordedRequest } from '../fixtures/serve';
import { launchWithExtension } from './browser';

/** e2e always loads the test build (`npm run build:test`). */
export const EXT_DIR = fileURLToPath(new URL('../../dist-test/', import.meta.url));

export const FIXTURE_ORIGIN = 'http://localhost:5190';
/** The same fixture files on another registrable domain (third-party scripts). */
export const THIRD_PARTY_ORIGIN = 'http://127.0.0.1:5191';

/** A fixture page URL on the page origin. */
export function fixtureUrl(path: string): string {
  return `${FIXTURE_ORIGIN}/${path}`;
}

/** Polls `fn` until it returns a value that is not undefined, or throws after `timeoutMs`. */
export async function until<T>(fn: () => Promise<T | undefined> | T | undefined, what: string, timeoutMs = 5000, everyMs = 25): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

type Choice = 'deny' | 'allow-once' | 'allow-site';

export interface Approvals {
  /** The next approval window not returned before (oldest first), once its buttons are shown. */
  next(timeoutMs?: number): Promise<Page>;
  /**
   * Clicks an answer. The window ignores clicks for 500 ms after it shows or gains focus, so this
   * clicks until the window closes (the engine closes it as the answer lands); a click that ends
   * with "target closed" is the click that took.
   */
  answer(p: Page, choice: Choice, timeoutMs?: number): Promise<void>;
  /** Asserts that no approval window opens within `ms`. */
  none(ms: number): Promise<void>;
  /** Approval windows open now. */
  open(): Page[];
}

export interface Engine {
  /** The worker as it is now (a killed worker comes back as a new instance). */
  worker(): Promise<Worker>;
  setSettings(s: unknown): Promise<void>;
  /** The tab whose URL starts with `tabUrlPrefix`. */
  tabId(tabUrlPrefix: string): Promise<number>;
  badge(tabUrlPrefix: string): Promise<string>;
  status(tabId: number): Promise<StatusView>;
  /** The worker's log (newest first), optionally only these types. */
  log(types?: LogEvent['type'][]): Promise<LogEvent[]>;
  /** Delays the engine's handling of every `call` message by `ms` (0 turns it off). */
  stall(ms: number): Promise<void>;
  /**
   * Stops the extension's service worker. Method that works in Chrome for Testing 158 with a
   * persistent context (where `context.browser()` is null, so there is no browser CDP session):
   * a CDP session on `page` (a page target), `Target.getTargets` (it lists the service worker
   * target too), then `Target.closeTarget` on the target of type `service_worker` whose URL is this
   * extension's sw.js. The relay's port disconnects and reconnects at once, which starts a new
   * worker instance (same target id; Playwright's Worker evaluates in the new instance). Proof of a
   * restart: `__fwTest.bootId`, drawn at every worker start, changes. With `wait: false` this
   * returns right after the close (to time the first call against a worker that is starting).
   */
  killWorker(page: Page, opts?: { wait?: boolean }): Promise<void>;
  /** The worker's `__fwTest.bootId`. */
  bootId(): Promise<string>;
  /** Stored pins (chrome.storage.local, every `pins.v2:` site entry), flattened to keys `${site}|${tool}`. */
  pins(): Promise<Record<string, unknown>>;
  /**
   * The policy seam (`__fwTest.setManaged`): the worker's managed read answers `value` (`undefined`:
   * the real area again; `{ fail: true }` wins and the read rejects), then the same handler as a real
   * `chrome.storage.onChanged` for the managed area runs. Resolves the policy state after it. The
   * override is also kept in session storage, so a restarted worker (`killWorker`) reads it again,
   * as it would read a real managed area.
   */
  setManaged(value: unknown, opts?: { fail?: true }): Promise<PolicyState>;
  /** The policy state the worker's next decision uses. */
  policy(): Promise<PolicyState>;
  /** The real `chrome.storage.managed.get(null)` (`__fwTest.realManaged`), never the seam's override. */
  realManaged(): Promise<unknown>;
  /** Appends a row to the worker's log (`__fwTest.appendLog`), for example an old one a prune should remove. */
  appendLog(e: LogEvent): Promise<number>;
}

export interface Server {
  /** A token to put in a fixture page's query (`?run=<token>`); see `requests`. */
  run: string;
  /** Requests the fixture server recorded (POSTs, fetches to /echo) whose URL or referer carries `run`. */
  requests(): Promise<RecordedRequest[]>;
}

export interface DashboardFixture {
  /** Opens popup.html?tab=<id> in a tab, clicks Open dashboard and returns the dashboard page it opened. */
  viaPopup(tabId: number): Promise<Page>;
  /** Opens chrome-extension://<id>/dashboard.html + `path` (for example `#rules` or `?scan=3#scan`). */
  open(path?: string): Promise<Page>;
  /** Clicks the element with `testId`, waits for the download it starts and returns the file's text. */
  download(page: Page, testId: string): Promise<string>;
  /** Every request URL an extension page (dashboard, popup, approval window) of this context made since the test started. */
  extensionPageRequests(): string[];
  /** Those whose URL is not the extension's own (`chrome-extension://<id>/`, or a `blob:` URL it made). */
  foreignRequests(): string[];
}

interface ExtensionFixtures {
  context: BrowserContext;
  extensionId: string;
  worker: Worker;
}

interface Launched extends ExtensionFixtures {
  /** Option (`test.use({ bfcache: true })`): launch with the back/forward cache enabled. */
  bfcache: boolean;
  /** Option (`test.use({ extraArgs: [...] })`): browser arguments added after the usual ones (the store spec's host mapping). */
  extraArgs: string[];
  /** Option (`test.use({ extDir })`): the extension folder to load; the test build (`EXT_DIR`) unless a spec names another. */
  extDir: string;
  launched: ExtensionFixtures;
  approvals: Approvals;
  engine: Engine;
  server: Server;
  dashboard: DashboardFixture;
}

/** The approval windows of a context. Only pages and clicks, no test hook: it also drives a production build (e2e/package.spec.ts). */
export function approvalsFor(context: BrowserContext, extensionId: string): Approvals {
  const prefix = `chrome-extension://${extensionId}/approval.html`;
  const taken = new WeakSet<Page>();
  const open = (): Page[] => context.pages().filter((p) => !p.isClosed() && p.url().startsWith(prefix));
  return {
    async next(timeoutMs = 10_000) {
      const page = await until(() => open().find((p) => !taken.has(p)), 'an approval window', timeoutMs);
      taken.add(page);
      await expect(page.getByTestId('deny')).toBeVisible();
      return page;
    },
    async answer(p, choice, timeoutMs = 10_000) {
      const closed = p.isClosed() ? Promise.resolve() : p.waitForEvent('close', { timeout: timeoutMs }).then(() => undefined);
      let done = false;
      void closed.then(() => (done = true), () => undefined);
      const deadline = Date.now() + timeoutMs;
      let lastError: unknown = null;
      while (!done && Date.now() < deadline) {
        await p
          .getByTestId(choice)
          .click({ timeout: 1000 })
          .then(
            () => (lastError = null),
            (e: unknown) => (lastError = e),
          );
        await Promise.race([closed, new Promise((r) => setTimeout(r, 150))]).catch(() => undefined);
      }
      // The window did not close: say why the last click failed (e.g. no button with that test id).
      if (!done && lastError !== null) throw lastError;
      await closed;
    },
    async none(ms) {
      const before = new Set(open());
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const fresh = open().filter((p) => !before.has(p));
        expect(fresh.map((p) => p.url())).toEqual([]);
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    open,
  };
}

function engineFor(context: BrowserContext, extensionId: string): Engine {
  const swUrl = `chrome-extension://${extensionId}/sw.js`;
  const worker = async (): Promise<Worker> => {
    const live = context.serviceWorkers().filter((w) => w.url() === swUrl);
    return live[live.length - 1] ?? (await context.waitForEvent('serviceworker', { predicate: (w) => w.url() === swUrl }));
  };
  type Hooks = {
    __fwTest: {
      stallMs: number;
      bootId: string;
      log(t?: string[]): Promise<LogEvent[]>;
      status(tabId: number): Promise<StatusView>;
      setManaged(value: unknown, opts?: { fail?: true }): Promise<PolicyState>;
      policy(): Promise<PolicyState>;
      realManaged(): Promise<unknown>;
      appendLog(e: LogEvent): Promise<number>;
    };
  };
  const evaluate = async <R, A>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R> => (await worker()).evaluate(fn as (arg: unknown) => R | Promise<R>, arg as unknown);
  const tabId = async (prefix: string): Promise<number> =>
    until(
      () => evaluate(async (p) => (await chrome.tabs.query({})).find((t) => t.url?.startsWith(p))?.id, prefix),
      `a tab at ${prefix}`,
    );
  const bootId = (): Promise<string> => evaluate(() => (globalThis as unknown as Hooks).__fwTest.bootId, undefined);
  return {
    worker,
    async setSettings(s) {
      await evaluate(([key, value]) => chrome.storage.local.set({ [key]: value }), [STORAGE_KEYS.settings, s] as const);
      // One more round trip, so the worker has run its storage.onChanged listener (settings cache).
      await evaluate(() => chrome.storage.local.get(null), undefined);
    },
    tabId,
    async badge(prefix) {
      const id = await tabId(prefix);
      return evaluate((t) => chrome.action.getBadgeText({ tabId: t }), id);
    },
    status: (id) => evaluate((t) => (globalThis as unknown as Hooks).__fwTest.status(t), id),
    log: (types) => evaluate((t) => (globalThis as unknown as Hooks).__fwTest.log(t), types),
    async stall(ms) {
      await evaluate((m) => void ((globalThis as unknown as Hooks).__fwTest.stallMs = m), ms);
    },
    async killWorker(page, opts = {}) {
      const before = await bootId();
      const session = await context.newCDPSession(page);
      try {
        const { targetInfos } = (await session.send('Target.getTargets' as never)) as { targetInfos: { targetId: string; type: string; url: string }[] };
        const target = targetInfos.find((t) => t.type === 'service_worker' && t.url === swUrl);
        if (!target) throw new Error('killWorker: no service worker target for the extension');
        await session.send('Target.closeTarget' as never, { targetId: target.targetId } as never);
      } finally {
        await session.detach().catch(() => undefined);
      }
      if (opts.wait === false) return;
      await until(
        async () => {
          const now = await Promise.race([bootId().catch(() => before), new Promise<string>((r) => setTimeout(() => r(before), 1000))]);
          return now !== before ? now : undefined;
        },
        'a new worker instance after killWorker',
        10_000,
      );
    },
    bootId,
    pins: () =>
      evaluate(async (prefix) => {
        const all = (await chrome.storage.local.get(null)) as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const [key, entry] of Object.entries(all)) {
          if (!key.startsWith(prefix) || typeof entry !== 'object' || entry === null) continue;
          for (const [tool, pin] of Object.entries(entry)) out[`${key.slice(prefix.length)}|${tool}`] = pin;
        }
        return out;
      }, STORAGE_KEYS.pinSitePrefix),
    setManaged: (value, opts) => evaluate(([v, o]) => (globalThis as unknown as Hooks).__fwTest.setManaged(v, o), [value, opts] as const),
    policy: () => evaluate(() => (globalThis as unknown as Hooks).__fwTest.policy(), undefined),
    realManaged: () => evaluate(() => (globalThis as unknown as Hooks).__fwTest.realManaged(), undefined),
    appendLog: (e) => evaluate((row) => (globalThis as unknown as Hooks).__fwTest.appendLog(row), e),
  };
}

function dashboardFor(context: BrowserContext, extensionId: string): DashboardFixture {
  const base = `chrome-extension://${extensionId}/`;
  const own = (url: string): boolean => url.startsWith(base) || url.startsWith(`blob:${base}`);
  const seen: string[] = [];
  const watch = (page: Page): void => {
    page.on('request', (req) => {
      // Only extension pages: the page's URL is the extension's, or this is its own document request.
      if (own(page.url()) || own(req.url())) seen.push(req.url());
    });
  };
  for (const p of context.pages()) watch(p);
  context.on('page', watch);
  const dashboardUrl = `${base}dashboard.html`;
  return {
    async viaPopup(tabId) {
      const before = new Set(context.pages());
      const popup = await context.newPage();
      await popup.goto(`${base}popup.html?tab=${tabId}`);
      await popup.getByTestId('open-dashboard').click();
      const page = await until(() => context.pages().find((p) => !before.has(p) && p !== popup && p.url().startsWith(dashboardUrl)), 'the dashboard tab the popup opened');
      await page.waitForLoadState('domcontentloaded');
      await popup.close();
      return page;
    },
    async open(path = '') {
      const page = await context.newPage();
      await page.goto(`${dashboardUrl}${path}`);
      return page;
    },
    async download(page, testId) {
      const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId(testId).click()]);
      const file = await download.path();
      return readFile(file, 'utf8');
    },
    extensionPageRequests: () => [...seen],
    foreignRequests: () => seen.filter((u) => !own(u)),
  };
}

/** Each test gets a fresh profile with the extension loaded. */
export const test = base.extend<Launched>({
  bfcache: [false, { option: true }],
  extraArgs: [[] as string[], { option: true }],
  extDir: [EXT_DIR, { option: true }],
  launched: async ({ bfcache, extraArgs, extDir }, use) => {
    const launched = await launchWithExtension(extDir, { bfcache, extraArgs });
    await use(launched);
    await launched.context.close();
  },
  context: async ({ launched }, use) => use(launched.context),
  extensionId: async ({ launched }, use) => use(launched.extensionId),
  worker: async ({ launched }, use) => use(launched.worker),
  approvals: async ({ launched }, use) => use(approvalsFor(launched.context, launched.extensionId)),
  engine: async ({ launched }, use) => use(engineFor(launched.context, launched.extensionId)),
  dashboard: async ({ launched }, use) => use(dashboardFor(launched.context, launched.extensionId)),
  // eslint-disable-next-line no-empty-pattern
  server: async ({}, use) => {
    const run = randomUUID();
    await use({
      run,
      requests: async () => (await (await fetch(`${FIXTURE_ORIGIN}/__requests?run=${run}`)).json()) as RecordedRequest[],
    });
  },
});

export { expect };
