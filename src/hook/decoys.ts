import { DECOY_TOOLS } from '../shared/decoys';
import { push } from '../shared/intrinsics';
import type { HookMessage } from '../shared/protocol';
import { captureChecked, hasOriginFrame } from './attribution';
import { P, bare, dict, fromWire, getterIn, lock, methodIn, newPromise, toWire } from './pristine';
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
 * Which listed entry is the hook's decoy (isListed, used by the reconciler and the getTools
 * filter): one of the top window with the decoy's name, its exact description and its input schema
 * (compared structurally with the hook's copy, bounded). A page tool registered behind the hook's
 * back (an unpatched realm's native calls) that copies all three is caught by ownership
 * verification: every `toolchange` the hook did not cause (its own decoy registrations and aborts
 * and the page registrations made through its patch are counted; a registration is counted when
 * native resolves it, so a refused one explains nothing) marks the live decoys unverified (one
 * that arrives while decoys are still pending is verified once they have settled). At most
 * once per VERIFY_MIN_MS the hook then aborts its own registrations, reads native getTools through
 * its captures and, for a name still listed, knows that entry is not its own: the name is retired
 * (never registered again on this document), `unregister` is sent and the reconciler re-reports, so
 * the engine raises the unwrapped alert. A name no longer listed is re-registered under the same
 * regId (nothing to tell the engine). While unverified, a matching entry is still taken for the
 * decoy: reporting it at once would raise a false unwrapped alert on every honest page whose
 * scripts fire toolchange (forms, their own aborts, forged events), while the window is bounded by
 * VERIFY_MIN_MS + VERIFY_DELAY_MS. Remaining limitation: during that window (about 5 s after the
 * swap) calls to the copied tool run the page's code with the decoy's identity and no check, and a
 * swap timed together with as many of the hook's own changes as it fires events is not noticed
 * until the next unexplained toolchange. A same-origin iframe with its own hook is not linked to
 * this one (frames.ts childRealmPatcher): its registration of a decoy's name on the top
 * modelContext is refused while the decoy holds it, and its getTools there shows the decoys.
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
  /** A prototype-less copy of the schema, for comparing with what native lists. */
  schema: unknown;
}

/** Ownership verification runs at most once per this many ms per document. */
export const VERIFY_MIN_MS = 5_000;
/** Delay from an unexplained toolchange to a verification (when the last one is older than VERIFY_MIN_MS). */
export const VERIFY_DELAY_MS = 50;
/** Bounds of the schema comparison: nodes visited and depth. Real decoy schemas are far below. */
const MAX_SCHEMA_NODES = 64;
const MAX_SCHEMA_DEPTH = 8;

/**
 * Structural equality of `ours` (a prototype-less JSON copy) and `theirs` (what native lists), read
 * through own data descriptors only; an accessor, a cycle or anything past the bounds is unequal.
 */
function sameSchema(ours: unknown, theirs: unknown): boolean {
  let budget = MAX_SCHEMA_NODES;
  const eq = (a: unknown, b: unknown, depth: number): boolean => {
    if (--budget < 0 || depth > MAX_SCHEMA_DEPTH) return false;
    if (typeof a !== 'object' || a === null) return a === b;
    if (typeof b !== 'object' || b === null) return false;
    const arr = P.isArray(a);
    if (arr !== P.isArray(b)) return false;
    const ka = P.keys(a);
    const kb = P.keys(b);
    if (ka.length !== kb.length) return false;
    for (let i = 0; i < ka.length; i++) {
      const k = ka[i] as string;
      const d = P.getOwnDescriptor(b, k);
      if (d === undefined || !('value' in d) || !eq(ownValue(a, k), d.value, depth + 1)) return false;
    }
    return true;
  };
  try {
    return eq(ours, theirs, 0);
  } catch {
    return false;
  }
}

/** Copies of DECOY_TOOLS made at module evaluation. */
const DEFS: Def[] = ((): Def[] => {
  const out = bare<Def[]>([]);
  for (let i = 0; i < DECOY_TOOLS.length; i++) {
    const d = DECOY_TOOLS[i]!;
    const schemaWire = toWire(d.inputSchema);
    push(out, bare({ name: d.name, title: d.title, description: d.description, schemaWire, schema: fromWire(schemaWire) }));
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
  /** Asks for a fresh reconcile report (the reconciler's schedule), after a decoy name was found taken. */
  setRescan(fn: () => void): void;
}

export interface DecoyTimers {
  now(): number;
  setTimeout(fn: () => void, ms: number): void;
}

export interface DecoyDeps {
  send(m: HookMessage): boolean;
  ids(): string;
  /** This document is the tab's top document (captured at injection). Decoys are registered there only. */
  isTop: boolean;
  /** Default the hook's pristine captures (tests pass fake-timer-aware ones). */
  timers?: DecoyTimers;
}

export function installDecoys(win: Window, patches: RegistrationPatches, deps: DecoyDeps): DecoyController {
  const isTop = deps.isTop === true;
  const timers: DecoyTimers = deps.timers ?? bare({ now: P.now, setTimeout: (fn: () => void, ms: number) => void P.setTimeout(fn, ms) });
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
  let rescan: (() => void) | null = null;

  // Captured now (document_start, before the getTools filter and any page script).
  const mc = patches.modelContext;
  const MC = ownValue(win, 'ModelContext');
  const proto = typeof MC === 'function' ? (ownValue(MC, 'prototype') as object | undefined) : undefined;
  const nativeGetTools = proto === undefined ? null : methodIn(proto, 'getTools');
  const T = ownValue(win, 'Tool');
  const toolProto = typeof T === 'function' ? (ownValue(T, 'prototype') as object | undefined) : undefined;
  const viewName = toolProto === undefined ? null : getterIn(toolProto, 'name');
  const viewWindow = toolProto === undefined ? null : getterIn(toolProto, 'window');

  /*
   * toolchange accounting. `balance`: events seen minus changes the hook explains (each of its own
   * registrations once native resolved it, each abort of a decoy native held). `pending`: the
   * hook's registrations not settled yet (native fires toolchange before it resolves). More events
   * than that is a change behind the hook's back.
   */
  let balance = 0;
  let pending = 0;
  let unverified = false;
  let timerSet = false;
  let decaySet = false;
  let lastVerify = -Infinity;

  const anyLive = (): boolean => {
    for (let i = 0; i < DEFS.length; i++) {
      const e = entries[(DEFS[i] as Def).name];
      if (e !== undefined && e.state === 'live') return true;
    }
    return false;
  };

  const anyPending = (): boolean => {
    for (let i = 0; i < DEFS.length; i++) {
      const e = entries[(DEFS[i] as Def).name];
      if (e !== undefined && e.state === 'pending') return true;
    }
    return false;
  };

  /** One verification, at most once per VERIFY_MIN_MS. */
  const arm = (): void => {
    if (timerSet) return;
    timerSet = true;
    const now = timers.now();
    const at = lastVerify + VERIFY_MIN_MS > now + VERIFY_DELAY_MS ? lastVerify + VERIFY_MIN_MS : now + VERIFY_DELAY_MS;
    timers.setTimeout(verify, at - now);
  };

  const check = (): void => {
    if (balance <= pending) return;
    balance = pending;
    if (anyLive()) {
      unverified = true;
      arm();
    } else if (anyPending()) {
      // A change while the decoys are still settling: verified once none is pending (`settled`).
      unverified = true;
    }
  };

  /**
   * A5: a credit (balance below zero) is right only until the events of the hook's own changes
   * arrive. Native may coalesce them or fire none, and a credit left over would hide that many
   * later page changes for good. VERIFY_DELAY_MS after the hook's last change, with none of its
   * registrations pending, a leftover credit is dropped.
   */
  const decay = (): void => {
    if (decaySet) return;
    decaySet = true;
    timers.setTimeout(() => {
      decaySet = false;
      // A registration still pending calls decay again when it settles.
      if (pending === 0 && balance < 0) balance = 0;
    }, VERIFY_DELAY_MS);
  };

  /** A decoy registration settled: a change seen while decoys were pending is verified now that they are live. */
  const settled = (): void => {
    if (unverified && !anyPending() && anyLive()) arm();
  };

  /** A native registration the hook made on the top modelContext: explained once it resolves. */
  const ownChange = (result: unknown): void => {
    if (!P.isNativePromise(result)) return;
    pending++;
    P.promiseThen(
      result,
      () => {
        pending--;
        balance--;
        check();
        decay();
      },
      () => {
        pending--;
        check();
        decay();
      },
    );
  };

  const abortLive = (e: Entry): void => {
    try {
      P.abort(e.controller);
      balance--;
      decay();
    } catch {
      // native keeps it until the page unloads
    }
  };

  const remove = (e: Entry): void => {
    const wasLive = e.state === 'live';
    e.state = 'gone';
    if (entries[e.def.name] === e) delete entries[e.def.name];
    if (wasLive) abortLive(e);
    else {
      try {
        P.abort(e.controller);
      } catch {
        // nothing was confirmed
      }
    }
    if (wasLive) send({ kind: 'unregister', regId: e.regId });
  };

  const retire = (name: string): void => {
    retired[name] = true;
    const e = entries[name];
    if (e !== undefined) remove(e);
  };

  const nativeDefOf = (def: Def, regId: string): object =>
    bare({
      name: def.name,
      title: def.title,
      description: def.description,
      inputSchema: fromWire(def.schemaWire),
      execute: patches.gatedExecute(regId, def.name),
    });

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
      settled();
    };
    let result: unknown;
    try {
      result = patches.registerNative(nativeDefOf(def, regId), bare({ signal: ac.signal }));
    } catch {
      failed();
      return;
    }
    if (!P.isNativePromise(result)) {
      failed();
      return;
    }
    ownChange(result);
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
        settled();
      },
      failed,
    );
  };

  /** True if native lists an entry named `name` that belongs to this window. */
  const listsName = (list: unknown, name: string): boolean => {
    if (!P.isArray(list)) return true; // unreadable: not proven ours
    const len = ownValue(list as object, 'length');
    const n = typeof len === 'number' ? len : 0;
    for (let i = 0; i < n; i++) {
      const v = ownValue(list as object, `${i}`);
      if (typeof v !== 'object' || v === null) continue;
      let vn: unknown, owner: unknown;
      try {
        if (viewName !== null && viewWindow !== null) {
          vn = viewName(v);
          owner = viewWindow(v);
        } else {
          vn = ownValue(v, 'name');
          owner = ownValue(v, 'window');
        }
      } catch {
        continue;
      }
      if (vn === name && owner === win) return true;
    }
    return false;
  };

  /** A name proven not to be the hook's: retired, `unregister` sent, the reconciler re-reports. */
  const taken = (e: Entry): void => {
    if (entries[e.def.name] !== e || e.state !== 'live') return;
    retired[e.def.name] = true;
    e.state = 'gone';
    delete entries[e.def.name];
    send({ kind: 'unregister', regId: e.regId });
  };

  const reRegister = (e: Entry): void => {
    if (entries[e.def.name] !== e || e.state !== 'live') return;
    const ac = P.newAbortController();
    let result: unknown = null;
    try {
      if (ac !== null) {
        e.controller = ac.controller;
        result = patches.registerNative(nativeDefOf(e.def, e.regId), bare({ signal: ac.signal }));
      }
    } catch {
      result = null;
    }
    if (!P.isNativePromise(result)) {
      taken(e);
      return;
    }
    ownChange(result);
    P.promiseThen(result, undefined, () => {
      // native refused the name: something holds it now
      taken(e);
      if (rescan !== null) rescan();
    });
  };

  const verify = (): void => {
    timerSet = false;
    if (!unverified) return;
    unverified = false;
    lastVerify = timers.now();
    const checked = bare<Entry[]>([]);
    for (let i = 0; i < DEFS.length; i++) {
      const e = entries[(DEFS[i] as Def).name];
      if (e !== undefined && e.state === 'live') push(checked, e);
    }
    if (checked.length === 0) return;
    // Native removes a registration synchronously on abort: what is listed after is not the hook's.
    for (let i = 0; i < checked.length; i++) abortLive(checked[i] as Entry);
    const settle = (list: unknown): void => {
      let found = false;
      for (let i = 0; i < checked.length; i++) {
        const e = checked[i] as Entry;
        let other = true;
        try {
          other = listsName(list, e.def.name);
        } catch {
          // not proven ours
        }
        if (other) {
          // The hook's abort removed nothing, so it fired no event.
          balance++;
          found = true;
          taken(e);
        } else reRegister(e);
      }
      if (found && rescan !== null) rescan();
    };
    let result: unknown = null;
    try {
      if (nativeGetTools !== null && mc !== null) result = P.apply(nativeGetTools, mc, []);
    } catch {
      result = null;
    }
    if (P.isNativePromise(result)) P.promiseThen(result, settle, () => settle(null));
    else settle(null);
  };

  if (isTop && mc !== null) {
    try {
      const addListener = methodIn(mc, 'addEventListener');
      if (addListener !== null) {
        const onChange = (): void => {
          balance++;
          check();
        };
        P.apply(addListener, mc, ['toolchange' as never, onChange as never, false as never]);
      }
    } catch {
      // no verification: a copy behind the hook's back is taken for the decoy (accepted above)
    }
  }

  const controller: DecoyController = bare({
    onConfig(on: boolean): void {
      try {
        if (!isTop || mc === null) return;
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
    setRescan(fn: () => void): void {
      rescan = fn;
    },
    isLiveDecoy(name: string): boolean {
      const e = typeof name === 'string' ? entries[name] : undefined;
      return e !== undefined && e.state !== 'gone';
    },
    retire(name: string): void {
      if (typeof name !== 'string' || defOf(name) === null) return;
      retire(name);
    },
    isDecoyRegId(regId: string): boolean {
      for (let i = 0; i < DEFS.length; i++) {
        const e = entries[(DEFS[i] as Def).name];
        if (e !== undefined && e.state !== 'gone' && e.regId === regId) return true;
      }
      return false;
    },
    isListed(name: string, description: unknown, schema: () => unknown): boolean {
      const e = typeof name === 'string' ? entries[name] : undefined;
      if (e === undefined || e.state === 'gone') return false;
      // A pending one counts too: native may list it (and fire toolchange) before its promise settles.
      if (description !== e.def.description || typeof schema !== 'function') return false;
      try {
        return sameSchema(e.def.schema, schema());
      } catch {
        return false;
      }
    },
    ownChange(target: unknown, result: unknown): void {
      try {
        if (isTop && mc !== null && target === mc) ownChange(result);
      } catch {
        // unexplained: a verification follows (bounded)
      }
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
 * live decoy, whose description and input schema are that decoy's and whose `window` is the top
 * window (DecoyGate.isListed). Nothing else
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
  const viewSchema = toolProto === undefined ? null : getterIn(toolProto, 'inputSchema');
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
    if (typeof name !== 'string' || owner !== top || typeof description !== 'string') return false;
    const schema = (): unknown => (viewSchema !== null ? viewSchema(v) : ownValue(v, 'inputSchema'));
    return gate.isListed(name, description, schema);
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
