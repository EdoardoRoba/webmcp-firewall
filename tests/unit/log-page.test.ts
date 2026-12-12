import { afterEach, describe, expect, it, vi } from 'vitest';
import { idbLogStore, LOG_PAGE_MAX, LOG_SCAN_MAX, memoryLogStore, planQuery, TRACE_MAX, type LogEvent, type LogPageQuery, type LogStore } from '../../src/engine/log';

const NOW = 1_800_000_000_000;
const A = 'http://a.test';
const B = 'http://b.test';
let dbCounter = 0;

function call(t: number, p: { tabId?: number | null; origin?: string | null; callId?: string } = {}): LogEvent {
  return { t, tabId: p.tabId === undefined ? 1 : p.tabId, origin: p.origin === undefined ? A : p.origin, type: 'call', callId: p.callId ?? `c-${t}`, tool: 'get_balance', args: {}, caller: 'external', definition: null };
}

function verdict(t: number, outcome: 'allow' | 'ask' | 'block', p: { tabId?: number; callId?: string } = {}): LogEvent {
  return { t, tabId: p.tabId ?? 1, origin: A, type: 'verdict', callId: p.callId ?? `c-${t}`, outcome, findings: [], decidedBy: 'preset', tool: 'get_balance' };
}

function compact(t: number, outcome: 'ask' | 'block'): LogEvent {
  return { t, tabId: 1, origin: A, type: 'verdict-compact', callId: `c-${t}`, tool: 'get_balance', caller: 'external', outcome, decidedBy: 'preset' };
}

interface Maker {
  make(): { store: LogStore; bulk(events: LogEvent[]): Promise<void> };
  idb: boolean;
}

/** Adds events in one raw transaction (in the store's record format), far faster than one append each. */
async function rawBulkAdd(name: string, events: LogEvent[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.open(name);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const d = req.result;
      const t = d.transaction('events', 'readwrite');
      const s = t.objectStore('events');
      for (const e of events) s.add(e.keep === true ? { ...e, kt: e.t } : e);
      t.oncomplete = () => {
        d.close();
        resolve();
      };
      t.onerror = () => reject(t.error);
    };
  });
}

const makers: [string, Maker][] = [
  [
    'idbLogStore',
    {
      idb: true,
      make() {
        const name = `webmcp-firewall-log-page-test-${++dbCounter}`;
        const store = idbLogStore(name, 100_000, 0);
        return {
          store,
          async bulk(events) {
            await store.query({ limit: 1 }); // creates the database at the current version
            await rawBulkAdd(name, events);
          },
        };
      },
    },
  ],
  [
    'memoryLogStore',
    {
      idb: false,
      make() {
        const store = memoryLogStore(100_000);
        return {
          store,
          async bulk(events) {
            for (const e of events) await store.append(e);
          },
        };
      },
    },
  ],
];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('planQuery', () => {
  it.each<[Parameters<typeof planQuery>[0], ReturnType<typeof planQuery>]>([
    [{ tabId: 3, origin: 'x' }, { index: 'tab_t', prefix: [3] }],
    [{ origin: 'http://a.test' }, { index: 'origin_t', prefix: ['http://a.test'] }],
    [{ types: ['verdict'] }, { index: 'type_t', prefix: ['verdict'] }],
    [{ outcome: 'block' }, { index: 'type_t', prefix: ['verdict'] }],
    [{ types: ['call', 'verdict'] }, { index: 't', prefix: null }],
    [{ types: ['verdict', 'verdict-compact'], outcome: 'block' }, { index: 't', prefix: null }],
    [{}, { index: 't', prefix: null }],
  ])('%j → %j', (f, plan) => {
    expect(planQuery(f)).toEqual(plan);
  });

  it('does not use a value of the wrong type as an index prefix', () => {
    expect(planQuery({ tabId: '3' as unknown as number })).toEqual({ index: 't', prefix: null });
    expect(planQuery({ tabId: Number.NaN })).toEqual({ index: 't', prefix: null });
    expect(planQuery({ origin: ['http://a.test'] as unknown as string })).toEqual({ index: 't', prefix: null });
    expect(planQuery({ types: [['verdict']] as unknown as LogEvent['type'][] })).toEqual({ index: 't', prefix: null });
  });
});

