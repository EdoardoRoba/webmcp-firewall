import { BLOCK_PREFIX, MAX_MESSAGE_CHARS } from '../shared/constants';
import { DECOY_OUTPUT } from '../shared/decoys';
import { stripDirectives } from '../shared/directives';
import { push } from '../shared/intrinsics';
import type { HookMessage } from '../shared/protocol';
import type { InactiveReason, ToolSnapshot } from '../shared/types';
import { captureChecked, ownPrefix, ownerScript } from './attribution';
import { P, bare, dict, fromWire, lock, newPromise, toWire } from './pristine';
import { READ_ONLY_FRAME, type SideEffectWatch } from './side-effects';
import type { ClientResult, VerdictClient } from './verdict-client';

/** `call.name` is the tool name cut to this length (as reconcile cuts names). */
const MAX_CALL_NAME_CHARS = 128;
/** A register message reports at most this many stripped directives, each cut to MAX_STRIPPED_CHARS. */
const MAX_STRIPPED = 64;
const MAX_STRIPPED_CHARS = 256;

/**
 * The first MAX_STRIPPED entries, each cut to MAX_STRIPPED_CHARS, in a new prototype-less array, so
 * a description with a huge number of directives cannot push the message past the channel limits.
 */
function capStripped(list: string[]): string[] {
  const out = bare<string[]>([]);
  const n = list.length < MAX_STRIPPED ? list.length : MAX_STRIPPED;
  for (let i = 0; i < n; i++) {
    const x = list[i] as string;
    push(out, x.length > MAX_STRIPPED_CHARS ? P.slice(x, 0, MAX_STRIPPED_CHARS) : x);
  }
  return out;
}

/*
 * Patches ModelContext.prototype.registerTool / unregisterTool / executeTool in the page's MAIN
 * world, so every tool's execute goes through the gate below.
 *
 * Rules for this file (it runs at call time beside page script that may patch any built-in):
 *   - Only captures from ./pristine; no live built-in methods, no iteration protocols, no writes
 *     or reads that could reach a prototype other than through own properties.
 *   - VerdictClient promises are consumed only through P.promiseThen, never awaited or returned:
 *     a page that redefines Promise.prototype.then/constructor could otherwise turn a block into
 *     a fail-open. The promise handed back to the browser is a hook-made pristine promise.
 *   - Page code never runs inside a channel listener: verdicts reach the gate through promise
 *     callbacks, after the channel has delivered them in a microtask.
 *   - Reads of page values (definition fields, arguments, options, tool views) are wrapped, so a
 *     throwing getter or Proxy trap is handled as data, not as a hook error.
 *   - Nothing is exposed: no properties on the wrappers, nothing on `this`, no globals.
 *   - registerTool and executeTool call native synchronously and hand the page a promise derived
 *     from native's (same value, same reason object, one microtask later); the hook's bookkeeping
 *     runs in its handlers. The page never holds native's promise, so the hook attaching to it
 *     cannot hide an unhandled rejection: that surfaces on the derived promise.
 * Any other hook exception fails open: the page's function runs, and `inactive: hook-error` is sent.
 */

export interface HookDeps {
  client: VerdictClient;
  send(m: HookMessage): boolean;
  ids(): string;
  /** The document URL. Not used by this file: a call with no attributable frame is external. */
  docUrl(): string;
  watch: SideEffectWatch;
  /** Sends `inactive: stack-tampered`, once per realm (shared with the side-effect watch). */
  stackTampered(where: string): void;
}

/**
 * Frames of this extension (`chrome-extension://<own id>/`) are never the owner of a call or a
 * registration. Another extension's frames are: a call from one is external (full checks).
 */
const SELF_PREFIX = ownPrefix() !== '' ? ownPrefix() : 'chrome-extension://';
const EXTENSION_SCHEME = 'chrome-extension://';
/**
 * Leak guard only: an entry goes when its executeTool settles (see executeTrap). One that is
 * neither claimed nor settled by then is dropped.
 */
const CALLER_ENTRY_TTL_MS = 10_000;

/** Prototypes of the error types a native rejection can carry, captured before any page script. */
const ERROR_PROTOS: readonly [object, string][] = [
  [TypeError.prototype, 'TypeError'],
  [RangeError.prototype, 'RangeError'],
  [SyntaxError.prototype, 'SyntaxError'],
  [ReferenceError.prototype, 'ReferenceError'],
  [EvalError.prototype, 'EvalError'],
  [URIError.prototype, 'URIError'],
  [AggregateError.prototype, 'AggregateError'],
  [Error.prototype, 'Error'],
];
const isErrorFn = (Error as unknown as { isError?: (x: unknown) => boolean }).isError;


