import { installStackGuard } from '../../src/hook/attribution';
import { installRegistrationPatches } from '../../src/hook/register';
import { installSideEffectWatch, type SideEffectWatch } from '../../src/hook/side-effects';
import { VerdictClient } from '../../src/hook/verdict-client';
import type { EngineMessage, HookMessage } from '../../src/shared/protocol';
import { installFakeModelContext, type FakeInstall } from './fake-model-context';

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
  const send = (m: HookMessage): boolean => {
    const wire = JSON.parse(JSON.stringify(m)) as HookMessage;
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
  installRegistrationPatches(window, { client, send, ids: () => `id-${++n}`, docUrl: () => 'http://localhost:5190/', watch, stackTampered });
  return { ...fake, sent, client, watch, effects };
}

/** Lets microtasks and short timers run (real timers); the hook reports registrations two macrotasks late. */
export const flush = (ms = 10): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function ofKind<K extends HookMessage['kind']>(sent: HookMessage[], kind: K): Extract<HookMessage, { kind: K }>[] {
  return sent.filter((m): m is Extract<HookMessage, { kind: K }> => m.kind === kind);
}
