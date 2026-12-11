/**
 * Tool pinning, trust on first use, per (site, tool name). Spec §6: the pin hash covers the
 * definition the page registered (the original description, before directive stripping) and the
 * origin of the script that registered it, so a redeploy with new hashed bundle names keeps the pin.
 *
 * Store calls never throw synchronously: a storage failure is a rejected promise, which the engine
 * turns into fail-open.
 */
import { canonicalJson } from '../shared/canonical';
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

/** Scheme + host + port of a script URL; a value that is not a URL with an origin is used as given. */
function toOrigin(owner: string | null): string | null {
  if (owner === null) return null;
  try {
    const origin = new URL(owner).origin;
    return origin === 'null' ? owner : origin;
  } catch {
    return owner;
  }
}

/** SHA-256 hex of the canonical JSON of the definition and the owner script's origin. */
export async function pinHash(tool: ToolSnapshot, ownerOrigin: string | null): Promise<string> {
  const text = canonicalJson({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: tool.annotations,
    ownerOrigin: toOrigin(ownerOrigin),
  });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function pinKey(site: string, tool: string): string {
  return `${site}|${tool}`;
}

function isPinnedDef(v: unknown): v is PinnedDef {
  return typeof v === 'object' && v !== null && typeof (v as PinnedDef).hash === 'string';
}

type PinMap = Record<string, PinnedDef>;

/** All pins in one `chrome.storage` entry (`STORAGE_KEYS.pins`), a map keyed `${site}|${tool}`. */
export function storagePinStore(area: chrome.storage.StorageArea): PinStore {
  const read = async (): Promise<PinMap> => {
    const got = (await area.get(STORAGE_KEYS.pins)) as Record<string, unknown>;
    const map = got[STORAGE_KEYS.pins];
    return typeof map === 'object' && map !== null && !Array.isArray(map) ? (map as PinMap) : {};
  };
  // Writes are read-modify-write of one entry: run them one at a time so none is lost.
  let writes: Promise<unknown> = Promise.resolve();
  return {
    async get(site, tool) {
      const p = (await read())[pinKey(site, tool)];
      return isPinnedDef(p) ? p : null;
    },
    put(site, tool, p) {
      const next = writes.then(async () => {
        const map = await read();
        map[pinKey(site, tool)] = p;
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
      map.set(pinKey(site, tool), structuredClone(p));
    },
  };
}
