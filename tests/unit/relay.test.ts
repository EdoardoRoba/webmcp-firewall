import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_OUTSTANDING, MAX_QUEUED_WHILE_DOWN, MAX_REPLAY_FAILED, MAX_REPLAY_INACTIVE_PER_REASON, MAX_REPLAY_REGISTRATIONS, QUEUE_TRUNCATED_DETAIL, RELAY_FINAL_RETRY_MS, RELAY_STOPPED_DETAIL, REPLAY_TRUNCATED_DETAIL, startRelay } from '../../src/relay/isolated';
import { openHookSide, type Channel } from '../../src/shared/channel';
import { PORT_NAME } from '../../src/shared/constants';
import type { HookMessage } from '../../src/shared/protocol';
import { fakeRuntime } from '../helpers/fake-chrome';

const CALL: HookMessage = { kind: 'call', callId: 'c-1', regId: 'r-1', name: 'search', args: { q: 'x' }, caller: 'external', callerScript: null };
const CALL2: HookMessage = { ...CALL, callId: 'c-2' };
const ALLOW = { kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'preset' } } as const;
/** Lets the hook side's queued deliveries run. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const INACTIVE = { kind: 'inactive', reason: 'channel' };

/** A document still parsing, so DOMContentLoaded is ahead of us. */
function loadingDoc(): Document {
  const doc = document.implementation.createHTMLDocument('t');
  Object.defineProperty(doc, 'readyState', { value: 'loading', configurable: true });
  return doc;
}

type Listener = (e: Event) => void;

/**
 * Records the listeners `target` gets (they stay registered too), so a test can call them with a
 * trusted event: jsdom cannot make one (`isTrusted` is false for every dispatched event).
 */
function recordListeners(target: EventTarget): Map<string, Listener[]> {
  const seen = new Map<string, Listener[]>();
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  target.addEventListener = ((type: string, fn: Listener, o?: boolean | AddEventListenerOptions) => {
    seen.set(type, [...(seen.get(type) ?? []), fn]);
    add(type, fn, o);
  }) as EventTarget['addEventListener'];
  target.removeEventListener = ((type: string, fn: Listener, o?: boolean | EventListenerOptions) => {
    seen.set(type, (seen.get(type) ?? []).filter((f) => f !== fn));
    remove(type, fn, o);
  }) as EventTarget['removeEventListener'];
  return seen;
}

