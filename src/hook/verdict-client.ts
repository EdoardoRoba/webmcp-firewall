import { APPROVAL_TIMEOUT_MS, FAIL_OPEN_MS, MAX_MESSAGE_CHARS, TIMEOUT_REASON } from '../shared/constants';
import type { EngineMessage, HookMessage } from '../shared/protocol';
import type { DecidedBy, Verdict } from '../shared/types';
import { P, bare, dict, newPromise } from './pristine';

/*
 * Runs in the page's MAIN world inside the hook bundle. It defines no page
 * global and treats every EngineMessage as untrusted input: anything
 * malformed, unknown, duplicate or late is ignored and never throws.
 *
 * Page script can patch built-ins after the hook starts, so at call time this
 * file makes no method calls on built-in prototypes (no Map/Array/Promise
 * methods, no .call/.apply/.bind, no iteration protocols). It uses the
 * captures in ./pristine and the deps functions captured in the constructor.
 */

export interface VerdictClientDeps {
  /*
   * Every function here must be a receiver-free closure: the client invokes
   * each one as a plain call (no `this`), and captures them at construction.
   * Task 11 builds them; the raw window.setTimeout also works, since a plain
   * call with no receiver is accepted where a foreign `this` is not.
   */
  /** False: no channel to the engine. */
  send(m: HookMessage): boolean;
  /** Part of the shared deps shape; the client times everything with timers and does not read it. */
  now(): number;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
}

export type ClientResult =
  | { kind: 'verdict'; verdict: Exclude<Verdict, { outcome: 'ask' }> }
  | { kind: 'fail-open'; reason: 'timeout' | 'channel' };

type Timer = ReturnType<typeof setTimeout>;

interface CallWait {
  promise: Promise<ClientResult>;
  resolve: (r: ClientResult) => void;
  /** FAIL_OPEN_MS timer, reset by every pending or ask. */
  failOpen: Timer | undefined;
  /** Absolute cap from the first ask; set once. */
  cap: Timer | undefined;
}

interface OutputWait {
  promise: Promise<string>;
  resolve: (s: string) => void;
  timer: Timer | undefined;
}

/** Why an output wait gave the original output back: the engine did not answer in time, or there was no channel. */
export type OutputFailOpen = (reason: 'timeout' | 'channel') => void;

/**
 * A switch, not Array.prototype.includes, which a page could patch. Must list the same values as
 * DECIDED_BY in src/shared/protocol.ts (tests/unit/protocol.test.ts compares them): a value
 * missing here drops the verdict as malformed and the call fails open.
 */
export function isDecidedBy(x: string): x is DecidedBy {
  switch (x) {
    case 'preset':
    case 'user-rule':
    case 'managed-rule':
    case 'session-grant':
    case 'person':
    case 'timeout':
    case 'first-party':
    case 'fail-open':
    case 'site-list':
    case 'decoy':
    case 'policy':
      return true;
    default:
      return false;
  }
}

/** How long the hook waits once an approval was asked for, before it denies on its own. */
const ASK_CAP_MS = APPROVAL_TIMEOUT_MS + 5000;

type Parsed =
  | { kind: 'pending'; callId: string }
  | { kind: 'ask'; callId: string }
  | { kind: 'final'; callId: string; verdict: Exclude<Verdict, { outcome: 'ask' }> }
  | { kind: 'output'; callId: string; output: string };

/** Copies the fields it needs out of an untrusted message; null if malformed. */
function parse(m: unknown): Parsed | null {
  if (typeof m !== 'object' || m === null) return null;
  const msg = m as Record<string, unknown>;
  const kind = msg.kind;
  const callId = msg.callId;
  if (typeof callId !== 'string') return null;
  if (kind === 'pending') return { kind, callId };
  if (kind === 'output') {
    const output = msg.output;
    return typeof output === 'string' ? { kind, callId, output } : null;
  }
  if (kind !== 'verdict') return null;
  const v = msg.verdict;
  if (typeof v !== 'object' || v === null) return null;
  const verdict = v as Record<string, unknown>;
  const outcome = verdict.outcome;
  if (outcome === 'ask') return typeof verdict.approvalId === 'string' ? { kind: 'ask', callId } : null;
  const decidedBy = verdict.decidedBy;
  if (typeof decidedBy !== 'string' || !isDecidedBy(decidedBy)) return null;
  if (outcome === 'allow') return { kind: 'final', callId, verdict: { outcome, decidedBy } };
  const reason = verdict.reason;
  if (outcome === 'block' && typeof reason === 'string') return { kind: 'final', callId, verdict: { outcome, reason, decidedBy } };
  return null;
}

export class VerdictClient {
  private readonly send: (m: HookMessage) => boolean;
  private readonly setTimer: (fn: () => void, ms: number) => Timer;
  private readonly clearTimer: (t: Timer) => void;
  private readonly calls = dict<CallWait>();
  private readonly outputs = dict<OutputWait>();

