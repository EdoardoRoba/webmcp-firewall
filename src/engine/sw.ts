/**
 * Engine service worker: wires the Engine to chrome.* (ports from the relay, the page API for the
 * popup, approval and dashboard pages, tabs, storage, badge, approval windows, kill switch).
 *
 * Listeners are registered synchronously at the top level (MV3: a woken worker must find them).
 * No callback here throws, and nothing is written to the console: the log holds users' tool
 * arguments and stays in this extension's IndexedDB.
 *
 * `chrome.webNavigation` is not available (no permission): a top navigation is detected by the
 * engine from a message with a new top-frame documentId.
 */
import { PORT_NAME, STORAGE_KEYS } from '../shared/constants';
import { POLICY_CHANGED } from '../shared/page-api';
import { isHookMessage, type EngineMessage } from '../shared/protocol';
import { ApprovalManager } from './approvals';
import { badgeSetter, type Badge, type IconOutcome } from './badge';
import { Engine, RECONNECT, senderFrom } from './engine';
import { dnrKillSwitch } from './killswitch';
import { onInstalledHandler } from './install';
import { idbLogStore, idbScanStore, type LogEvent } from './log';
import { pageMessageListener } from './page-api';
import type { ScanReport } from './scan';
import { storagePinStore } from './pins';
import { managedPolicySource } from './policy';
import { policySync, storageChangeListener } from './policy-sync';
import { loadSettings, settingsWriter, storedKeySet } from './settings';
import { storedTabMemory } from './tab-memory';
import { workerSettings } from './worker-settings';

const ignore = (): void => undefined;

/**
 * Test hooks (e2e fixtures read them with `worker.evaluate`, see `__fwTest` below); null in the
 * production bundle, where `__TEST_HOOKS__` is false and everything that reads them is folded away.
 * `managed`: the e2e policy seam's override of the managed read (null: the real read).
 * `icons`: per tab, the last toolbar icon this worker instance set and how the set ended.
 */
const testHooks: { stallMs: number; managed: { fail: boolean; value: unknown } | null; icons: Record<number, { grey: boolean } & IconOutcome>; __fwInstalls: string[] } | null = __TEST_HOOKS__
  ? { stallMs: 0, managed: null, icons: {}, __fwInstalls: [] }
  : null;

// ---- the welcome page, on a person's own first install -------------------------------------------

/**
 * Opens welcome.html in a new tab when Chrome reports reason `install` and the extension was not
 * force-installed by an administrator (install.ts). `management.getSelf` needs no permission; a
 * failure to read it, or to open the tab, is ignored and never reaches the engine. The tab is
 * opened without focusing any window (`tabs.create` only makes it the active tab of its window).
 *
 * Test build: the e2e fixtures load the unpacked build (install type `development`, reason
 * `install` in every fresh profile), so opening the tab would add a page to every spec. There the
 * listener only records the reason (`__fwTest.__fwInstalls`), and `__fwTest.onInstalled(reason)` runs
 * this same handler with these same chrome.* calls when a test asks for it.
 */
const welcomeOnInstalled = onInstalledHandler({
  openTab: (url) => chrome.tabs.create({ url: chrome.runtime.getURL(url) }).then(() => undefined),
  installType: async () => {
    try {
      return (await chrome.management.getSelf()).installType;
    } catch {
      return null;
    }
  },
});
// Registered synchronously at the top level (MV3: the worker woken for the event must find it).
chrome.runtime.onInstalled.addListener((d) => {
  if (__TEST_HOOKS__ && testHooks) testHooks.__fwInstalls.push(d.reason);
  else void welcomeOnInstalled(d);
});

// ---- settings, cached until they change ---------------------------------------------------------

/**
 * The organization's policy (spec §8), read from `chrome.storage.managed` (read-only to the
 * extension, unreachable by pages), with the last valid policy of this browser session kept in
 * `chrome.storage.session` (see `managedPolicySource`). The engine and the page API apply it over
 * the stored settings below.
 */
/**
 * Test build only: the seam's override is also kept in `chrome.storage.session` (key
 * `__fwTest.managed`), so a worker restart reads it again as the real managed area would be (the
 * managed area outlives the worker; the module variable does not). Read back once at worker start;
 * the first managed read waits for it.
 */
const restoredOverride: Promise<void> | null =
  __TEST_HOOKS__ && testHooks
    ? chrome.storage.session
        .get('__fwTest.managed')
        .then((got) => {
          const o = (got as Record<string, unknown>)['__fwTest.managed'];
          if (testHooks.managed === null && typeof o === 'object' && o !== null && typeof (o as { fail?: unknown }).fail === 'boolean') {
            testHooks.managed = o as { fail: boolean; value: unknown };
          }
        })
        .catch(ignore)
    : null;
