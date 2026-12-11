import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  capForLog,
  idbLogStore,
  idbScanStore,
  LOG_FIELD_HEAD_CHARS,
  LOG_FIELD_MAX_BYTES,
  MAX_SCAN_SITES,
  MAX_SCANS_PER_SITE,
  memoryLogStore,
  memoryScanStore,
  OPEN_RETRY_MS,
  SCAN_REPORT_MAX_BYTES,
  type LogEvent,
  type LogStore,
  type ScanStore,
} from '../../src/engine/log';
import { LOG_MAX_EVENTS, LOG_MAX_KEPT_EVENTS } from '../../src/shared/constants';

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
let dbCounter = 0;

function base(t: number, tabId: number | null = 1, origin: string | null = 'http://localhost:5180') {
  return { t, tabId, origin };
}

function verdict(t: number, tabId = 1): LogEvent {
  return {
    ...base(t, tabId),
    type: 'verdict',
    callId: `c-${t}`,
    outcome: 'block',
    findings: [{ kind: 'taint', reason: 'arguments copied from tool output', evidence: ['p-mallory'] }],
    decidedBy: 'preset',
    reason: 'tainted arguments',
  };
}

function call(t: number, tabId = 1, origin = 'http://localhost:5180'): LogEvent {
  return {
    ...base(t, tabId, origin),
    type: 'call',
    callId: `c-${t}`,
    tool: 'transfer_funds',
    args: { fromAccountId: 'chk', payeeId: 'p-alice', amount: 12 },
    caller: 'external',
    definition: null,
  };
}

describe.each([
  ['idbLogStore', (max?: number): LogStore => idbLogStore(`webmcp-firewall-log-test-${++dbCounter}`, max, 0)],
  ['memoryLogStore', (max?: number): LogStore => memoryLogStore(max)],
])('%s', (_name, make) => {
  it('keeps at most maxEvents events, dropping the oldest first', async () => {
    const store = make(5);
    // appended out of time order: the cap drops by `t`, not by arrival
    for (const t of [9, 1, 8, 2, 7, 3, 6, 4]) await store.append(call(NOW - 100 + t));
    const kept = await store.query({});
    expect(kept.map((e) => e.t - (NOW - 100))).toEqual([9, 8, 7, 6, 4]);
    expect(await store.prune(NOW, 30)).toBe(0);
    expect(await store.query({})).toHaveLength(5);
  });

  it('the default cap is LOG_MAX_EVENTS', () => {
    expect(LOG_MAX_EVENTS).toBe(50_000);
  });

  it('is append-only: no update or delete-by-id method', () => {
    expect(Object.keys(make()).sort()).toEqual(['append', 'page', 'prune', 'query', 'trace']);
  });

  it('append returns increasing seq and query returns events with their seq', async () => {
    const store = make();
    const s1 = await store.append(call(NOW - 3));
    const s2 = await store.append(verdict(NOW - 2));
    const s3 = await store.append(call(NOW - 1));
    expect(s2).toBeGreaterThan(s1);
    expect(s3).toBeGreaterThan(s2);
    const all = await store.query({});
    expect(all.map((e) => e.seq)).toEqual([s3, s2, s1]);
    expect(all[2]).toEqual({ ...call(NOW - 3), seq: s1 });
  });

  it('ignores a caller-supplied seq (cannot overwrite an event)', async () => {
    const store = make();
    const s1 = await store.append(call(NOW - 2));
    const s2 = await store.append({ ...verdict(NOW - 1), seq: s1 });
    expect(s2).not.toBe(s1);
    expect(await store.query({})).toHaveLength(2);
  });

  it('query filters by type', async () => {
    const store = make();
    await store.append(call(NOW - 3));
    await store.append(verdict(NOW - 2));
    await store.append(call(NOW - 1));
    const got = await store.query({ types: ['verdict'] });
    expect(got).toHaveLength(1);
    expect(got[0]!.type).toBe('verdict');
  });

  it('query with limit returns the newest, newest first', async () => {
    const store = make();
    await store.append(call(NOW - 3));
    await store.append(verdict(NOW - 2));
    await store.append(call(NOW - 1));
    const got = await store.query({ limit: 2 });
    expect(got.map((e) => e.t)).toEqual([NOW - 1, NOW - 2]);
  });

  it('query filters by tabId, origin and time range', async () => {
    const store = make();
    await store.append(call(NOW - 30, 7));
    await store.append(call(NOW - 20, 8, 'https://shop.example.test'));
    await store.append(verdict(NOW - 10, 7));
    expect((await store.query({ tabId: 7 })).map((e) => e.t)).toEqual([NOW - 10, NOW - 30]);
    expect((await store.query({ origin: 'https://shop.example.test' })).map((e) => e.t)).toEqual([NOW - 20]);
    expect((await store.query({ since: NOW - 20, until: NOW - 10 })).map((e) => e.t)).toEqual([NOW - 10, NOW - 20]);
    expect((await store.query({ tabId: 7, types: ['call'], limit: 5 })).map((e) => e.t)).toEqual([NOW - 30]);
  });

  it('prune deletes events older than the retention and returns the count', async () => {
    const store = make();
    const cutoff = NOW - 30 * DAY;
    await store.append(call(cutoff - DAY));
    await store.append(call(cutoff - 1));
    await store.append(call(cutoff));
    await store.append(verdict(NOW - DAY));
    expect(await store.prune(NOW, 30)).toBe(2);
    expect((await store.query({})).map((e) => e.t)).toEqual([NOW - DAY, cutoff]);
    expect(await store.prune(NOW, 30)).toBe(0);
  });

  it('a registration-error event round-trips with script and thirdParty', async () => {
    const store = make();
    const e: LogEvent = {
      ...base(NOW),
      type: 'registration-error',
      name: 'transfer_funds',
      error: 'InvalidStateError: duplicate tool name',
      handling: 'thrown',
      script: 'http://localhost:5180/assets/index-1.js',
      thirdParty: false,
    };
    const seq = await store.append(e);
    expect(await store.query({ types: ['registration-error'] })).toEqual([{ ...e, seq }]);
  });

  it('stored events are copies of what was appended', async () => {
    const store = make();
    const e = call(NOW);
    await store.append(e);
    (e as { tool: string }).tool = 'changed';
    const [got] = await store.query({});
    expect((got as { tool: string }).tool).toBe('transfer_funds');
    (got as { tool: string }).tool = 'changed-again';
    expect(((await store.query({}))[0] as { tool: string }).tool).toBe('transfer_funds');
  });

  it('an uncloneable event rejects without throwing synchronously', async () => {
    const store = make();
    const bad = { ...call(NOW), args: { f: () => 1 } } as LogEvent;
    let result: Promise<number> | undefined;
    expect(() => {
      result = store.append(bad);
    }).not.toThrow();
    await expect(result).rejects.toBeDefined();
    expect(await store.query({})).toEqual([]);
  });
});

