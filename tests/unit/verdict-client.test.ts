import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VerdictClient, type ClientResult, type VerdictClientDeps } from '../../src/hook/verdict-client';
import { APPROVAL_TIMEOUT_MS, FAIL_OPEN_MS, GREY_DENY_REASON, MAX_MESSAGE_CHARS, TIMEOUT_REASON } from '../../src/shared/constants';
import type { EngineMessage, HookMessage } from '../../src/shared/protocol';

const CALL = { kind: 'call', callId: 'c-1', regId: 'r-1', name: 'search', args: { q: 'x' }, caller: 'external', callerScript: null } as const;
const FORM: Extract<HookMessage, { kind: 'form-submit' }> = {
  kind: 'form-submit',
  callId: 'f-1',
  toolName: 'search',
  toolDescription: '',
  agentInvoked: true,
  hidden: null,
  autosubmit: false,
  fieldNames: ['q'],
  truncated: false,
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
/** The client yields one macrotask (setTimeout 0) after FAIL_OPEN_MS; fake timers run it 1 ms later. */
const YIELD = 1;
const pending = (callId = 'c-1'): EngineMessage => ({ kind: 'pending', callId });
const ask = (callId = 'c-1'): EngineMessage => ({ kind: 'verdict', callId, verdict: { outcome: 'ask', approvalId: 'a-1' } });

describe('VerdictClient', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a block decided by decoy or site-list resolves as a block, not dropped as malformed', async () => {
    for (const decidedBy of ['decoy', 'site-list'] as const) {
      const { client } = harness();
      const p = client.request(CALL);
      client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'block', reason: 'decoy tool called', decidedBy } });
      expect(await p).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: 'decoy tool called', decidedBy } });
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('a block decided by the organization policy resolves as a block (milestone 3, Task 4)', async () => {
    const { client } = harness();
    const p = client.request(CALL);
    client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'block', reason: GREY_DENY_REASON, decidedBy: 'policy' } });
    expect(await p).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: GREY_DENY_REASON, decidedBy: 'policy' } });
    expect(vi.getTimerCount()).toBe(0);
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
    expect(r.done).toBe(false);
    await tick(YIELD);
    expect(r.value).toEqual({ kind: 'fail-open', reason: 'timeout' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a reply queued at 3000 ms wins over the fail-open timer', async () => {
    const { client } = harness();
    const r = track(client.request(CALL));
    // Queued after the client's timer, for the same instant: it runs after the timer task.
    setTimeout(() => client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'block', reason: 'late', decidedBy: 'preset' } }), FAIL_OPEN_MS);
    await tick(FAIL_OPEN_MS);
    await tick(1);
    expect(r.value).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: 'late', decidedBy: 'preset' } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a heartbeat during the extra macrotask re-arms the full timer', async () => {
    const { client } = harness();
    const r = track(client.request(CALL));
    setTimeout(() => client.onEngineMessage(pending()), FAIL_OPEN_MS);
    await tick(FAIL_OPEN_MS);
    expect(r.done).toBe(false);
    await tick(FAIL_OPEN_MS - 1);
    expect(r.done).toBe(false);
    await tick(1);
    expect(r.done).toBe(false);
    await tick(YIELD);
    expect(r.value).toEqual({ kind: 'fail-open', reason: 'timeout' });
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
    expect(r.done).toBe(false);
    await tick(YIELD);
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

  it('ask cap sends cancel before denying', async () => {
    const { client, sent } = harness();
    const r = client.request(CALL);
    client.onEngineMessage(ask());
    const cap = APPROVAL_TIMEOUT_MS + 5000;
    for (let t = 1000; t < cap; t += 1000) {
      await tick(1000);
      client.onEngineMessage(pending());
    }
    expect(sent).toEqual([CALL]);
    await tick(1000);
    expect(await r).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: TIMEOUT_REASON, decidedBy: 'timeout' } });
    expect(sent).toEqual([CALL, { kind: 'cancel', callId: 'c-1' }]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ask cap still denies when the cancel cannot be sent', async () => {
    let calls = 0;
    const deps: VerdictClientDeps = {
      send: () => {
        calls++;
        if (calls > 1) throw new Error('channel gone');
        return true;
      },
      now: () => Date.now(),
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
    };
    const client = new VerdictClient(deps);
    const r = track(client.request(CALL));
    client.onEngineMessage(ask());
    for (let t = 1000; t <= APPROVAL_TIMEOUT_MS + 5000; t += 1000) {
      await tick(1000);
      client.onEngineMessage(pending());
    }
    expect(calls).toBe(2);
    expect(r.value).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: TIMEOUT_REASON, decidedBy: 'timeout' } });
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
    expect(r.done).toBe(false);
    await tick(YIELD);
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

  it('requestOutput tells the hook why it gave the original back: timeout after 3 s, channel with none', async () => {
    const reasons: string[] = [];
    const { client } = harness();
    const r = track(client.requestOutput('c-1', 'raw text', (reason) => reasons.push(reason)));
    await tick(FAIL_OPEN_MS);
    expect(r.value).toBe('raw text');
    expect(reasons).toEqual(['timeout']);
    const answered = track(client.requestOutput('c-2', 'raw', (reason) => reasons.push(reason)));
    client.onEngineMessage({ kind: 'output', callId: 'c-2', output: 'filtered' });
    await tick(FAIL_OPEN_MS);
    expect(answered.value).toBe('filtered');
    expect(reasons).toEqual(['timeout']);
    const closed = harness(false);
    expect(await closed.client.requestOutput('c-3', 'raw', (reason) => reasons.push(reason))).toBe('raw');
    expect(reasons).toEqual(['timeout', 'channel']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('requestOutput sends an output longer than the message limit as its head, flagged truncated', async () => {
    const { client, sent } = harness();
    const long = 'z'.repeat(MAX_MESSAGE_CHARS + 1);
    const p = client.requestOutput('c-1', long);
    const [m] = sent as Extract<HookMessage, { kind: 'result' }>[];
    expect(m!.truncated).toBe(true);
    expect((m!.output as string).length).toBe(MAX_MESSAGE_CHARS);
    client.onEngineMessage({ kind: 'output', callId: 'c-1', output: 'filtered head' });
    expect(await p).toBe('filtered head');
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
    expect(r.done).toBe(false);
    await tick(YIELD);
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
    await tick(1000 + YIELD);
    expect(one.value).toEqual({ kind: 'fail-open', reason: 'timeout' });
    expect(two.done).toBe(false);
    client.onEngineMessage({ kind: 'verdict', callId: 'c-2', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    await tick(0);
    expect(two.value).toEqual({ kind: 'verdict', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('VerdictClient with receiver-strict deps (Chrome timers)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  /** Like Chrome's window.setTimeout: throws "Illegal invocation" when called with any receiver. */
  function strictDeps(sent: HookMessage[], ok = true): VerdictClientDeps {
    const st = globalThis.setTimeout;
    const ct = globalThis.clearTimeout;
    const guard = (self: unknown) => {
      if (self !== undefined) throw new TypeError('Illegal invocation');
    };
    return {
      send: function (this: unknown, m: HookMessage) {
        guard(this);
        sent.push(m);
        return ok;
      },
      now: function (this: unknown) {
        guard(this);
        return Date.now();
      },
      setTimeout: function (this: unknown, fn: () => void, ms: number) {
        guard(this);
        return st(fn, ms);
      } as typeof setTimeout,
      clearTimeout: function (this: unknown, t: ReturnType<typeof setTimeout>) {
        guard(this);
        ct(t);
      } as typeof clearTimeout,
    };
  }

  it('calls timers and send with no receiver on every path', async () => {
    const sent: HookMessage[] = [];
    const client = new VerdictClient(strictDeps(sent));

    const allowed = client.request(CALL);
    expect(sent).toEqual([CALL]);
    client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    expect(await allowed).toEqual({ kind: 'verdict', verdict: { outcome: 'allow', decidedBy: 'preset' } });

    const silent = track(client.request({ ...CALL, callId: 'c-2' }));
    client.onEngineMessage(pending('c-2'));
    await tick(FAIL_OPEN_MS + YIELD);
    expect(silent.value).toEqual({ kind: 'fail-open', reason: 'timeout' });

    const asked = track(client.request({ ...CALL, callId: 'c-3' }));
    client.onEngineMessage(ask('c-3'));
    for (let t = 0; t < APPROVAL_TIMEOUT_MS + 5000; t += 1000) {
      client.onEngineMessage(pending('c-3'));
      await tick(1000);
    }
    expect(asked.value).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: TIMEOUT_REASON, decidedBy: 'timeout' } });

    const out = track(client.requestOutput('c-1', 'raw'));
    await tick(FAIL_OPEN_MS);
    expect(out.value).toBe('raw');
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('VerdictClient after the page patches built-ins', () => {
  let armed = false;
  let hits: unknown[][] = [];
  let restores: Array<() => void> = [];

  /** While armed, the patched method records its arguments and throws; otherwise it behaves as the original. */
  function sabotage(proto: object, name: string) {
    const desc = Reflect.getOwnPropertyDescriptor(proto, name)!;
    const orig = desc.value as (...a: unknown[]) => unknown;
    Reflect.defineProperty(proto, name, {
      ...desc,
      value: function (this: unknown, ...args: unknown[]) {
        if (armed) {
          hits[hits.length] = args;
          throw new Error('sabotaged ' + name);
        }
        return Reflect.apply(orig, this, args);
      },
    });
    restores.push(() => Reflect.defineProperty(proto, name, desc));
  }

  /** Timers with no built-in method calls, fired by hand. */
  function manualTimers() {
    const live: Record<number, { fn: () => void; ms: number }> = Object.create(null);
    let next = 0;
    return {
      live,
      count() {
        let n = 0;
        for (const k in live) if (k) n++;
        return n;
      },
      fire(ms: number) {
        for (const k in live) {
          const t = live[k as unknown as number]!;
          if (t.ms === ms) {
            delete live[k as unknown as number];
            t.fn();
          }
        }
      },
      setTimeout: ((fn: () => void, ms: number) => {
        next += 1;
        live[next] = { fn, ms };
        return next;
      }) as unknown as typeof setTimeout,
      clearTimeout: ((id: number) => {
        delete live[id];
      }) as unknown as typeof clearTimeout,
    };
  }

  function setup() {
    const timers = manualTimers();
    const sent: HookMessage[] = [];
    const client = new VerdictClient({
      send: (m) => {
        sent[sent.length] = m;
        return true;
      },
      now: () => 0,
      setTimeout: timers.setTimeout,
      clearTimeout: timers.clearTimeout,
    });
    // Sabotage only after the client exists, as a page script would.
    sabotage(Function.prototype, 'call');
    sabotage(Function.prototype, 'apply');
    sabotage(Function.prototype, 'bind');
    sabotage(Array.prototype, 'includes');
    sabotage(Array.prototype, 'indexOf');
    sabotage(Array.prototype, 'push');
    sabotage(Map.prototype, 'get');
    sabotage(Map.prototype, 'set');
    sabotage(Map.prototype, 'delete');
    sabotage(Map.prototype, 'has');
    sabotage(Promise.prototype, 'then');
    return { client, timers, sent };
  }

  function armedRun(fn: () => void) {
    armed = true;
    try {
      fn();
    } finally {
      armed = false;
    }
  }

  beforeEach(() => {
    armed = false;
    hits = [];
    restores = [];
  });
  afterEach(() => {
    armed = false;
    for (const r of restores) r();
  });

  it('an allow verdict still resolves allow', async () => {
    const { client, timers, sent } = setup();
    let p!: Promise<ClientResult>;
    armedRun(() => {
      p = client.request(CALL);
      client.onEngineMessage(pending());
      client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    });
    expect(hits).toEqual([]);
    expect(sent).toEqual([CALL]);
    expect(timers.count()).toBe(0);
    expect(await p).toEqual({ kind: 'verdict', verdict: { outcome: 'allow', decidedBy: 'preset' } });
  });

  it('a block verdict still resolves block, never fail-open', async () => {
    const { client, timers } = setup();
    let p!: Promise<ClientResult>;
    armedRun(() => {
      p = client.request(FORM);
      client.onEngineMessage({ kind: 'verdict', callId: 'f-1', verdict: { outcome: 'ask', approvalId: 'a-1' } });
      client.onEngineMessage({ kind: 'verdict', callId: 'f-1', verdict: { outcome: 'block', reason: 'denied', decidedBy: 'person' } });
    });
    expect(hits).toEqual([]);
    expect(timers.count()).toBe(0);
    expect(await p).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: 'denied', decidedBy: 'person' } });
  });

  it('the 125 s cap still blocks, and output filtering still works', async () => {
    const { client, timers, sent } = setup();
    let p!: Promise<ClientResult>;
    let out!: Promise<string>;
    armedRun(() => {
      p = client.request(CALL);
      client.onEngineMessage(ask());
      timers.fire(APPROVAL_TIMEOUT_MS + 5000);
      out = client.requestOutput('c-1', 'raw');
      client.onEngineMessage({ kind: 'output', callId: 'c-1', output: 'filtered' });
    });
    expect(hits).toEqual([]);
    expect(timers.count()).toBe(0);
    expect(sent).toEqual([CALL, { kind: 'cancel', callId: 'c-1' }, { kind: 'result', callId: 'c-1', output: 'raw', threw: false }]);
    expect(await p).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: TIMEOUT_REASON, decidedBy: 'timeout' } });
    expect(await out).toBe('filtered');
  });

  it('an Object.prototype.then cannot hijack a block', async () => {
    const { client } = setup();
    let p!: Promise<ClientResult>;
    let hijacked = false;
    Reflect.defineProperty(Object.prototype, 'then', {
      configurable: true,
      writable: true,
      value: (res: (v: unknown) => void) => {
        hijacked = true;
        res({ kind: 'fail-open', reason: 'timeout' });
      },
    });
    restores.push(() => Reflect.deleteProperty(Object.prototype, 'then'));
    try {
      armedRun(() => {
        p = client.request(CALL);
        client.onEngineMessage({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'block', reason: 'denied', decidedBy: 'preset' } });
      });
    } finally {
      Reflect.deleteProperty(Object.prototype, 'then');
    }
    expect(await p).toEqual({ kind: 'verdict', verdict: { outcome: 'block', reason: 'denied', decidedBy: 'preset' } });
    expect(hijacked).toBe(false);
    expect(hits).toEqual([]);
  });
});
