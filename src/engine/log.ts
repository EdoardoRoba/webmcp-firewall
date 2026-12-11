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
 *
 * Every string in an event can come from a page (tool names, descriptions, arguments, outputs,
 * details). The engine strips control and bidi characters from names, titles and details and cuts
 * large fields (`capForLog`); descriptions, arguments and outputs are stored as the page sent them.
 * Whatever reads the log (dashboard, export) must render every string as text (`textContent`, Preact
 * text nodes), never as HTML. The store keeps at most LOG_MAX_EVENTS events (oldest dropped first).
 */
import { LOG_MAX_EVENTS } from '../shared/constants';
import type { CallerKind, DecidedBy, Finding, InactiveReason, Outcome, ToolSnapshot } from '../shared/types';

/** A logged field that was too large: its size and its first LOG_FIELD_HEAD_CHARS characters. */
export interface TruncatedField {
  truncated: true;
  bytes: number;
  head: string;
}

/** A tool definition as logged: description and schema may be cut (see `capForLog`). */
export type LoggedTool = Omit<ToolSnapshot, 'description' | 'inputSchema'> & { description: string | TruncatedField; inputSchema: unknown };

/** Fields whose JSON is larger than this many UTF-8 bytes are logged as a TruncatedField. */
export const LOG_FIELD_MAX_BYTES = 16_384;
export const LOG_FIELD_HEAD_CHARS = 2000;

/** `v` itself, or a TruncatedField when its JSON (a string: the string) is over LOG_FIELD_MAX_BYTES. */
export function capForLog<T>(v: T): T | TruncatedField {
  let text: string;
  try {
    text = typeof v === 'string' ? v : (JSON.stringify(v) ?? '');
  } catch {
    return { truncated: true, bytes: -1, head: '' };
  }
  // Every UTF-16 unit is at most 3 UTF-8 bytes: short texts need no encoding.
  if (text.length * 3 <= LOG_FIELD_MAX_BYTES) return v;
  const bytes = new TextEncoder().encode(text).length;
  return bytes <= LOG_FIELD_MAX_BYTES ? v : { truncated: true, bytes, head: text.slice(0, LOG_FIELD_HEAD_CHARS) };
}

export type LogEvent = { seq?: number; t: number; tabId: number | null; origin: string | null } & (
  | { type: 'registration'; tool: LoggedTool; regId: string; script: string | null; thirdParty: boolean; stripped: string[] }
  | { type: 'unregistration'; name: string; regId: string }
  // script/thirdParty: superset of recorder v1
  | { type: 'registration-error'; name: string; error: string; handling: 'thrown'; script: string | null; thirdParty: boolean }
  | { type: 'call'; callId: string; tool: string; args: unknown; caller: CallerKind; definition: LoggedTool | null }
  | { type: 'result'; callId: string; ok: boolean; output: string | TruncatedField }
  | { type: 'verdict'; callId: string; outcome: Outcome; findings: Finding[]; decidedBy: DecidedBy; reason?: string }
  /** An approval window was asked for (never throttled). */
  | { type: 'approval-requested'; approvalId: string; callId: string; tool: string }
  /** The person's answer, the timeout, or `cancelled` (the page stopped waiting); never throttled. */
  | { type: 'approval'; approvalId: string; callId: string; choice: 'deny' | 'allow-once' | 'allow-site' | 'timeout' | 'cancelled' }
  /** An ask or block decision past its caller's budget, logged without arguments or findings. */
  | { type: 'verdict-compact'; callId: string; tool: string; caller: CallerKind; outcome: Outcome; decidedBy: DecidedBy; reason?: string }
  | { type: 'form-submit'; toolName: string; agentInvoked: boolean }
  | { type: 'firewall_inactive'; reason: InactiveReason; detail?: string }
  | { type: 'kill-switch'; site: string; on: boolean }
  | { type: 'unwrapped-tool'; name: string }
  /** An earlier unwrapped-tool alert is now explained (the registration arrived, or the tool went). */
  | { type: 'unwrapped-tool-resolved'; name: string }
  /**
   * The tab's log budget for this category ran out; its later events are dropped (decisions: see
   * `verdict-compact`) until the next top navigation. `dropped`: decisions not logged so far
   * when the marker was written (so 1 on the compact marker, written with the first dropped
   * decision); the live count is `StatusView.logDropped`.
   */
  | { type: 'log-throttled'; category: LogCategory; dropped?: number }
  /** ambiguous: true means logged as a candidate only, no liar marked. */
  | { type: 'tool-lied'; name: string; effect: string; ambiguous: boolean }
);