describe('idbLogStore', () => {
  it('persists across store instances on the same database', async () => {
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    const seq = await idbLogStore(name).append(call(NOW));
    expect((await idbLogStore(name).query({})).map((e) => e.seq)).toEqual([seq]);
  });

  it('rejects (never throws) when IndexedDB is unavailable', async () => {
    const saved = globalThis.indexedDB;
    try {
      // @ts-expect-error simulate a context without IndexedDB
      delete globalThis.indexedDB;
      const store = idbLogStore(`webmcp-firewall-log-test-${++dbCounter}`);
      await expect(store.append(call(NOW))).rejects.toBeDefined();
      await expect(store.query({})).rejects.toBeDefined();
      await expect(store.prune(NOW, 30)).rejects.toBeDefined();
      await expect(store.page({ pageSize: 10 })).rejects.toBeDefined();
      await expect(store.trace('c-1', 1)).rejects.toBeDefined();
    } finally {
      globalThis.indexedDB = saved;
    }
  });
});

describe('idbLogStore reconnects', () => {
  it('reopens after a version change (delete) closed the connection, even with concurrent calls', async () => {
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    const store = idbLogStore(name);
    await store.append(call(NOW - 1));
    // Another context deletes the database: our connection closes on versionchange.
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(name);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
    const [a, b] = await Promise.all([store.append(call(NOW)), store.append(call(NOW + 1))]);
    expect(b).not.toBe(a);
    expect((await store.query({})).map((e) => e.t)).toEqual([NOW + 1, NOW]);
  });
});

