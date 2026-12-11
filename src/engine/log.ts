/**
 * The event log: append-only, kept only in this extension's IndexedDB (it holds tool arguments,
 * which may be personal data; nothing here sends or prints it). Milestone 2's dashboard reads it
 * through `LogStore` only.
 *
 * Event shapes for `registration`, `unregistration`, `registration-error`, `call`, `result` and
 * `form-submit` use LeakyVault recorder v1 field names where they overlap (spec §7).
 *
 * Store calls never throw synchronously: a storage failure is a rejected promise, which the engine
 * turns into fail-open.
 */
import type { CallerKind, DecidedBy, Finding, InactiveReason, Outcome, ToolSnapshot } from '../shared/types';

export type LogEvent = { seq?: number; t: number; tabId: number | null; origin: string | null } & (
  | { type: 'registration'; tool: ToolSnapshot; regId: string; script: string | null; thirdParty: boolean; stripped: string[] }
  | { type: 'unregistration'; name: string; regId: string }
  // script/thirdParty: superset of recorder v1
  | { type: 'registration-error'; name: string; error: string; handling: 'thrown'; script: string | null; thirdParty: boolean }
  | { type: 'call'; callId: string; tool: string; args: unknown; caller: CallerKind; definition: ToolSnapshot | null }
  | { type: 'result'; callId: string; ok: boolean; output: string }
  | { type: 'verdict'; callId: string; outcome: Outcome; findings: Finding[]; decidedBy: DecidedBy; reason?: string }
  | { type: 'approval'; approvalId: string; callId: string; choice: 'deny' | 'allow-once' | 'allow-site' | 'timeout' }
  | { type: 'form-submit'; toolName: string; agentInvoked: boolean }
  | { type: 'firewall_inactive'; reason: InactiveReason; detail?: string }
  | { type: 'kill-switch'; site: string; on: boolean }
  | { type: 'unwrapped-tool'; name: string }
  /** ambiguous: true means logged as a candidate only, no liar marked. */
  | { type: 'tool-lied'; name: string; effect: string; ambiguous: boolean }
);

export interface LogQuery {
  /** Only events with `t >= since`. */
  since?: number;
  /** Only events with `t <= until`. */
  until?: number;
  tabId?: number;
  origin?: string;
  types?: LogEvent['type'][];
  /** At most this many events. Results are always newest first. */
  limit?: number;
}

export interface LogStore {
  /** Stores a copy of the event (any `seq` it carries is ignored) and returns its new `seq`. */
  append(e: LogEvent): Promise<number>;
  query(q: LogQuery): Promise<LogEvent[]>;
  /** Deletes events older than `retentionDays` before `now`; returns how many. */
  prune(now: number, retentionDays: number): Promise<number>;
}

const DAY_MS = 86_400_000;
const STORE = 'events';
const T_INDEX = 't';

function matches(e: LogEvent, q: LogQuery): boolean {
  if (q.since !== undefined && e.t < q.since) return false;
  if (q.until !== undefined && e.t > q.until) return false;
  if (q.tabId !== undefined && e.tabId !== q.tabId) return false;
  if (q.origin !== undefined && e.origin !== q.origin) return false;
  if (q.types !== undefined && !q.types.includes(e.type)) return false;
  return true;
}

function withoutSeq(e: LogEvent): LogEvent {
  const copy = structuredClone(e);
  delete copy.seq;
  return copy;
}

function limitOf(q: LogQuery): number {
  return q.limit === undefined || Number.isNaN(q.limit) ? Infinity : Math.max(0, Math.floor(q.limit));
}

function cutoffOf(now: number, retentionDays: number): number {
  return now - retentionDays * DAY_MS;
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
  });
}

function open(dbName: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1);
    req.onupgradeneeded = () => {
      const store = req.result.createObjectStore(STORE, { keyPath: 'seq', autoIncrement: true });
      store.createIndex(T_INDEX, 't');
    };
    let gaveUp = false;
    req.onsuccess = () => {
      const db = req.result;
      // Opened after we already rejected as blocked: nobody holds this connection, close it.
      if (gaveUp) {
        db.close();
        return;
      }
      // Let a newer version (or a delete) proceed; the next call reopens.
      db.onversionchange = () => db.close();
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => {
      gaveUp = true;
      reject(new Error('log database blocked'));
    };
  });
}