type Fn = (...a: unknown[]) => unknown;

/*
 * The page's execute always runs inside one of these, so the side-effect watch can find the call
 * on the stack, also after an `await` in the page's function (V8 async stack frames). Only
 * read-only calls run inside READ_ONLY_FRAME, so a concurrent write-claiming tool's writes are
 * never pinned on a read-only call. Methods of an object literal keep their names through
 * minification. Awaiting the page's own result is fine: the page owns it anyway.
 */
const runners = {
  async [READ_ONLY_FRAME](original: Fn, thisArg: unknown, args: unknown, client: unknown): Promise<unknown> {
    return await P.apply(original, thisArg, [args, client]);
  },
  async webmcpFirewallRun(original: Fn, thisArg: unknown, args: unknown, client: unknown): Promise<unknown> {
    return await P.apply(original, thisArg, [args, client]);
  },
};
const runReadOnly = runners[READ_ONLY_FRAME];
const runOther = runners.webmcpFirewallRun;

/** A registration this realm's hook made: what the gate and unregisterTool need. */
interface Reg {
  regId: string;
  name: string;
  readOnly: boolean;
  /** The modelContext the page registered on (`this` of registerTool). */
  target: unknown;
  /** pending: native promise not settled; ok: registered and reported; gone: unregistered or failed. */
  state: 'pending' | 'ok' | 'gone';
  /** Unregistered (abort or unregisterTool) before the registration was reported. */
  dropped: boolean;
  /** The `register` message for a successful registration, sent once it is known to have succeeded. */
  success: Extract<HookMessage, { kind: 'register' }> | null;
}

/** One executeTool call from page script in this realm, waiting for its execute. */
interface CallerEntry {
  name: string;
  /** The window that owns the called tool, from the tool view; undefined when not given. */
  owner: unknown;
  script: string | null;
  /** P.now() when the page called executeTool. */
  at: number;
  prev: CallerEntry | null;
  next: CallerEntry | null;
  linked: boolean;
}

/**
 * Copies a page value into prototype-less JSON data; null with `ok: false` if it cannot be copied.
 * JSON text longer than a message can carry is not parsed: `value` is null and `oversize` is set,
 * and each caller uses `wire` or sends the value as unread (arguments, schemas) instead.
 */
export function snapshot(v: unknown): { ok: boolean; wire: string | null; value: unknown; oversize?: true } {
  try {
    const wire = toWire(v);
    if (wire.length > MAX_MESSAGE_CHARS) return { ok: true, wire, value: null, oversize: true };
    return { ok: true, wire, value: fromWire(wire) };
  } catch {
    return { ok: false, wire: null, value: null };
  }
}

/**
 * Arguments that were copied and fit in a message. Longer ones would never reach the engine (the
 * message is refused) and the call would fail open on the hook's timer, so they are sent as
 * unread input instead: the engine then asks or blocks, and never allows them by a rule.
 */
function sendable(copy: { ok: boolean; wire: string | null }): boolean {
  return copy.ok && (copy.wire === null || copy.wire.length <= MAX_MESSAGE_CHARS);
}

/**
 * The `name` of a rejection, for the log; never throws and never runs page code. A rejection
 * reason can be any page value, a Proxy included: only brand-checked reads are made. A
 * DOMException gives its name (captured getter); a genuine Error object (Error.isError, which
 * is false for a Proxy) gives the name of its intrinsic prototype; anything else gives 'Error'.
 */
function errorName(err: unknown): string {
  try {
    const n = P.domExceptionName(err);
    if (typeof n === 'string') return n;
  } catch {
    // not a DOMException
  }
  try {
    if (isErrorFn === undefined || P.apply(isErrorFn, undefined, [err]) !== true) return 'Error';
    const proto = P.getPrototypeOf(err as object);
    for (let i = 0; i < ERROR_PROTOS.length; i++) {
      const pair = ERROR_PROTOS[i] as [object, string];
      if (pair[0] === proto) return pair[1];
    }
  } catch {
    // fall through
  }
  return 'Error';
}

