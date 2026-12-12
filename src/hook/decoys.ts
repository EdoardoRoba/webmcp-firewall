import { DECOY_TOOLS } from '../shared/decoys';
import { push } from '../shared/intrinsics';
import type { HookMessage } from '../shared/protocol';
import { captureChecked, hasOriginFrame } from './attribution';
import { P, bare, dict, fromWire, getterIn, lock, newPromise, toWire } from './pristine';
import type { DecoyGate, RegistrationPatches } from './register';

/*
 * Decoys ("trap tools", Task 16), hook side. Off by default; the engine's `config` message turns
 * them on for the top document of a tab. Each decoy of DECOY_TOOLS is registered once through
 * native registerTool (never through the page-facing patch), with objects the hook made from copies
 * taken when this module was evaluated (document_start, before any page script): the definition and
 * the options are prototype-less objects with own data properties only, the schema is a
 * prototype-less copy, the signal comes from the captured AbortController, and `execute` is the
 * hook's own gate (register.ts gatedExecute), which never runs page code. So a page that later
 * patches Object.prototype, Array.prototype, AbortController, Promise.prototype.then or JSON cannot
 * change what is registered, nor reach the gate's internals.
 *
 * A site's own tool always wins a decoy's name:
 *   - a name native already holds when `config` arrives: native refuses the decoy, which is skipped;
 *   - a page registering (or unregistering) that name later: register.ts calls `retire` first, which
 *     aborts the decoy and sends `unregister` before native sees the page's tool;
 *   - a retired name (or one native refused for any reason, the kill switch's `tools=()` included)
 *     is never registered again on this document.
 * `register` (with `decoy: true`) is sent only once native confirmed the registration; a failure
 * sends nothing at all, which is what "decoys off" looks like.
 *
 * Accepted: the page can remove or shadow decoys (unregisterTool, or a same-name tool registered
 * first); that is the same as decoys off. A site script can also tell decoys are there in other ways
 * (a third-party script sees them in getTools, timing, a registerTool name collision).
 *
 * getTools filter (installDecoyToolFilter): the site's own scripts do not see live decoys, so its UI
 * does not show them; assistants and other websites' scripts do (that is the point of a trap).
 */

interface Def {
  name: string;
  title: string;
  description: string;
  /** JSON of the input schema, copied at evaluation; parsed afresh into prototype-less objects for each registration. */
  schemaWire: string;
}

/** Copies of DECOY_TOOLS made at module evaluation. */
const DEFS: Def[] = ((): Def[] => {
  const out = bare<Def[]>([]);
  for (let i = 0; i < DECOY_TOOLS.length; i++) {
    const d = DECOY_TOOLS[i]!;
    push(out, bare({ name: d.name, title: d.title, description: d.description, schemaWire: toWire(d.inputSchema) }));
  }
  return out;
})();

/** The copy for a decoy name, or null. */
function defOf(name: string): Def | null {
  for (let i = 0; i < DEFS.length; i++) {
    const d = DEFS[i] as Def;
    if (d.name === name) return d;
  }
  return null;
}

interface Entry {
  def: Def;
  regId: string;
  controller: AbortController;
  /** pending: native not settled; live: native confirmed and `register` sent; gone: removed. */
  state: 'pending' | 'live' | 'gone';
}

export interface DecoyController extends DecoyGate {
  /** The engine's `config`. Idempotent: the relay re-sends it on every reconnect. Never throws. */
  onConfig(decoys: boolean): void;
}

export interface DecoyDeps {
  send(m: HookMessage): boolean;
  ids(): string;
  /** This document is the tab's top document (captured at injection). Decoys are registered there only. */
  isTop: boolean;
}