  constructor(deps: VerdictClientDeps) {
    // Captured as plain values and wrapped so each is invoked with no receiver:
    // Chrome's timers throw "Illegal invocation" when called with a foreign `this`.
    const send = deps.send;
    const st = deps.setTimeout;
    const ct = deps.clearTimeout;
    this.send = (m) => send(m);
    this.setTimer = (fn, ms) => st(fn, ms);
    this.clearTimer = (t) => ct(t);
  }

  /** One timer implementation for tool calls and declarative form submits. */
  request(m: Extract<HookMessage, { kind: 'call' | 'form-submit' }>): Promise<ClientResult> {
    const callId = m.callId;
    const existing = this.calls[callId];
    if (existing) return existing.promise;

    const { promise, resolve } = newPromise<ClientResult>();
    const wait: CallWait = { promise, resolve, failOpen: undefined, cap: undefined };
    // Registered before send, so a reply delivered synchronously from send is not lost.
    this.calls[callId] = wait;
    this.armFailOpen(callId, wait);
    if (!this.trySend(m)) this.finishCall(callId, { kind: 'fail-open', reason: 'channel' });
    return promise;
  }

  /** 'pending' resets the 3 s timer; 'verdict' ask keeps waiting; allow/block resolves. */
  onEngineMessage(m: EngineMessage): void {
    let p: Parsed | null;
    try {
      p = parse(m);
    } catch {
      return; // hostile getters / proxies
    }
    if (!p) return;
    if (p.kind === 'output') {
      this.finishOutput(p.callId, p.output);
      return;
    }
    const wait = this.calls[p.callId];
    if (!wait) return; // unknown, or already resolved
    if (p.kind === 'final') {
      this.finishCall(p.callId, { kind: 'verdict', verdict: p.verdict });
      return;
    }
    this.armFailOpen(p.callId, wait);
    if (p.kind === 'ask' && wait.cap === undefined) {
      const callId = p.callId;
      wait.cap = this.setTimer(() => {
        // The engine answers at APPROVAL_TIMEOUT_MS; reaching the cap means that answer was lost.
        // `cancel` closes the approval window; the engine ignores it for an approval it already
        // concluded. The deny does not depend on the send.
        this.trySend({ kind: 'cancel', callId });
        this.finishCall(callId, { kind: 'verdict', verdict: { outcome: 'block', reason: TIMEOUT_REASON, decidedBy: 'timeout' } });
      }, ASK_CAP_MS);
    }
  }

  /**
   * Resolves to the engine's filtered output, or the original after FAIL_OPEN_MS or with no
   * channel; then `onFailOpen` is told why (the hook reports it as `inactive`, as for a call). An
   * output longer than MAX_MESSAGE_CHARS is sent as its head with `truncated`: the engine filters
   * that head and the filtered head is what resolves.
   */
  requestOutput(callId: string, output: string, onFailOpen?: OutputFailOpen): Promise<string> {
    // A repeated request for an in-flight callId shares the first wait and does not resend.
    const existing = this.outputs[callId];
    if (existing) return existing.promise;

    const { promise, resolve } = newPromise<string>();
    const wait: OutputWait = { promise, resolve, timer: undefined };
    this.outputs[callId] = wait;
    const failOpen = (reason: 'timeout' | 'channel'): void => {
      if (this.outputs[callId] !== wait) return;
      this.finishOutput(callId, output);
      if (onFailOpen === undefined) return;
      try {
        onFailOpen(reason);
      } catch {
        // the output already went back
      }
    };
    wait.timer = this.setTimer(() => failOpen('timeout'), FAIL_OPEN_MS);
    const m: HookMessage =
      output.length > MAX_MESSAGE_CHARS
        ? { kind: 'result', callId, output: P.slice(output, 0, MAX_MESSAGE_CHARS), threw: false, truncated: true }
        : { kind: 'result', callId, output, threw: false };
    if (!this.trySend(m)) failOpen('channel');
    return promise;
  }

  private trySend(m: HookMessage): boolean {
    try {
      return this.send(m) === true;
    } catch {
      return false;
    }
  }

  /**
   * After FAIL_OPEN_MS the client yields one more macrotask before failing open, so an engine
   * reply already queued behind a page that starved the main thread is processed first. A
   * heartbeat in that gap re-arms the full timer.
   */
  private armFailOpen(callId: string, wait: CallWait): void {
    if (wait.failOpen !== undefined) this.clearTimer(wait.failOpen);
    wait.failOpen = this.setTimer(() => {
      wait.failOpen = this.setTimer(() => this.finishCall(callId, { kind: 'fail-open', reason: 'timeout' }), 0);
    }, FAIL_OPEN_MS);
  }

  /** Resolves with a prototype-less result, so an Object.prototype.then cannot hijack it. */
  private finishCall(callId: string, r: ClientResult): void {
    const wait = this.calls[callId];
    if (!wait) return;
    delete this.calls[callId];
    if (wait.failOpen !== undefined) this.clearTimer(wait.failOpen);
    if (wait.cap !== undefined) this.clearTimer(wait.cap);
    wait.resolve(bare(r));
  }

  private finishOutput(callId: string, output: string): void {
    const wait = this.outputs[callId];
    if (!wait) return;
    delete this.outputs[callId];
    if (wait.timer !== undefined) this.clearTimer(wait.timer);
    wait.resolve(output);
  }
}