describe.each(makers)('%s: page()', (_name, maker) => {
  it('pages newest first and continue from the cursor without gaps or repeats', async () => {
    const { store, bulk } = maker.make();
    // 250 events, two at each t
    const events = Array.from({ length: 250 }, (_, i) => call(NOW + Math.floor(i / 2), { callId: `c-${i}` }));
    await bulk(events);
    const sizes: number[] = [];
    const seen: number[] = [];
    let before: LogPageQuery['before'];
    for (let i = 0; i < 10; i++) {
      const p = await store.page({ pageSize: 100, ...(before ? { before } : {}) });
      sizes.push(p.events.length);
      seen.push(...p.events.map((e) => e.seq));
      for (let j = 1; j < p.events.length; j++) {
        const [x, y] = [p.events[j - 1]!, p.events[j]!];
        expect(x.t > y.t || (x.t === y.t && x.seq > y.seq)).toBe(true);
      }
      if (p.next === null) break;
      before = p.next;
    }
    expect(sizes).toEqual([100, 100, 50]);
    expect(new Set(seen).size).toBe(250);
    const all = await store.query({});
    expect(seen).toEqual(all.map((e) => e.seq));
  });

  it('a page size that splits a run of equal times still has no gaps or repeats', async () => {
    const { store, bulk } = maker.make();
    await bulk(Array.from({ length: 40 }, (_, i) => call(NOW + Math.floor(i / 3), { callId: `c-${i}` })));
    const seen: number[] = [];
    let before: LogPageQuery['before'];
    for (let i = 0; i < 20; i++) {
      const p = await store.page({ pageSize: 7, ...(before ? { before } : {}) });
      seen.push(...p.events.map((e) => e.seq));
      if (p.next === null) break;
      before = p.next;
    }
    expect(seen).toEqual((await store.query({})).map((e) => e.seq));
  });

  it('page query reads one index range, bounded', { timeout: 60_000 }, async () => {
    const { store, bulk } = maker.make();
    const events: LogEvent[] = [];
    for (let i = 0; i < 50_000; i++) events.push(call(NOW + i, { origin: i % 50 === 7 ? B : A, callId: `c-${i}` }));
    expect(events.filter((e) => e.origin === B)).toHaveLength(1000);
    await bulk(events);
    const openCursor = maker.idb ? vi.spyOn(IDBIndex.prototype, 'openCursor') : null;
    // Real IndexedDB reads, not only the walk's own counter: one per cursor step.
    const steps = maker.idb ? [vi.spyOn(IDBCursor.prototype, 'continue'), vi.spyOn(IDBCursor.prototype, 'continuePrimaryKey'), vi.spyOn(IDBCursor.prototype, 'advance')] : [];
    const p = await store.page({ origin: B, pageSize: 50 });
    if (maker.idb) expect(steps.reduce((n, s) => n + s.mock.calls.length, 0)).toBeLessThanOrEqual(50);
    expect(p.events).toHaveLength(50);
    expect(p.events.every((e) => e.origin === B)).toBe(true);
    expect(p.scanned).toBeLessThanOrEqual(50 + 1);
    expect(p.scanCapped).toBe(false);
    expect(p.next).not.toBeNull();
    if (openCursor) expect(openCursor.mock.contexts.map((c) => (c as IDBIndex).name)).toEqual(['origin_t']);
    const q = await store.page({ origin: B, pageSize: LOG_PAGE_MAX, since: NOW + 49_000 });
    expect(q.events.map((e) => e.t)).toEqual(events.filter((e) => e.origin === B && e.t >= NOW + 49_000).map((e) => e.t).reverse());
    expect(q.next).toBeNull();
  });

  it('filter matching nothing stops at the scan cap with a cursor', { timeout: 60_000 }, async () => {
    const { store, bulk } = maker.make();
    await bulk(Array.from({ length: 6000 }, (_, i) => call(NOW + i)));
    const p = await store.page({ types: ['call', 'result'], outcome: 'block', pageSize: 50 });
    expect(p.events).toEqual([]);
    expect(p.scanned).toBe(LOG_SCAN_MAX);
    expect(p.scanCapped).toBe(true);
    expect(p.next).not.toBeNull();
    // Continuing reads the rest (and the cursor's own record again, skipped), then ends.
    const rest = await store.page({ types: ['call', 'result'], outcome: 'block', pageSize: 50, before: p.next! });
    expect(rest.scanned).toBe(1000 + 1);
    expect(rest.scanCapped).toBe(false);
    expect(rest.next).toBeNull();
  });

  it('6,000 events at one time: paging past the scan cap makes progress and ends', { timeout: 60_000 }, async () => {
    const { store, bulk } = maker.make();
    await bulk(Array.from({ length: 6000 }, (_, i) => call(NOW, { callId: `c-${i}` })));
    const steps = maker.idb ? { next: vi.spyOn(IDBCursor.prototype, 'continue'), jump: vi.spyOn(IDBCursor.prototype, 'continuePrimaryKey') } : null;
    const first = await store.page({ types: ['result', 'approval'], pageSize: 50 });
    expect(first).toMatchObject({ events: [], scanned: LOG_SCAN_MAX, scanCapped: true });
    expect(first.next?.t).toBe(NOW);
    if (steps) {
      // 5,000 records read: the first by opening, then one step each.
      expect(steps.next.mock.calls.length).toBe(LOG_SCAN_MAX - 1);
      expect(steps.jump.mock.calls.length).toBe(0);
      steps.next.mockClear();
    }
    const second = await store.page({ types: ['result', 'approval'], pageSize: 50, before: first.next! });
    // Without the jump this would re-read the 5,000 records at the cursor's time and stop again.
    expect(second).toMatchObject({ events: [], scanCapped: false, next: null });
    expect(second.scanned).toBeLessThanOrEqual(1000 + 2);
    if (steps) {
      expect(steps.jump.mock.calls.length).toBe(1);
      expect(steps.next.mock.calls.length).toBeLessThanOrEqual(1000 + 1);
    }
    // And paging every event at that time visits each once.
    const seen = new Set<number>();
    let before: LogPageQuery['before'];
    for (let i = 0; i < 40; i++) {
      const p = await store.page({ pageSize: LOG_PAGE_MAX, ...(before ? { before } : {}) });
      for (const e of p.events) seen.add(e.seq);
      if (p.next === null) break;
      before = p.next;
    }
    expect(seen.size).toBe(6000);
  });

  it('pageSize is clamped', async () => {
    const { store, bulk } = maker.make();
    await bulk(Array.from({ length: 300 }, (_, i) => call(NOW + i)));
    expect((await store.page({ pageSize: 0 })).events).toHaveLength(1);
    expect((await store.page({ pageSize: -5 })).events).toHaveLength(1);
    expect((await store.page({ pageSize: 10_000 })).events).toHaveLength(LOG_PAGE_MAX);
    expect((await store.page({ pageSize: 2.9 })).events).toHaveLength(2);
    expect((await store.page({ pageSize: Number.NaN })).events).toHaveLength(LOG_PAGE_MAX);
  });

  it('applies every filter, with the same results as query()', async () => {
    const { store, bulk } = maker.make();
    const events: LogEvent[] = [];
    for (let i = 0; i < 60; i++) {
      const tabId = i % 3;
      events.push(i % 2 === 0 ? call(NOW + i, { tabId, origin: i % 4 === 0 ? A : B }) : verdict(NOW + i, i % 5 === 0 ? 'block' : 'allow', { tabId }));
    }
    events.push(call(NOW + 100, { tabId: null, origin: null }));
    await bulk(events);
    const cases: LogPageQuery[] = [
      { pageSize: 200 },
      { tabId: 2, pageSize: 200 },
      { origin: B, pageSize: 200 },
      { types: ['verdict'], pageSize: 200 },
      { tabId: 1, types: ['call'], since: NOW + 10, until: NOW + 40, pageSize: 200 },
      { origin: A, types: ['call', 'verdict'], pageSize: 200 },
      { since: NOW + 50, pageSize: 200 },
      { until: NOW + 5, pageSize: 200 },
    ];
    for (const c of cases) {
      // query() takes the same filter fields (and ignores pageSize)
      const expected = (await store.query(c)).map((e) => e.seq);
      const got = await store.page(c);
      expect(got.events.map((e) => e.seq)).toEqual(expected);
      expect(got.next).toBeNull();
    }
    const blocks = await store.page({ outcome: 'block', pageSize: 200 });
    expect(blocks.events.map((e) => e.t)).toEqual(events.filter((e) => e.type === 'verdict' && e.outcome === 'block').map((e) => e.t).reverse());
  });

  it('outcome alone reads full verdicts; listing verdict-compact too includes compact ones', async () => {
    const { store, bulk } = maker.make();
    await bulk([verdict(NOW + 1, 'block'), compact(NOW + 2, 'block'), verdict(NOW + 3, 'allow'), compact(NOW + 4, 'ask')]);
    expect((await store.page({ outcome: 'block', pageSize: 10 })).events.map((e) => e.t)).toEqual([NOW + 1]);
    expect((await store.page({ outcome: 'block', types: ['verdict', 'verdict-compact'], pageSize: 10 })).events.map((e) => e.t)).toEqual([NOW + 2, NOW + 1]);
  });

  it('I2: a site filter matches the site key of either scheme, and not another port or host', async () => {
    const { store, bulk } = maker.make();
    await bulk([
      call(NOW + 1, { origin: 'http://localhost:5190' }),
      call(NOW + 2, { origin: 'https://localhost:5190' }),
      call(NOW + 3, { origin: 'http://localhost:5191' }),
      call(NOW + 4, { origin: 'http://a.test' }),
      call(NOW + 5, { origin: null }),
      call(NOW + 6, { origin: 'https://a.test.' }),
    ]);
    expect((await store.page({ site: 'localhost:5190', pageSize: 10 })).events.map((e) => e.t)).toEqual([NOW + 2, NOW + 1]);
    expect((await store.page({ site: 'a.test', pageSize: 10 })).events.map((e) => e.t)).toEqual([NOW + 6, NOW + 4]);
    expect((await store.page({ site: 'a.test', origin: 'http://a.test', pageSize: 10 })).events.map((e) => e.t)).toEqual([NOW + 4]);
    expect((await store.page({ site: 5 as unknown as string, pageSize: 10 })).events).toEqual([]);
  });

  it('returns events with their seq and without internal index fields', async () => {
    const { store } = maker.make();
    const seq = await store.append({ t: NOW, tabId: 1, origin: A, type: 'approval', approvalId: 'a-1', callId: 'c-1', choice: 'deny', keep: true });
    const p = await store.page({ pageSize: 10 });
    expect(p.events).toEqual([{ t: NOW, tabId: 1, origin: A, type: 'approval', approvalId: 'a-1', callId: 'c-1', choice: 'deny', keep: true, seq }]);
  });

  it('never throws on hostile input: wrong types match nothing, bad cursors are ignored', async () => {
    const { store, bulk } = maker.make();
    await bulk(Array.from({ length: 5 }, (_, i) => call(NOW + i)));
    const empty = { events: [], next: null, scanned: 0, scanCapped: false };
    const hostile: unknown[] = [
      null,
      undefined,
      42,
      'x',
      { pageSize: 10, origin: [A] },
      { pageSize: 10, origin: 5 },
      { pageSize: 10, tabId: '1' },
      { pageSize: 10, tabId: [1] },
      { pageSize: 10, tabId: 1.5 },
      { pageSize: 10, types: 'call' },
      { pageSize: 10, types: [['call']] },
      { pageSize: 10, types: [] },
      { pageSize: 10, types: Array.from({ length: 1000 }, () => 'call') },
      { pageSize: 10, outcome: 'maybe' },
      { pageSize: 10, since: '0' },
      { pageSize: 10, until: [NOW] },
      { pageSize: 10, since: NOW + 10, until: NOW },
      { pageSize: '10' },
    ];
    for (const q of hostile) {
      let r: Promise<unknown> | undefined;
      expect(() => {
        r = store.page(q as LogPageQuery);
      }).not.toThrow();
      expect(await r).toEqual(empty);
    }
    const full = (await store.page({ pageSize: 10 })).events.map((e) => e.seq);
    for (const before of [{ t: Number.NaN, seq: 1 }, { t: NOW, seq: Infinity }, { t: 'x', seq: 1 }, [NOW, 1], null, 'cursor']) {
      expect((await store.page({ pageSize: 10, before } as unknown as LogPageQuery)).events.map((e) => e.seq)).toEqual(full);
    }
    // NaN times are no bound
    expect((await store.page({ pageSize: 10, since: Number.NaN, until: Number.NaN })).events.map((e) => e.seq)).toEqual(full);
    // A getter that throws is a query that matches nothing, not a throw.
    const trap = { pageSize: 10, get origin(): string {
      throw new Error('trap');
    } };
    expect(await store.page(trap)).toEqual(empty);
  });
});

