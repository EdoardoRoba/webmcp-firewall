import { installDecoyToolFilter } from './decoys';
import { installFormGuard, type FormGuardDeps } from './forms';
import { P, getterIn, wrapNative } from './pristine';
import { installRegistrationPatches, type DecoyGate, type HookDeps, type RegistrationPatches } from './register';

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
 * Wrapped, in this window and (recursively) in every realm patched through here, so that a patched
 * child's own native getters cannot be taken and applied to another frame element:
 *   - HTMLIFrameElement / HTMLFrameElement / HTMLObjectElement .contentWindow and .contentDocument
 *   - window.open (the returned popup; Chrome already hooks it, so this is normally a no-op)
 * Each is replaced by a Proxy of the native one (wrapNative: name, length, attributes kept).
 *
 * NOT covered (reconciliation is the control for these: the engine sees the tool in native
 * getTools() but never saw it registered):
 *   - `window[n]` / `frames[n]` / named frame access (`window.someName`), in any realm: indexed and
 *     named access on Window is exotic and cannot be intercepted from JS.
 *   - realms reached through other objects: `MessageEvent.source`, `opener`, `parent`/`top` seen
 *     from a child, `Document.defaultView` of a document obtained another way (e.g. through
 *     `window[n].document`), `getSVGDocument()` of embed/object/iframe.
 *   - the getters of a realm reached first through an uncovered route: those stay native, so from
 *     there the page can reach further unpatched realms. Likewise a realm the page tampered with
 *     before its patch (its globals are read as the page left them), or one where the page made
 *     ModelContext.prototype.registerTool non-configurable itself (read as "already hooked").
 *   - side-effect watching (fetch/XHR/storage/beacon) in a patched child realm: only registration,
 *     calls, declarative forms and these getters are patched there.
 *   - cross-origin frames: they run their own hook; access throws and is handled as data.
 *
 * "Already patched" is tracked per document in one WeakSet (captured methods) shared by all
 * windows: a navigation keeps the WindowProxy but brings a new document, and usually a new realm.
 * A realm whose registerTool is already non-configurable (its own hook, or a previous patch) is
 * left alone.
 *
 * A patched child realm gets prototype patches only: its `document.modelContext` (and
 * `navigator.modelContext`) is never read, so it gets no instance pins and no `toolchange` rescan
 * of the form guard. Such a realm is often the initial empty document of a frame whose real
 * document is about to commit (an `<iframe srcdoc>` reached right after insertion). Creating that
 * document's ModelContext makes Chrome 158 kill the renderer on many loads ("bad IPC message,
 * reason 346", RFHI_WEBMCP_DUPLICATE_BIND), with or without this extension and without any
 * DevTools client. A page can still do that to itself; the hook must not do it on its behalf. The
 * instance pins only stop shadowing on the instance, which gives a page nothing it cannot already
 * do with an unpatched realm's registerTool (the uncovered routes above).
 */

type Fn = (...a: unknown[]) => unknown;

const WeakSetCtor = WeakSet;
const weakHas = WeakSetCtor.prototype.has;
const weakAdd = WeakSetCtor.prototype.add;
/** Documents whose realm was visited (patched or found hooked), across every wrapped window. */
const seen = new WeakSetCtor<object>();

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

/** The document of a same-origin window, through its own non-configurable accessor; throws cross-origin. */
function documentOf(w: object): unknown {
  const dd = P.getOwnDescriptor(w, 'document');
  if (dd === undefined || typeof dd.get !== 'function') return null;
  return P.apply(dd.get as Fn, w, []);
}

export function installFrameGetterWrap(win: Window, patchRealm: (w: Window) => void): void {
  const defaultView = getterIn(protoOf(win, 'Document'), 'defaultView');

  const visitWindow = (w: unknown): void => {
    try {
      if (typeof w !== 'object' || w === null || w === win) return;
      const doc = documentOf(w);
      if (typeof doc !== 'object' || doc === null) return;
      if (P.apply(weakHas as Fn, seen, [doc]) === true) return;
      P.apply(weakAdd as Fn, seen, [doc]);
      if (alreadyHooked(w)) return;
      try {
        patchRealm(w as Window);
      } catch {
        // the child's getters are still wrapped below
      }
      installFrameGetterWrap(w as Window, patchRealm);
    } catch {
      // cross-origin or a realm the patch could not handle: reconciliation is the control
    }
  };

  const visitDocument = (d: unknown): void => {
    if (typeof d !== 'object' || d === null || defaultView === null) return;
    visitWindow(defaultView(d));
  };

  const elementProtos = [protoOf(win, 'HTMLIFrameElement'), protoOf(win, 'HTMLFrameElement'), protoOf(win, 'HTMLObjectElement')];
  for (let i = 0; i < 3; i++) {
    const proto = elementProtos[i] as object | null;
    wrapNative(proto, 'contentWindow', 'getter', visitWindow);
    wrapNative(proto, 'contentDocument', 'getter', visitDocument);
  }
  wrapNative(win, 'open', 'method', visitWindow);
}

/** The parent's decoys, as a child realm needs them: it never gets decoys of its own. */
export interface ChildDecoys {
  /** The parent's registration patches: a child realm's registerTool of a decoy's name on the parent's modelContext retires the decoy first. */
  parent: RegistrationPatches | null;
  gate: DecoyGate | null;
  /** The parent's window: its live decoys are what the child's getTools hides from the site's own scripts. */
  top: Window;
  ownOrigin: string;
}

/**
 * The patch `installFrameGetterWrap` applies to a fresh same-origin child realm: the registration
 * patches, the form guard and (with `decoys`) the getTools filter for the parent's decoys,
 * prototypes only (see the header). Failures are swallowed (a page can provoke them):
 * reconciliation is the control. A realm this patcher reaches routes its registrations' yield and
 * toolchange accounting to the parent through `parent` (a closure, never a page-visible property).
 *
 * Accepted limitation (decoys): a same-origin iframe whose document loaded with its own injected
 * hook is a separate hook instance; nothing links it to the top hook except page-visible state,
 * which the hook never uses. So that iframe's realm registering a decoy's name on the top
 * modelContext is refused as a duplicate while the decoy holds the name (the site can register it
 * from the top document instead), its own getTools on the top modelContext lists the decoys (its UI
 * may show them), and its registrations on the top modelContext count as unexplained toolchanges
 * (a verification follows, at most once per VERIFY_MIN_MS).
 */
export function childRealmPatcher(hookDeps: HookDeps, formDeps: FormGuardDeps, decoys: ChildDecoys | null = null): (w: Window) => void {
  return (w) => {
    try {
      installRegistrationPatches(w as Window & typeof globalThis, hookDeps, 'child', decoys === null ? null : decoys.parent);
    } catch {
      // see above
    }
    try {
      if (decoys !== null) installDecoyToolFilter(w, decoys.gate, decoys.ownOrigin, { top: decoys.top });
    } catch {
      // see above
    }
    try {
      installFormGuard(w, formDeps, 'child');
    } catch {
      // see above
    }
  };
}
