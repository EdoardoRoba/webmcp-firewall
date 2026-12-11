/** In-memory `chrome.storage.StorageArea` for unit tests: values are deep-copied in and out, like the real one. */
export interface FakeStorageArea {
  area: chrome.storage.StorageArea;
  /** The raw stored data, for assertions. */
  data: Map<string, unknown>;
  /** When set, every call rejects with this error. */
  failWith: Error | null;
}

export function fakeStorageArea(): FakeStorageArea {
  const data = new Map<string, unknown>();
  const fake: FakeStorageArea = { area: null as unknown as chrome.storage.StorageArea, data, failWith: null };
  const check = () => {
    if (fake.failWith) throw fake.failWith;
  };
  const keysOf = (keys: unknown): string[] => {
    if (keys === null || keys === undefined) return [...data.keys()];
    if (typeof keys === 'string') return [keys];
    if (Array.isArray(keys)) return keys as string[];
    return Object.keys(keys as object);
  };
  const area = {
    async get(keys?: unknown) {
      check();
      const out: Record<string, unknown> = {};
      for (const k of keysOf(keys)) if (data.has(k)) out[k] = structuredClone(data.get(k));
      return out;
    },
    async set(items: Record<string, unknown>) {
      check();
      for (const [k, v] of Object.entries(items)) data.set(k, structuredClone(v));
    },
    async remove(keys: string | string[]) {
      check();
      for (const k of typeof keys === 'string' ? [keys] : keys) data.delete(k);
    },
    async clear() {
      check();
      data.clear();
    },
  };
  fake.area = area as unknown as chrome.storage.StorageArea;
  return fake;
}