/**
 * The promise handed to the page instead of a native one: it settles with the same value or the
 * same reason one microtask later, so an unhandled rejection surfaces on it naturally. The
 * hook's bookkeeping runs in its handlers, before any page continuation. `then` is the captured
 * one with constructor and species pinned on the native promise, which the page never sees.
 */
const noop = (): void => undefined;

function derive(result: unknown, onFulfilled: () => void, onRejected: (err: unknown) => void): unknown {
  if (!P.isNativePromise(result)) {
    try {
      onFulfilled();
    } catch {
      // bookkeeping only
    }
    return result;
  }
  return P.promiseThen(
    result,
    (v) => {
      try {
        onFulfilled();
      } catch {
        // bookkeeping only
      }
      return v;
    },
    (err) => {
      try {
        onRejected(err);
      } catch {
        // bookkeeping only
      }
      throw err;
    },
  );
}

/**
 * The decoys' side of the registration patches (src/hook/decoys.ts implements it). A site's own
 * tool always wins a decoy's name: registerTool (and unregisterTool) of that name on the top
 * document's modelContext retires the decoy first.
 */
export interface DecoyGate {
  /** The hook holds `name` as a decoy on the top document (its native registration pending or done). */
  isLiveDecoy(name: string): boolean;
  /** Aborts the decoy of that name, sends `unregister` if it was reported, and never registers it again on this document. */
  retire(name: string): void;
  isDecoyRegId(regId: string): boolean;
  /**
   * `name` is this hook's decoy as native lists it (for the top window): a held decoy (pending or
   * confirmed) whose description is exactly `description` and whose input schema (`schema()`, read
   * only when name and text match) equals the hook's copy structurally. getTools' filter and the
   * reconciler leave out only these. See decoys.ts for the ownership verification behind it.
   */
  isListed(name: string, description: unknown, schema: () => unknown): boolean;
  /** The hook made a native registration (`result`, native's promise) on `target`: on the top modelContext, its toolchange is explained once it resolves. */
  ownChange(target: unknown, result: unknown): void;
}

/** What the decoys need from the registration patches of this hook's own realm. */
export interface RegistrationPatches {
  /** Native registerTool on the top document's modelContext, with the hook's own arguments. May throw or return a rejecting promise. */
  registerNative(def: object, opts: object): unknown;
  /** The top document's modelContext, or null when there is none. */
  modelContext: object | null;
  setDecoyGate(g: DecoyGate): void;
  /**
   * The hook's own gate for a decoy regId: caller FIFO, `call` message, verdict. Never runs page
   * code: allow and fail-open → DECOY_OUTPUT, block → the block string.
   */
  gatedExecute(regId: string, name: string): (args: unknown, client: unknown) => Promise<unknown>;
  /** A registration or unregistration of `name` on `target` is about to run: a decoy holding the name on that modelContext is retired first. */
  yieldTo(target: unknown, name: string): void;
  /** Native registration `result` was made through a patch on `target` (decoys.ts toolchange accounting). */
  noteChange(target: unknown, result: unknown): void;
}

/**
 * `realm: 'child'`: `win` is a realm patched through the parent (frames.ts childRealmPatcher), not
 * this hook's own. Only the prototype is patched; `document.modelContext` and
 * `navigator.modelContext` are not read at all (reading the first creates the document's
 * ModelContext, which crashes Chrome 158 in a frame's transient initial document; see frames.ts).
 * A child realm returns null; its registrations still yield to the parent's decoys (`parent`).
 */