describe.each(makers)('%s: trace()', (_name, maker) => {
  it("trace returns a call's events oldest first, by its trace id", async () => {
    const { store } = maker.make();
    const id = 'c-7';
    const tid = 'tid-1';
    const mine: LogEvent[] = [
      { ...call(NOW + 1, { callId: id }), tid },
      { ...verdict(NOW + 2, 'ask', { callId: id }), tid },
      { t: NOW + 3, tabId: 1, origin: A, type: 'approval-requested', approvalId: 'a-1', callId: id, tool: 'get_balance', keep: true, tid },
      { t: NOW + 9, tabId: 1, origin: A, type: 'approval', approvalId: 'a-1', callId: id, choice: 'allow-once', keep: true, tid },
      { t: NOW + 10, tabId: 1, origin: A, type: 'result', callId: id, ok: true, output: 'ok', tid },
    ];
    // noise: the same callId under another trace id (a reused id), the same tid on another tab,
    // a row with no tid, an event of another type at the same time
    await store.append({ ...call(NOW, { callId: id }), tid: 'tid-0' });
    await store.append(mine[0]!);
    await store.append({ ...call(NOW + 2, { callId: id, tabId: 2 }), tid });
    // appended out of time order: the trace is by time
    await store.append(mine[3]!);
    await store.append(mine[1]!);
    await store.append(mine[2]!);
    await store.append(call(NOW + 5, { callId: id }));
    await store.append({ t: NOW + 4, tabId: 1, origin: A, type: 'unregistration', name: 'x', regId: 'r' });
    await store.append(mine[4]!);
    await store.append({ ...verdict(NOW + 11, 'block', { callId: id }), tid: 'tid-2' });
    const got = await store.trace(tid, 1);
    expect(got.map((e) => ({ ...e, seq: undefined }))).toEqual(mine.map((e) => ({ ...e, seq: undefined })));
    expect(got.every((e) => typeof e.seq === 'number')).toBe(true);
    expect((await store.trace(tid, 2)).map((e) => e.t)).toEqual([NOW + 2]);
    expect(await store.trace(tid, 3)).toEqual([]);
    expect((await store.trace('tid-2', 1)).map((e) => e.type === 'verdict' && e.outcome)).toEqual(['block']);
    // a callId is not a trace key
    expect(await store.trace(id, 1)).toEqual([]);
  });

  it('keeps at most TRACE_MAX events, the oldest', async () => {
    const { store, bulk } = maker.make();
    await bulk(Array.from({ length: TRACE_MAX + 20 }, (_, i) => ({ ...call(NOW + i, { callId: 'same' }), tid: 'tid-same' })));
    const got = await store.trace('tid-same', 1);
    expect(got).toHaveLength(TRACE_MAX);
    expect(got[0]!.t).toBe(NOW);
    expect(got.at(-1)!.t).toBe(NOW + TRACE_MAX - 1);
  });

  it('never throws on hostile input; a forged non-string tid matches nothing', async () => {
    const { store } = maker.make();
    await store.append({ ...call(NOW, { callId: 'c-1' }), tid: 't-1' });
    // A row whose tid is not a string (only a forged or corrupt row could have one).
    await store.append({ ...call(NOW + 1, { callId: 'c-2' }), tid: 5 as unknown as string });
    await store.append({ ...call(NOW + 2, { callId: 'c-3' }), tid: ['t-1'] as unknown as string });
    for (const [id, tab] of [[['t-1'], 1], [1, 1], [5, 1], ['5', 1], [null, 1], ['t-1', '1'], ['t-1', Number.NaN], ['t-1', [1]], [{ toString: () => 't-1' }, 1]] as const) {
      let r: Promise<unknown> | undefined;
      expect(() => {
        r = store.trace(id as unknown as string, tab as unknown as number);
      }).not.toThrow();
      expect(await r).toEqual([]);
    }
    expect((await store.trace('t-1', 1)).map((e) => e.t)).toEqual([NOW]);
  });
});
