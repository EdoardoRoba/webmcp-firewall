/**
 * Tool pinning, trust on first use, per (site, tool name). Spec §6: the pin hash covers the
 * definition the page registered (the original description, before directive stripping) and the
 * origin of the script that registered it, so a redeploy with new hashed bundle names keeps the pin.
 *
 * Store calls never throw synchronously: a storage failure is a rejected promise, which the engine
 * turns into fail-open.
 */
import { markedCanonicalJson } from '../shared/canonical';
import { STORAGE_KEYS } from '../shared/constants';
import type { ToolSnapshot } from '../shared/types';
import { legacySiteKey, plainSiteKey } from './rules';

export interface PinnedDef {
  hash: string;
  tool: ToolSnapshot;
  ownerOrigin: string | null;
  pinnedAt: number;
}

/** A pin as an extension page lists it: no definition, no hash. `tool` and `ownerOrigin` come from pages. */
export interface PinView {
  site: string;
  tool: string;
  ownerOrigin: string | null;
  pinnedAt: number;
}

export interface PinStore {
  get(site: string, tool: string): Promise<PinnedDef | null>;
  /**
   * Every pin, read once: a lookup answering as `get` would at the time of the read (a malformed
   * pin throws PIN_STORE_CORRUPTED when it is looked up). For work over many tools (a scan), so
   * the store's one entry is not read once per tool.
   */
  snapshot(): Promise<(site: string, tool: string) => PinnedDef | null>;
  put(site: string, tool: string, p: PinnedDef): Promise<void>;
  /** The pins of `site` (every site when not given), sorted by site then tool, at most `limit`. */
  list(site?: string, limit?: number): Promise<PinView[]>;
  /**
   * Removes the pin of `tool` on `site`, or every pin of `site` when no tool is named; resolves to how
   * many were removed. The tool's next registration is pinned again (trust on first use).
   */
  remove(site: string, tool?: string): Promise<number>;
}

/** Pins `list` returns when no limit is given. */
export const PIN_LIST_DEFAULT_LIMIT = 2000;

/**
 * Scheme + host + port of the owner script URL. A value that is not a URL with an origin is used
 * whole: an opaque owner such as a `data:` URL therefore hashes its whole URL.
 */
export function toOrigin(owner: string | null): string | null {
  if (owner === null) return null;
  try {
    const origin = new URL(owner).origin;
    return origin === 'null' ? owner : origin;
  } catch {
    return owner;
  }
}

/** Pin hashing canonicalises the definition to this many nested arrays/objects (the definition object included). */
export const PIN_MAX_DEPTH = 256;

/**
 * SHA-256 hex of the canonical JSON of the definition (name, description, inputSchema, annotations)
 * and the owner script's origin. Never rejects on hostile input: the text is `markedCanonicalJson`
 * with PIN_MAX_DEPTH, so within the cap it is exactly `canonicalJson` of the definition, and a part
 * nested past the cap or cyclic is replaced by a raw marker (`#over-cap#`, `#cycle#`, `#not-json#`)
 * that cannot occur in real JSON. The hash is therefore deterministic, and still changes when any
 * part within the cap changes (name, description, annotations, owner origin, the schema down to
 * the cap); only changes below the cap go unnoticed.
 */
