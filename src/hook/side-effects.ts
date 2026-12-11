import { captureStack, hasOwnFrame, stackTampered } from './attribution';
import { P, bare, dict } from './pristine';

/*
 * Side-effect watch (spec §5): a tool that claims readOnlyHint must not write. While at least one
 * read-only call is in flight, each wrapped write API checks whether the page's execute of a
 * read-only call is on the stack (sync, or after an `await` through V8 async stack frames). Writes
 * from timers or event handlers the execute scheduled carry no such frame and are not reported.
 *
 * What counts as a write (controller ruling): every storage write and every sendBeacon; fetch and
 * XHR whose method is not GET/HEAD, or whose URL is cross-origin to the document. A same-origin
 * GET/HEAD (a read-only tool loading its data) is not a write. Anything that cannot be classified
 * counts as a write.
 *
 * Only the execute of a read-only call runs inside the frame named READ_ONLY_FRAME (./register),
 * so writes from a concurrent tool that makes no read-only claim are never pinned on a read-only one.
 * If the page froze Error.stackTraceLimit (no genuine stack), a write is reported against every
 * read-only call in flight, as ambiguous.
 *
 * Best effort: a page can reach unwrapped copies of these APIs (e.g. from a frame realm whose own
 * hook watches its own calls), or replace the wrappers before calling.
 *
 * Wraps at injection with Proxy (name, length and native toString kept) and keeps each property's
 * attributes, so pages that wrap fetch themselves still can. Always calls through, with the original
 * `this` and arguments; a failure in the check is swallowed. Built-ins used at call time are
 * captured at installation, before any page script.
 */

/** Name of the function around the page's execute of a read-only call. */
export const READ_ONLY_FRAME = 'webmcpFirewallExecute';

export type Effect = 'storage' | 'fetch' | 'xhr' | 'beacon';

export interface SideEffectWatch {
  begin(callId: string, regId: string): void;
  end(callId: string): void;
}

type Fn = (...a: unknown[]) => unknown;

/** The getter for `key` on `proto` or its prototypes, resolved now (at installation). */
function getterOf(proto: object | undefined, key: string): ((self: unknown) => unknown) | null {
  let o: object | null = proto === undefined ? null : proto;
  for (let depth = 0; depth < 8 && o !== null; depth++) {
    const d = P.getOwnDescriptor(o, key);
    if (d !== undefined) {
      const get = d.get;
      return get === undefined ? null : (self) => P.apply(get, self, []);
    }
    o = P.getPrototypeOf(o);
  }
  return null;
}

/** True for GET or HEAD in any letter case (fetch and XHR normalise these). */
function isReadMethod(m: string): boolean {
  const word = m.length === 3 ? 'get' : m.length === 4 ? 'head' : '';
  if (word === '') return false;
  for (let i = 0; i < m.length; i++) {
    const c = m[i] as string;
    const lower = word[i] as string;
    if (c !== lower && c !== upperOf(lower)) return false;
  }
  return true;
}

function upperOf(c: string): string {
  switch (c) {
    case 'g':
      return 'G';
    case 'e':
      return 'E';
    case 't':
      return 'T';
    case 'h':
      return 'H';
    case 'a':
      return 'A';
    case 'd':
      return 'D';
    default:
      return c;
  }
}