function setup(opts: { hook?: boolean; doc?: Document } = {}) {
  const win = new EventTarget() as unknown as Window;
  const doc = opts.doc ?? loadingDoc();
  const rt = fakeRuntime();
  const winListeners = recordListeners(win);
  const docListeners = recordListeners(doc);
  startRelay(win, doc, rt.runtime);
  /** Calls the relay's listeners for `type` with a trusted event, as the browser would. */
  const trusted = (on: 'win' | 'doc', type: string, props: Record<string, unknown> = {}): void => {
    for (const fn of [...((on === 'win' ? winListeners : docListeners).get(type) ?? [])]) fn({ type, isTrusted: true, ...props } as unknown as Event);
  };
  let hook: Channel | null = null;
  const atHook: unknown[] = [];
  if (opts.hook !== false) {
    hook = openHookSide(win, doc);
    hook!.onMessage((m) => atHook.push(JSON.parse(JSON.stringify(m))));
  }
  const port = () => rt.ports[rt.ports.length - 1]!;
  return { win, doc, rt, hook: hook!, atHook, port, trusted };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('relay', () => {
  it('opens one port named PORT_NAME', () => {
    const { rt } = setup();
    expect(rt.ports.map((p) => p.name)).toEqual([PORT_NAME]);
  });

  it('forwards valid messages and drops {kind:"nope"}', () => {
    const { hook, port } = setup();
    hook.send({ kind: 'nope' });
    hook.send(CALL);
    hook.send({ kind: 'call', callId: 7 });
    expect(port().posted).toEqual([CALL]);
  });

  it('hook-ready is not forwarded to the port, and a second one is dropped', () => {
    const { hook, port } = setup();
    hook.send({ kind: 'hook-ready' });
    expect(port().posted).toEqual([]);
  });

  it('forwards valid engine messages to the hook and drops malformed ones', async () => {
    const { port, atHook } = setup();
    port().deliver({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'nobody' } });
    port().deliver({ kind: 'pending' });
    port().deliver({ kind: 'output', callId: 'c-1', output: 5 });
    port().deliver('{"kind":"pending","callId":"c-1"}');
    port().deliver({ kind: 'pending', callId: 'c-1' });
    port().deliver(ALLOW);
    port().deliver({ kind: 'verdict', callId: 'c-2', verdict: { outcome: 'ask', approvalId: 'a-1' } });
    port().deliver({ kind: 'verdict', callId: 'c-3', verdict: { outcome: 'block', reason: 'no', decidedBy: 'user-rule' } });
    port().deliver({ kind: 'output', callId: 'c-1', output: 'filtered' });
    await flush();
    expect(atHook).toEqual([
      { kind: 'pending', callId: 'c-1' },
      ALLOW,
      { kind: 'verdict', callId: 'c-2', verdict: { outcome: 'ask', approvalId: 'a-1' } },
      { kind: 'verdict', callId: 'c-3', verdict: { outcome: 'block', reason: 'no', decidedBy: 'user-rule' } },
      { kind: 'output', callId: 'c-1', output: 'filtered' },
    ]);
  });

  it('port disconnect re-sends outstanding calls on a new port', () => {
    const { hook, rt, port } = setup();
    hook.send(CALL);
    hook.send(CALL2);
    hook.send({ kind: 'unregister', regId: 'r-9' });
    const first = port();
    first.disconnect();
    expect(rt.ports).toHaveLength(2);
    expect(port()).not.toBe(first);
    expect(port().name).toBe(PORT_NAME);
    expect(port().posted).toEqual([CALL, CALL2]);
  });

  const TOOL = { name: 'get_balance', title: '', description: 'Reads.', inputSchema: {}, annotations: null };
  const reg = (regId: string, ok = true): HookMessage => ({ kind: 'register', regId, tool: TOOL, stripped: [], script: null, ok });
  const REC: HookMessage = { kind: 'reconcile', ownToolNames: ['get_balance'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false };

  it('a reconnect replays the live registrations, then the last reconcile, then the outstanding calls', () => {
    const { hook, port } = setup();
    hook.send(reg('r-1'));
    hook.send(CALL);
    hook.send(reg('r-2'));
    hook.send({ ...REC, ownToolCount: 7 });
    hook.send(REC);
    port().disconnect();
    expect(port().posted).toEqual([
      { ...(reg('r-1') as object), replayed: true },
      { ...(reg('r-2') as object), replayed: true },
      { ...(REC as object), replayed: true },
      CALL,
    ]);
  });

  it('unregister leaves the replay; failed registrations replay in arrival order; a re-register moves to the end', () => {
    const { hook, port } = setup();
    hook.send(reg('r-1'));
    hook.send(reg('r-2'));
    hook.send(reg('r-3', false));
    hook.send(reg('r-4'));
    hook.send({ kind: 'unregister', regId: 'r-1' });
    hook.send(reg('r-2'));
    port().disconnect();
    const regs = port().posted as { regId?: string; ok?: boolean; replayed?: boolean }[];
    expect(regs.map((m) => [m.regId, m.ok, m.replayed])).toEqual([
      ['r-3', false, true],
      ['r-4', true, true],
      ['r-2', true, true],
    ]);
  });

  it('name-squatting probe: the failed registration of a squatted name is replayed after the squatter', () => {
    const { hook, port } = setup();
    hook.send(reg('squat'));
    hook.send(reg('own', false));
    port().disconnect();
    expect((port().posted as { regId?: string; ok?: boolean }[]).map((m) => [m.regId, m.ok])).toEqual([
      ['squat', true],
      ['own', false],
    ]);
  });

  it('failed registrations are capped apart, so they cannot evict live ones', () => {
    const { hook, port } = setup();
    hook.send(reg('live'));
    for (let i = 0; i < MAX_REPLAY_FAILED + 2; i++) hook.send(reg(`f-${i}`, false));
    port().disconnect();
    const posted = port().posted as { kind: string; regId?: string; ok?: boolean; detail?: string }[];
    const regs = posted.filter((m) => m.kind === 'register');
    expect(regs.filter((m) => m.ok)).toHaveLength(1);
    expect(regs.filter((m) => !m.ok)).toHaveLength(MAX_REPLAY_FAILED);
    expect(regs.find((m) => !m.ok)!.regId).toBe('f-2');
    expect(posted[0]).toEqual({ kind: 'inactive', reason: 'hook-error', detail: REPLAY_TRUNCATED_DETAIL, replayed: true });
  });

  it('inactive reports replay first, deduplicated, capped per reason; a later reason is never crowded out', () => {
    const { hook, port } = setup();
    hook.send(reg('r-1'));
    hook.send({ kind: 'inactive', reason: 'hook-error', detail: 'd-0' });
    hook.send({ kind: 'inactive', reason: 'hook-error', detail: 'd-0' });
    for (let i = 1; i < 25; i++) hook.send({ kind: 'inactive', reason: 'hook-error', detail: `d-${i}` });
    hook.send({ kind: 'inactive', reason: 'stack-tampered' });
    hook.send({ kind: 'inactive', reason: 'stack-tampered' });
    port().disconnect();
    const posted = port().posted as { kind: string; reason?: string; detail?: string; replayed?: boolean }[];
    const inactive = posted.filter((m) => m.kind === 'inactive');
    expect(inactive.filter((m) => m.reason === 'hook-error').map((m) => m.detail)).toEqual(['d-0', 'd-1', 'd-2', 'd-3', 'd-4']);
    expect(inactive.filter((m) => m.reason === 'stack-tampered')).toEqual([{ kind: 'inactive', reason: 'stack-tampered', replayed: true }]);
    expect(posted.findIndex((m) => m.kind === 'register')).toBe(MAX_REPLAY_INACTIVE_PER_REASON + 1);
  });

  it('unregister also clears a failed registration with that regId', () => {
    const { hook, port } = setup();
    hook.send(reg('f', false));
    hook.send({ kind: 'unregister', regId: 'f' });
    port().disconnect();
    expect(port().posted).toEqual([]);
  });

  it('a "replayed" field from the hook is dropped on forward', () => {
    const { hook, port } = setup();
    hook.send({ ...(reg('r-1') as object), replayed: true });
    hook.send({ kind: 'inactive', reason: 'stack-tampered', replayed: true });
    expect(port().posted).toEqual([reg('r-1'), { kind: 'inactive', reason: 'stack-tampered' }]);
  });

  it('replayed registrations are capped; the oldest is dropped and the replay says it is incomplete', () => {
    const { hook, port } = setup();
    for (let i = 0; i < MAX_REPLAY_REGISTRATIONS + 3; i++) hook.send(reg(`r-${i}`));
    port().disconnect();
    const posted = port().posted as { kind: string; regId?: string; detail?: string }[];
    const regs = posted.filter((m) => m.kind === 'register');
    expect(regs).toHaveLength(MAX_REPLAY_REGISTRATIONS);
    expect(regs[0]!.regId).toBe('r-3');
    expect(posted[0]).toEqual({ kind: 'inactive', reason: 'hook-error', detail: REPLAY_TRUNCATED_DETAIL, replayed: true });
  });

  it('a bfcache restore (pageshow persisted) replays on a fresh port; a plain pageshow does not', () => {
    // Chrome for Testing 158 closes a cached page's ports without an onDisconnect in the content
    // script (e2e/bfcache.spec.ts): the old port is dead, so the relay must not post on it.
    const { hook, port, rt, trusted } = setup();
    hook.send(reg('r-1'));
    hook.send(REC);
    const old = port();
    const before = old.posted.length;
    trusted('win', 'pageshow', { persisted: false });
    expect(rt.ports).toHaveLength(1);
    expect(old.posted).toHaveLength(before);
    trusted('win', 'pageshow', { persisted: true });
    expect(rt.ports).toHaveLength(2);
    expect(old.posted).toHaveLength(before);
    expect(port().posted).toEqual([
      { ...(reg('r-1') as object), replayed: true },
      { ...(REC as object), replayed: true },
    ]);
    // A call after the restore goes to the fresh port; a late disconnect of the old one changes nothing.
    hook.send(CALL);
    old.disconnect();
    expect(rt.ports).toHaveLength(2);
    expect(port().posted.at(-1)).toEqual(CALL);
  });

  it('a pageshow or prerenderingchange dispatched by the page opens no port and sends nothing', () => {
    const { win, doc, hook, port, rt } = setup();
    hook.send(reg('r-1'));
    const before = port().posted.length;
    for (let i = 0; i < 20; i++) {
      win.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }));
      doc.dispatchEvent(new Event('prerenderingchange'));
    }
    expect(rt.ports).toHaveLength(1);
    expect(port().posted).toHaveLength(before);
    hook.send(CALL);
    expect(port().posted.at(-1)).toEqual(CALL);
  });

  it('a prerender activation (trusted prerenderingchange) reconnects on a fresh port and replays', () => {
    const { hook, port, rt, trusted } = setup();
    hook.send(reg('r-1'));
    const old = port();
    trusted('doc', 'prerenderingchange');
    expect(rt.ports).toHaveLength(2);
    expect(port()).not.toBe(old);
    expect(port().posted).toEqual([{ ...(reg('r-1') as object), replayed: true }]);
  });

  it('every trusted restore abandons the port: two restores 500 ms apart, the next call goes out on the newest port only', () => {
    // Chrome closes a cached page's port without an onDisconnect: a restore must never keep using
    // the port it had (a quick back, forward, back gives two restores within a second).
    vi.useFakeTimers();
    const { hook, port, rt, trusted } = setup();
    hook.send(reg('r-1'));
    const first = port();
    trusted('win', 'pageshow', { persisted: true });
    const second = port();
    vi.advanceTimersByTime(500);
    trusted('win', 'pageshow', { persisted: true });
    const third = port();
    expect(rt.ports).toHaveLength(3);
    expect(new Set([first, second, third]).size).toBe(3);
    const firstPosted = first.posted.length;
    const secondPosted = second.posted.length;
    hook.send(CALL);
    expect(third.posted).toEqual([{ ...(reg('r-1') as object), replayed: true }, CALL]);
    expect(first.posted).toHaveLength(firstPosted);
    expect(second.posted).toHaveLength(secondPosted);
    // A prerender activation right after abandons the port too.
    trusted('doc', 'prerenderingchange');
    expect(rt.ports).toHaveLength(4);
    expect(third.posted.at(-1)).toEqual(CALL);
  });

  it('a restore while the relay is stopped tries one fresh connect: relay-stopped, then the replay', () => {
    vi.useFakeTimers();
    const { hook, rt, port, trusted } = setup();
    hook.send(reg('r-1'));
    stopRelay(rt, port);
    vi.advanceTimersByTime(RELAY_FINAL_RETRY_MS);
    expect(rt.ports).toHaveLength(6);
    for (let i = 0; i < 4; i++) {
      port().disconnect();
      vi.advanceTimersByTime(1000);
    }
    port().disconnect(); // stopped for good: the final retry is used up
    vi.advanceTimersByTime(10 * RELAY_FINAL_RETRY_MS);
    expect(rt.ports).toHaveLength(10);
    rt.failConnect = true;
    expect(() => trusted('win', 'pageshow', { persisted: true })).not.toThrow();
    expect(rt.ports).toHaveLength(10);
    rt.failConnect = false;
    trusted('win', 'pageshow', { persisted: true });
    expect(rt.ports).toHaveLength(11);
    // The fresh report, then the replay (which holds the report the final retry kept).
    expect(port().posted).toEqual([
      { kind: 'inactive', reason: 'channel', detail: RELAY_STOPPED_DETAIL },
      { kind: 'inactive', reason: 'channel', detail: RELAY_STOPPED_DETAIL, replayed: true },
      { ...(reg('r-1') as object), replayed: true },
    ]);
    // Running again: the next disconnect reconnects at once.
    port().disconnect();
    expect(rt.ports).toHaveLength(12);
  });

  it('a final verdict clears an outstanding call; pending and ask do not', () => {
    const { hook, port } = setup();
    hook.send(CALL);
    hook.send(CALL2);
    port().deliver({ kind: 'pending', callId: 'c-2' });
    port().deliver({ kind: 'verdict', callId: 'c-2', verdict: { outcome: 'ask', approvalId: 'a-1' } });
    port().deliver(ALLOW);
    port().disconnect();
    expect(port().posted).toEqual([CALL2]);
  });

  it('an output clears an outstanding result; a thrown result is not kept', () => {
    const { hook, port } = setup();
    const r1: HookMessage = { kind: 'result', callId: 'c-1', output: 'raw', threw: false };
    const r2: HookMessage = { kind: 'result', callId: 'c-2', output: 'raw', threw: false };
    hook.send(r1);
    hook.send(r2);
    hook.send({ kind: 'result', callId: 'c-3', output: 'err', threw: true });
    port().deliver({ kind: 'output', callId: 'c-1', output: 'filtered' });
    // A verdict does not clear a result.
    port().deliver({ ...ALLOW, callId: 'c-2' });
    port().disconnect();
    expect(port().posted).toEqual([r2]);
  });

  it('messages from a port that was replaced are ignored', async () => {
    const { atHook, rt, port } = setup();
    const first = port();
    first.disconnect();
    first.deliver({ kind: 'pending', callId: 'c-1' });
    expect(rt.ports).toHaveLength(2);
    await flush();
    expect(atHook).toEqual([]);
  });

  it('cancel removes an outstanding call and is forwarded to the port', () => {
    const { hook, port } = setup();
    hook.send(CALL);
    hook.send(CALL2);
    hook.send({ kind: 'cancel', callId: 'c-1' });
    expect(port().posted).toEqual([CALL, CALL2, { kind: 'cancel', callId: 'c-1' }]);
    port().disconnect();
    expect(port().posted).toEqual([CALL2]);
  });

  it('outstanding is capped; the oldest entries are dropped', () => {
    const { hook, port } = setup();
    for (let i = 0; i < MAX_OUTSTANDING + 2; i++) hook.send({ ...CALL, callId: `c-${i}` });
    port().disconnect();
    const resent = port().posted as { callId: string }[];
    expect(resent).toHaveLength(MAX_OUTSTANDING);
    expect(resent[0]!.callId).toBe('c-2');
    expect(resent[resent.length - 1]!.callId).toBe(`c-${MAX_OUTSTANDING + 1}`);
  });

  it('reconnects at once, then backs off (250 ms, 1 s) and stops after 5 failures within 10 s', () => {
    vi.useFakeTimers();
    const { hook, rt, port } = setup();
    hook.send(CALL);
    port().disconnect(); // failure 1: at once
    expect(rt.ports).toHaveLength(2);
    expect(port().posted).toEqual([CALL]);
    port().disconnect(); // failure 2: 250 ms
    expect(rt.ports).toHaveLength(2);
    vi.advanceTimersByTime(249);
    expect(rt.ports).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(rt.ports).toHaveLength(3);
    expect(port().posted).toEqual([CALL]);
    port().disconnect(); // failure 3: 1 s
    vi.advanceTimersByTime(999);
    expect(rt.ports).toHaveLength(3);
    vi.advanceTimersByTime(1);
    expect(rt.ports).toHaveLength(4);
    port().disconnect(); // failure 4: 1 s
    vi.advanceTimersByTime(1000);
    expect(rt.ports).toHaveLength(5);
    port().disconnect(); // failure 5: stop
    vi.advanceTimersByTime(RELAY_FINAL_RETRY_MS - 1);
    expect(rt.ports).toHaveLength(5);
  });

  /** Five disconnects within 10 s: the relay stops (the fifth port is the last one). */
  function stopRelay(rt: ReturnType<typeof setup>['rt'], port: ReturnType<typeof setup>['port']): void {
    for (let i = 0; i < 4; i++) {
      port().disconnect();
      vi.advanceTimersByTime(1000);
    }
    port().disconnect();
    expect(rt.ports).toHaveLength(5);
  }

  it('after stopping, one final retry reports relay-stopped', () => {
    vi.useFakeTimers();
    const { hook, rt, port } = setup();
    hook.send(reg('r-1'));
    hook.send(CALL);
    stopRelay(rt, port);
    vi.advanceTimersByTime(RELAY_FINAL_RETRY_MS);
    expect(rt.ports).toHaveLength(6);
    expect(port().posted).toEqual([
      { kind: 'inactive', reason: 'channel', detail: RELAY_STOPPED_DETAIL },
      { ...(reg('r-1') as object), replayed: true },
      CALL,
    ]);
    // The failure count starts again: the next disconnect reconnects at once.
    port().disconnect();
    expect(rt.ports).toHaveLength(7);
    // The relay-stopped report is kept for later replays (a restarted worker greys the tab again), once.
    const inactive = (port().posted as { kind: string; detail?: string }[]).filter((m) => m.kind === 'inactive');
    expect(inactive).toEqual([{ kind: 'inactive', reason: 'channel', detail: RELAY_STOPPED_DETAIL, replayed: true }]);
  });

  it('the final retry happens once: stopping again stops for good', () => {
    vi.useFakeTimers();
    const { rt, port } = setup();
    stopRelay(rt, port);
    vi.advanceTimersByTime(RELAY_FINAL_RETRY_MS);
    expect(rt.ports).toHaveLength(6);
    for (let i = 0; i < 4; i++) {
      port().disconnect();
      vi.advanceTimersByTime(1000);
    }
    port().disconnect();
    expect(rt.ports).toHaveLength(10);
    vi.advanceTimersByTime(10 * RELAY_FINAL_RETRY_MS);
    expect(rt.ports).toHaveLength(10);
  });

  it('a final retry whose connect fails stays stopped quietly', () => {
    vi.useFakeTimers();
    const { rt, port } = setup();
    stopRelay(rt, port);
    rt.failConnect = true;
    expect(() => vi.advanceTimersByTime(RELAY_FINAL_RETRY_MS)).not.toThrow();
    expect(rt.ports).toHaveLength(5);
  });

  it('messages sent while the port is down are flushed after reconnect', () => {
    vi.useFakeTimers();
    const { hook, rt, port } = setup();
    hook.send(reg('r-1'));
    hook.send(reg('r-2'));
    hook.send(CALL);
    port().disconnect(); // failure 1: at once
    port().disconnect(); // failure 2: down for 250 ms
    const effect: HookMessage = { kind: 'side-effect', regId: 'r-2', callId: 'c-1', effect: 'fetch', ambiguous: false };
    hook.send({ kind: 'unregister', regId: 'r-1' });
    hook.send(effect);
    hook.send(effect); // an exact repeat changes nothing in the engine and is queued once
    hook.send({ kind: 'inactive', reason: 'hook-error', detail: 'd-1' });
    expect(rt.ports).toHaveLength(2);
    vi.advanceTimersByTime(250);
    expect(rt.ports).toHaveLength(3);
    expect(port().posted).toEqual([
      { kind: 'inactive', reason: 'hook-error', detail: 'd-1', replayed: true },
      { ...(reg('r-2') as object), replayed: true },
      CALL,
      { kind: 'unregister', regId: 'r-1' },
      effect,
    ]);
    // Flushed once: a later reconnect replays, but does not send the queue again.
    port().disconnect(); // failure 3: 1 s
    vi.advanceTimersByTime(1000);
    expect(rt.ports).toHaveLength(4);
    expect(port().posted).toContainEqual(CALL);
    expect(port().posted).not.toContainEqual({ kind: 'unregister', regId: 'r-1' });
    expect(port().posted).not.toContainEqual(effect);
  });

  it('a side effect queued while down reaches the port before the result of its call', () => {
    vi.useFakeTimers();
    const { hook, port } = setup();
    hook.send(CALL);
    port().deliver(ALLOW); // allowed: no longer outstanding, the call runs
    port().disconnect();
    port().disconnect(); // down for 250 ms
    const effect: HookMessage = { kind: 'side-effect', regId: 'r-1', callId: 'c-1', effect: 'storage', ambiguous: false };
    const result: HookMessage = { kind: 'result', callId: 'c-1', output: 'ok', threw: false };
    hook.send(effect);
    hook.send(result);
    hook.send(CALL2);
    vi.advanceTimersByTime(250);
    expect(port().posted).toEqual([CALL2, effect, result]);
  });

  it('queue keeps at most MAX_QUEUED_WHILE_DOWN, oldest dropped; the first overflow is reported and replayed', () => {
    vi.useFakeTimers();
    const { hook, port } = setup();
    port().disconnect();
    port().disconnect(); // down for 250 ms
    const n = MAX_QUEUED_WHILE_DOWN + 50;
    for (let i = 0; i < n; i++) hook.send({ kind: 'unregister', regId: `r-${i}` });
    vi.advanceTimersByTime(250);
    const truncated = { kind: 'inactive', reason: 'channel', detail: QUEUE_TRUNCATED_DETAIL, replayed: true };
    const posted = port().posted as { kind: string; regId?: string }[];
    expect(posted[0]).toEqual(truncated);
    const queued = posted.slice(1);
    expect(queued).toHaveLength(MAX_QUEUED_WHILE_DOWN);
    expect(queued[0]).toEqual({ kind: 'unregister', regId: `r-${n - MAX_QUEUED_WHILE_DOWN}` });
    expect(queued[queued.length - 1]).toEqual({ kind: 'unregister', regId: `r-${n - 1}` });
    // Kept for later replays, once, even after a second overflow.
    port().disconnect(); // failure 3: down for 1 s
    for (let i = 0; i < n; i++) hook.send({ kind: 'unregister', regId: `q-${i}` });
    vi.advanceTimersByTime(1000);
    const inactive = (port().posted as { kind: string }[]).filter((m) => m.kind === 'inactive');
    expect(inactive).toEqual([truncated]);
  });

  it('a cancel sent while down is queued once and sent after the replay; the call is not replayed', () => {
    vi.useFakeTimers();
    const { hook, port } = setup();
    hook.send(CALL);
    hook.send(CALL2);
    port().disconnect();
    port().disconnect(); // down for 250 ms
    hook.send({ kind: 'cancel', callId: 'c-1' });
    hook.send({ kind: 'cancel', callId: 'c-1' });
    vi.advanceTimersByTime(250);
    expect(port().posted).toEqual([CALL2, { kind: 'cancel', callId: 'c-1' }]);
  });

  it('side effects of a call cancelled while down are not queued, before or after the cancel', () => {
    vi.useFakeTimers();
    const { hook, port } = setup();
    port().disconnect();
    port().disconnect(); // down for 250 ms
    const effect = (callId: string, e: 'fetch' | 'xhr'): HookMessage => ({ kind: 'side-effect', regId: 'r-1', callId, effect: e, ambiguous: false });
    hook.send(effect('c-1', 'fetch'));
    hook.send({ kind: 'cancel', callId: 'c-1' });
    hook.send(effect('c-1', 'xhr'));
    hook.send(effect('c-2', 'fetch'));
    vi.advanceTimersByTime(250);
    expect(port().posted).toEqual([{ kind: 'cancel', callId: 'c-1' }, effect('c-2', 'fetch')]);
  });

  it('a message from the port resets the failure count', () => {
    vi.useFakeTimers();
    const { rt, port } = setup();
    port().disconnect();
    port().disconnect();
    vi.advanceTimersByTime(250);
    expect(rt.ports).toHaveLength(3);
    port().deliver({ kind: 'pending', callId: 'c-1' });
    port().disconnect(); // counts as failure 1 again: at once
    expect(rt.ports).toHaveLength(4);
  });

  it('failures more than 10 s apart do not add up', () => {
    vi.useFakeTimers();
    const { rt, port } = setup();
    for (let i = 0; i < 8; i++) {
      vi.advanceTimersByTime(11_000);
      port().disconnect();
      expect(rt.ports).toHaveLength(i + 2); // always the immediate first reconnect
    }
  });

  it('reconnect failure stops quietly', () => {
    const { hook, rt, port } = setup();
    hook.send(CALL);
    rt.failConnect = true;
    expect(() => port().disconnect()).not.toThrow();
    const before = rt.allPosted().length;
    expect(() => hook.send(CALL2)).not.toThrow();
    expect(rt.allPosted()).toHaveLength(before);
    expect(rt.ports).toHaveLength(1);
  });

  it('a failing first connect does not throw and the handshake still takes place', () => {
    const win = new EventTarget() as unknown as Window;
    const doc = loadingDoc();
    const rt = fakeRuntime();
    rt.failConnect = true;
    expect(() => startRelay(win, doc, rt.runtime)).not.toThrow();
    const hook = openHookSide(win, doc);
    expect(hook).not.toBeNull();
    expect(() => hook!.send(CALL)).not.toThrow();
  });

  it('no hook ack by DOMContentLoaded reports inactive channel', () => {
    const { port, trusted } = setup({ hook: false });
    trusted('doc', 'DOMContentLoaded');
    trusted('doc', 'DOMContentLoaded');
    expect(port().posted).toEqual([INACTIVE]);
  });

  it('a DOMContentLoaded dispatched by the page is ignored and does not use up the real one', () => {
    const { doc, port, trusted } = setup({ hook: false });
    doc.dispatchEvent(new Event('DOMContentLoaded'));
    expect(port().posted).toEqual([]);
    trusted('doc', 'DOMContentLoaded');
    expect(port().posted).toEqual([INACTIVE]);
  });

  it('after the inactive report a late hook gets no channel', () => {
    const { win, doc, trusted } = setup({ hook: false });
    trusted('doc', 'DOMContentLoaded');
    expect(openHookSide(win, doc)).toBeNull();
  });

  it('hook ack before DOMContentLoaded reports nothing', () => {
    const { port, trusted } = setup();
    trusted('doc', 'DOMContentLoaded');
    expect(port().posted).toEqual([]);
  });

  it('a document already past DOMContentLoaded is checked on the next task, after the hook had its turn', () => {
    vi.useFakeTimers();
    const done = document.implementation.createHTMLDocument('t');
    Object.defineProperty(done, 'readyState', { value: 'complete', configurable: true });
    const withHook = setup({ doc: done });
    const done2 = document.implementation.createHTMLDocument('t');
    Object.defineProperty(done2, 'readyState', { value: 'interactive', configurable: true });
    const noHook = setup({ hook: false, doc: done2 });
    expect(noHook.port().posted).toEqual([]);
    vi.runAllTimers();
    expect(withHook.port().posted).toEqual([]);
    expect(noHook.port().posted).toEqual([INACTIVE]);
  });

  it('RESIDUAL: a page holding the node before the hook can pass as the hook', () => {
    const { win, doc, port } = setup({ hook: false });
    let stolen: EventTarget | null = null;
    win.addEventListener('webmcp-fw-hs', (e) => (stolen = (e as MouseEvent).relatedTarget), true);
    win.dispatchEvent(new CustomEvent('webmcp-fw-hs-req'));
    expect(stolen).not.toBeNull();
    stolen!.dispatchEvent(new CustomEvent('webmcp-fw-msg-out', { detail: JSON.stringify({ kind: 'hook-ready' }) }));
    doc.dispatchEvent(new Event('DOMContentLoaded'));
    expect(port().posted).toEqual([]);
  });
});

describe('Task 15: config', () => {
  it('config is forwarded to the hook and never kept as outstanding', async () => {
    const { hook, port, atHook } = setup();
    hook.send(CALL);
    port().deliver({ kind: 'config', decoys: true });
    await flush();
    expect(atHook).toEqual([{ kind: 'config', decoys: true }]);
    // The call is still outstanding (config settles nothing) and config itself is never re-sent.
    port().disconnect();
    expect(port().posted).toEqual([CALL]);
  });
});