export function installDecoys(win: Window, patches: RegistrationPatches, deps: DecoyDeps): DecoyController {
  void win;
  const isTop = deps.isTop === true;
  const entries = dict<Entry>();
  /** Names never to register again on this document. */
  const retired = dict<true>();
  const send = (m: HookMessage): void => {
    try {
      deps.send(m);
    } catch {
      // no channel: the engine never hears of the decoy, so it cannot be a trap there
    }
  };

  const remove = (e: Entry): void => {
    const wasLive = e.state === 'live';
    e.state = 'gone';
    if (entries[e.def.name] === e) delete entries[e.def.name];
    try {
      P.abort(e.controller);
    } catch {
      // native keeps it until the page unloads; the engine drops it below
    }
    if (wasLive) send({ kind: 'unregister', regId: e.regId });
  };

  const add = (def: Def): void => {
    if (retired[def.name] === true || entries[def.name] !== undefined) return;
    const ac = P.newAbortController();
    if (ac === null) return;
    const regId = deps.ids();
    const e: Entry = bare({ def, regId, controller: ac.controller, state: 'pending' as Entry['state'] });
    entries[def.name] = e;
    const failed = (): void => {
      if (e.state !== 'pending') return;
      e.state = 'gone';
      if (entries[def.name] === e) delete entries[def.name];
      retired[def.name] = true;
      try {
        P.abort(e.controller);
      } catch {
        // nothing was registered
      }
    };
    let result: unknown;
    try {
      const nativeDef = bare({
        name: def.name,
        title: def.title,
        description: def.description,
        inputSchema: fromWire(def.schemaWire),
        execute: patches.gatedExecute(regId, def.name),
      });
      result = patches.registerNative(nativeDef, bare({ signal: ac.signal }));
    } catch {
      failed();
      return;
    }
    if (!P.isNativePromise(result)) {
      failed();
      return;
    }
    P.promiseThen(
      result,
      () => {
        if (e.state !== 'pending') return;
        e.state = 'live';
        send({
          kind: 'register',
          regId,
          tool: { name: def.name, title: def.title, description: def.description, inputSchema: fromWire(def.schemaWire), annotations: null },
          stripped: bare<string[]>([]),
          script: null,
          ok: true,
          decoy: true,
        });
      },
      failed,
    );
  };

  const controller: DecoyController = bare({
    onConfig(on: boolean): void {
      try {
        if (!isTop || patches.modelContext === null) return;
        for (let i = 0; i < DEFS.length; i++) {
          const def = DEFS[i] as Def;
          try {
            if (on === true) add(def);
            else {
              const e = entries[def.name];
              if (e !== undefined) remove(e);
            }
          } catch {
            // that decoy is absent
          }
        }
      } catch {
        // no decoys
      }
    },
    isLiveDecoy(name: string): boolean {
      const e = typeof name === 'string' ? entries[name] : undefined;
      return e !== undefined && e.state !== 'gone';
    },
    retire(name: string): void {
      if (typeof name !== 'string' || defOf(name) === null) return;
      retired[name] = true;
      const e = entries[name];
      if (e !== undefined) remove(e);
    },
    isDecoyRegId(regId: string): boolean {
      for (let i = 0; i < DEFS.length; i++) {
        const e = entries[(DEFS[i] as Def).name];
        if (e !== undefined && e.state !== 'gone' && e.regId === regId) return true;
      }
      return false;
    },
    isListed(name: string, description?: unknown): boolean {
      const e = typeof name === 'string' ? entries[name] : undefined;
      if (e === undefined || e.state === 'gone') return false;
      // With the decoy's own text, a pending one counts too: native may list it (and fire toolchange)
      // before its promise settles. Without a text to compare, only a confirmed one.
      return description === undefined ? e.state === 'live' : description === e.def.description;
    },
  });
  return controller;
}

function ownValue(o: object, key: string): unknown {
  const d = P.getOwnDescriptor(o, key);
  return d === undefined ? undefined : d.value;
}

export interface DecoyFilterOptions {
  /** The window whose decoys are hidden (the top window; a child realm passes its parent's). Default `win`. */
  top?: Window;
  /** Stack capture (tests stub it); default the hook's pristine capture. */
  capture?: () => { stack: string; tampered: boolean };
}

