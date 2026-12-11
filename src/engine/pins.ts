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

export interface PinnedDef {
  hash: string;
  tool: ToolSnapshot;
  ownerOrigin: string | null;
  pinnedAt: number;
}

export interface PinStore {
  get(site: string, tool: string): Promise<PinnedDef | null>;
  put(site: string, tool: string, p: PinnedDef): Promise<void>;
}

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

function pinKey(site: string, tool: string): string {
  return `${site}|${tool}`;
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
      const map = await read();
      const key = pinKey(site, tool);
      if (!Object.hasOwn(map, key)) return null;
      const p = map[key];
      if (!isPinnedDef(p)) throw new Error(PIN_STORE_CORRUPTED);
      return p;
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
  };
}

export function memoryPinStore(): PinStore {
  const map = new Map<string, PinnedDef>();
  return {
    async get(site, tool) {
      const p = map.get(pinKey(site, tool));
      return p ? structuredClone(p) : null;
    },
    async put(site, tool, p) {
      map.set(pinKey(site, tool), structuredClone(normalised(p)));
    },
  };
}