/** Walks the `t` index from newest to oldest within `range`, calling `visit` until it returns false. */
function walkNewestFirst(
  index: IDBIndex,
  range: IDBKeyRange | null,
  visit: (cursor: IDBCursorWithValue) => boolean,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = index.openCursor(range, 'prev');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor || !visit(cursor)) resolve();
      else cursor.continue();
    };
  });
}

function timeRange(since: number | undefined, until: number | undefined): IDBKeyRange | null {
  if (since !== undefined && until !== undefined) return since <= until ? IDBKeyRange.bound(since, until) : null;
  if (since !== undefined) return IDBKeyRange.lowerBound(since);
  if (until !== undefined) return IDBKeyRange.upperBound(until);
  return null;
}

export function idbLogStore(dbName = 'webmcp-firewall-log'): LogStore {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const db = (): Promise<IDBDatabase> => {
    if (!dbPromise) {
      const opening = open(dbName);
      dbPromise = opening;
      // A failed open is retried on the next call (unless a newer open already replaced it).
      opening.catch(() => {
        if (dbPromise === opening) dbPromise = null;
      });
    }
    return dbPromise;
  };
  const tx = async (mode: IDBTransactionMode): Promise<IDBTransaction> => {
    const current = db();
    const d = await current;
    try {
      return d.transaction(STORE, mode);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'InvalidStateError')) throw err;
      // The connection was closed (e.g. on a version change): reopen once. Only drop the cached
      // promise if no concurrent call has already replaced it, so no second connection is opened.
      if (dbPromise === current) dbPromise = null;
      return (await db()).transaction(STORE, mode);
    }
  };

  return {
    async append(e) {
      const record = withoutSeq(e);
      const t = await tx('readwrite');
      // Await both together so neither rejection is left unhandled.
      const [seq] = await Promise.all([request(t.objectStore(STORE).add(record)), done(t)]);
      return seq as number;
    },
    async query(q) {
      const limit = limitOf(q);
      const out: LogEvent[] = [];
      if (limit === 0) return out;
      if (q.since !== undefined && q.until !== undefined && q.since > q.until) return out;
      const t = await tx('readonly');
      const walked = walkNewestFirst(t.objectStore(STORE).index(T_INDEX), timeRange(q.since, q.until), (cursor) => {
        const e = cursor.value as LogEvent;
        if (matches(e, q)) out.push(e);
        return out.length < limit;
      });
      await Promise.all([walked, done(t)]);
      return out;
    },
    async prune(now, retentionDays) {
      let deleted = 0;
      const t = await tx('readwrite');
      const range = IDBKeyRange.upperBound(cutoffOf(now, retentionDays), true);
      const walked = walkNewestFirst(t.objectStore(STORE).index(T_INDEX), range, (cursor) => {
        cursor.delete();
        deleted++;
        return true;
      });
      await Promise.all([walked, done(t)]);
      return deleted;
    },
  };
}

export function memoryLogStore(): LogStore {
  const events: LogEvent[] = [];
  let nextSeq = 1;
  const newestFirst = (a: LogEvent, b: LogEvent) => b.t - a.t || (b.seq ?? 0) - (a.seq ?? 0);
  return {
    async append(e) {
      const record = withoutSeq(e);
      record.seq = nextSeq++;
      events.push(record);
      return record.seq;
    },
    async query(q) {
      const found = events.filter((e) => matches(e, q)).sort(newestFirst);
      return structuredClone(found.slice(0, limitOf(q)));
    },
    async prune(now, retentionDays) {
      const cutoff = cutoffOf(now, retentionDays);
      const kept = events.filter((e) => e.t >= cutoff);
      const deleted = events.length - kept.length;
      events.splice(0, events.length, ...kept);
      return deleted;
    },
  };
}