describe('capForLog', () => {
  it('keeps small values and cuts large ones to a marker with the first characters', () => {
    expect(capForLog({ a: 1 })).toEqual({ a: 1 });
    expect(capForLog('short')).toBe('short');
    const big = 'é'.repeat(9000); // 18,000 bytes in UTF-8
    expect(capForLog(big)).toEqual({ truncated: true, bytes: 18_000, head: big.slice(0, LOG_FIELD_HEAD_CHARS) });
    const obj = { text: 'x'.repeat(LOG_FIELD_MAX_BYTES) };
    const cut = capForLog(obj) as { truncated: boolean; bytes: number; head: string };
    expect(cut.truncated).toBe(true);
    expect(cut.bytes).toBe(JSON.stringify(obj).length);
    expect(cut.head).toBe(JSON.stringify(obj).slice(0, LOG_FIELD_HEAD_CHARS));
    expect(capForLog('x'.repeat(LOG_FIELD_MAX_BYTES))).toBe('x'.repeat(LOG_FIELD_MAX_BYTES));
  });
});

describe('idbLogStore trim slack (M4)', () => {
  it('holds up to max + slack events, then trims the oldest back to max', async () => {
    const store = idbLogStore(`webmcp-firewall-log-test-${++dbCounter}`, 5, 3);
    for (let t = 1; t <= 8; t++) await store.append(call(NOW - 100 + t));
    expect(await store.query({})).toHaveLength(8);
    await store.append(call(NOW - 100 + 9));
    const kept = await store.query({});
    expect(kept.map((e) => e.t)).toEqual([9, 8, 7, 6, 5].map((t) => NOW - 100 + t));
  });
});

function approval(t: number): LogEvent {
  return { ...base(t), type: 'approval', approvalId: `a-${t}`, callId: `c-${t}`, choice: 'deny', keep: true };
}

describe.each([
  ['idbLogStore', (max: number, maxKept: number): LogStore => idbLogStore(`webmcp-firewall-log-test-${++dbCounter}`, max, 0, maxKept)],
  ['memoryLogStore', (max: number, maxKept: number): LogStore => memoryLogStore(max, maxKept)],
])('%s: kept events (final review 2)', (_name, make) => {
  it('a page flood trims unmarked events first: an approval survives', async () => {
    const store = make(20, 5);
    await store.append(approval(NOW - 1000));
    for (let i = 0; i < 60; i++) await store.append(call(NOW - 900 + i));
    const all = await store.query({});
    expect(all).toHaveLength(20);
    expect(all.filter((e) => e.type === 'approval').map((e) => e.t)).toEqual([NOW - 1000]);
    expect(Object.keys(all.find((e) => e.type === 'approval')!).sort()).toEqual(['approvalId', 'callId', 'choice', 'keep', 'origin', 'seq', 't', 'tabId', 'type']);
  });

  it('past their own cap, the oldest kept events are dropped', async () => {
    const store = make(20, 5);
    for (let i = 0; i < 6; i++) await store.append(approval(NOW - 100 + i));
    await store.append(call(NOW - 50));
    const kept = (await store.query({ types: ['approval'] })).map((e) => e.t);
    expect(kept).toEqual([5, 4, 3, 2, 1].map((i) => NOW - 100 + i));
    expect(await store.query({ types: ['call'] })).toHaveLength(1);
  });

  it('kept events go only when no unmarked event is left', async () => {
    const store = make(3, 10);
    await store.append(call(NOW - 10));
    for (let i = 0; i < 4; i++) await store.append(approval(NOW - 5 + i));
    expect((await store.query({})).map((e) => e.t)).toEqual([NOW - 2, NOW - 3, NOW - 4]);
  });

  it('retention applies to kept events too', async () => {
    const store = make(20, 5);
    await store.append(approval(NOW - 31 * DAY));
    await store.append(call(NOW - 31 * DAY));
    await store.append(approval(NOW - DAY));
    expect(await store.prune(NOW, 30)).toBe(2);
    expect((await store.query({})).map((e) => e.t)).toEqual([NOW - DAY]);
  });
});