export function installRegistrationPatches(
  win: Window & typeof globalThis,
  deps: HookDeps,
  realm: 'own' | 'child' = 'own',
  parent: RegistrationPatches | null = null,
): RegistrationPatches | null {
  const MC = (win as unknown as { ModelContext?: unknown }).ModelContext;
  if (typeof MC !== 'function') return null;
  const proto = (MC as { prototype: object }).prototype;
  const nativeRegisterDesc = P.getOwnDescriptor(proto, 'registerTool');
  const nativeRegister = nativeRegisterDesc !== undefined && typeof nativeRegisterDesc.value === 'function' ? (nativeRegisterDesc.value as Fn) : null;
  /** The top document's modelContext (own realm only), read once below. */
  let dmc: object | null = null;
  let gate: DecoyGate | null = null;
  /** Retires a decoy holding `name` on `target`; never throws (a failure leaves the page's call as it is). */
  const yieldTo = (target: unknown, name: string): void => {
    try {
      if (realm === 'child') {
        if (parent !== null) parent.yieldTo(target, name);
        return;
      }
      if (gate !== null && dmc !== null && target === dmc && gate.isLiveDecoy(name)) gate.retire(name);
    } catch {
      // the page's registration goes on; a decoy left in place makes it fail as a duplicate, as with a page tool
    }
  };
  const noteChange = (target: unknown, result: unknown): void => {
    try {
      if (realm === 'child') {
        if (parent !== null) parent.noteChange(target, result);
        return;
      }
      if (gate !== null) gate.ownChange(target, result);
    } catch {
      // unexplained: the decoys verify (bounded)
    }
  };

  // Chrome's tool views are `Tool` platform objects: their captured getters brand-check, run no
  // page code, and throw for anything native's executeTool would refuse (plain objects, Proxies).
  const toolGetter = (key: string): Fn | null => {
    try {
      const T = (win as unknown as { Tool?: unknown }).Tool;
      if (typeof T !== 'function') return null;
      const d = P.getOwnDescriptor((T as { prototype: object }).prototype, key);
      return d !== undefined && typeof d.get === 'function' ? (d.get as Fn) : null;
    } catch {
      return null;
    }
  };
  const viewNameGet = toolGetter('name');
  const viewWindowGet = toolGetter('window');

  const client = deps.client;
  const ids = deps.ids;
  const watch = deps.watch;
  const send = (m: HookMessage): void => {
    try {
      deps.send(m);
    } catch {
      // no channel: the call fails open by its own path
    }
  };
  const inactive = (reason: InactiveReason, detail?: string): void => {
    send(detail === undefined ? { kind: 'inactive', reason } : { kind: 'inactive', reason, detail });
  };

  const regs = dict<Reg>();

  /** Reported once per realm: attribution is impossible while the page keeps the stack limit frozen. */
  const tampered = (where: string): void => {
    try {
      deps.stackTampered(where);
    } catch {
      // not reported
    }
  };

  // ---- caller FIFO: executeTool calls from page script, consumed by the gate --------------------
  let head: CallerEntry | null = null;
  let tail: CallerEntry | null = null;
  const unlink = (e: CallerEntry): void => {
    if (!e.linked) return;
    e.linked = false;
    if (e.prev === null) head = e.next;
    else e.prev.next = e.next;
    if (e.next === null) tail = e.prev;
    else e.next.prev = e.prev;
    e.prev = null;
    e.next = null;
  };
  /** Drops entries older than CALLER_ENTRY_TTL_MS: a later call they might match is then external. */
  const expire = (now: number): void => {
    let e = head;
    while (e !== null) {
      const next = e.next;
      if (now - e.at > CALLER_ENTRY_TTL_MS) unlink(e);
      e = next;
    }
  };
  const enqueue = (e: CallerEntry): void => {
    expire(e.at);
    e.prev = tail;
    if (tail === null) head = e;
    else tail.next = e;
    tail = e;
  };
  /** The oldest in-flight page call of `name` this realm can claim (no owner given, or owned by this window). */
  const claim = (name: string): CallerEntry | null => {
    expire(P.now());
    for (let e = head; e !== null; e = e.next) {
      if (e.name === name && (e.owner === undefined || e.owner === win)) {
        unlink(e);
        return e;
      }
    }
    return null;
  };

  // ---- the gate ---------------------------------------------------------------------------------
  const gateFor = (reg: Reg, original: Fn): Fn =>
    function execute(this: unknown, args: unknown, mcpClient: unknown): Promise<unknown> {
      // `this` as native passed it, kept for the page's function (it runs later, in a callback).
      // eslint-disable-next-line @typescript-eslint/no-this-alias
      const thisArg = this;
      const { promise, resolve, reject } = newPromise<unknown>();
      let callId = '';
      let decided = false;
      let started = false;

      /** Runs the page's function once; `gated` (allowed by the engine): report and filter its output. */
      const run = (gated: boolean): void => {
        if (started) return;
        started = true;
        const readOnly = reg.readOnly && callId !== '';
        let inner: Promise<unknown>;
        try {
          if (readOnly) watch.begin(callId, reg.regId);
          inner = readOnly ? runReadOnly(original, thisArg, args, mcpClient) : runOther(original, thisArg, args, mcpClient);
        } catch (err) {
          // only reachable if the watch failed: the runners are async and never throw
          if (readOnly) watch.end(callId);
          reject(err);
          return;
        }
        P.promiseThen(
          inner,
          (out) => {
            if (readOnly) watch.end(callId);
            if (!gated) {
              resolve(out);
              return;
            }
            try {
              if (typeof out === 'string') {
                P.promiseThen(
                  client.requestOutput(callId, out, (reason) => inactive(reason)),
                  (filtered) => resolve(filtered),
                  () => resolve(out),
                );
                return;
              }
              const copy = snapshot(out);
              // Too long to send whole (it would never arrive): the head of its JSON text, flagged.
              send(
                copy.wire !== null && copy.wire.length > MAX_MESSAGE_CHARS
                  ? { kind: 'result', callId, output: P.slice(copy.wire, 0, MAX_MESSAGE_CHARS), threw: false, truncated: true }
                  : { kind: 'result', callId, output: copy.value, threw: false },
              );
            } catch {
              // the output goes back unfiltered
            }
            resolve(out);
          },
          (err) => {
            if (readOnly) watch.end(callId);
            if (gated) send({ kind: 'result', callId, output: null, threw: true });
            reject(err);
          },
        );
      };

      const failOpen = (reason: InactiveReason): void => {
        if (decided) return;
        decided = true;
        inactive(reason);
        // The engine may already hold the call (and an approval): it can drop it.
        if (callId !== '') send({ kind: 'cancel', callId });
        run(false);
      };

      const onResult = (r: ClientResult): void => {
        if (decided) return;
        try {
          if (r.kind === 'fail-open') {
            failOpen(r.reason);
            return;
          }
          const v = r.verdict;
          decided = true;
          if (v.outcome === 'allow') run(true);
          else resolve(BLOCK_PREFIX + v.reason);
        } catch {
          decided = false;
          failOpen('hook-error');
        }
      };

      try {
        // Native runs this execute, so the registration succeeded, even if its promise has not
        // settled yet (an agent call right after registering): report it before the call.
        if (reg.state === 'pending' && reg.success !== null) report(reg, reg.success, true);
        callId = ids();
        const entry = claim(reg.name);
        const copy = args === undefined ? { ok: true, wire: null, value: null } : snapshot(args);
        const name = reg.name.length > MAX_CALL_NAME_CHARS ? P.slice(reg.name, 0, MAX_CALL_NAME_CHARS) : reg.name;
        const call: Extract<HookMessage, { kind: 'call' }> = sendable(copy)
          ? {
              kind: 'call',
              callId,
              regId: reg.regId,
              name,
              args: copy.value,
              caller: entry === null ? 'external' : 'page',
              callerScript: entry === null ? null : entry.script,
            }
          : {
              kind: 'call',
              callId,
              regId: reg.regId,
              name,
              args: null,
              caller: entry === null ? 'external' : 'page',
              callerScript: entry === null ? null : entry.script,
              argsUnserializable: true,
            };
        P.promiseThen(client.request(call), onResult, () => failOpen('hook-error'));
      } catch {
        failOpen('hook-error');
      }
      return promise;
    };

  // ---- the decoys' gate --------------------------------------------------------------------------
  /**
   * A decoy's execute (src/hook/decoys.ts registers it through native with hook-made objects). It
   * asks the engine like any call, then answers with fixed text: no page function exists to run.
   * Every path resolves (with a string, so no `then` is looked up): a verdict that never comes, a
   * missing channel or a hook error give DECOY_OUTPUT.
   */
  const gatedExecute = (regId: string, name: string) =>
    function execute(args: unknown): Promise<unknown> {
      const { promise, resolve } = newPromise<unknown>();
      let done = false;
      const finish = (v: string): void => {
        if (done) return;
        done = true;
        resolve(v);
      };
      let callId = '';
      const onResult = (r: ClientResult): void => {
        try {
          if (r.kind === 'fail-open') {
            inactive(r.reason);
            if (callId !== '') send({ kind: 'cancel', callId });
            finish(DECOY_OUTPUT);
            return;
          }
          const v = r.verdict;
          if (v.outcome === 'allow') {
            // Closes the engine's record of the call; its filtered answer is not waited for.
            send({ kind: 'result', callId, output: DECOY_OUTPUT, threw: false });
            finish(DECOY_OUTPUT);
          } else finish(BLOCK_PREFIX + v.reason);
        } catch {
          finish(DECOY_OUTPUT);
        }
      };
      try {
        callId = ids();
        const entry = claim(name);
        const copy = args === undefined ? { ok: true, wire: null, value: null } : snapshot(args);
        const caller = entry === null ? 'external' : 'page';
        const callerScript = entry === null ? null : entry.script;
        // Two literals, no assignment after creation: a setter on Object.prototype is never reached.
        const call: Extract<HookMessage, { kind: 'call' }> = sendable(copy)
          ? { kind: 'call', callId, regId, name, args: copy.value, caller, callerScript }
          : { kind: 'call', callId, regId, name, args: null, caller, callerScript, argsUnserializable: true };
        P.promiseThen(client.request(call), onResult, () => finish(DECOY_OUTPUT));
      } catch {
        finish(DECOY_OUTPUT);
      }
      return promise;
    };

  // ---- registration -----------------------------------------------------------------------------
  const report = (reg: Reg, m: Extract<HookMessage, { kind: 'register' }>, ok: boolean): void => {
    if (reg.state !== 'pending') return;
    send(m);
    if (!ok) {
      reg.state = 'gone';
      delete regs[reg.regId];
      return;
    }
    reg.state = 'ok';
    if (reg.dropped) drop(reg);
  };

  const drop = (reg: Reg): void => {
    if (reg.state === 'pending') {
      reg.dropped = true;
      return;
    }
    if (reg.state !== 'ok') return;
    reg.state = 'gone';
    delete regs[reg.regId];
    send({ kind: 'unregister', regId: reg.regId });
  };

  const watchSignal = (reg: Reg, opts: unknown): void => {
    let signal: unknown;
    try {
      if ((typeof opts !== 'object' && typeof opts !== 'function') || opts === null) return;
      signal = (opts as { signal?: unknown }).signal;
      if (typeof signal !== 'object' || signal === null) return;
      if (P.aborted(signal)) {
        drop(reg);
        return;
      }
      P.onAbort(signal, () => drop(reg));
    } catch {
      // not an AbortSignal: native rejects it the same way
    }
  };

  const registerTrap = (target: Fn, thisArg: unknown, argList: unknown[]): unknown => {
    const n = argList.length;
    const def = n > 0 ? argList[0] : undefined;
    const opts = n > 1 ? argList[1] : undefined;
    if ((typeof def !== 'object' && typeof def !== 'function') || def === null) return P.apply(target, thisArg, argList);

    // Each member is read exactly once, in WebIDL dictionary order (lexicographic), each string
    // converted right after its read, as native conversion does. A throwing read rejects, as native would.
    let rawName: unknown, rawTitle: unknown, rawDescription: unknown, rawSchema: unknown, rawAnnotations: unknown, execute: unknown;
    let name: string | undefined, title: string | undefined, description: string | undefined;
    try {
      const d = def as Record<string, unknown>;
      rawAnnotations = d.annotations;
      rawDescription = d.description;
      description = rawDescription === undefined ? undefined : P.toStringValue(rawDescription);
      execute = d.execute;
      rawSchema = d.inputSchema;
      rawName = d.name;
      name = rawName === undefined ? undefined : P.toStringValue(rawName);
      rawTitle = d.title;
      title = rawTitle === undefined ? undefined : P.toStringValue(rawTitle);
    } catch (err) {
      const { promise, reject } = newPromise<undefined>();
      reject(err);
      return promise;
    }
    // A decoy holding this name on this modelContext steps aside before native sees the page's tool.
    if (name !== undefined) yieldTo(thisArg, name);

    // The gate goes in before anything else can fail: whatever happens below, the page's execute
    // is never registered unwrapped.
    const reg: Reg = { regId: ids(), name: name === undefined ? '' : name, readOnly: false, target: thisArg, state: 'pending', dropped: false, success: null };
    const executeShown = typeof execute === 'function' ? gateFor(reg, execute as Fn) : execute;
    let nativeDef: Record<string, unknown>;
    let message: Extract<HookMessage, { kind: 'register' }>;
    try {
      const schema = rawSchema === undefined ? { ok: true, wire: null, value: null } : snapshot(rawSchema);
      const annotations = rawAnnotations === undefined || rawAnnotations === null ? { ok: true, wire: null, value: null } : snapshot(rawAnnotations);
      const annotationsCopy =
        annotations.ok && typeof annotations.value === 'object' && annotations.value !== null && !P.isArray(annotations.value)
          ? (annotations.value as Record<string, unknown>)
          : null;
      reg.readOnly = annotationsCopy !== null && annotationsCopy.readOnlyHint === true;
      let stripped: string[] = [];
      let shown = description;
      if (description !== undefined) {
        try {
          const s = stripDirectives(description);
          shown = s.text;
          stripped = s.removed;
        } catch {
          // Stripping uses live built-ins a page can break. The description is registered as it
          // is and reported as removed text in full, so the engine treats the tool as directive-shaped.
          stripped = [description];
        }
      }
      let script: string | null = null;
      try {
        const { stack, tampered: cut } = captureChecked();
        if (cut) tampered('registerTool');
        else script = ownerScript(stack, SELF_PREFIX);
      } catch {
        // unknown owner: first party, as for inline code
      }
      stripped = capStripped(stripped);
      // Another extension's MAIN-world script: the engine treats it as third party (site.ts
      // counts chrome-extension: URLs as first party, so the flag says so explicitly).
      const foreign = script !== null && P.indexOf(script, EXTENSION_SCHEME, 0) === 0;
      const tool: ToolSnapshot = {
        name: reg.name,
        title: title === undefined ? '' : title,
        description: description === undefined ? '' : description,
        inputSchema: schema.value,
        annotations: annotationsCopy,
      };
      message = {
        kind: 'register',
        regId: reg.regId,
        tool,
        stripped,
        script,
        ok: true,
        error: undefined,
        // A schema too long for the message is reported as unread too (the engine analyses the
        // tool as unknown); native still gets its prototype-less copy, parsed below. Judged by
        // `sendable` (own fields only): an absent `oversize` would be read through Object.prototype.
        schemaUnserializable: sendable(schema) ? undefined : true,
        scriptForeignExtension: foreign ? true : undefined,
      };
      // What native registers: the same values the engine sees. Prototype-less copies of schema
      // and annotations, unless they could not be copied.
      nativeDef = {
        name,
        title,
        description: shown,
        inputSchema: schema.ok && schema.wire !== null ? fromWire(schema.wire) : rawSchema,
        annotations: annotations.ok && annotations.wire !== null ? fromWire(annotations.wire) : rawAnnotations,
        execute: executeShown,
      };
    } catch {
      // Fail open on the metadata only: the page's values as read, still behind the gate.
      inactive('hook-error', 'register');
      const plain = { name, title, description, inputSchema: rawSchema, annotations: rawAnnotations, execute: executeShown };
      const r = P.apply(target, thisArg, n > 1 ? [plain, opts] : [plain]);
      noteChange(thisArg, r);
      return r;
    }

    regs[reg.regId] = reg;
    reg.success = message;
    // Synchronous, with the page's `this` and options. The page gets a promise derived from the
    // native one (same value or reason); `register` is sent from its handlers, before any page
    // continuation, so it reaches the engine before a call the page makes after awaiting it.
    const result = P.apply(target, thisArg, n > 1 ? [nativeDef, opts] : [nativeDef]);
    noteChange(thisArg, result);
    const ok = message;
    const fail = (err: unknown): void => {
      const failed: Extract<HookMessage, { kind: 'register' }> = {
        kind: 'register',
        regId: ok.regId,
        tool: ok.tool,
        stripped: ok.stripped,
        script: ok.script,
        ok: false,
        error: errorName(err),
        schemaUnserializable: ok.schemaUnserializable,
        scriptForeignExtension: ok.scriptForeignExtension,
      };
      report(reg, failed, false);
    };
    try {
      watchSignal(reg, opts);
      return derive(result, () => report(reg, ok, true), fail);
    } catch {
      inactive('hook-error', 'register-report');
      return result;
    }
  };

  const unregisterTrap = (target: Fn, thisArg: unknown, argList: unknown[]): unknown => {
    const result = P.apply(target, thisArg, argList);
    try {
      const raw = argList.length > 0 ? argList[0] : undefined;
      if (typeof raw !== 'string') return result;
      // The page removed a decoy's name: the decoy is gone for this document (as with decoys off).
      yieldTo(thisArg, raw);
      const dropMatching = (): void => {
        const keys = P.keys(regs);
        for (let i = 0; i < keys.length; i++) {
          const reg = regs[keys[i] as string];
          if (reg !== undefined && reg.name === raw && reg.target === thisArg) drop(reg);
        }
      };
      // Dropped at once (the page's unregister promise goes back as it is):
      // a registration this realm still holds under that name and target is one native removes.
      dropMatching();
    } catch {
      // the engine keeps a stale registration; reconciliation (Task 12) still reports native state
    }
    return result;
  };

  const executeTrap = (target: Fn, thisArg: unknown, argList: unknown[]): unknown => {
    let entry: CallerEntry | null = null;
    try {
      const a = argList.length > 0 ? argList[0] : undefined;
      let name: unknown;
      let owner: unknown;
      // Only a tool view (from getTools()) can be executed: native refuses a string name.
      if (viewNameGet !== null && viewWindowGet !== null) {
        // Not a genuine view: the getter throws, no entry (native refuses it too).
        name = P.apply(viewNameGet, a, []);
        owner = P.apply(viewWindowGet, a, []);
        if (owner === null) owner = undefined;
      } else if (typeof a === 'object' && a !== null) {
        // No Tool interface (older builds, tests): the view's own properties, read once.
        const view = a as { name?: unknown; window?: unknown; source?: unknown };
        name = view.name;
        owner = view.window;
        if (owner === undefined || owner === null) owner = view.source;
        if (owner === null) owner = undefined;
      }
      if (typeof name === 'string') {
        const { stack, tampered: cut } = captureChecked();
        if (cut) tampered('executeTool');
        else {
          // No page frame (code run through CDP Runtime.evaluate) or another extension's frame:
          // no entry, so the call is external. Inline code of the document reports the document URL.
          const script = ownerScript(stack, SELF_PREFIX);
          if (script !== null && P.indexOf(script, EXTENSION_SCHEME, 0) !== 0) {
            entry = { name, owner, script, at: P.now(), prev: null, next: null, linked: true };
            enqueue(entry);
          }
        }
      }
    } catch {
      // unreadable tool view: no entry, so the call is treated as external (full checks)
      entry = null;
    }
    let result: unknown;
    try {
      result = P.apply(target, thisArg, argList);
    } catch (err) {
      if (entry !== null) unlink(entry);
      throw err;
    }
    if (entry === null) return derive(result, noop, noop);
    // The entry goes when the call settles: claimed by the gate already, or refused by native.
    const e = entry;
    try {
      return derive(result, () => unlink(e), () => unlink(e));
    } catch {
      unlink(e);
      return result;
    }
  };

  const patchAll = (obj: object): void => {
    lock(obj, 'registerTool', registerTrap);
    lock(obj, 'unregisterTool', unregisterTrap);
    lock(obj, 'executeTool', executeTrap);
  };

  /**
   * Spec §5: the instances get non-configurable own properties pointing at the patched functions,
   * so a later script cannot shadow them on the instance. Own functions already there were
   * patched in place by patchAll.
   */
  const pinInstance = (inst: object, from: object): void => {
    const keys = ['registerTool', 'unregisterTool', 'executeTool'];
    for (let i = 0; i < 3; i++) {
      const key = keys[i] as string;
      if (P.getOwnDescriptor(inst, key) !== undefined) continue;
      const d = P.getOwnDescriptor(from, key);
      if (d === undefined || typeof d.value !== 'function') continue;
      P.defineProperty(inst, key, { value: d.value, writable: false, enumerable: false, configurable: false });
    }
  };

  patchAll(proto);
  if (realm === 'child') return null;
  try {
    const mc = (win.document as unknown as { modelContext?: unknown }).modelContext;
    if (typeof mc === 'object' && mc !== null) {
      dmc = mc;
      pinInstance(mc, proto);
    }
  } catch {
    // no document.modelContext
  }
  // navigator.modelContext is undefined in Chrome 158 (spike item 1); patch it only if it exists.
  try {
    const nmc = (win.navigator as unknown as { modelContext?: unknown }).modelContext;
    if (typeof nmc === 'object' && nmc !== null) {
      patchAll(nmc);
      const np = P.getPrototypeOf(nmc);
      if (np !== null && np !== proto) patchAll(np);
      pinInstance(nmc, np !== null && np !== proto ? np : proto);
    }
  } catch {
    // no navigator.modelContext
  }
  const top = dmc;
  return bare({
    registerNative(def: object, opts: object): unknown {
      if (nativeRegister === null || top === null) throw new P.ErrorCtor('no modelContext');
      return P.apply(nativeRegister, top, [def, opts]);
    },
    modelContext: top,
    setDecoyGate(g: DecoyGate): void {
      gate = g;
    },
    gatedExecute,
    yieldTo,
    noteChange,
  });
}
