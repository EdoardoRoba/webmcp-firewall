import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VerdictClient, type ClientResult, type VerdictClientDeps } from '../../src/hook/verdict-client';
import { APPROVAL_TIMEOUT_MS, FAIL_OPEN_MS, TIMEOUT_REASON } from '../../src/shared/constants';
import type { EngineMessage, HookMessage } from '../../src/shared/protocol';

const CALL = { kind: 'call', callId: 'c-1', regId: 'r-1', args: { q: 'x' }, caller: 'external', callerScript: null } as const;
const FORM: Extract<HookMessage, { kind: 'form-submit' }> = {
  kind: 'form-submit',
  callId: 'f-1',
  toolName: 'search',
  toolDescription: '',
  agentInvoked: true,
  hidden: null,
  autosubmit: false,
  fieldNames: ['q'],
};

function harness(ok = true) {
  const sent: HookMessage[] = [];
  const deps: VerdictClientDeps = {
    send: (m) => {
      sent.push(m);
      return ok;
    },
    now: () => Date.now(),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
  };
  return { deps, sent, client: new VerdictClient(deps) };
}

function track<T>(p: Promise<T>): { readonly value: T | undefined; readonly done: boolean } {
  const s: { value: T | undefined; done: boolean } = { value: undefined, done: false };
  void p.then((v) => {
    s.value = v;
    s.done = true;
  });
  return s;
}

const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const pending = (callId = 'c-1'): EngineMessage => ({ kind: 'pending', callId });
const ask = (callId = 'c-1'): EngineMessage => ({ kind: 'verdict', callId, verdict: { outcome: 'ask', approvalId: 'a-1' } });