/**
 * The engine's per-tab log budgets, per top navigation (Task 13 fix round 3, N4):
 *
 * - `page`, `third-party`, `external`: 2,000 events each, for what the page's own scripts, third-
 *   party scripts and external callers drive. A call with no page frame on its stack is labelled
 *   external, so a page CAN spend the external budget itself.
 * - `tool-lied`: 500 events; at most one per (call, effect) and 20 per call. The liar is recorded
 *   whatever is logged.
 * - `compact`: past the external or third-party budget, every ask or block decision is still
 *   logged as a `verdict-compact` (no arguments, outputs or findings), up to 5,000 per tab.
 *
 * Never throttled: approval events (`approval-requested`, `approval`), verdicts decided by a person
 * or a timeout, kill-switch changes. Approval events are bounded per tab and top navigation: at
 * most MAX_APPROVAL_WINDOWS_PER_TAB windows, of which at most MAX_CANCELLED_APPROVALS_PER_TAB
 * cancelled; past either, asks become blocks with no window (logged as decisions),
 * the first `firewall_inactive` of each reason, and the `log-throttled` markers (one per category).
 *
 * What a page can still make the log lose (residual, owner's list): past its budgets, its own
 * events (registrations, first-party calls and results, repeated inactive details) and the full
 * form (arguments, findings, outputs) of external and third-party calls; after 2,000 full plus
 * 5,000 compact forged external or third-party ask/block decisions on one tab, later non-person
 * decisions (an agent's included) are only counted (`StatusView.logDropped`, the compact marker),
 * as are allowed external calls past the budget. A person's approvals and decisions are never lost.
 */
export type LogCategory = 'page' | 'third-party' | 'external' | 'tool-lied' | 'compact';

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
  direction: IDBCursorDirection = 'prev',
): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = index.openCursor(range, direction);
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

/** `maxEvents`: the count cap (oldest events, by `t`, are dropped first). */
/** Events an IndexedDB log may hold past its cap before one trim brings it back to the cap (M4). */
export const LOG_TRIM_SLACK = 1000;

/**
 * Trims with slack: the store is counted once, then the count is kept by hand; only past
 * `maxEvents + slack` is it trimmed (oldest first) back to `maxEvents`, so appends at the cap do
 * not each cost a count and a delete.
 */
export function idbLogStore(dbName = 'webmcp-firewall-log', maxEvents = LOG_MAX_EVENTS, slack = LOG_TRIM_SLACK): LogStore {
  /** Events in the store as last counted plus appends since; null until the first count. */
  let known: number | null = null;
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
      if (known !== null) known++;
      if (known === null || known > maxEvents + slack) await trim();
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
      if (known !== null) known = Math.max(0, known - deleted);
      await trim();
      return deleted;
    },
  };

  /** Counts the store and drops the oldest events beyond `maxEvents`. */
  async function trim(): Promise<void> {
    const t = await tx('readwrite');
    const store = t.objectStore(STORE);
    const counted = request(store.count());
    const trimmed = counted.then((n) => {
      let excess = n - maxEvents;
      known = Math.min(n, maxEvents);
      if (excess <= 0) return;
      return walkNewestFirst(
        store.index(T_INDEX),
        null,
        (cursor) => {
          cursor.delete();
          return --excess > 0;
        },
        'next',
      );
    });
    await Promise.all([trimmed, done(t)]);
  }
}

export function memoryLogStore(maxEvents = LOG_MAX_EVENTS): LogStore {
  const events: LogEvent[] = [];
  let nextSeq = 1;
  const newestFirst = (a: LogEvent, b: LogEvent) => b.t - a.t || (b.seq ?? 0) - (a.seq ?? 0);
  const trim = (): void => {
    if (events.length <= maxEvents) return;
    events.sort((a, b) => -newestFirst(a, b));
    events.splice(0, events.length - maxEvents);
  };
  return {
    async append(e) {
      const record = withoutSeq(e);
      record.seq = nextSeq++;
      events.push(record);
      trim();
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
      trim();
      return deleted;
    },
  };
}