/**
 * Wraps `win`'s ModelContext.prototype.getTools at injection (a non-configurable Proxy, the `lock`
 * pattern). While no decoy is live it returns native's promise untouched. While one is, a caller
 * whose stack holds a frame of `ownOrigin` (the site's own scripts and inline code) gets a
 * hook-made promise of the list without the live decoys of the top window: entries whose name is a
 * live decoy, whose description is that decoy's and whose `window` is the top window. Nothing else
 * is ever removed. A stack the page cut short (stackTraceLimit) counts as the site's own. Every
 * value comes from pristine captures; the list is read through own descriptors and the `Tool`
 * getters, and nothing reads `document.modelContext` (child realms, frames.ts header).
 */
export function installDecoyToolFilter(win: Window, gate: DecoyGate | null, ownOrigin: string, opts: DecoyFilterOptions = {}): void {
  if (gate === null) return;
  const MC = ownValue(win, 'ModelContext');
  if (typeof MC !== 'function') return;
  const proto = ownValue(MC, 'prototype');
  if (typeof proto !== 'object' || proto === null) return;
  const top = opts.top ?? win;
  const capture = opts.capture ?? captureChecked;
  const ArrayCtor = ownValue(win, 'Array');
  const makeArray = (): unknown[] => (typeof ArrayCtor === 'function' ? (new (ArrayCtor as ArrayConstructor)() as unknown[]) : []);
  const T = ownValue(win, 'Tool');
  const toolProto = typeof T === 'function' ? (ownValue(T, 'prototype') as object | undefined) : undefined;
  const viewName = toolProto === undefined ? null : getterIn(toolProto, 'name');
  const viewWindow = toolProto === undefined ? null : getterIn(toolProto, 'window');
  const viewDescription = toolProto === undefined ? null : getterIn(toolProto, 'description');
  const names = bare<string[]>([]);
  for (let i = 0; i < DEFS.length; i++) push(names, (DEFS[i] as Def).name);

  const anyHeld = (): boolean => {
    for (let i = 0; i < names.length; i++) if (gate.isLiveDecoy(names[i] as string)) return true;
    return false;
  };

  /** True only for a view of a live decoy of the top window; anything unreadable is kept. */
  const isDecoyView = (v: unknown): boolean => {
    if (typeof v !== 'object' || v === null) return false;
    let name: unknown, owner: unknown, description: unknown;
    try {
      if (viewName !== null && viewWindow !== null && viewDescription !== null) {
        name = viewName(v);
        owner = viewWindow(v);
        description = viewDescription(v);
      } else {
        name = ownValue(v, 'name');
        owner = ownValue(v, 'window');
        description = ownValue(v, 'description');
      }
    } catch {
      return false;
    }
    return typeof name === 'string' && owner === top && typeof description === 'string' && gate.isListed(name, description);
  };

  const filtered = (list: unknown): unknown => {
    if (!P.isArray(list)) return list;
    const len = ownValue(list as object, 'length');
    const n = typeof len === 'number' ? len : 0;
    const out = makeArray();
    for (let i = 0; i < n; i++) {
      const v = ownValue(list as object, `${i}`);
      if (!isDecoyView(v)) push(out, v);
    }
    return out;
  };

  lock(proto, 'getTools', (target, thisArg, args) => {
    const result = P.apply(target, thisArg, args);
    let hide: boolean;
    try {
      if (!anyHeld()) return result;
      const c = capture();
      hide = c.tampered || hasOriginFrame(c.stack, ownOrigin);
    } catch {
      // as without decoys: the site's own UI does not see them
      hide = true;
    }
    if (!hide || !P.isNativePromise(result)) return result;
    const { promise, resolve, reject } = newPromise<unknown>();
    P.promiseThen(
      result,
      (list) => {
        let out: unknown = list;
        try {
          out = filtered(list);
        } catch {
          // the list as native gave it
        }
        resolve(out);
      },
      (err) => reject(err),
    );
    return promise;
  });
}
