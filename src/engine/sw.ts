/**
 * Engine service worker: wires the Engine to chrome.* (ports from the relay, messages from the
 * popup and approval pages, tabs, storage, badge, approval windows, kill switch).
 *
 * Listeners are registered synchronously at the top level (MV3: a woken worker must find them).
 * No callback here throws, and nothing is written to the console: the log holds users' tool
 * arguments and stays in this extension's IndexedDB.
 *
 * `chrome.webNavigation` is not available (no permission): a top navigation is detected by the
 * engine from a message with a new top-frame documentId.
 */
import { LOG_RETENTION_DAYS_DEFAULT, PORT_NAME, STORAGE_KEYS } from '../shared/constants';
import { isHookMessage, type EngineMessage } from '../shared/protocol';
import { ApprovalManager, type Choice } from './approvals';
import type { Badge } from './badge';
import { Engine, RECONNECT, senderFrom } from './engine';
import { dnrKillSwitch } from './killswitch';
import { idbLogStore, type LogEvent } from './log';
import { storagePinStore } from './pins';
import { loadSettings, noManagedPolicy, storedKeySet, type LoadedSettings } from './settings';
import { storedTabMemory } from './tab-memory';

const ignore = (): void => undefined;

// ---- settings, cached until they change ---------------------------------------------------------

let settingsCache: Promise<LoadedSettings> | null = null;
/** Cached on success or on invalid settings; a storage read error is retried on the next call. */
function settings(): Promise<LoadedSettings> {
  if (settingsCache !== null) return settingsCache;
  const loading = loadSettings(chrome.storage.local);
  settingsCache = loading;
  loading.then((r) => {
    if (!r.ok && r.transient === true && settingsCache === loading) settingsCache = null;
  }, ignore);
  return loading;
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
const engine = new Engine({
  settings,
  policy: noManagedPolicy,
  pins: storagePinStore(chrome.storage.local),
  log,
  approvals,
  grants: storedKeySet(chrome.storage.session, STORAGE_KEYS.grants),
  liars: storedKeySet(chrome.storage.session, STORAGE_KEYS.lying),
  tabMemory: storedTabMemory(chrome.storage.session),
  killSwitch: dnrKillSwitch(chrome.declarativeNetRequest, chrome.storage.local),
  setBadge,
  now: () => Date.now(),
  ids: () => crypto.randomUUID(),
});
engineRef = engine;

log.prune(Date.now(), LOG_RETENTION_DAYS_DEFAULT).catch(ignore);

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

// ---- popup and approval pages -------------------------------------------------------------------

const CHOICES: readonly unknown[] = ['deny', 'allow-once', 'allow-site'] satisfies Choice[];

/** Only this extension's own pages (popup, approval window) may ask; never a content script or page. */
function fromExtensionPage(sender: chrome.runtime.MessageSender): boolean {
  return sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(chrome.runtime.getURL(''));
}

const isTabId = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

async function tabOrigin(tabId: number): Promise<string | undefined> {
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab.url ? new URL(tab.url).origin : undefined;
  } catch {
    return undefined;
  }
}

chrome.runtime.onMessage.addListener((request: unknown, sender, sendResponse) => {
  try {
    if (!fromExtensionPage(sender) || typeof request !== 'object' || request === null) return false;
    const r = request as Record<string, unknown>;
    switch (r.kind) {
      case 'status':
        if (!isTabId(r.tabId)) return false;
        engine.status(r.tabId).then(sendResponse, () => sendResponse(null));
        return true;
      case 'approval-get':
        sendResponse(typeof r.id === 'string' ? approvals.get(r.id) : null);
        return false;
      case 'approval-answer':
        sendResponse(typeof r.id === 'string' && CHOICES.includes(r.choice) ? approvals.answer(r.id, r.choice as Choice) : false);
        return false;
      case 'kill-switch': {
        if (!isTabId(r.tabId) || typeof r.on !== 'boolean') return false;
        const { tabId, on } = r;
        tabOrigin(tabId)
          .then((origin) => engine.setKillSwitch(tabId, on, origin))
          .then(
            () => sendResponse(undefined),
            () => sendResponse(undefined),
          );
        return true;
      }
      default:
        return false;
    }
  } catch {
    return false;
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  try {
    engine.onTabRemoved(tabId);
  } catch {
    // never throw out of a listener
  }
});