export async function pinHash(tool: ToolSnapshot, ownerOrigin: string | null): Promise<string> {
  const { text } = markedCanonicalJson(
    {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
      ownerOrigin: toOrigin(ownerOrigin),
    },
    PIN_MAX_DEPTH,
  );
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** The pin of (site, tool) in a stored map, its legacy key as a fallback; throws on a malformed pin. */
function lookup(map: PinMap, site: string, tool: string): PinnedDef | null {
  const legacy = legacySiteKey(site);
  const key = [pinKey(site, tool), ...(legacy === null ? [] : [pinKey(legacy, tool)])].find((k) => Object.hasOwn(map, k));
  if (key === undefined) return null;
  const p = map[key];
  if (!isPinnedDef(p)) throw new Error(PIN_STORE_CORRUPTED);
  return p;
}

function pinKey(site: string, tool: string): string {
  return `${site}|${tool}`;
}

/**
 * A stored key as (site, tool), the site in today's `siteKey` form: a pin stored for a dotted
 * host (`example.test.`, before `siteKey` dropped the dot) belongs to the plain site. Hosts cannot
 * hold `|`, so the site is everything before the first one. Null for a key with no `|`.
 */
function splitKey(key: string): { site: string; tool: string; legacy: boolean } | null {
  const bar = key.indexOf('|');
  if (bar <= 0) return null;
  const stored = key.slice(0, bar);
  const tool = key.slice(bar + 1);
  const plain = plainSiteKey(stored);
  return plain === null ? { site: stored, tool, legacy: false } : { site: plain, tool, legacy: true };
}

const listLimit = (limit: number | undefined): number => (limit === undefined ? PIN_LIST_DEFAULT_LIMIT : Number.isSafeInteger(limit) && limit > 0 ? limit : 0);
const byPlace = (a: PinView, b: PinView): number => (a.site < b.site ? -1 : a.site > b.site ? 1 : a.tool < b.tool ? -1 : a.tool > b.tool ? 1 : 0);

/**
 * The listed pins of `entries` (key, stored value), the plain key winning over its legacy twin;
 * entries that are not pins are left out.
 */
function listOf(entries: Iterable<[string, unknown]>, site: string | undefined, limit: number | undefined): PinView[] {
  const found = new Map<string, { view: PinView; legacy: boolean }>();
  for (const [key, value] of entries) {
    const at = splitKey(key);
    if (at === null || (site !== undefined && at.site !== site) || !isPinnedDef(value)) continue;
    const id = pinKey(at.site, at.tool);
    const had = found.get(id);
    if (had !== undefined && !had.legacy) continue;
    found.set(id, { view: { site: at.site, tool: at.tool, ownerOrigin: value.ownerOrigin, pinnedAt: value.pinnedAt }, legacy: at.legacy });
  }
  return [...found.values()].map((f) => f.view).sort(byPlace).slice(0, listLimit(limit));
}

/** How many pins `keys` hold: a plain key and its legacy twin are one pin. */
function pinCount(keys: string[]): number {
  return new Set(keys.map((k) => {
    const at = splitKey(k)!;
    return pinKey(at.site, at.tool);
  })).size;
}

/** The stored keys `remove(site, tool)` deletes: the plain and the legacy form of each. */
function keysToRemove(keys: Iterable<string>, site: string, tool: string | undefined): string[] {
  const out: string[] = [];
  for (const key of keys) {
    const at = splitKey(key);
    if (at !== null && at.site === site && (tool === undefined || at.tool === tool)) out.push(key);
  }
  return out;
}

function isPinnedDef(v: unknown): v is PinnedDef {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as PinnedDef;
  return (
    typeof p.hash === 'string' &&
    typeof p.tool === 'object' &&
    p.tool !== null &&
    typeof p.pinnedAt === 'number' &&
    (p.ownerOrigin === null || typeof p.ownerOrigin === 'string')
  );
}

/** A stored pin with the owner reduced to its origin, so stored pins never hold a script path. */
function normalised(p: PinnedDef): PinnedDef {
  return { ...p, ownerOrigin: toOrigin(p.ownerOrigin) };
}

/**
 * Thrown when stored pins are malformed. Reading that as "no pin" would silently re-pin whatever
 * the page registers now, so it fails like any storage failure (the engine fails open).
 */
export const PIN_STORE_CORRUPTED = 'pin store corrupted';

type PinMap = Record<string, PinnedDef>;

/** All pins in one `chrome.storage` entry (`STORAGE_KEYS.pins`), a map keyed `${site}|${tool}`. */
export function storagePinStore(area: chrome.storage.StorageArea): PinStore {
  const read = async (): Promise<PinMap> => {
    const got = (await area.get(STORAGE_KEYS.pins)) as Record<string, unknown>;
    const map = got[STORAGE_KEYS.pins];
    if (map === undefined) return {};
    if (typeof map !== 'object' || map === null || Array.isArray(map)) throw new Error(PIN_STORE_CORRUPTED);
    return map as PinMap;
  };
  // Writes are read-modify-write of one entry: run them one at a time so none is lost.
  let writes: Promise<unknown> = Promise.resolve();
  return {
    async get(site, tool) {
      return lookup(await read(), site, tool);
    },
    async snapshot() {
      const map = await read();
      return (site, tool) => lookup(map, site, tool);
    },
    put(site, tool, p) {
      const next = writes.then(async () => {
        const map = await read();
        map[pinKey(site, tool)] = normalised(p);
        await area.set({ [STORAGE_KEYS.pins]: map });
      });
      writes = next.catch(() => undefined);
      return next;
    },
    async list(site, limit) {
      return listOf(Object.entries(await read()), site, limit);
    },
    remove(site, tool) {
      const next = writes.then(async () => {
        const map = await read();
        const gone = keysToRemove(Object.keys(map), site, tool);
        if (gone.length === 0) return 0;
        for (const k of gone) delete map[k];
        await area.set({ [STORAGE_KEYS.pins]: map });
        return pinCount(gone);
      });
      writes = next.catch(() => undefined);
      return next;
    },
  };
}

export function memoryPinStore(): PinStore {
  const map = new Map<string, PinnedDef>();
  return {
    async get(site, tool) {
      const p = map.get(pinKey(site, tool));
      return p ? structuredClone(p) : null;
    },
    async snapshot() {
      const copy = new Map(structuredClone([...map]));
      return (site, tool) => copy.get(pinKey(site, tool)) ?? null;
    },
    async put(site, tool, p) {
      map.set(pinKey(site, tool), structuredClone(normalised(p)));
    },
    async list(site, limit) {
      return listOf(map, site, limit);
    },
    async remove(site, tool) {
      const gone = keysToRemove(map.keys(), site, tool);
      for (const k of gone) map.delete(k);
      return pinCount(gone);
    },
  };
}