const readManaged: () => Promise<unknown> =
  __TEST_HOOKS__ && testHooks
    ? // Test build only: the seam replaces just this raw read; everything after it is the real path.
      async () => {
        await restoredOverride;
        const o = testHooks.managed;
        if (o === null) return chrome.storage.managed.get(null);
        if (o.fail) throw new Error('the managed area could not be read (test)');
        return structuredClone(o.value);
      }
    : () => chrome.storage.managed.get(null);
const policy = managedPolicySource({ read: readManaged, session: chrome.storage.session, local: chrome.storage.local, now: () => Date.now() });

/**
 * The stored settings, cached until they change, and log pruning with the effective retention
 * (the policy's over the person's): see worker-settings.ts.
 */
const stored = workerSettings({ load: () => loadSettings(chrome.storage.local), policy, prune: (now, days) => log.prune(now, days), now: () => Date.now() });
const settings = stored.settings;
/** A page wrote settings: the next call decides with them (set before the page is answered). */
const settingsWritten = stored.written;

// ---- badge and icon -----------------------------------------------------------------------------

/** The toolbar per tab (badge.ts `badgeSetter`: icon changes serialised per tab, the latest wins). */
const toolbar = badgeSetter(chrome.action, __TEST_HOOKS__ && testHooks ? (tabId, grey, o) => void (tabId !== null && (testHooks.icons[tabId] = { grey, ...o })) : undefined);
const setBadge = (tabId: number | null, b: Badge): void => toolbar.set(tabId, b);

// ---- approvals ----------------------------------------------------------------------------------

/** Opens the approval window; resolves undefined if it cannot (the approval then times out: deny). */
async function openApprovalWindow(approvalId: string): Promise<number | undefined> {
  const w = await chrome.windows.create({ url: `approval.html?id=${encodeURIComponent(approvalId)}`, type: 'popup', width: 440, height: 720, focused: true });
  return w?.id;
}

// Late-bound: the approval manager reports pending counts to the engine, which it also serves.
let engineRef: Engine | null = null;
const approvals = new ApprovalManager({
  now: () => Date.now(),
  setTimeout: ((fn: () => void, ms: number) => setTimeout(fn, ms)) as typeof setTimeout,
  clearTimeout: ((t: ReturnType<typeof setTimeout> | undefined) => clearTimeout(t)) as typeof clearTimeout,
  openWindow: openApprovalWindow,
  closeWindow: async (windowId) => {
    await chrome.windows.remove(windowId);
  },
  onPendingCount: (tabId, n) => engineRef?.onPendingCount(tabId, n),
  ids: () => crypto.randomUUID(),
});

// ---- engine -------------------------------------------------------------------------------------

const log = idbLogStore();
/**
 * The pin store migrates the single-entry store of earlier versions on its first use; whichever
 * operation's migration succeeds, one log row says when versions were lost (dropped or unreadable):
 * those tools are remembered again on their next registration, so a change before then is trusted
 * as new. In the person class: no page can cause it, and pages cannot push it out.
 */
const pins = storagePinStore(chrome.storage.local, undefined, {
  onMigrated: (r) => {
    if (r.dropped === 0 && !r.discarded) return;
    log.append({ t: Date.now(), tabId: null, origin: null, person: true, type: 'pins-migrated', migrated: r.migrated, dropped: r.dropped, discarded: r.discarded }).catch(ignore);
  },
});
const grants = storedKeySet(chrome.storage.session, STORAGE_KEYS.grants);
const killSwitch = dnrKillSwitch(chrome.declarativeNetRequest, chrome.storage.local);
const engine = new Engine({
  settings,
  policy,
  pins,
  log,
  approvals,
  grants,
  liars: storedKeySet(chrome.storage.session, STORAGE_KEYS.lying),
  tabMemory: storedTabMemory(chrome.storage.session),
  killSwitch,
  setBadge,
  now: () => Date.now(),
  ids: () => crypto.randomUUID(),
});
engineRef = engine;

// Migrate the pins at start (a failure is retried by the next pin operation).
pins.migrate().catch(ignore);

/**
 * The policy kept live (policy-sync.ts): a change of the managed area reaches the next decision,
 * is logged once (`policy` row) and tells open extension pages (`policy-changed`, no content).
 * Started here: the first sync, then the log is pruned with the effective retention once the
 * policy is confirmed (not one Chrome may not have handed over yet) and readable.
 */
const sync = policySync({
  policy,
  stored,
  log,
  // The organization's kill-switch sites: one dynamic rule, applied by every sync (see applyKillSwitch).
  killSwitch,
  session: chrome.storage.session,
  broadcast: () => {
    // Reaches this extension's own pages only (never a content script); no page open is no error.
    chrome.runtime.sendMessage(POLICY_CHANGED).catch(ignore);
  },
  // The policy in force is known: the "not read yet" grey clears from open tabs (as a stale frame's does).
  onConfirmed: () => engine.healPolicyNotRead(),
  now: () => Date.now(),
  later: (fn, ms) => void setTimeout(fn, ms),
  wait: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
});
void sync.start();

