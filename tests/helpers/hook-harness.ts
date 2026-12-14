import { installStackGuard } from '../../src/hook/attribution';
import { installRegistrationPatches, type RegistrationPatches } from '../../src/hook/register';
import { installSideEffectWatch, type SideEffectWatch } from '../../src/hook/side-effects';
import { VerdictClient } from '../../src/hook/verdict-client';
import type { EngineMessage, HookMessage } from '../../src/shared/protocol';
import { installFakeModelContext, type FakeInstall } from './fake-model-context';

// Captured: tests that poison JSON around hook code must not break the harness's own channel copy.
const stringify = JSON.stringify;
const parse = JSON.parse;

/** A scripted engine: the replies it sends for one hook message. */
export type EngineScript = (m: HookMessage) => EngineMessage[];

export const allowAll: EngineScript = (m) => {
  if (m.kind === 'call') return [{ kind: 'verdict', callId: m.callId, verdict: { outcome: 'allow', decidedBy: 'preset' } }];
  if (m.kind === 'result' && typeof m.output === 'string') return [{ kind: 'output', callId: m.callId, output: `filtered:${m.output}` }];
  return [];
};

export const blockAll: EngineScript = (m) =>
  m.kind === 'call' ? [{ kind: 'verdict', callId: m.callId, verdict: { outcome: 'block', reason: 'test block', decidedBy: 'preset' } }] : [];

export const silent: EngineScript = () => [];

export interface Harness extends FakeInstall {
  /** Every hook message, as it crossed the channel (JSON round trip). */
  sent: HookMessage[];
  client: VerdictClient;
  watch: SideEffectWatch & { begun: string[]; ended: string[] };
  /** [callId, regId, effect, ambiguous] per side-effect report (real watch only). */
  effects: [string, string, string, boolean][];
  /** What installRegistrationPatches returned (the decoys' side). */
  patches: RegistrationPatches | null;
  /** The hook's send (records in `sent`, runs the engine script). Set `channel.open = false` to make it fail. */
  send(m: HookMessage): boolean;
  channel: { open: boolean };
  /** The hook's id source. */
  ids(): string;
}

/**
 * A fresh fake ModelContext, a VerdictClient wired to `engine` through a JSON channel, and the
 * registration patches. Timers are looked up at call time, so vi.useFakeTimers() applies.
 * With `realWatch`, the real side-effect watch is installed on window (wrapping Storage etc. again).
 */
export function setupHook(engine: EngineScript = allowAll, realWatch = false): Harness {
  installStackGuard();
  const fake = installFakeModelContext();
  const sent: HookMessage[] = [];
  const effects: Harness['effects'] = [];
  let client: VerdictClient | null = null;
  const channel = { open: true };
  const send = (m: HookMessage): boolean => {
    if (!channel.open) return false;
    const wire = parse(stringify(m)) as HookMessage;
    sent.push(wire);
    const replies = engine(wire);
    queueMicrotask(() => {
      for (const r of replies) client?.onEngineMessage(r);
    });
    return true;
  };
  client = new VerdictClient({
    send,
    now: () => Date.now(),
    setTimeout: ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms)) as typeof setTimeout,
    clearTimeout: ((t: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(t)) as typeof clearTimeout,
  });
  const begun: string[] = [];
  const ended: string[] = [];
  let tamperReported = false;
  const stackTampered = (where: string): void => {
    if (tamperReported) return;
    tamperReported = true;
    send({ kind: 'inactive', reason: 'stack-tampered', detail: where });
  };
  const inner = realWatch
    ? installSideEffectWatch(
        window,
        (callId, regId, effect, ambiguous) => {
          effects.push([callId, regId, effect, ambiguous]);
        },
        stackTampered,
      )
    : null;
  const watch = {
    begun,
    ended,
    begin(callId: string, regId: string) {
      begun.push(callId);
      inner?.begin(callId, regId);
    },
    end(callId: string) {
      ended.push(callId);
      inner?.end(callId);
    },
  };
  let n = 0;
  const ids = (): string => `id-${++n}`;
  const patches = installRegistrationPatches(window, { client, send, ids, docUrl: () => 'http://localhost:5190/', watch, stackTampered });
  return { ...fake, sent, client, watch, effects, patches, send, channel, ids };
}

/** Lets microtasks and short timers run (real timers); the hook reports registrations two macrotasks late. */
export const flush = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function ofKind<K extends HookMessage['kind']>(sent: HookMessage[], kind: K): Extract<HookMessage, { kind: K }>[] {
  return sent.filter((m): m is Extract<HookMessage, { kind: K }> => m.kind === kind);
}
