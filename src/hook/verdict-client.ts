import { APPROVAL_TIMEOUT_MS, FAIL_OPEN_MS, TIMEOUT_REASON } from '../shared/constants';
import type { EngineMessage, HookMessage } from '../shared/protocol';
import type { DecidedBy, Verdict } from '../shared/types';

/*
 * Runs in the page's MAIN world inside the hook bundle. It defines no page
 * global, uses only the injected timers (captured at construction, so a page
 * patching window.setTimeout later cannot reach them), and treats every
 * EngineMessage as untrusted input: anything malformed, unknown, duplicate or
 * late is ignored and never throws.
 */

export interface VerdictClientDeps {
  /** False: no channel to the engine. */
  send(m: HookMessage): boolean;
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

const DECIDED_BY: readonly string[] = [
  'preset',
  'user-rule',
  'managed-rule',
  'session-grant',
  'person',
  'timeout',
  'first-party',
  'fail-open',
] satisfies DecidedBy[];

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
  const { kind, callId } = msg;
  if (typeof callId !== 'string') return null;
  if (kind === 'pending') return { kind, callId };
  if (kind === 'output') {
    const output = msg.output;
    return typeof output === 'string' ? { kind, callId, output } : null;
  }
  if (kind !== 'verdict') return null;
  const v = msg.verdict;
  if (typeof v !== 'object' || v === null) return null;
  const { outcome, decidedBy, reason, approvalId } = v as Record<string, unknown>;
  if (outcome === 'ask') return typeof approvalId === 'string' ? { kind: 'ask', callId } : null;
  if (typeof decidedBy !== 'string' || !DECIDED_BY.includes(decidedBy)) return null;
  const by = decidedBy as DecidedBy;
  if (outcome === 'allow') return { kind: 'final', callId, verdict: { outcome, decidedBy: by } };
  if (outcome === 'block' && typeof reason === 'string') return { kind: 'final', callId, verdict: { outcome, reason, decidedBy: by } };
  return null;
}

export class VerdictClient {
  private readonly send: (m: HookMessage) => boolean;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly calls = new Map<string, CallWait>();
  private readonly outputs = new Map<string, OutputWait>();

  constructor(deps: VerdictClientDeps) {
    // Captured unbound: some hosts reject timer functions called with a foreign `this`.
    const { send, setTimeout: st, clearTimeout: ct } = deps;
    this.send = (m) => send.call(deps, m);
    this.setTimer = st;
    this.clearTimer = ct;
  }

  /** One timer implementation for tool calls and declarative form submits. */
  request(m: Extract<HookMessage, { kind: 'call' | 'form-submit' }>): Promise<ClientResult> {
    const callId = m.callId;
    const existing = this.calls.get(callId);
    if (existing) return existing.promise;

    let resolve!: CallWait['resolve'];
    const promise = new Promise<ClientResult>((res) => (resolve = res));
    const wait: CallWait = { promise, resolve, failOpen: undefined, cap: undefined };
    // Registered before send, so a reply delivered synchronously from send is not lost.
    this.calls.set(callId, wait);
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
    const wait = this.calls.get(p.callId);
    if (!wait) return; // unknown, or already resolved
    if (p.kind === 'final') {
      this.finishCall(p.callId, { kind: 'verdict', verdict: p.verdict });
      return;
    }
    this.armFailOpen(p.callId, wait);
    if (p.kind === 'ask' && wait.cap === undefined) {
      const callId = p.callId;
      wait.cap = this.setTimer(
        () => this.finishCall(callId, { kind: 'verdict', verdict: { outcome: 'block', reason: TIMEOUT_REASON, decidedBy: 'timeout' } }),
        ASK_CAP_MS,
      );
    }
  }

  /** Resolves to the engine's filtered output, or the original after FAIL_OPEN_MS or with no channel. */
  requestOutput(callId: string, output: string): Promise<string> {
    const existing = this.outputs.get(callId);
    if (existing) return existing.promise;

    let resolve!: OutputWait['resolve'];
    const promise = new Promise<string>((res) => (resolve = res));
    const wait: OutputWait = { promise, resolve, timer: undefined };
    this.outputs.set(callId, wait);
    wait.timer = this.setTimer(() => this.finishOutput(callId, output), FAIL_OPEN_MS);
    if (!this.trySend({ kind: 'result', callId, output, threw: false })) this.finishOutput(callId, output);
    return promise;
  }

  private trySend(m: HookMessage): boolean {
    try {
      return this.send(m) === true;
    } catch {
      return false;
    }
  }

  private armFailOpen(callId: string, wait: CallWait): void {
    if (wait.failOpen !== undefined) this.clearTimer(wait.failOpen);
    wait.failOpen = this.setTimer(() => this.finishCall(callId, { kind: 'fail-open', reason: 'timeout' }), FAIL_OPEN_MS);
  }

  private finishCall(callId: string, r: ClientResult): void {
    const wait = this.calls.get(callId);
    if (!wait) return;
    this.calls.delete(callId);
    if (wait.failOpen !== undefined) this.clearTimer(wait.failOpen);
    if (wait.cap !== undefined) this.clearTimer(wait.cap);
    wait.resolve(r);
  }

  private finishOutput(callId: string, output: string): void {
    const wait = this.outputs.get(callId);
    if (!wait) return;
    this.outputs.delete(callId);
    if (wait.timer !== undefined) this.clearTimer(wait.timer);
    wait.resolve(output);
  }
}