export function installSideEffectWatch(
  win: Window & typeof globalThis,
  report: (callId: string, regId: string, effect: Effect, ambiguous: boolean) => void,
): SideEffectWatch {
  /** callId → regId of read-only calls in flight. */
  const inFlight = dict<string>();
  let count = 0;

  // ---- captures for classifying requests --------------------------------------------------------
  const doc = win.document;
  const URLCtor = win.URL;
  const urlOrigin = getterOf(URLCtor === undefined ? undefined : URLCtor.prototype, 'origin');
  const baseUri = getterOf(win.Node === undefined ? undefined : win.Node.prototype, 'baseURI');
  // `origin` is an own accessor of the global in Chrome; the page can replace the property
  // ([Replaceable]) but not the getter captured here.
  const windowOrigin = getterOf(win, 'origin') ?? getterOf(win.Window === undefined ? undefined : win.Window.prototype, 'origin');
  const requestMethod = getterOf(win.Request === undefined ? undefined : win.Request.prototype, 'method');
  const requestUrl = getterOf(win.Request === undefined ? undefined : win.Request.prototype, 'url');
  const WeakMapCtor = win.WeakMap;
  const weakGet = WeakMapCtor.prototype.get;
  const weakSet = WeakMapCtor.prototype.set;
  /** XMLHttpRequest → its open() method and URL, or null when open() could not be read. */
  const xhrTargets = new WeakMapCtor<object, { method: string; url: string } | null>();

  const documentOrigin = (): string => {
    if (windowOrigin !== null) return windowOrigin(win) as string;
    if (urlOrigin === null) throw new P.ErrorCtor('no origin');
    return urlOrigin(new URLCtor(P.documentUrl(doc))) as string;
  };

  /** True only for a GET/HEAD to the document's own origin; throws when it cannot tell. */
  const isSameOriginRead = (method: string, url: string): boolean => {
    if (!isReadMethod(method)) return false;
    if (urlOrigin === null || baseUri === null) return false;
    const target = urlOrigin(new URLCtor(url, baseUri(doc) as string));
    return target === documentOrigin();
  };

  const fetchIsRead = (args: unknown[]): boolean => {
    const input = args.length > 0 ? args[0] : undefined;
    const init = args.length > 1 ? args[1] : undefined;
    let method = 'GET';
    let url: string;
    let isRequest = false;
    if (requestMethod !== null && requestUrl !== null && typeof input === 'object' && input !== null) {
      try {
        method = requestMethod(input) as string;
        url = requestUrl(input) as string;
        isRequest = true;
      } catch {
        // not a Request: converted to a string below, as fetch does
      }
    }
    if (!isRequest) url = P.toStringValue(input);
    if ((typeof init === 'object' || typeof init === 'function') && init !== null) {
      const m = (init as { method?: unknown }).method;
      if (m !== undefined) method = P.toStringValue(m);
    }
    return isSameOriginRead(method, url!);
  };

  const xhrIsRead = (xhr: unknown): boolean => {
    if (typeof xhr !== 'object' || xhr === null) return false;
    const t = P.apply(weakGet as Fn, xhrTargets, [xhr]) as { method: string; url: string } | null | undefined;
    return t !== undefined && t !== null && isSameOriginRead(t.method, t.url);
  };

  // ---- the check --------------------------------------------------------------------------------
  /** `isRead` (may throw: then it is a write) says whether this request is a same-origin read. */
  const check = (effect: Effect, isRead: (() => boolean) | null): void => {
    if (count === 0) return;
    try {
      const stack = captureStack();
      const tampered = stackTampered(stack);
      if (!tampered && !hasOwnFrame(stack, READ_ONLY_FRAME)) return;
      if (isRead !== null) {
        let read = false;
        try {
          read = isRead();
        } catch {
          read = false;
        }
        if (read) return;
      }
      const ids = P.keys(inFlight);
      const n = ids.length;
      const ambiguous = tampered || n > 1;
      for (let i = 0; i < n; i++) {
        const callId = ids[i] as string;
        const regId = inFlight[callId];
        if (regId !== undefined) report(callId, regId, effect, ambiguous);
      }
    } catch {
      // the write goes ahead unreported
    }
  };

  const wrap = (owner: object | undefined, key: string, trap: (target: Fn, thisArg: unknown, args: unknown[]) => unknown): void => {
    if (owner === undefined || owner === null) return;
    try {
      const d = P.getOwnDescriptor(owner, key);
      if (d === undefined || typeof d.value !== 'function') return;
      // A prototype-less handler: absent traps must not be found on a page-patched Object.prototype.
      const proxy = new Proxy(d.value as Fn, bare({ apply: trap }));
      P.defineProperty(owner, key, { value: proxy, writable: d.writable, enumerable: d.enumerable, configurable: d.configurable });
    } catch {
      // that API stays unwatched
    }
  };

  const always = (effect: Effect) => (target: Fn, thisArg: unknown, args: unknown[]): unknown => {
    check(effect, null);
    return P.apply(target, thisArg, args);
  };

  const storage = win.Storage === undefined ? undefined : win.Storage.prototype;
  wrap(storage, 'setItem', always('storage'));
  wrap(storage, 'removeItem', always('storage'));
  wrap(storage, 'clear', always('storage'));
  wrap(win.Navigator === undefined ? undefined : win.Navigator.prototype, 'sendBeacon', always('beacon'));
  wrap(win, 'fetch', (target, thisArg, args) => {
    check('fetch', () => fetchIsRead(args));
    return P.apply(target, thisArg, args);
  });
  const xhr = win.XMLHttpRequest === undefined ? undefined : win.XMLHttpRequest.prototype;
  wrap(xhr, 'open', (target, thisArg, args) => {
    const result = P.apply(target, thisArg, args);
    // Recorded after a successful open, as XHR itself does; unreadable arguments make it a write.
    if (typeof thisArg === 'object' && thisArg !== null) {
      let t: { method: string; url: string } | null = null;
      try {
        t = { method: P.toStringValue(args.length > 0 ? args[0] : undefined), url: P.toStringValue(args.length > 1 ? args[1] : undefined) };
      } catch {
        t = null;
      }
      try {
        P.apply(weakSet as Fn, xhrTargets, [thisArg, t]);
      } catch {
        // send() then finds no record: a write
      }
    }
    return result;
  });
  wrap(xhr, 'send', (target, thisArg, args) => {
    check('xhr', () => xhrIsRead(thisArg));
    return P.apply(target, thisArg, args);
  });

  return {
    begin(callId: string, regId: string): void {
      if (inFlight[callId] === undefined) count++;
      inFlight[callId] = regId;
    },
    end(callId: string): void {
      if (inFlight[callId] === undefined) return;
      delete inFlight[callId];
      count--;
    },
  };
}
