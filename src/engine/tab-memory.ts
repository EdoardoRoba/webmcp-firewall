/**
 * Per-tab facts that must survive a service-worker restart (MV3 stops an idle worker after ~30 s;
 * every relay then reconnects and replays). Kept in `chrome.storage.session`, one entry per tab
 * under `${STORAGE_KEYS.tabMemory}:${tabId}`:
 *
 * - `keys`: what was already logged under the tab's top document `top`: `reg|${documentId}|${regId}`
 *   for a registration (one log row and one pin attempt per document and regId), and
 *   `inactive|<slot>` for the first `firewall_inactive` of a slot (`inactiveSlot` in engine.ts:
 *   the reason, with a non-fail-open engine-error apart). A claim naming another top
 *   document clears them first (a top navigation, also one the worker slept through).
 * - `times`: when the tab's recent approval windows opened (the per-minute rate survives both a
 *   navigation and a restart).
 * - `kept`: when the tab's recent page-caused kept log rows were logged (the per-tab hourly ceiling,
 *   KEPT_ROWS_PER_TAB_PER_HOUR; survives a navigation and a restart).
 * - `decoy`: the decoy state of one top document (`StoredDecoy`): the trap tool called on it and
 *   its canary, so a page cannot wait for the worker to sleep and lose its tab-wide decoy block
 *   (Task 15, G8). Only the top document it names may use it: the engine drops it otherwise.
 *
 * One more entry, under `${STORAGE_KEYS.tabMemory}:sites`, holds the per-site kept-row times
 * (site → kind → time, at most MAX_KEPT_SITES sites).
 *
 * Every entry is bounded; the whole entry is dropped on tab removal. Never rejects: a store that
 * cannot be read or written, or is full, answers `unknown`, and the caller then prefers not to log a
 * replay again. Claims made together are batched per tab: one read and at most one write, and a
 * failed write answers `unknown` to every claim of its batch.
 */
import { KEPT_ROWS_PER_TAB_PER_HOUR, MAX_KEPT_SITES, STORAGE_KEYS } from '../shared/constants';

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
  /** Replaces the tab's page-caused kept-row times. */
  setKeptTimes(tabId: number, times: number[]): Promise<void>;
  /** Replaces the per-site kept-row times (least recently kept first). */
  setKeptSites(sites: KeptSites): Promise<void>;
  /** What an earlier worker stored: every tab's kept-row times and the per-site times (on worker start). */
  keptState(): Promise<{ tabs: Map<number, number[]>; sites: KeptSites }>;
  /** Replaces the tab's decoy state. */
  setDecoy(tabId: number, decoy: StoredDecoy): Promise<void>;
  /** Every tab's stored decoy state (on worker start). */
  allDecoys(): Promise<Map<number, StoredDecoy>>;
  /** Forgets the tab entirely (tab removal). */
  dropTab(tabId: number): Promise<void>;
}

/** A top document's decoy state: the decoy called on it (null: none) and its canary (null: none minted). */
export interface StoredDecoy {
  top: string;
  hit: string | null;
  canary: string | null;
}

/** Stored strings are cut to this many characters when read back (a document id, a cut tool name, a canary). */
const MAX_DECOY_CHARS = 256;

const strOrNull = (v: unknown): string | null | undefined => (v === null ? null : typeof v === 'string' && v.length <= MAX_DECOY_CHARS ? v : undefined);

/** A stored decoy state, checked: plain strings within the cap, or null when the entry has none or a bad one. */
function decoyOf(v: unknown): StoredDecoy | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const top = strOrNull(o.top);
  const hit = strOrNull(o.hit);
  const canary = strOrNull(o.canary);
  if (typeof top !== 'string' || hit === undefined || canary === undefined) return null;
  return { top, hit, canary };
}

/** Site → kind (`inactive|<reason>`, `throttled|<category>`) → when its last kept row was logged. */
export type KeptSites = [string, Record<string, number>][];

/** Kinds kept per site: the inactive reasons and the log categories, with room to spare. */
const MAX_KINDS_PER_SITE = 32;
const MAX_SITE_CHARS = 300;

function timesOf(v: unknown, max: number): number[] {
  return Array.isArray(v) ? v.filter((t): t is number => typeof t === 'number' && Number.isFinite(t)).slice(-max) : [];
}

/** Stored per-site times, checked: plain strings and finite numbers only, within the caps. */
function sitesOf(v: unknown): KeptSites {
  if (!Array.isArray(v)) return [];
  const out: KeptSites = [];
  for (const item of v.slice(-MAX_KEPT_SITES)) {
    if (!Array.isArray(item) || typeof item[0] !== 'string' || item[0].length > MAX_SITE_CHARS) continue;
    const kinds = item[1];
    if (typeof kinds !== 'object' || kinds === null || Array.isArray(kinds)) continue;
    const clean: Record<string, number> = Object.create(null) as Record<string, number>;
    for (const [k, t] of Object.entries(kinds as Record<string, unknown>).slice(0, MAX_KINDS_PER_SITE)) {
      if (typeof t === 'number' && Number.isFinite(t)) clean[k] = t;
    }
    out.push([item[0], clean]);
  }
  return out;
}

interface Entry {
  top: string | null;
  keys: Record<string, true>;
  times: number[];
  kept: number[];
  decoy?: StoredDecoy | null;
}

