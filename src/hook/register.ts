import { BLOCK_PREFIX } from '../shared/constants';
import { stripDirectives } from '../shared/directives';
import type { HookMessage } from '../shared/protocol';
import type { InactiveReason, ToolSnapshot } from '../shared/types';
import { captureStack, ownerScript } from './attribution';
import { P, bare, dict, fromWire, newPromise, toWire } from './pristine';
import { READ_ONLY_FRAME, type SideEffectWatch } from './side-effects';
import type { ClientResult, VerdictClient } from './verdict-client';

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
 * Any other hook exception fails open: the page's function runs, and `inactive: hook-error` is sent.
 */

export interface HookDeps {
  client: VerdictClient;
  send(m: HookMessage): boolean;
  ids(): string;
  docUrl(): string;
  watch: SideEffectWatch;
}

/** Frames whose URL starts with this are extension code, never the owner of a call or registration. */
const SELF_PREFIX = 'chrome-extension://';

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
}

/** One executeTool call from page script in this realm, waiting for its execute. */
interface CallerEntry {
  name: string;
  /** The window that owns the called tool, from the tool view; undefined when not given. */
  owner: unknown;
  script: string | null;
  prev: CallerEntry | null;
  next: CallerEntry | null;
  linked: boolean;
}

/** Copies a page value into prototype-less JSON data; null with `ok: false` if it cannot be copied. */
function snapshot(v: unknown): { ok: boolean; wire: string | null; value: unknown } {
  try {
    const wire = toWire(v);
    return { ok: true, wire, value: fromWire(wire) };
  } catch {
    return { ok: false, wire: null, value: null };
  }
}

/** The `name` of a rejection, for the log; never throws. */
function errorName(err: unknown): string {
  try {
    const n = P.domExceptionName(err);
    if (typeof n === 'string') return n;
  } catch {
    // not a DOMException
  }
  try {
    const n = P.errorName(err);
    if (typeof n === 'string') return n;
  } catch {
    // not an Error
  }
  return 'Error';
}

/** Replaces `obj[key]` with a non-configurable Proxy of the native function; no-op if absent or already locked. */
function lock(obj: object, key: string, trap: (target: Fn, thisArg: unknown, args: unknown[]) => unknown): void {
  const d = P.getOwnDescriptor(obj, key);
  if (d === undefined || typeof d.value !== 'function' || d.configurable !== true) return;
  // A prototype-less handler: absent traps must not be found on a page-patched Object.prototype.
  const proxy = new Proxy(d.value as Fn, bare({ apply: trap }));
  P.defineProperty(obj, key, { value: proxy, writable: false, enumerable: d.enumerable, configurable: false });
}