describe('memoryLogStore at full size (final review 2)', () => {
  // The default caps are LOG_MAX_EVENTS and LOG_MAX_KEPT_EVENTS, each reached once (one trim each);
  // how the two caps interact is shown at small caps, with the same steps as at full size.
  it('by default, LOG_MAX_EVENTS events in all: one more drops the oldest page event, not the approval', async () => {
    const store = memoryLogStore();
    await store.append(approval(NOW - 100_000));
    for (let i = 0; i < LOG_MAX_EVENTS; i++) await store.append(call(NOW - 90_000 + i));
    expect(await store.query({ types: ['approval'] })).toHaveLength(1);
    const calls = await store.query({ types: ['call'] });
    expect(calls).toHaveLength(LOG_MAX_EVENTS - 1);
    expect(calls.at(-1)?.t).toBe(NOW - 90_000 + 1);
  });

  it('by default, LOG_MAX_KEPT_EVENTS kept events: one more drops the oldest of them', async () => {
    const store = memoryLogStore();
    for (let i = 0; i <= LOG_MAX_KEPT_EVENTS; i++) await store.append(approval(NOW - 20_000 + i));
    const kept = await store.query({ types: ['approval'] });
    expect(kept).toHaveLength(LOG_MAX_KEPT_EVENTS);
    expect(kept.at(-1)?.t).toBe(NOW - 20_000 + 1);
  });

  it('more page events than the cap and 1 approval: the approval survives; cap + 1 kept events: the oldest is dropped', async () => {
    const maxEvents = 50;
    const maxKept = 10;
    const store = memoryLogStore(maxEvents, maxKept);
    await store.append(approval(NOW - 100_000));
    for (let i = 0; i < 60; i++) await store.append(call(NOW - 90_000 + i));
    expect(await store.query({ types: ['approval'] })).toHaveLength(1);
    expect(await store.query({})).toHaveLength(maxEvents);
    for (let i = 0; i < maxKept; i++) await store.append(approval(NOW - 20_000 + i));
    const kept = await store.query({ types: ['approval'] });
    expect(kept).toHaveLength(maxKept);
    expect(kept.at(-1)?.t).toBe(NOW - 20_000);
    expect(await store.query({})).toHaveLength(maxEvents);
  });
});

describe('idbLogStore upgrade (final review 2)', () => {
  it('a version 1 database keeps its events, as unmarked', async () => {
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.open(name, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('events', { keyPath: 'seq', autoIncrement: true }).createIndex('t', 't');
      req.onsuccess = () => {
        const t = req.result.transaction('events', 'readwrite');
        t.objectStore('events').add(call(NOW - 5));
        t.oncomplete = () => {
          req.result.close();
          resolve();
        };
      };
      req.onerror = () => reject(req.error);
    });
    const store = idbLogStore(name, 2, 0, 5);
    await store.append(approval(NOW - 4));
    await store.append(call(NOW - 3));
    await store.append(call(NOW - 2));
    expect((await store.query({})).map((e) => e.t)).toEqual([NOW - 2, NOW - 4]);
  });
});

/** Creates `name` at `version` with the stores and indexes milestone 1 had at that version, holding `events`. */
async function rawOldDatabase(name: string, version: 1 | 2, events: object[], extra?: (d: IDBDatabase) => void): Promise<IDBDatabase> {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(name, version);
    req.onupgradeneeded = () => {
      const s = req.result.createObjectStore('events', { keyPath: 'seq', autoIncrement: true });
      s.createIndex('t', 't');
      if (version === 2) s.createIndex('kt', 'kt');
      extra?.(req.result);
    };
    req.onsuccess = () => {
      const t = req.result.transaction('events', 'readwrite');
      for (const e of events) t.objectStore('events').add(e);
      t.oncomplete = () => resolve(req.result);
      t.onerror = () => reject(t.error);
    };
    req.onerror = () => reject(req.error);
  });
}

/** An M1 call event: no regId, script or thirdParty. */
function m1Call(t: number, origin: string, callId: string): object {
  return { t, tabId: 4, origin, type: 'call', callId, tool: 'transfer_funds', args: {}, caller: 'external', definition: null };
}
/** An M1 verdict: no tool, no pinned. */
function m1Verdict(t: number, origin: string, callId: string): object {
  return { t, tabId: 4, origin, type: 'verdict', callId, outcome: 'block', findings: [], decidedBy: 'preset', reason: 'r' };
}

