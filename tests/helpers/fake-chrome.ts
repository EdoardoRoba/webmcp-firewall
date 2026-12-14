/** In-memory `chrome.storage.StorageArea` for unit tests: values are deep-copied in and out, like the real one. */
export interface FakeStorageArea {
  area: chrome.storage.StorageArea;
  /** The raw stored data, for assertions. */
  data: Map<string, unknown>;
  /** When set, every call rejects with this error. */
  failWith: Error | null;
}

const utf8 = (s: string): string => new TextDecoder().decode(new TextEncoder().encode(s));
/** `v` as the real store gives it back: JSON, with every string (keys too) through UTF-8. */
function throughUtf8(v: unknown): unknown {
  const walk = (x: unknown): unknown => {
    if (typeof x === 'string') return utf8(x);
    if (Array.isArray(x)) return x.map(walk);
    if (typeof x === 'object' && x !== null) return Object.fromEntries(Object.entries(x).map(([k, y]) => [utf8(k), walk(y)]));
    return x;
  };
  return walk(JSON.parse(JSON.stringify(v) ?? 'null'));
}

/** The error a read-only area's `set`, `remove` and `clear` reject with. */
export const READ_ONLY_ERROR = 'This is a read-only store.';

/**
 * `readOnly`: like `chrome.storage.managed`, the extension can read it but every write rejects;
 * tests fill it through `data`. `utf8`: like the real store, values go through JSON in UTF-8, so a
 * lone surrogate comes back as U+FFFD.
 */
export function fakeStorageArea(opts: { readOnly?: boolean; utf8?: boolean } = {}): FakeStorageArea {
  const data = new Map<string, unknown>();
  const fake: FakeStorageArea = { area: null as unknown as chrome.storage.StorageArea, data, failWith: null };
  const check = () => {
    if (fake.failWith) throw fake.failWith;
  };
  const writable = () => {
    check();
    if (opts.readOnly === true) throw new Error(READ_ONLY_ERROR);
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
      writable();
      for (const [k, v] of Object.entries(items)) data.set(k, opts.utf8 === true ? throughUtf8(v) : structuredClone(v));
    },
    async remove(keys: string | string[]) {
      writable();
      for (const k of typeof keys === 'string' ? [keys] : keys) data.delete(k);
    },
    async clear() {
      writable();
      data.clear();
    },
    /** Chrome 130+ `StorageArea.getKeys`. */
    async getKeys() {
      check();
      return [...data.keys()];
    },
  };
  fake.area = area as unknown as chrome.storage.StorageArea;
  return fake;
}

/** A fake `chrome.runtime.Port`; `deliver` plays the worker sending, `disconnect` plays the worker going away. */
export interface FakePort {
  port: chrome.runtime.Port;
  name: string;
  /** Everything the extension side posted on this port. */
  posted: unknown[];
  deliver(msg: unknown): void;
  disconnect(): void;
}

/** A fake `chrome.runtime` with `connect` only. Set `failConnect` to make the next `connect` throw. */
export interface FakeRuntime {
  runtime: { connect(info: { name: string }): chrome.runtime.Port; readonly lastError: undefined };
  ports: FakePort[];
  failConnect: boolean;
  /** Every message posted on any port, in order. */
  allPosted(): unknown[];
}

function fakeEvent<F extends (...a: never[]) => void>() {
  const listeners: F[] = [];
  return {
    listeners,
    event: {
      addListener: (fn: F) => listeners.push(fn),
      removeListener: (fn: F) => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      },
      hasListener: (fn: F) => listeners.includes(fn),
    },
  };
}

export function fakeRuntime(): FakeRuntime {
  const fake: FakeRuntime = {
    runtime: null as unknown as FakeRuntime['runtime'],
    ports: [],
    failConnect: false,
    allPosted: () => fake.ports.flatMap((p) => p.posted),
  };
  fake.runtime = {
    lastError: undefined,
    connect(info) {
      if (fake.failConnect) throw new Error('Extension context invalidated.');
      const onMessage = fakeEvent<(msg: unknown, port: chrome.runtime.Port) => void>();
      const onDisconnect = fakeEvent<(port: chrome.runtime.Port) => void>();
      let connected = true;
      const fp: FakePort = {
        port: null as unknown as chrome.runtime.Port,
        name: info.name,
        posted: [],
        deliver(msg) {
          for (const fn of [...onMessage.listeners]) fn(structuredClone(msg), fp.port);
        },
        disconnect() {
          connected = false;
          for (const fn of [...onDisconnect.listeners]) fn(fp.port);
        },
      };
      fp.port = {
        name: info.name,
        postMessage(msg: unknown) {
          if (!connected) throw new Error('Attempting to use a disconnected port object');
          fp.posted.push(structuredClone(msg));
        },
        disconnect() {
          connected = false;
        },
        onMessage: onMessage.event,
        onDisconnect: onDisconnect.event,
      } as unknown as chrome.runtime.Port;
      fake.ports.push(fp);
      return fp.port;
    },
  };
  return fake;
}