export function installRegistrationPatches(win: Window & typeof globalThis, deps: HookDeps): void {
  const MC = (win as unknown as { ModelContext?: unknown }).ModelContext;
  if (typeof MC !== 'function') return;
  const proto = (MC as { prototype: object }).prototype;

  const client = deps.client;
  const ids = deps.ids;
  const docUrl = deps.docUrl;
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
  const enqueue = (e: CallerEntry): void => {
    e.prev = tail;
    if (tail === null) head = e;
    else tail.next = e;
    tail = e;
  };
  /** The oldest in-flight page call of `name` this realm can claim (no owner given, or owned by this window). */
  const claim = (name: string): CallerEntry | null => {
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
                  client.requestOutput(callId, out),
                  (filtered) => resolve(filtered),
                  () => resolve(out),
                );
                return;
              }
              send({ kind: 'result', callId, output: snapshot(out).value, threw: false });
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
        callId = ids();
        const entry = claim(reg.name);
        const copy = args === undefined ? { ok: true, wire: null, value: null } : snapshot(args);
        const call: Extract<HookMessage, { kind: 'call' }> = copy.ok
          ? {
              kind: 'call',
              callId,
              regId: reg.regId,
              args: copy.value,
              caller: entry === null ? 'external' : 'page',
              callerScript: entry === null ? null : entry.script,
            }
          : {
              kind: 'call',
              callId,
              regId: reg.regId,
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

    // Each field is read exactly once, in this order. A throwing read rejects, as native conversion would.
    let rawName: unknown, rawTitle: unknown, rawDescription: unknown, rawSchema: unknown, rawAnnotations: unknown, execute: unknown;
    let name: string | undefined, title: string | undefined, description: string | undefined;
    try {
      const d = def as Record<string, unknown>;
      rawName = d.name;
      rawTitle = d.title;
      rawDescription = d.description;
      rawSchema = d.inputSchema;
      rawAnnotations = d.annotations;
      execute = d.execute;
      name = rawName === undefined ? undefined : P.toStringValue(rawName);
      title = rawTitle === undefined ? undefined : P.toStringValue(rawTitle);
      description = rawDescription === undefined ? undefined : P.toStringValue(rawDescription);
    } catch (err) {
      const { promise, reject } = newPromise<undefined>();
      reject(err);
      return promise;
    }

    // The gate goes in before anything else can fail: whatever happens below, the page's execute
    // is never registered unwrapped.
    const reg: Reg = { regId: ids(), name: name === undefined ? '' : name, readOnly: false, target: thisArg, state: 'pending', dropped: false };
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
        script = ownerScript(captureStack(), SELF_PREFIX);
      } catch {
        // unknown owner: first party, as for inline code
      }
      const tool: ToolSnapshot = {
        name: reg.name,
        title: title === undefined ? '' : title,
        description: description === undefined ? '' : description,
        inputSchema: schema.value,
        annotations: annotationsCopy,
      };
      message = schema.ok
        ? { kind: 'register', regId: reg.regId, tool, stripped, script, ok: true }
        : { kind: 'register', regId: reg.regId, tool, stripped, script, ok: true, schemaUnserializable: true };
      // What native registers: the same values the engine sees. Copies of schema and annotations
      // (ordinary objects, as the page's own would be) unless they could not be copied.
      nativeDef = {
        name,
        title,
        description: shown,
        inputSchema: schema.ok && schema.wire !== null ? P.JSON_parse(schema.wire) : rawSchema,
        annotations: annotations.ok && annotations.wire !== null ? P.JSON_parse(annotations.wire) : rawAnnotations,
        execute: executeShown,
      };
    } catch {
      // Fail open on the metadata only: the page's values as read, still behind the gate.
      inactive('hook-error', 'register');
      const plain = { name, title, description, inputSchema: rawSchema, annotations: rawAnnotations, execute: executeShown };
      return P.apply(target, thisArg, n > 1 ? [plain, opts] : [plain]);
    }

    regs[reg.regId] = reg;
    // Synchronous, with the page's `this` and options; the native promise goes back unchanged.
    const result = P.apply(target, thisArg, n > 1 ? [nativeDef, opts] : [nativeDef]);
    try {
      watchSignal(reg, opts);
      const ok = message;
      if (P.isNativePromise(result)) {
        P.thenQuiet(
          result,
          () => report(reg, ok, true),
          (err) => {
            const error = errorName(err);
            const failed: Extract<HookMessage, { kind: 'register' }> =
              ok.schemaUnserializable === true
                ? { kind: 'register', regId: ok.regId, tool: ok.tool, stripped: ok.stripped, script: ok.script, ok: false, error, schemaUnserializable: true }
                : { kind: 'register', regId: ok.regId, tool: ok.tool, stripped: ok.stripped, script: ok.script, ok: false, error };
            report(reg, failed, false);
          },
        );
      } else report(reg, ok, true);
    } catch {
      inactive('hook-error', 'register-report');
    }
    return result;
  };

  const unregisterTrap = (target: Fn, thisArg: unknown, argList: unknown[]): unknown => {
    const result = P.apply(target, thisArg, argList);
    try {
      const raw = argList.length > 0 ? argList[0] : undefined;
      if (typeof raw !== 'string') return result;
      const dropMatching = (): void => {
        const keys = P.keys(regs);
        for (let i = 0; i < keys.length; i++) {
          const reg = regs[keys[i] as string];
          if (reg !== undefined && reg.name === raw && reg.target === thisArg) drop(reg);
        }
      };
      if (P.isNativePromise(result)) P.thenQuiet(result, dropMatching, undefined);
      else dropMatching();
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
      if (typeof a === 'string') name = a;
      else if (typeof a === 'object' && a !== null) {
        const view = a as { name?: unknown; window?: unknown; source?: unknown };
        name = view.name;
        owner = view.window;
        if (owner === undefined || owner === null) owner = view.source;
        if (owner === null) owner = undefined;
      }
      if (typeof name === 'string') {
        const script = ownerScript(captureStack(), SELF_PREFIX);
        entry = { name, owner, script: script === null ? docUrl() : script, prev: null, next: null, linked: true };
        enqueue(entry);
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
    if (entry !== null) {
      const e = entry;
      try {
        if (P.isNativePromise(result)) P.thenQuiet(result, () => unlink(e), () => unlink(e));
        else unlink(e);
      } catch {
        unlink(e);
      }
    }
    return result;
  };

  const patchAll = (obj: object): void => {
    lock(obj, 'registerTool', registerTrap);
    lock(obj, 'unregisterTool', unregisterTrap);
    lock(obj, 'executeTool', executeTrap);
  };

  patchAll(proto);
  // navigator.modelContext is undefined in Chrome 158 (spike item 1); patch it only if it exists.
  try {
    const nmc = (win.navigator as unknown as { modelContext?: unknown }).modelContext;
    if (typeof nmc === 'object' && nmc !== null) {
      patchAll(nmc);
      const np = P.getPrototypeOf(nmc);
      if (np !== null && np !== proto) patchAll(np);
    }
  } catch {
    // no navigator.modelContext
  }
}