describe.each([1, 2] as const)('idbLogStore upgrade from v%i to v3', (version) => {
  it(`upgrade from v${version} keeps events and adds indexes`, async () => {
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    const origin = 'http://bank.test';
    const old = [m1Call(NOW - 30, origin, 'c-1'), m1Verdict(NOW - 20, origin, 'c-1'), m1Call(NOW - 10, 'http://other.test', 'c-2')];
    if (version === 2) old.push({ ...base(NOW - 5, 4, origin), type: 'approval', approvalId: 'a-1', callId: 'c-1', choice: 'deny', keep: true, kt: NOW - 5 });
    (await rawOldDatabase(name, version, old)).close();
    const store = idbLogStore(name);
    const byOrigin = await store.page({ origin, pageSize: 10 });
    expect(byOrigin.events.map((e) => e.t)).toEqual((version === 2 ? [NOW - 5] : []).concat([NOW - 20, NOW - 30]));
    expect(byOrigin.next).toBeNull();
    expect((await store.page({ tabId: 4, pageSize: 10 })).events).toHaveLength(old.length);
    expect((await store.page({ types: ['verdict'], pageSize: 10 })).events.map((e) => e.t)).toEqual([NOW - 20]);
    expect((await store.page({ outcome: 'block', pageSize: 10 })).events.map((e) => e.t)).toEqual([NOW - 20]);
    // Rows logged before v3 have no trace id: they are not traceable (and nothing is found by callId).
    expect(await store.trace('c-1', 4)).toEqual([]);
    // old rows lack the new optional fields and come back as they were
    const v = (await store.page({ types: ['verdict'], pageSize: 1 })).events[0]!;
    expect('tool' in v || 'pinned' in v).toBe(false);
    // new appends land in the new indexes too
    await store.append(call(NOW, 4, origin));
    expect((await store.page({ origin, pageSize: 1 })).events.map((e) => e.t)).toEqual([NOW]);
    // and the scans store exists in the same database
    const scans = idbScanStore<{ n: number }>(name);
    await scans.put('bank.test', NOW, { n: 1 });
    expect(await scans.list('bank.test')).toEqual([{ t: NOW, report: { n: 1 } }]);
  });
});

describe('idbLogStore upgrade failures', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('a failed upgrade rejects (never throws), keeps the old data, and is retried only after OPEN_RETRY_MS', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    // A v2 database that already has a 'scans' store: creating it again in the upgrade throws, so the upgrade aborts.
    (await rawOldDatabase(name, 2, [m1Call(NOW - 30, 'http://bank.test', 'c-1')], (d) => d.createObjectStore('scans'))).close();
    const opens = vi.spyOn(indexedDB, 'open');
    const store = idbLogStore(name);
    for (const op of [() => store.append(call(NOW)), () => store.page({ pageSize: 5 }), () => store.trace('c-1', 4), () => store.query({}), () => idbScanStore(name).list('bank.test')]) {
      let r: Promise<unknown> | undefined;
      expect(() => {
        r = op();
      }).not.toThrow();
      await expect(r).rejects.toBeDefined();
    }
    // One failed upgrade for the log store and one for the scan store, not one per call.
    expect(opens).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW + OPEN_RETRY_MS);
    await expect(store.query({})).rejects.toBeDefined();
    expect(opens).toHaveBeenCalledTimes(3);
    // The database is still at version 2 with its event.
    const d = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    expect(d.version).toBe(2);
    const n = await new Promise<number>((resolve) => {
      const req = d.transaction('events').objectStore('events').count();
      req.onsuccess = () => resolve(req.result);
    });
    d.close();
    expect(n).toBe(1);
  });

  it('a blocked upgrade rejects; when it completes late, its connection is adopted at once', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    // Another context holds the v2 database open and does not close on versionchange.
    const holder = await rawOldDatabase(name, 2, [m1Call(NOW - 30, 'http://bank.test', 'c-1')]);
    const opens = vi.spyOn(indexedDB, 'open');
    const store = idbLogStore(name);
    await expect(store.append(call(NOW))).rejects.toThrow('log database blocked');
    await expect(store.page({ pageSize: 5 })).rejects.toBeDefined();
    holder.close();
    // The blocked upgrade now runs and succeeds; no time passes (still inside OPEN_RETRY_MS).
    let p: Awaited<ReturnType<LogStore['page']>> | null = null;
    for (let i = 0; i < 200 && p === null; i++) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      p = await store.page({ origin: 'http://bank.test', pageSize: 5 }).catch(() => null);
    }
    if (p === null) throw new Error('the late connection was not adopted');
    expect(opens).toHaveBeenCalledTimes(1);
    expect(p.events.map((e) => e.t)).toEqual([NOW - 30]);
    await store.append(call(NOW));
    expect((await store.query({})).map((e) => e.t)).toEqual([NOW, NOW - 30]);
  });
});