// Every area fires here: only the managed area re-reads the policy (see storageChangeListener).
chrome.storage.onChanged.addListener(storageChangeListener({ settingsChanged: () => stored.changed(), managedChanged: () => void sync.managedChanged() }, STORAGE_KEYS.settings));

if (__TEST_HOOKS__ && testHooks) {
  (globalThis as Record<string, unknown>).__fwTest = Object.assign(testHooks, {
    log: (types?: LogEvent['type'][]) => log.query(types === undefined ? {} : { types }),
    /** The popup's StatusView for a tab, without an extension page. */
    status: (tabId: number) => engine.status(tabId),
    /** Decisions made before an earlier worker's approval times were restored (no log row, no grey). */
    restoreLate: () => engine.restoreLateCount(),
    /** Differs for every worker start: e2e proves a restart by a change. */
    bootId: crypto.randomUUID(),
    /**
     * The policy seam: replaces only the raw managed read (`value`; `undefined` reads the real area
     * again; `{ fail: true }` wins over `value` and makes the read reject), then runs the same
     * handler as a real `chrome.storage.onChanged` for the managed area. Resolves the state after it.
     */
    setManaged: async (value: unknown, opts?: { fail?: true }) => {
      testHooks.managed = opts?.fail === true ? { fail: true, value: undefined } : value === undefined ? null : { fail: false, value: structuredClone(value) };
      // Kept for the next worker of this browser session (see restoredOverride).
      await (testHooks.managed === null ? chrome.storage.session.remove('__fwTest.managed') : chrome.storage.session.set({ '__fwTest.managed': testHooks.managed }));
      await sync.managedChanged();
      return policy.getState();
    },
    /** The policy state the next decision uses. */
    policy: () => policy.getState(),
    /** The real `chrome.storage.managed.get(null)`, never the override. */
    realManaged: () => chrome.storage.managed.get(null),
    /** Appends a row to the log as the worker would (e2e seeds old rows to see what a prune removes). */
    appendLog: (e: LogEvent) => log.append(e),
    /** Runs the production `onInstalled` handler (welcome page) for `reason`, with the real chrome.* calls. */
    onInstalled: (reason: string) => welcomeOnInstalled({ reason }),
  });
}

// ---- hook ports (one per frame, from the relay) -------------------------------------------------

chrome.runtime.onConnect.addListener((port) => {
  try {
    if (port.name !== PORT_NAME) return;
    // Opaque frames (sandboxed, data:) are accepted with an `opaque:<documentId>` origin.
    const from = senderFrom(port.sender, chrome.runtime.id);
    if (from === null) return;
    const epoch = engine.onConnect(from, port.sender?.documentLifecycle);
    if (epoch !== undefined) from.epoch = epoch;
    let connected = true;
    const reply = (m: EngineMessage): boolean => {
      if (!connected) return false;
      try {
        port.postMessage(m);
        return true;
      } catch {
        connected = false;
        return false;
      }
    };
    port.onDisconnect.addListener(() => {
      connected = false;
      void chrome.runtime.lastError; // read, so Chrome does not report it as unchecked
    });
    // Decoys (Task 15): the top frame's hook learns whether to register them. A failure sends nothing (no decoys).
    engine
      .configFor(from)
      .then((m) => void (m && reply(m)))
      .catch(ignore);
    port.onMessage.addListener((msg: unknown) => {
      try {
        if (!isHookMessage(msg)) return;
        const handle = (): void =>
          void engine
            .onHookMessage(msg, from, reply)
            .then((r) => {
              // A stale subframe port (M9): close it; its relay reconnects with a fresh epoch and replays.
              if (r === RECONNECT && connected) {
                connected = false;
                port.disconnect();
              }
            })
            .catch(ignore);
        if (__TEST_HOOKS__ && testHooks && msg.kind === 'call' && testHooks.stallMs > 0) setTimeout(handle, testHooks.stallMs);
        else handle();
      } catch {
        // never throw out of a port callback
      }
    });
  } catch {
    // never throw out of a listener
  }
});

// ---- extension pages (popup, approval window, dashboard) ---------------------------------------

async function tabOrigin(tabId: number): Promise<string | undefined> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab.url ? new URL(tab.url).origin : undefined;
  } catch {
    return undefined;
  }
}

// Every request goes through one door: only this extension's own pages, only valid requests.
chrome.runtime.onMessage.addListener(
  pageMessageListener(
    {
      engine,
      approvals,
      settings,
      writer: settingsWriter(chrome.storage.local, policy),
      policy,
      pins,
      killSwitch,
      grants,
      log,
      scans: idbScanStore<ScanReport>(),
      tabOrigin,
      onSettingsWritten: settingsWritten,
      now: () => Date.now(),
    },
    { id: chrome.runtime.id, baseUrl: chrome.runtime.getURL('') },
  ),
);

chrome.tabs.onRemoved.addListener((tabId) => {
  toolbar.forget(tabId);
  try {
    engine.onTabRemoved(tabId);
  } catch {
    // never throw out of a listener
  }
});
