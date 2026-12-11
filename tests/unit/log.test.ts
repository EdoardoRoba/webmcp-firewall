import { describe, expect, it } from 'vitest';
import { capForLog, idbLogStore, LOG_FIELD_HEAD_CHARS, LOG_FIELD_MAX_BYTES, memoryLogStore, type LogEvent, type LogStore } from '../../src/engine/log';
import { LOG_MAX_EVENTS } from '../../src/shared/constants';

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
    expect(Object.keys(make()).sort()).toEqual(['append', 'prune', 'query']);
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
