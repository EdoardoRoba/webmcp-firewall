import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_ARGS_MAX_BYTES, approvalArgs, ApprovalManager, type ApprovalDeps, type ApprovalRequest, type Choice } from '../../src/engine/approvals';
import { argsText, ARGS_NOT_SHOWN } from '../../src/shared/args-text';
import { APPROVAL_TIMEOUT_MS } from '../../src/shared/constants';
import type { ToolSnapshot } from '../../src/shared/types';

const TOOL: ToolSnapshot = { name: 'transfer', title: '', description: 'move money', inputSchema: { type: 'object' }, annotations: null };

function input(p: Partial<ApprovalRequest> = {}): Omit<ApprovalRequest, 'approvalId' | 'createdAt' | 'expiresAt'> {
  return {
    callId: 'c-1',
    tabId: 7,
    site: 'http://localhost:5180',
    tool: TOOL,
    ownerScript: null,
    thirdParty: false,
    argsShown: { text: '{ "to": "p-alice" }', incomplete: false },
    findings: [{ kind: 'consequential', reason: 'moves money' }],
    pinned: null,
    caller: 'external',
    ...p,
  };
}

/** Lets resolved promise callbacks (openWindow, closeWindow) run. */
const flush = () => vi.advanceTimersByTimeAsync(0);

interface Harness {
  deps: ApprovalDeps;
  counts: Array<[number, number]>;
  opened: string[];
  closed: number[];
}

function harness(over: Partial<ApprovalDeps> = {}): Harness {
  let n = 0;
  let win = 100;
  const counts: Array<[number, number]> = [];
  const opened: string[] = [];
  const closed: number[] = [];
  const deps: ApprovalDeps = {
    now: () => Date.now(),
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    openWindow: async (id) => {
      opened.push(id);
      return ++win;
    },
    closeWindow: async (w) => {
      closed.push(w);
    },
    onPendingCount: (tabId, c) => counts.push([tabId, c]),
    ids: () => `a-${++n}`,
    ...over,
  };
  return { deps, counts, opened, closed };
}

async function settled<T>(p: Promise<T>): Promise<{ done: boolean; value?: T }> {
  let out: { done: boolean; value?: T } = { done: false };
  void p.then((value) => (out = { done: true, value }));
  await flush();
  return out;
}