describe('VerdictClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allow resolves', async () => {
    const { client, sent } = harness();
    const p = client.request(CALL);
    expect(sent).toEqual([CALL]);
    client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    expect(await p).toEqual({ kind: 'verdict', verdict: { outcome: 'allow', decidedBy: 'preset' } } satisfies ClientResult);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('block resolves with its reason', async () => {
    const { client } = harness();
    const p = client.request(CALL);
    client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'block', reason: 'nope', decidedBy: 'user-rule' } });
    expect(await p).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: 'nope', decidedBy: 'user-rule' } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('no reply in 3 s fails open with timeout', async () => {
    const { client } = harness();
    const r = track(client.request(CALL));
    await tick(FAIL_OPEN_MS - 1);
    expect(r.done).toBe(false);
    await tick(1);
    expect(r.value).toEqual({ kind: 'fail-open', reason: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('pending heartbeats keep it waiting', async () => {
    const { client } = harness();
    const r = track(client.request(CALL));
    for (let t = 0; t < 10; t++) {
      await tick(1000);
      client.onEngineMessage(pending());
    }
    expect(r.done).toBe(false);
    await tick(FAIL_OPEN_MS - 1);
    expect(r.done).toBe(false);
    await tick(1);
    expect(r.value).toEqual({ kind: 'fail-open', reason: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ask then no answer denies at 125 s even with heartbeats', async () => {
    const { client } = harness();
    const r = track(client.request(CALL));
    client.onEngineMessage(ask());
    const cap = APPROVAL_TIMEOUT_MS + 5000;
    for (let t = 1000; t < cap; t += 1000) {
      await tick(1000);
      client.onEngineMessage(pending());
      // A re-sent ask must not restart the absolute cap.
      if (t === 60_000) client.onEngineMessage(ask());
    }
    expect(r.done).toBe(false);
    await tick(1000);
    expect(r.value).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: TIMEOUT_REASON, decidedBy: 'timeout' } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ask then worker silent fails open after 3 s', async () => {
    // Documented: an unresponsive engine fails open; the relay's resend (Task 10) normally prevents this.
    const { client } = harness();
    const r = track(client.request(CALL));
    await tick(2000);
    client.onEngineMessage(ask());
    await tick(FAIL_OPEN_MS - 1);
    expect(r.done).toBe(false);
    await tick(1);
    expect(r.value).toEqual({ kind: 'fail-open', reason: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('no channel fails open at once with reason channel', async () => {
    const { client } = harness(false);
    expect(await client.request(CALL)).toEqual({ kind: 'fail-open', reason: 'channel' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('send throwing counts as no channel', async () => {
    const { deps } = harness();
    const client = new VerdictClient({
      ...deps,
      send: () => {
        throw new Error('port closed');
      },
    });
    expect(await client.request(CALL)).toEqual({ kind: 'fail-open', reason: 'channel' });
    expect(await client.requestOutput('c-1', 'raw')).toBe('raw');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a verdict delivered synchronously from send resolves', async () => {
    const { deps } = harness();
    const client: VerdictClient = new VerdictClient({
      ...deps,
      send: (m) => {
        if (m.kind === 'call') client.onEngineMessage({ kind: 'verdict', callId: m.callId, verdict: { outcome: 'allow', decidedBy: 'preset' } });
        return true;
      },
    });
    expect(await client.request(CALL)).toEqual({ kind: 'verdict', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('requestOutput resolves to the filtered output', async () => {
    const { client, sent } = harness();
    const p = client.requestOutput('c-1', 'raw text');
    expect(sent).toEqual([{ kind: 'result', callId: 'c-1', output: 'raw text', threw: false }]);
    client.onEngineMessage({ kind: 'output', callId: 'c-1', output: 'filtered' });
    expect(await p).toBe('filtered');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('requestOutput falls back to the original after 3 s', async () => {
    const { client } = harness();
    const r = track(client.requestOutput('c-1', 'raw text'));
    await tick(FAIL_OPEN_MS - 1);
    expect(r.done).toBe(false);
    await tick(1);
    expect(r.value).toBe('raw text');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('requestOutput with no channel returns the original at once', async () => {
    const { client } = harness(false);
    expect(await client.requestOutput('c-1', 'raw text')).toBe('raw text');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('form-submit uses the same timers', async () => {
    const silent = harness();
    const r = track(silent.client.request(FORM));
    await tick(FAIL_OPEN_MS - 1);
    expect(r.done).toBe(false);
    await tick(1);
    expect(r.value).toEqual({ kind: 'fail-open', reason: 'timeout' });

    const answered = harness();
    const p = answered.client.request(FORM);
    expect(answered.sent).toEqual([FORM]);
    answered.client.onEngineMessage({ kind: 'verdict', callId: 'f-1', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    expect(await p).toEqual({ kind: 'verdict', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores unknown, duplicate, late and malformed engine messages', async () => {
    const { client } = harness();
    const p = client.request(CALL);
    const junk: unknown[] = [
      null,
      undefined,
      42,
      'verdict',
      [],
      {},
      { kind: 'verdict' },
      { kind: 'verdict', callId: 'c-1' },
      { kind: 'verdict', callId: 'c-1', verdict: null },
      { kind: 'verdict', callId: 'c-1', verdict: { outcome: 'maybe' } },
      { kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow' } },
      { kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'nobody' } },
      { kind: 'verdict', callId: 'c-1', verdict: { outcome: 'block', decidedBy: 'preset' } },
      { kind: 'verdict', callId: 'c-1', verdict: { outcome: 'ask' } },
      { kind: 'verdict', callId: 7, verdict: { outcome: 'allow', decidedBy: 'preset' } },
      { kind: 'output', callId: 'c-1', output: 3 },
      { kind: 'pending' },
      { kind: 'other', callId: 'c-1' },
      { kind: 'verdict', callId: 'c-unknown', verdict: { outcome: 'allow', decidedBy: 'preset' } },
      { kind: 'pending', callId: 'c-unknown' },
      { kind: 'output', callId: 'c-unknown', output: 'x' },
      Object.create(null),
      new Proxy({}, { get: () => { throw new Error('trap'); } }),
    ];
    for (const m of junk) expect(() => client.onEngineMessage(m as EngineMessage)).not.toThrow();

    client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'block', reason: 'first', decidedBy: 'preset' } });
    client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    expect(await p).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: 'first', decidedBy: 'preset' } });
    // After resolution: no throw, no effect.
    expect(() => client.onEngineMessage(pending())).not.toThrow();
    expect(() => client.onEngineMessage(ask())).not.toThrow();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the resolved verdict is a fresh object, not the message', async () => {
    const { client } = harness();
    const p = client.request(CALL);
    const verdict = { outcome: 'allow', decidedBy: 'preset', extra: 'x' } as const;
    client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict } as EngineMessage);
    const r = await p;
    expect(r).toEqual({ kind: 'verdict', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    expect(r.kind === 'verdict' && r.verdict).not.toBe(verdict);
  });

  it('a repeated request for an in-flight callId shares the first one', async () => {
    const { client, sent } = harness();
    const a = client.request(CALL);
    const b = client.request(CALL);
    expect(sent).toHaveLength(1);
    client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    expect(await a).toEqual(await b);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('concurrent calls keep separate timers', async () => {
    const { client } = harness();
    const one = track(client.request(CALL));
    await tick(2000);
    const two = track(client.request({ ...CALL, callId: 'c-2' }));
    await tick(1000);
    expect(one.value).toEqual({ kind: 'fail-open', reason: 'timeout' });
    expect(two.done).toBe(false);
    client.onEngineMessage({ kind: 'verdict', callId: 'c-2', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    await tick(0);
    expect(two.value).toEqual({ kind: 'verdict', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    expect(vi.getTimerCount()).toBe(0);
  });
});
