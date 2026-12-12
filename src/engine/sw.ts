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
import { isHookMessage, type EngineMessage } from '../shared/protocol';
import { ApprovalManager } from './approvals';
import type { Badge } from './badge';
import { Engine, RECONNECT, senderFrom } from './engine';
import { dnrKillSwitch } from './killswitch';
import { idbLogStore, idbScanStore, type LogEvent } from './log';
import { pageMessageListener } from './page-api';
import type { ScanReport } from './scan';
import { storagePinStore } from './pins';
import { managedPolicySource, retentionPruner } from './policy';
import { loadSettings, settingsWriter, storedKeySet, type LoadedSettings, type Settings } from './settings';
import { storedTabMemory } from './tab-memory';

const ignore = (): void => undefined;

// ---- settings, cached until they change ---------------------------------------------------------

/**
 * The organization's policy (spec §8), read from `chrome.storage.managed` (read-only to the
 * extension, unreachable by pages), with the last valid policy of this browser session kept in
 * `chrome.storage.session` (see `managedPolicySource`). The engine and the page API apply it over
 * the stored settings below.
 */
const policy = managedPolicySource({ read: () => chrome.storage.managed.get(null), session: chrome.storage.session, now: () => Date.now() });

let settingsCache: Promise<LoadedSettings> | null = null;
/** Prunes the log with the effective retention (the policy's over the person's), whenever it changes. */
const retention = retentionPruner((now, days) => log.prune(now, days), () => Date.now());
/** The stored settings: cached on success or on invalid settings; a storage read error is retried on the next call. */
function settings(): Promise<LoadedSettings> {
  if (settingsCache !== null) return settingsCache;
  const loading = loadSettings(chrome.storage.local);
  settingsCache = loading;
  loading.then((r) => {
    if (!r.ok && r.transient === true && settingsCache === loading) settingsCache = null;
  }, ignore);
  return loading;
}
/** A page wrote settings: the next call decides with them (set before the page is answered). */
function settingsWritten(s: Settings): void {
  const written: LoadedSettings = { ok: true, settings: structuredClone(s) };
  settingsCache = Promise.resolve(written);
  // With the effective retention: a write of the person's own value never prunes below the policy's.
  policy
    .getState()
    .then((state) => retention.apply(written, state))
    .catch(ignore);
}
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName === 'local' && Object.hasOwn(changes, STORAGE_KEYS.settings)) settingsCache = null;
});

// ---- badge and icon -----------------------------------------------------------------------------

const ICON_SIZE = 32;
const icons = new Map<boolean, ImageData | null>();

/** A 32×32 shield, blue or grey. Null if it cannot be drawn (the default icon stays). */
function iconFor(grey: boolean): ImageData | null {
  if (icons.has(grey)) return icons.get(grey)!;
  let data: ImageData | null = null;
  try {
    const canvas = new OffscreenCanvas(ICON_SIZE, ICON_SIZE);
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.fillStyle = grey ? '#9e9e9e' : '#1a73e8';
      ctx.beginPath();
      ctx.moveTo(16, 2);
      ctx.lineTo(29, 7);
      ctx.lineTo(29, 15);
      ctx.quadraticCurveTo(29, 26, 16, 30);
      ctx.quadraticCurveTo(3, 26, 3, 15);
      ctx.lineTo(3, 7);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(10, 14, 12, 3);
      data = ctx.getImageData(0, 0, ICON_SIZE, ICON_SIZE);
    }
  } catch {
    data = null;
  }
  icons.set(grey, data);
  return data;
}

function setBadge(tabId: number | null, b: Badge): void {
  const target = tabId === null ? {} : { tabId };
  try {
    chrome.action.setBadgeText({ ...target, text: b.text }).catch(ignore);
    chrome.action.setBadgeBackgroundColor({ ...target, color: b.color }).catch(ignore);
    const icon = iconFor(b.grey);
    if (icon) chrome.action.setIcon({ ...target, imageData: { [ICON_SIZE]: icon } }).catch(ignore);
  } catch {
    // the tab is gone
  }
}

// ---- approvals ----------------------------------------------------------------------------------

/** Opens the approval window; resolves undefined if it cannot (the approval then times out: deny). */
async function openApprovalWindow(approvalId: string): Promise<number | undefined> {
  const w = await chrome.windows.create({ url: `approval.html?id=${encodeURIComponent(approvalId)}`, type: 'popup', width: 440, height: 600, focused: true });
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

// Pruned at start with the effective retention (the person's, or the default when the settings
// cannot be read, unless the policy sets one); not at all while the policy is unread or unreadable.
Promise.all([settings(), policy.getState()])
  .then(([stored, state]) => retention.apply(stored, state))
  .catch(ignore);

/** Test hooks (Task 15's e2e fixtures read them with `worker.evaluate`); absent from the production bundle. */
const testHooks: { stallMs: number } | null = __TEST_HOOKS__ ? { stallMs: 0 } : null;
if (__TEST_HOOKS__ && testHooks) {
  (globalThis as Record<string, unknown>).__fwTest = Object.assign(testHooks, {
    log: (types?: LogEvent['type'][]) => log.query(types === undefined ? {} : { types }),
    /** The popup's StatusView for a tab, without an extension page. */
    status: (tabId: number) => engine.status(tabId),
    /** Decisions made before an earlier worker's approval times were restored (no log row, no grey). */
    restoreLate: () => engine.restoreLateCount(),
    /** Differs for every worker start: e2e proves a restart by a change. */
    bootId: crypto.randomUUID(),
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
  try {
    engine.onTabRemoved(tabId);
  } catch {
    // never throw out of a listener
  }
});