/** A claim waiting for its tab's next flush. */
interface Pending {
  top: string | null;
  key: string;
  resolve: (c: Claim) => void;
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
  return { top: typeof o.top === 'string' ? o.top : null, keys, times, kept: timesOf(o.kept, KEPT_ROWS_PER_TAB_PER_HOUR), decoy: decoyOf(o.decoy) };
}

/** The entry with its keys cleared if `top` names another top document. */
function under(e: Entry, top: string | null): Entry {
  // The decoy state names its own top document (the engine checks it), so it is carried over.
  return top === null || e.top === top ? e : { top, keys: {}, times: e.times, kept: e.kept, decoy: e.decoy ?? null };
}

const SITES_KEY = `${PREFIX}sites`;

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
  // Claims are batched per tab: the first one queues a flush, every claim made before that flush
  // starts joins it, and the flush does one read and at most one write for all of them (a page
  // registering many tools at once costs two storage operations, not two per tool).
  const pending = new Map<number, Pending[]>();
  const flush = async (tabId: number): Promise<void> => {
    const batch = pending.get(tabId) ?? [];
    pending.delete(tabId);
    try {
      let e = await read(tabId);
      let count = Object.keys(e.keys).length;
      let changed = false;
      const results: Claim[] = [];
      for (const c of batch) {
        const next = under(e, c.top);
        if (next !== e) {
          e = next;
          count = 0;
          changed = true;
        }
        if (Object.hasOwn(e.keys, c.key)) results.push('seen');
        else if (count >= maxKeys) results.push('unknown');
        else {
          Object.defineProperty(e.keys, c.key, { value: true, enumerable: true, writable: true, configurable: true });
          count++;
          changed = true;
          results.push('new');
        }
      }
      if (changed) await area.set({ [keyOf(tabId)]: e });
      batch.forEach((c, i) => c.resolve(results[i] ?? 'unknown'));
    } catch {
      for (const c of batch) c.resolve('unknown');
    }
  };
  return {
    claim: (tabId, top, key) =>
      new Promise<Claim>((resolve) => {
        const batch = pending.get(tabId);
        if (batch) return void batch.push({ top, key, resolve });
        pending.set(tabId, [{ top, key, resolve }]);
        // Queued now, so the flush keeps its place before a later setTimes or dropTab.
        serial(() => flush(tabId)).catch(() => undefined);
      }),
    setTimes: (tabId, times) =>
      serial(async () => {
        const e = await read(tabId);
        await area.set({ [keyOf(tabId)]: { ...e, times: times.slice(-MAX_TAB_MEMORY_TIMES) } });
      }).catch(() => undefined),
    setKeptTimes: (tabId, times) =>
      serial(async () => {
        const e = await read(tabId);
        await area.set({ [keyOf(tabId)]: { ...e, kept: times.slice(-KEPT_ROWS_PER_TAB_PER_HOUR) } });
      }).catch(() => undefined),
    setDecoy: (tabId, decoy) =>
      serial(async () => {
        const e = await read(tabId);
        await area.set({ [keyOf(tabId)]: { ...e, decoy: { ...decoy } } });
      }).catch(() => undefined),
    allDecoys: async () => {
      const out = new Map<number, StoredDecoy>();
      try {
        const all = (await area.get(null)) as Record<string, unknown>;
        for (const [k, v] of Object.entries(all)) {
          if (!k.startsWith(PREFIX)) continue;
          const tabId = Number(k.slice(PREFIX.length));
          const d = entryOf(v).decoy;
          if (Number.isInteger(tabId) && d) out.set(tabId, d);
        }
      } catch {
        // nothing restored: no tab starts blocked
      }
      return out;
    },
    setKeptSites: (sites) => serial(() => area.set({ [SITES_KEY]: sites.slice(-MAX_KEPT_SITES) })).catch(() => undefined),
    keptState: async () => {
      const tabs = new Map<number, number[]>();
      let sites: KeptSites = [];
      try {
        const all = (await area.get(null)) as Record<string, unknown>;
        for (const [k, v] of Object.entries(all)) {
          if (k === SITES_KEY) sites = sitesOf(v);
          else if (k.startsWith(PREFIX)) {
            const tabId = Number(k.slice(PREFIX.length));
            if (Number.isInteger(tabId)) tabs.set(tabId, entryOf(v).kept);
          }
        }
      } catch {
        // nothing restored: the ceilings start empty
      }
      return { tabs, sites };
    },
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
  const get = (tabId: number): Entry => tabs.get(tabId) ?? { top: null, keys: {}, times: [], kept: [] };
  let sites: KeptSites = [];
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
    async setKeptTimes(tabId, times) {
      const e = get(tabId);
      e.kept = times.slice(-KEPT_ROWS_PER_TAB_PER_HOUR);
      tabs.set(tabId, e);
    },
    async setDecoy(tabId, decoy) {
      const e = get(tabId);
      e.decoy = { ...decoy };
      tabs.set(tabId, e);
    },
    async allDecoys() {
      const out = new Map<number, StoredDecoy>();
      for (const [id, e] of tabs) if (e.decoy) out.set(id, { ...e.decoy });
      return out;
    },
    async setKeptSites(s) {
      sites = structuredClone(s.slice(-MAX_KEPT_SITES));
    },
    async keptState() {
      return { tabs: new Map([...tabs].map(([id, e]) => [id, [...e.kept]])), sites: structuredClone(sites) };
    },
    async dropTab(tabId) {
      tabs.delete(tabId);
    },
  };
}
