import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  capForLog,
  idbLogStore,
  idbScanStore,
  LOG_FIELD_HEAD_CHARS,
  LOG_FIELD_MAX_BYTES,
  LOG_TRIM_SLACK,
  LogTrimError,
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
import { LOG_MAX_EVENTS, LOG_MAX_PAGE_WARNINGS, LOG_MAX_PERSON_EVENTS } from '../../src/shared/constants';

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

  it('A7: a text longer than the cap is cut without encoding it; an encoder that throws gives a marker, never a throw', () => {
    const encode = vi.spyOn(TextEncoder.prototype, 'encode');
    try {
      const big = 'é'.repeat(LOG_FIELD_MAX_BYTES + 1);
      expect(capForLog(big)).toEqual({ truncated: true, bytes: 2 * (LOG_FIELD_MAX_BYTES + 1), head: big.slice(0, LOG_FIELD_HEAD_CHARS) });
      const astral = String.fromCodePoint(0x1f600).repeat(LOG_FIELD_MAX_BYTES);
      expect(capForLog(astral)).toMatchObject({ truncated: true, bytes: 4 * LOG_FIELD_MAX_BYTES });
      expect(encode).not.toHaveBeenCalled();
      encode.mockImplementation(() => {
        throw new RangeError('out of memory');
      });
      expect(capForLog('é'.repeat(LOG_FIELD_MAX_BYTES - 1))).toEqual({ truncated: true, bytes: -1, head: '' });
    } finally {
      encode.mockRestore();
    }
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

/** A page-caused kept event (a warning a page can cause). */
function warning(t: number): LogEvent {
  return { ...base(t), type: 'firewall_inactive', reason: 'hook-error', keep: true };
}

/** A person's action: an answered approval. */
function personApproval(t: number): LogEvent {
  return { ...base(t), type: 'approval', approvalId: `a-${t}`, callId: `c-${t}`, choice: 'deny', person: true };
}

describe.each([
  ['idbLogStore', (max: number, maxKept: number): LogStore => idbLogStore(`webmcp-firewall-log-test-${++dbCounter}`, max, 0, maxKept)],
  ['memoryLogStore', (max: number, maxKept: number): LogStore => memoryLogStore(max, maxKept)],
])('%s: kept events (final review 2)', (_name, make) => {
  it('a page flood trims unmarked events first: a kept warning survives', async () => {
    const store = make(20, 5);
    await store.append(warning(NOW - 1000));
    for (let i = 0; i < 60; i++) await store.append(call(NOW - 900 + i));
    const all = await store.query({});
    expect(all).toHaveLength(20);
    expect(all.filter((e) => e.type === 'firewall_inactive').map((e) => e.t)).toEqual([NOW - 1000]);
    expect(Object.keys(all.find((e) => e.type === 'firewall_inactive')!).sort()).toEqual(['keep', 'origin', 'reason', 'seq', 't', 'tabId', 'type']);
  });

  it('past their own cap, the oldest kept events are dropped', async () => {
    const store = make(20, 5);
    for (let i = 0; i < 6; i++) await store.append(warning(NOW - 100 + i));
    await store.append(call(NOW - 50));
    const kept = (await store.query({ types: ['firewall_inactive'] })).map((e) => e.t);
    expect(kept).toEqual([5, 4, 3, 2, 1].map((i) => NOW - 100 + i));
    expect(await store.query({ types: ['call'] })).toHaveLength(1);
  });

  it('kept events go only when no unmarked event is left', async () => {
    const store = make(3, 10);
    await store.append(call(NOW - 10));
    for (let i = 0; i < 4; i++) await store.append(warning(NOW - 5 + i));
    expect((await store.query({})).map((e) => e.t)).toEqual([NOW - 2, NOW - 3, NOW - 4]);
  });

  it('retention applies to kept events too', async () => {
    const store = make(20, 5);
    await store.append(warning(NOW - 31 * DAY));
    await store.append(call(NOW - 31 * DAY));
    await store.append(warning(NOW - DAY));
    expect(await store.prune(NOW, 30)).toBe(2);
    expect((await store.query({})).map((e) => e.t)).toEqual([NOW - DAY]);
  });
});

describe('memoryLogStore at full size (final review 2)', () => {
  // The default caps are LOG_MAX_EVENTS and LOG_MAX_PAGE_WARNINGS, each reached once (one trim each);
  // how the two caps interact is shown at small caps, with the same steps as at full size.
  it('by default, LOG_MAX_EVENTS events in all: one more drops the oldest page event, not the kept warning', async () => {
    const store = memoryLogStore();
    await store.append(warning(NOW - 100_000));
    for (let i = 0; i < LOG_MAX_EVENTS; i++) await store.append(call(NOW - 90_000 + i));
    expect(await store.query({ types: ['firewall_inactive'] })).toHaveLength(1);
    const calls = await store.query({ types: ['call'] });
    expect(calls).toHaveLength(LOG_MAX_EVENTS - 1);
    expect(calls.at(-1)?.t).toBe(NOW - 90_000 + 1);
  });

  it('by default, LOG_MAX_PAGE_WARNINGS kept events: one more drops the oldest of them', async () => {
    const store = memoryLogStore();
    for (let i = 0; i <= LOG_MAX_PAGE_WARNINGS; i++) await store.append(warning(NOW - 20_000 + i));
    const kept = await store.query({ types: ['firewall_inactive'] });
    expect(kept).toHaveLength(LOG_MAX_PAGE_WARNINGS);
    expect(kept.at(-1)?.t).toBe(NOW - 20_000 + 1);
  });

  it('more page events than the cap and 1 kept warning: it survives; cap + 1 kept events: the oldest is dropped', async () => {
    const maxEvents = 50;
    const maxKept = 10;
    const store = memoryLogStore(maxEvents, maxKept);
    await store.append(warning(NOW - 100_000));
    for (let i = 0; i < 60; i++) await store.append(call(NOW - 90_000 + i));
    expect(await store.query({ types: ['firewall_inactive'] })).toHaveLength(1);
    expect(await store.query({})).toHaveLength(maxEvents);
    for (let i = 0; i < maxKept; i++) await store.append(warning(NOW - 20_000 + i));
    const kept = await store.query({ types: ['firewall_inactive'] });
    expect(kept).toHaveLength(maxKept);
    expect(kept.at(-1)?.t).toBe(NOW - 20_000);
    expect(await store.query({})).toHaveLength(maxEvents);
  });
});

/** `slack`: the idb store's (0 when not given); the memory store has none. */
type MakeStore = (max?: number, maxKept?: number, slack?: number, maxPerson?: number) => LogStore;

describe.each<[string, MakeStore, number]>([
  ['idbLogStore', (max, maxKept, slack = 0, maxPerson) => idbLogStore(`webmcp-firewall-log-test-${++dbCounter}`, max, slack, maxKept, maxPerson), LOG_TRIM_SLACK],
  ['memoryLogStore', (max, maxKept, _slack, maxPerson) => memoryLogStore(max, maxKept, maxPerson), 0],
])('%s: person class (Task 6)', (_name, make, defaultSlack) => {
  it('past LOG_MAX_PERSON_EVENTS person events, the oldest person events go and nothing else', async () => {
    const store = make(100, 10, 0, 5);
    for (let i = 0; i < 3; i++) await store.append(call(NOW - 200 + i));
    for (let i = 0; i < 2; i++) await store.append(warning(NOW - 150 + i));
    for (let i = 0; i < 8; i++) await store.append(personApproval(NOW - 100 + i));
    expect((await store.query({ types: ['approval'] })).map((e) => e.t)).toEqual([7, 6, 5, 4, 3].map((i) => NOW - 100 + i));
    expect(await store.query({ types: ['call'] })).toHaveLength(3);
    expect(await store.query({ types: ['firewall_inactive'] })).toHaveLength(2);
  });

  it('the default person cap is LOG_MAX_PERSON_EVENTS', async () => {
    const store = make(undefined, undefined, 0);
    for (let i = 0; i <= LOG_MAX_PERSON_EVENTS; i++) await store.append(personApproval(NOW - 20_000 + i));
    const left = await store.query({ types: ['approval'] });
    expect(left).toHaveLength(LOG_MAX_PERSON_EVENTS);
    expect(left.at(-1)?.t).toBe(NOW - 20_000 + 1);
  }, 60_000);

  it('page warnings cannot push out person decisions', async () => {
    const store = make(undefined, undefined, LOG_TRIM_SLACK);
    for (let i = 0; i < 100; i++) await store.append(personApproval(NOW - 100_000 + i));
    for (let i = 0; i < 20_000; i++) await store.append(warning(NOW - 50_000 + i));
    expect(await store.query({ types: ['approval'] })).toHaveLength(100);
    const warnings = await store.query({ types: ['firewall_inactive'] });
    expect(warnings.length).toBeGreaterThanOrEqual(LOG_MAX_PAGE_WARNINGS);
    expect(warnings.length).toBeLessThanOrEqual(LOG_MAX_PAGE_WARNINGS + defaultSlack);
    // the newest warnings are the ones left
    expect(warnings[0]!.t).toBe(NOW - 50_000 + 19_999);
  }, 60_000);

  it('person events still go by age', async () => {
    const store = make(20, 5);
    await store.append(personApproval(NOW - 31 * DAY));
    await store.append(personApproval(NOW - DAY));
    expect(await store.prune(NOW, 30)).toBe(1);
    expect((await store.query({})).map((e) => e.t)).toEqual([NOW - DAY]);
  });

  it('a full store drops unmarked events first, then kept warnings, then the oldest person events', async () => {
    const store = make(5, 10);
    for (let i = 0; i < 3; i++) await store.append(personApproval(NOW - 100 + i));
    for (let i = 0; i < 2; i++) await store.append(warning(NOW - 90 + i));
    for (let i = 0; i < 10; i++) await store.append(call(NOW - 80 + i));
    expect((await store.query({})).map((e) => e.type).sort()).toEqual(['approval', 'approval', 'approval', 'firewall_inactive', 'firewall_inactive']);
    await store.append(warning(NOW - 50));
    expect((await store.query({})).map((e) => e.t)).toEqual([NOW - 50, NOW - 89, NOW - 98, NOW - 99, NOW - 100]);
    // Past LOG_MAX_EVENTS with nothing else left: the oldest person events go.
    for (let i = 0; i < 5; i++) await store.append(personApproval(NOW - 40 + i));
    const left = await store.query({});
    expect(left.map((e) => e.t)).toEqual([4, 3, 2, 1, 0].map((i) => NOW - 40 + i));
  });

  it('kill-switch events are person events', async () => {
    const store = make(50, 3);
    await store.append({ ...base(NOW - 1000), type: 'kill-switch', site: 'bank.test', on: true, person: true });
    for (let i = 0; i < 20; i++) await store.append(warning(NOW - 900 + i));
    const [ks] = await store.query({ types: ['kill-switch'] });
    expect(ks).toMatchObject({ type: 'kill-switch', site: 'bank.test', on: true, person: true });
    expect(Object.keys(ks!).sort()).toEqual(['on', 'origin', 'person', 'seq', 'site', 't', 'tabId', 'type']);
    expect(await store.query({ types: ['firewall_inactive'] })).toHaveLength(3);
  });

  it('an event marked both person and keep is in the person class only', async () => {
    const store = make(50, 2);
    await store.append({ ...personApproval(NOW - 1000), keep: true });
    for (let i = 0; i < 10; i++) await store.append(warning(NOW - 900 + i));
    expect(await store.query({ types: ['approval'] })).toHaveLength(1);
    expect(await store.query({ types: ['firewall_inactive'] })).toHaveLength(2);
  });

  it('trace and page return unmarked, kept and person rows of a call, in order', async () => {
    const store = make();
    const tid = 'tid-1';
    const rows: LogEvent[] = [
      { ...call(NOW - 10), tid },
      { ...base(NOW - 9), type: 'verdict', callId: 'c-1', outcome: 'ask', findings: [], decidedBy: 'preset', tid },
      { ...base(NOW - 9), type: 'approval-requested', approvalId: 'a-1', callId: 'c-1', tool: 'transfer_funds', keep: true, tid },
      { ...base(NOW - 5), type: 'approval', approvalId: 'a-1', callId: 'c-1', choice: 'allow-once', person: true, tid },
      { ...base(NOW - 5), type: 'verdict', callId: 'c-1', outcome: 'allow', findings: [], decidedBy: 'person', person: true, tid },
      { ...base(NOW - 4), type: 'result', callId: 'c-1', ok: true, output: 'done', tid },
    ];
    // noise: another call's rows in each class
    await store.append({ ...personApproval(NOW - 7), tid: 'tid-2' });
    await store.append({ ...warning(NOW - 7), tid: 'tid-2' });
    for (const r of rows) await store.append(r);
    const traced = await store.trace(tid, 1);
    expect(traced.map((e) => (e.type === 'verdict' ? `verdict:${e.decidedBy}` : e.type))).toEqual(['call', 'verdict:preset', 'approval-requested', 'approval', 'verdict:person', 'result']);
    expect(traced.every((e) => !('kt' in e) && !('pt' in e))).toBe(true);
    const page = await store.page({ tabId: 1, pageSize: 50 });
    const ofCall = page.events.filter((e) => e.tid === tid);
    expect(ofCall.map((e) => e.seq)).toEqual(traced.map((e) => e.seq).reverse());
    expect(page.events).toHaveLength(8);
    expect(page.events.every((e) => !('kt' in e) && !('pt' in e))).toBe(true);
    expect((await store.page({ types: ['approval'], pageSize: 50 })).events.map((e) => e.tid)).toEqual([tid, 'tid-2']);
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
    await store.append(warning(NOW - 4));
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

describe('idbLogStore upgrade from v2: the person class (Task 6)', () => {
  it('upgrade from v2 moves kept approvals to the person class', async () => {
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    const kept = (t: number, body: Record<string, unknown>): Record<string, unknown> & { t: number } => ({ ...base(t, 4), ...body, keep: true, kt: t });
    const person = [
      kept(NOW - 100, { type: 'approval', approvalId: 'a-1', callId: 'c-1', choice: 'deny' }),
      kept(NOW - 99, { type: 'approval', approvalId: 'a-2', callId: 'c-2', choice: 'allow-once' }),
      kept(NOW - 98, { type: 'approval', approvalId: 'a-3', callId: 'c-3', choice: 'allow-site' }),
      kept(NOW - 97, { type: 'verdict', callId: 'c-1', outcome: 'block', findings: [], decidedBy: 'person', reason: 'r' }),
      kept(NOW - 96, { type: 'kill-switch', site: 'bank.test', on: true }),
    ];
    const pageCaused = [
      kept(NOW - 95, { type: 'firewall_inactive', reason: 'hook-error' }),
      kept(NOW - 94, { type: 'firewall_inactive', reason: 'timeout' }),
      kept(NOW - 93, { type: 'firewall_inactive', reason: 'engine-error', detail: 'x' }),
      kept(NOW - 92, { type: 'approval-requested', approvalId: 'a-4', callId: 'c-4', tool: 'transfer_funds' }),
      kept(NOW - 91, { type: 'approval', approvalId: 'a-4', callId: 'c-4', choice: 'timeout' }),
      kept(NOW - 90, { type: 'verdict', callId: 'c-4', outcome: 'block', findings: [], decidedBy: 'timeout', reason: 'r' }),
    ];
    // Unexpected shapes are skipped (left kept), never a reason to abort the upgrade.
    const odd = [{ kt: NOW - 89 }, { t: NOW - 88, kt: NOW - 88, type: 'approval', choice: 42 }, { t: NOW - 87, kt: NOW - 87, type: ['verdict'], decidedBy: 'person' }, { t: 'x', kt: NOW - 86, type: 'kill-switch' }];
    (await rawOldDatabase(name, 2, [...person, ...pageCaused, ...odd, m1Call(NOW - 85, 'http://bank.test', 'c-9')])).close();
    const store = idbLogStore(name);
    for (let i = 0; i < 3000; i++) await store.append(warning(NOW + i));
    const all = await store.query({ until: NOW - 80 });
    const byT = (t: number) => all.find((e) => e.t === t);
    for (const p of person) {
      const e = byT(p.t)!;
      expect(e).toMatchObject({ type: p.type, person: true });
      expect('keep' in e || 'kt' in e || 'pt' in e).toBe(false);
    }
    // The page-caused kept rows were older than 3,000 new warnings: trimmed in their class.
    for (const p of pageCaused) expect(byT(p.t)).toBeUndefined();
    expect(all.filter((e) => e.type === 'call')).toHaveLength(1);
    expect((await store.query({ types: ['firewall_inactive'] })).length).toBeLessThanOrEqual(LOG_MAX_PAGE_WARNINGS + LOG_TRIM_SLACK);
  }, 60_000);

  it('a failed update leaves that record kept; the rest are moved and the upgrade commits', async () => {
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    const kept = (t: number, choice: string) => ({ ...base(t, 4), type: 'approval', approvalId: `a-${t}`, callId: `c-${t}`, choice, keep: true, kt: t });
    (await rawOldDatabase(name, 2, [kept(NOW - 3, 'deny'), kept(NOW - 2, 'deny'), kept(NOW - 1, 'deny')])).close();
    const real = IDBCursor.prototype.update;
    let first = true;
    const update = vi.spyOn(IDBCursor.prototype, 'update').mockImplementation(function (this: IDBCursor, value: unknown) {
      if (first) {
        first = false;
        throw new DOMException('injected', 'DataError');
      }
      return real.call(this, value);
    });
    try {
      const store = idbLogStore(name);
      const rows = await store.query({ types: ['approval'] });
      expect(rows.map((e) => [e.t, e.person === true, e.keep === true])).toEqual([
        [NOW - 1, true, false],
        [NOW - 2, true, false],
        [NOW - 3, false, true],
      ]);
      await store.append(call(NOW));
      expect(await store.query({ types: ['call'] })).toHaveLength(1);
    } finally {
      update.mockRestore();
    }
  });

  it('the moved rows are in the person index, the others stay in the kept index', async () => {
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    const kept = (t: number, body: object) => ({ ...base(t, 4), ...body, keep: true, kt: t });
    const rows = [
      kept(NOW - 3, { type: 'approval', approvalId: 'a-1', callId: 'c-1', choice: 'deny' }),
      kept(NOW - 2, { type: 'approval', approvalId: 'a-2', callId: 'c-2', choice: 'cancelled' }),
      kept(NOW - 1, { type: 'log-throttled', category: 'page' }),
    ];
    (await rawOldDatabase(name, 2, rows)).close();
    await idbLogStore(name).query({});
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    const keys = (index: string) =>
      new Promise<IDBValidKey[]>((resolve, reject) => {
        const req = db.transaction('events').objectStore('events').index(index).getAllKeys();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const [pt, kt] = [await keys('pt'), await keys('kt')];
    db.close();
    expect(pt).toHaveLength(1);
    expect(kt).toHaveLength(2);
  });
});

describe('idbLogStore trims are bounded (Task 6 fix round 1)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** Trims started: each counts the events store once. */
  function countTrims() {
    const real = IDBObjectStore.prototype.count;
    let n = 0;
    vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(function (this: IDBObjectStore, ...args) {
      if (this.name === 'events') n++;
      return real.apply(this, args);
    });
    return () => n;
  }

  it('a trim that fails after the record committed rejects with LogTrimError, which carries the seq (E7)', async () => {
    const store = idbLogStore(`webmcp-firewall-log-test-${++dbCounter}`, 50, 10, 20, 20);
    const count = vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(() => {
      throw new Error('count failed');
    });
    const err = await store.append(call(NOW)).catch((e: unknown) => e);
    count.mockRestore();
    expect(err).toBeInstanceOf(LogTrimError);
    expect((err as LogTrimError).seq).toBeGreaterThan(0);
    expect((await store.query({})).map((e) => e.seq)).toEqual([(err as LogTrimError).seq]);
  });

  it('A-M1: a failed trim is reported by the append that started it, not by every append that joined it', async () => {
    const store = idbLogStore(`webmcp-firewall-log-test-${++dbCounter}`, 50, 10, 20, 20);
    // A count that fails late (a slow trim), so the other appends finish while it runs and join it.
    const count = vi.spyOn(IDBObjectStore.prototype, 'count').mockImplementation(() => {
      const req = { error: new Error('count failed') } as unknown as IDBRequest<number>;
      setTimeout(() => (req.onerror as (() => void) | null)?.(), 20);
      return req;
    });
    const results = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => store.append(call(NOW + i))));
    count.mockRestore();
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected.length).toBeGreaterThanOrEqual(1);
    expect(rejected.length).toBeLessThan(results.length);
    for (const r of rejected) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(LogTrimError);
    // Every row was stored.
    expect((await store.query({})).length).toBe(5);
  });

  it('one trim at a time: appends finishing while a trim runs do not queue more', async () => {
    const store = idbLogStore(`webmcp-firewall-log-test-${++dbCounter}`, 50, 10, 20, 20);
    const trims = countTrims();
    await Promise.all(Array.from({ length: 400 }, (_, i) => store.append(call(NOW - 1000 + i))));
    // Every 10 appends past the cap at most, plus the first count and one follow-up.
    expect(trims()).toBeLessThanOrEqual(400 / 10 + 2);
    await store.append(call(NOW));
    expect((await store.query({})).length).toBeLessThanOrEqual(50 + 10);
  });

  it('10,000 old person rows, then 3,000 appends past the cap: few trims, bounded cursor steps', async () => {
    const name = `webmcp-firewall-log-test-${++dbCounter}`;
    await idbLogStore(name).query({});
    // Fill the store to LOG_MAX_EVENTS directly: the oldest 10,000 rows are a person's.
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(name);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction('events', 'readwrite');
      const s = t.objectStore('events');
      for (let i = 0; i < LOG_MAX_PERSON_EVENTS; i++) s.add({ ...personApproval(NOW - 100_000 + i), pt: NOW - 100_000 + i });
      for (let i = LOG_MAX_PERSON_EVENTS; i < LOG_MAX_EVENTS; i++) s.add(call(NOW - 100_000 + i));
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
    });
    db.close();
    const store = idbLogStore(name);
    const trims = countTrims();
    const steps = vi.spyOn(IDBCursor.prototype, 'continue');
    for (let i = 0; i < 3000; i++) await store.append(call(NOW + i));
    const maxTrims = Math.ceil(3000 / (LOG_TRIM_SLACK + 1)) + 1;
    expect(trims()).toBeLessThanOrEqual(maxTrims);
    // A trim steps over at most the person and kept classes (each at most its cap + slack) plus what it deletes.
    const perTrim = LOG_MAX_PERSON_EVENTS + LOG_MAX_PAGE_WARNINGS + 3 * LOG_TRIM_SLACK;
    expect(steps.mock.calls.length).toBeLessThanOrEqual(maxTrims * perTrim);
    expect(await store.query({ types: ['approval'] })).toHaveLength(LOG_MAX_PERSON_EVENTS);
  }, 120_000);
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

  it('sites lists each stored site key once, sorted, and follows the site cap', async () => {
    const store = make();
    expect(await store.sites()).toEqual([]);
    await store.put('zeta.test', NOW, { n: 1 });
    await store.put('alpha.test', NOW + 1, { n: 2 });
    await store.put('zeta.test', NOW + 2, { n: 3 });
    await store.put('localhost:5180', NOW + 3, { n: 4 });
    expect(await store.sites()).toEqual(['alpha.test', 'localhost:5180', 'zeta.test']);
    for (let i = 0; i < MAX_SCAN_SITES; i++) await store.put(`s${String(i).padStart(3, '0')}.test`, NOW + 100 + i, { n: i });
    const sites = await store.sites();
    expect(sites).toHaveLength(MAX_SCAN_SITES);
    expect(sites).toEqual([...sites].sort());
    expect(sites).not.toContain('zeta.test');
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
