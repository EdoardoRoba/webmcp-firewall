import { P, bare, getterIn } from './pristine';

/*
 * Best-effort patch of fresh same-origin realms the content script does not reach (spike item 4).
 *
 * Chrome injects the hook synchronously into plain about:blank frames (also after document.open)
 * and into window.open popups, so those realms patch themselves. Realms with no content script are
 * sandboxed frames without allow-scripts and srcdoc frames before their document commits. A page
 * can take such a realm's unpatched ModelContext.prototype.registerTool and apply it to this
 * document's modelContext. This file wraps the getters that hand such realms out, so the first time
 * a realm is reached through one of them `patchRealm` installs the hook's patches in it, before the
 * getter returns.
 *
 * Wrapped (each getter or method is replaced by a Proxy of the native one: same name, length and
 * toString; property attributes kept):
 *   - HTMLIFrameElement / HTMLFrameElement / HTMLObjectElement .contentWindow and .contentDocument
 *   - window.open (the returned popup; Chrome already hooks it, so this is normally a no-op)
 *
 * NOT covered (reconciliation is the control for these; the engine sees the tool in native
 * getTools() but never saw it registered):
 *   - `window[n]` / `frames[n]` / `window.frames[n]` / named frame access (`window.someName`):
 *     indexed and named access on Window is exotic and cannot be intercepted from JS.
 *   - realms reached through objects already inside another realm: `event.source`/`MessageEvent`,
 *     `opener`, `parent`/`top` of a child, `Document.defaultView` of a document obtained elsewhere,
 *     `getSVGDocument()` of embed/object/iframe.
 *   - a realm the page reached first by an uncovered route and tampered with (its later patch
 *     through a covered getter reads its globals as the page left them), or one where the page made
 *     ModelContext.prototype.registerTool non-configurable itself (read as "already hooked").
 *   - side-effect watching (fetch/XHR/storage/beacon) in a patched child realm: only registration,
 *     calls and declarative forms are patched there.
 *   - cross-origin frames: they run their own hook; access throws and is handled as data.
 *
 * "Already patched" is tracked per document in a WeakSet (captured methods): a navigation keeps the
 * WindowProxy but brings a new document, and usually a new realm. A realm whose registerTool is
 * already non-configurable (its own hook, or a previous patch) is left alone.
 */

type Fn = (...a: unknown[]) => unknown;

const ProxyCtor = Proxy;
const WeakSetCtor = WeakSet;
const weakHas = WeakSetCtor.prototype.has;
const weakAdd = WeakSetCtor.prototype.add;

function ownValue(o: object, key: string): unknown {
  const d = P.getOwnDescriptor(o, key);
  return d === undefined ? undefined : d.value;
}

function protoOf(win: object, name: string): object | null {
  const ctor = ownValue(win, name);
  if (typeof ctor !== 'function') return null;
  const proto = ownValue(ctor, 'prototype');
  return typeof proto === 'object' && proto !== null ? proto : null;
}

/** True if the realm needs no patch: no WebMCP there, or registerTool is already locked. Throws cross-origin. */
function alreadyHooked(w: object): boolean {
  const proto = protoOf(w, 'ModelContext');
  if (proto === null) return true;
  const d = P.getOwnDescriptor(proto, 'registerTool');
  return d === undefined || d.configurable !== true;
}

export function installFrameGetterWrap(win: Window, patchRealm: (w: Window) => void): void {
  const seen = new WeakSetCtor<object>();
  const defaultView = getterIn(protoOf(win, 'Document'), 'defaultView');

  const visitWindow = (w: unknown): void => {
    try {
      if (typeof w !== 'object' || w === null || w === win) return;
      // `document` is an own non-configurable accessor of every Window; cross-origin, this throws.
      const dd = P.getOwnDescriptor(w, 'document');
      if (dd === undefined || typeof dd.get !== 'function') return;
      const doc = P.apply(dd.get as Fn, w, []);
      if (typeof doc !== 'object' || doc === null) return;
      if (P.apply(weakHas as Fn, seen, [doc]) === true) return;
      P.apply(weakAdd as Fn, seen, [doc]);
      if (alreadyHooked(w)) return;
      patchRealm(w as Window);
    } catch {
      // cross-origin or a realm the patch could not handle: reconciliation is the control
    }
  };

  const visitDocument = (d: unknown): void => {
    try {
      if (typeof d !== 'object' || d === null || defaultView === null) return;
      visitWindow(defaultView(d));
    } catch {
      // not a document
    }
  };

  /** Replaces a getter (or a method) with a Proxy that calls native, then visits the result. */
  const wrap = (obj: object | null, key: string, visit: (r: unknown) => void, method: boolean): void => {
    if (obj === null) return;
    const d = P.getOwnDescriptor(obj, key);
    if (d === undefined) return;
    const original = method ? d.value : d.get;
    if (typeof original !== 'function') return;
    const proxy = new ProxyCtor(
      original as Fn,
      bare({
        apply(target: Fn, thisArg: unknown, args: unknown[]): unknown {
          const result = P.apply(target, thisArg, args);
          visit(result);
          return result;
        },
      }),
    );
    if (method) P.defineProperty(obj, key, { value: proxy, writable: d.writable, enumerable: d.enumerable, configurable: d.configurable });
    else P.defineProperty(obj, key, { get: proxy, set: d.set, enumerable: d.enumerable, configurable: d.configurable });
  };

  const frameProtos = [protoOf(win, 'HTMLIFrameElement'), protoOf(win, 'HTMLFrameElement'), protoOf(win, 'HTMLObjectElement')];
  for (let i = 0; i < 3; i++) {
    const proto = frameProtos[i] as object | null;
    wrap(proto, 'contentWindow', visitWindow, false);
    wrap(proto, 'contentDocument', visitDocument, false);
  }
  wrap(win, 'open', visitWindow, true);
}
