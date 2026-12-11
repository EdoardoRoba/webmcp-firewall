/**
 * Per-tab facts that must survive a service-worker restart (MV3 stops an idle worker after ~30 s;
 * every relay then reconnects and replays). Kept in `chrome.storage.session`, one entry per tab
 * under `${STORAGE_KEYS.tabMemory}:${tabId}`:
 *
 * - `keys`: what was already logged under the tab's top document `top`: `reg|${documentId}|${regId}`
 *   for a registration (one log row and one pin attempt per document and regId), and
 *   `inactive|${reason}` for the first `firewall_inactive` of a reason. A claim naming another top
 *   document clears them first (a top navigation, also one the worker slept through).
 * - `times`: when the tab's recent approval windows opened (the per-minute rate survives both a
 *   navigation and a restart).
 *
 * Every entry is bounded; the whole entry is dropped on tab removal. Never rejects: a store that
 * cannot be read or is full answers `unknown`, and the caller then prefers not to log a replay again.
 */
import { STORAGE_KEYS } from '../shared/constants';

export type Claim = 'new' | 'seen' | 'unknown';

export interface TabMemory {
  /**
   * Records `key` for the tab under top document `top` (null: not known yet, keep the current
   * keys): `new` if it was not there, `seen` if it was, `unknown` on failure or when full.
   */
  claim(tabId: number, top: string | null, key: string): Promise<Claim>;
  /** Replaces the tab's approval-window times. */
  setTimes(tabId: number, times: number[]): Promise<void>;
  /** Every tab's stored approval-window times (on worker start). */
  allTimes(): Promise<Map<number, number[]>>;
  /** Forgets the tab entirely (tab removal). */
  dropTab(tabId: number): Promise<void>;
}

interface Entry {
  top: string | null;
  keys: Record<string, true>;
  times: number[];
}

const PREFIX = `${STORAGE_KEYS.tabMemory}:`;

/** Keys kept per tab: the engine's registration cap plus room for the inactive reasons. */
export const MAX_TAB_MEMORY_KEYS = 2000 + 64;
/** Approval-window times kept per tab. */
export const MAX_TAB_MEMORY_TIMES = 64;

function entryOf(v: unknown): Entry {
  const o = typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Partial<Entry>) : {};
  const keys = typeof o.keys === 'object' && o.keys !== null && !Array.isArray(o.keys) ? o.keys : {};
  const times = Array.isArray(o.times) ? o.times.filter((t): t is number => typeof t === 'number' && Number.isFinite(t)) : [];
  return { top: typeof o.top === 'string' ? o.top : null, keys, times };
}

/** The entry with its keys cleared if `top` names another top document. */
function under(e: Entry, top: string | null): Entry {
  return top === null || e.top === top ? e : { top, keys: {}, times: e.times };
}

export function storedTabMemory(area: chrome.storage.StorageArea, maxKeys = MAX_TAB_MEMORY_KEYS): TabMemory {
  const keyOf = (tabId: number) => `${PREFIX}${tabId}`;
  const read = async (tabId: number): Promise<Entry> => entryOf(((await area.get(keyOf(tabId))) as Record<string, unknown>)[keyOf(tabId)]);
  // Read-modify-write, one at a time, so no change is lost.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = queue.then(fn);
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    claim: (tabId, top, key) =>
      serial(async (): Promise<Claim> => {
        const e = under(await read(tabId), top);
        if (Object.hasOwn(e.keys, key)) return 'seen';
        if (Object.keys(e.keys).length >= maxKeys) return 'unknown';
        Object.defineProperty(e.keys, key, { value: true, enumerable: true, writable: true, configurable: true });
        await area.set({ [keyOf(tabId)]: e });
        return 'new';
      }).catch((): Claim => 'unknown'),
    setTimes: (tabId, times) =>
      serial(async () => {
        const e = await read(tabId);
        await area.set({ [keyOf(tabId)]: { ...e, times: times.slice(-MAX_TAB_MEMORY_TIMES) } });
      }).catch(() => undefined),
    allTimes: async () => {
      const out = new Map<number, number[]>();
      try {
        const all = (await area.get(null)) as Record<string, unknown>;
        for (const [k, v] of Object.entries(all)) {
          if (!k.startsWith(PREFIX)) continue;
          const tabId = Number(k.slice(PREFIX.length));
          if (Number.isInteger(tabId)) out.set(tabId, entryOf(v).times);
        }
      } catch {
        // nothing restored: the rate starts empty
      }
      return out;
    },
    dropTab: (tabId) => serial(() => area.remove(keyOf(tabId))).catch(() => undefined),
  };
}

/** For tests and callers without storage: the same contract, in memory. */
export function memoryTabMemory(maxKeys = MAX_TAB_MEMORY_KEYS): TabMemory {
  const tabs = new Map<number, Entry>();
  const get = (tabId: number): Entry => tabs.get(tabId) ?? { top: null, keys: {}, times: [] };
  return {
    async claim(tabId, top, key) {
      const e = under(get(tabId), top);
      if (Object.hasOwn(e.keys, key)) return 'seen';
      if (Object.keys(e.keys).length >= maxKeys) return 'unknown';
      e.keys[key] = true;
      tabs.set(tabId, e);
      return 'new';
    },
    async setTimes(tabId, times) {
      const e = get(tabId);
      e.times = times.slice(-MAX_TAB_MEMORY_TIMES);
      tabs.set(tabId, e);
    },
    async allTimes() {
      return new Map([...tabs].map(([id, e]) => [id, [...e.times]]));
    },
    async dropTab(tabId) {
      tabs.delete(tabId);
    },
  };
}