describe('ApprovalManager', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('times out after 2 minutes and denies', async () => {
    const h = harness();
    const m = new ApprovalManager(h.deps);
    const { approvalId, decision } = m.request(input());
    await flush();
    expect(h.opened).toEqual([approvalId]);
    const r = m.get(approvalId);
    expect(r?.createdAt).toBe(1_000_000);
    expect(r?.expiresAt).toBe(1_000_000 + APPROVAL_TIMEOUT_MS);
    expect(h.counts).toEqual([[7, 1]]);

    await vi.advanceTimersByTimeAsync(119_999);
    expect((await settled(decision)).done).toBe(false);
    expect(m.pendingFor(7)).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    expect(await decision).toBe('timeout');
    await flush();
    expect(h.closed).toEqual([101]);
    expect(h.counts.at(-1)).toEqual([7, 0]);
    expect(m.get(approvalId)).toBeNull();
    expect(m.pendingFor(7)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('an answer that keeps its window: closed only by closeAnswered(…, true), forgotten either way', async () => {
    const h = harness();
    const m = new ApprovalManager(h.deps);
    const a = m.request(input());
    await flush();
    expect(m.answer(a.approvalId, 'allow-once', { keepWindow: true })).toBe(true);
    expect(await a.decision).toBe('allow-once');
    await flush();
    expect(h.closed).toEqual([]);
    m.closeAnswered(a.approvalId, true);
    await flush();
    expect(h.closed).toEqual([101]);
    m.closeAnswered(a.approvalId, true);
    await flush();
    expect(h.closed).toEqual([101]);
    const b = m.request(input());
    await flush();
    m.answer(b.approvalId, 'allow-once', { keepWindow: true });
    m.closeAnswered(b.approvalId, false);
    await flush();
    expect(h.closed).toEqual([101]);
  });

  it('allow-once resolves and closes the window', async () => {
    const h = harness();
    const m = new ApprovalManager(h.deps);
    const { approvalId, decision } = m.request(input());
    await flush();
    expect(m.answer(approvalId, 'allow-once')).toBe(true);
    expect(await decision).toBe('allow-once');
    await flush();
    expect(h.closed).toEqual([101]);
    expect(h.counts).toEqual([
      [7, 1],
      [7, 0],
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('answer twice returns false the second time', async () => {
    const h = harness();
    const m = new ApprovalManager(h.deps);
    const { approvalId, decision } = m.request(input());
    expect(m.answer(approvalId, 'deny')).toBe(true);
    expect(m.answer(approvalId, 'allow-site')).toBe(false);
    expect(await decision).toBe('deny');
    expect(m.answer('a-unknown', 'deny')).toBe(false);
  });

  it('concurrent approvals are independent', async () => {
    const h = harness();
    const m = new ApprovalManager(h.deps);
    const first = m.request(input({ callId: 'c-1' }));
    await vi.advanceTimersByTimeAsync(10_000);
    const second = m.request(input({ callId: 'c-2' }));
    await flush();
    expect(h.counts.at(-1)).toEqual([7, 2]);
    expect(m.pendingFor(7)).toBe(2);

    expect(m.answer(first.approvalId, 'allow-site')).toBe(true);
    expect(await first.decision).toBe('allow-site');
    expect(h.counts.at(-1)).toEqual([7, 1]);
    expect(m.pendingFor(7)).toBe(1);

    // The second runs on its own clock: 120 s from its own creation, not the first's.
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS - 1);
    expect((await settled(second.decision)).done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await second.decision).toBe('timeout');
    expect(h.counts.at(-1)).toEqual([7, 0]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('pending count is per tab', async () => {
    const h = harness();
    const m = new ApprovalManager(h.deps);
    m.request(input({ callId: 'c-7', tabId: 7 }));
    const on8 = m.request(input({ callId: 'c-8', tabId: 8 }));
    expect(m.pendingFor(7)).toBe(1);
    expect(m.pendingFor(8)).toBe(1);
    expect(m.pendingFor(9)).toBe(0);
    m.answer(on8.approvalId, 'deny');
    expect(h.counts.at(-1)).toEqual([8, 0]);
    expect(m.pendingFor(7)).toBe(1);
    expect(h.counts.filter(([t]) => t === 7)).toEqual([[7, 1]]);
  });

  it('findByCallId re-attaches', async () => {
    const h = harness();
    const m = new ApprovalManager(h.deps);
    const { approvalId } = m.request(input({ callId: 'c-42' }));
    expect(m.findByCallId('c-42')).toBe(approvalId);
    expect(m.findByCallId('c-other')).toBeNull();
    m.answer(approvalId, 'deny');
    expect(m.findByCallId('c-42')).toBeNull();
  });

  it('cancel denies that approval only, closes its window and updates the count', async () => {
    const h = harness();
    const m = new ApprovalManager(h.deps);
    const a = m.request(input({ callId: 'c-a', tabId: 7 }));
    const b = m.request(input({ callId: 'c-b', tabId: 7 }));
    await flush();
    expect(m.cancel(a.approvalId)).toBe(true);
    expect(await a.decision).toBe('timeout');
    expect((await settled(b.decision)).done).toBe(false);
    expect(h.counts.at(-1)).toEqual([7, 1]);
    expect(h.closed).toEqual([101]);
    expect(m.cancel(a.approvalId)).toBe(false);
  });

  it('cancelTab denies that tab\'s approvals only', async () => {
    const h = harness();
    const m = new ApprovalManager(h.deps);
    const a = m.request(input({ callId: 'c-a', tabId: 7 }));
    const b = m.request(input({ callId: 'c-b', tabId: 7 }));
    const c = m.request(input({ callId: 'c-c', tabId: 8 }));
    await flush();
    m.cancelTab(7);
    expect(await a.decision).toBe('timeout');
    expect(await b.decision).toBe('timeout');
    expect((await settled(c.decision)).done).toBe(false);
    expect(m.pendingFor(7)).toBe(0);
    expect(m.pendingFor(8)).toBe(1);
    expect(h.counts.at(-1)).toEqual([7, 0]);
    expect(h.closed.sort()).toEqual([101, 102]);
    expect(vi.getTimerCount()).toBe(1);
  });

  it('a window that could not be opened leaves the approval pending until its timeout (deny)', async () => {
    for (const openWindow of [async () => undefined, () => Promise.reject(new Error('no window'))]) {
      const h = harness({ openWindow });
      const m = new ApprovalManager(h.deps);
      const { approvalId, decision } = m.request(input());
      await flush();
      expect(m.get(approvalId)).not.toBeNull();
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
      expect(await decision).toBe('timeout');
      expect(h.closed).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    }
  });

  it('a window opened after the answer is closed at once', async () => {
    let release!: (w: number) => void;
    const h = harness({ openWindow: () => new Promise<number>((r) => (release = r)) });
    const m = new ApprovalManager(h.deps);
    const { approvalId } = m.request(input());
    m.answer(approvalId, 'deny');
    release(555);
    await flush();
    expect(h.closed).toEqual([555]);
  });

  it('closeWindow rejecting or throwing does not throw', async () => {
    // A rejection left unhandled would fail the Vitest run as an unhandled error.
    for (const closeWindow of [() => Promise.reject(new Error('gone')), () => { throw new Error('gone'); }]) {
      const h = harness({ closeWindow: closeWindow as ApprovalDeps['closeWindow'] });
      const m = new ApprovalManager(h.deps);
      const { approvalId, decision } = m.request(input());
      await flush();
      expect(m.answer(approvalId, 'allow-once' satisfies Choice)).toBe(true);
      expect(await decision).toBe('allow-once');
      await flush();
    }
  });

  it('get returns a copy that cannot change the stored request', () => {
    const h = harness();
    const m = new ApprovalManager(h.deps);
    const { approvalId } = m.request(input());
    const r = m.get(approvalId)!;
    r.tabId = 99;
    expect(m.get(approvalId)?.tabId).toBe(7);
    expect(m.get('a-unknown')).toBeNull();
  });
});

describe('approvalArgs (what the window is sent)', () => {
  it('is the shared renderer\'s text; argsTruncated only when something was cut', () => {
    expect(approvalArgs({ to: 'p-alice' })).toEqual({ argsShown: argsText({ to: 'p-alice' }) });
    const cut = approvalArgs({ memo: 'x'.repeat(300_000), to: 'p-alice' });
    expect(cut.argsTruncated).toBe(true);
    expect(cut.argsShown.incomplete).toBe(true);
    expect(cut.argsShown.text).toContain('"to": "p-alice"');
    expect(cut.argsShown.text.length).toBeLessThan(APPROVAL_ARGS_MAX_BYTES);
  });

  it('over the byte cap: a sentence with the size; unreadable: a sentence; both flagged', () => {
    const big = approvalArgs({ memo: 'x'.repeat(5000) }, 100);
    expect(big.argsShown.text).toMatch(/^The arguments are too large to show \(\d+ bytes\)\.$/);
    expect(big).toMatchObject({ argsTruncated: true, argsShown: { incomplete: true } });
    const unreadable = approvalArgs({ get boom(): never { throw new Error('no'); } });
    expect(unreadable).toEqual({ argsShown: { text: ARGS_NOT_SHOWN, incomplete: true }, argsTruncated: true });
  });
});