describe.each([
  ['idbScanStore', (): ScanStore<{ n: number; text?: string }> => idbScanStore(`webmcp-firewall-log-test-${++dbCounter}`)],
  ['memoryScanStore', (): ScanStore<{ n: number; text?: string }> => memoryScanStore()],
])('%s', (_name, make) => {
  it('scan store keeps the last 10 per site and 100 sites', async () => {
    const store = make();
    for (let i = 0; i < MAX_SCANS_PER_SITE + 3; i++) await store.put('bank.test', NOW + i, { n: i });
    const kept = await store.list('bank.test');
    expect(kept.map((r) => r.report.n)).toEqual(Array.from({ length: MAX_SCANS_PER_SITE }, (_, i) => MAX_SCANS_PER_SITE + 2 - i));
    expect(kept[0]!.t).toBe(NOW + MAX_SCANS_PER_SITE + 2);
    // 100 more sites: the stalest site (here the oldest scanned) goes, the one just scanned stays.
    for (let i = 0; i < MAX_SCAN_SITES; i++) await store.put(`s${i}.test`, NOW + 100 + i, { n: i });
    expect(await store.list('bank.test')).toEqual([]);
    expect(await store.list('s0.test')).toEqual([{ t: NOW + 100, report: { n: 0 } }]);
    await store.put('s0.test', NOW + 1000, { n: 99 });
    await store.put('late.test', NOW + 1001, { n: 1 });
    expect(await store.list('s1.test')).toEqual([]);
    expect((await store.list('s0.test')).map((r) => r.report.n)).toEqual([99, 0]);
    expect(await store.list('late.test')).toHaveLength(1);
  });

  it('lists newest first; reports are copies', async () => {
    const store = make();
    const r = { n: 1 };
    await store.put('localhost:5180', NOW - 5, r);
    await store.put('localhost:5180', NOW, { n: 2 });
    await store.put('localhost:5180', NOW - 9, { n: 3 });
    r.n = 100;
    const got = await store.list('localhost:5180');
    expect(got).toEqual([
      { t: NOW, report: { n: 2 } },
      { t: NOW - 5, report: { n: 1 } },
      { t: NOW - 9, report: { n: 3 } },
    ]);
    got[0]!.report.n = 7;
    expect((await store.list('localhost:5180'))[0]!.report.n).toBe(2);
  });

  it('only a plain site key is stored: no scheme, path, query, credentials or non-string', async () => {
    const store = make();
    for (const site of ['http://bank.test', 'bank.test/accounts', 'bank.test?u=p-alice', 'bank.test#x', 'p-alice@bank.test', 'BANK.test', '', ' bank.test', ['bank.test'], 5, null, 'opaque:doc-1']) {
      let r: Promise<unknown> | undefined;
      expect(() => {
        r = store.put(site as string, NOW, { n: 1 });
      }).not.toThrow();
      await expect(r).rejects.toBeDefined();
      expect(await store.list(site as string)).toEqual([]);
    }
    for (const t of [Number.NaN, Infinity, '1']) await expect(store.put('bank.test', t as number, { n: 1 })).rejects.toBeDefined();
    expect(await store.list('bank.test')).toEqual([]);
    await store.put('[::1]:5180', NOW, { n: 1 });
    expect(await store.list('[::1]:5180')).toHaveLength(1);
  });

  it('a report over SCAN_REPORT_MAX_BYTES of JSON is refused', async () => {
    const store = make();
    await expect(store.put('bank.test', NOW, { n: 1, text: 'x'.repeat(SCAN_REPORT_MAX_BYTES) })).rejects.toThrow('too large');
    await expect(store.put('bank.test', NOW, { n: 1, text: 'é'.repeat(SCAN_REPORT_MAX_BYTES / 2) })).rejects.toThrow('too large');
    const cyclic: { n: number; self?: unknown } = { n: 1 };
    cyclic.self = cyclic;
    await expect(store.put('bank.test', NOW, cyclic)).rejects.toBeDefined();
    expect(await store.list('bank.test')).toEqual([]);
    await store.put('bank.test', NOW, { n: 1, text: 'x'.repeat(SCAN_REPORT_MAX_BYTES - 100) });
    expect(await store.list('bank.test')).toHaveLength(1);
  });
});

describe('idbScanStore', () => {
  it('shares the log database: events and scans side by side', async () => {
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    const log = idbLogStore(name);
    const scans = idbScanStore<{ n: number }>(name);
    await Promise.all([log.append(call(NOW)), scans.put('bank.test', NOW, { n: 1 })]);
    expect(await log.query({})).toHaveLength(1);
    expect(await scans.list('bank.test')).toHaveLength(1);
    expect(await idbScanStore<{ n: number }>(name).list('bank.test')).toEqual([{ t: NOW, report: { n: 1 } }]);
  });
});
