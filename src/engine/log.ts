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
 * text nodes), never as HTML.
 *
 * Size (final review 2, Task 6): the store keeps at most LOG_MAX_EVENTS events, in three disjoint
 * classes (see LogEvent): a person's own actions (`person`), page-caused events kept apart from the
 * rest (`keep`) and everything else (unmarked). Past LOG_MAX_PAGE_WARNINGS kept events the oldest
 * kept events go, and past LOG_MAX_PERSON_EVENTS person events the oldest person events; past LOG_MAX_EVENTS the oldest unmarked events go first, then the oldest kept
 * ones, and person events only when nothing else is left (oldest first). No page-caused event is
 * in the person class, so a page cannot push a person's decisions out. Retention by age (`prune`)
 * applies to all three.
 *
 * Schema v3 (milestone 2): compound indexes `tab_t` [tabId, t], `origin_t` [origin, t], `type_t`
 * [type, t], a `tid` index for per-call traces (see `LogEvent.tid`), `pt` (the person class), and
 * a `scans` store for scan reports (`ScanStore`). IndexedDB builds the new indexes over existing
 * records inside the upgrade; the only records rewritten are a v2 database's kept records of a
 * person's actions, moved to the person class (`movePersonRecords`). Records lacking a key path (a null `tabId`
 * or `origin`, no `tid`) are simply not in that index. `page()` and `trace()` read one index
 * range each, at most LOG_SCAN_MAX records per call, and treat a filter value of the wrong type as
 * matching nothing (no array, date or number reaches a key range where a string belongs).
 *
 * A failed or blocked open (an upgrade another context blocks, quota) rejects every call; the next
 * open is tried no sooner than OPEN_RETRY_MS later, so a failing upgrade over a large store is not
 * retried on every append. A blocked open that completes later is adopted at once. The engine
 * treats each rejection as fail-open (calls go on) and counts the row as dropped.
 */
import { LOG_MAX_EVENTS, LOG_MAX_PAGE_WARNINGS, LOG_MAX_PERSON_EVENTS } from '../shared/constants';
import type { CallerKind, DecidedBy, Finding, InactiveReason, Outcome, ToolSnapshot } from '../shared/types';
import { utf8Length } from '../shared/utf8';
import { siteKey } from './rules';

/** A logged field that was too large: its size and its first LOG_FIELD_HEAD_CHARS characters. */
export interface TruncatedField {
  truncated: true;
  bytes: number;
  head: string;
}

/** A tool definition as logged: description and schema may be cut (see `capForLog`). */
/** `storedCut`: a first-seen definition the pin store kept only in part (pins.ts PinCut). */
export type LoggedTool = Omit<ToolSnapshot, 'description' | 'inputSchema'> & { description: string | TruncatedField; inputSchema: unknown; storedCut?: true };

/** Fields whose JSON is larger than this many UTF-8 bytes are logged as a TruncatedField. */
export const LOG_FIELD_MAX_BYTES = 16_384;
export const LOG_FIELD_HEAD_CHARS = 2000;

/** `v` itself, or a TruncatedField when its JSON (a string: the string) is over LOG_FIELD_MAX_BYTES. */
export function capForLog<T>(v: T): T | TruncatedField {
  try {
    const text = typeof v === 'string' ? v : (JSON.stringify(v) ?? '');
    // Every UTF-16 unit is at most 3 UTF-8 bytes: short texts need no encoding.
    if (text.length * 3 <= LOG_FIELD_MAX_BYTES) return v;
    const head = text.slice(0, LOG_FIELD_HEAD_CHARS);
    // ...and at least 1: a longer text is cut without encoding it (A7), its size counted in place.
    if (text.length > LOG_FIELD_MAX_BYTES) return { truncated: true, bytes: utf8Length(text), head };
    const bytes = new TextEncoder().encode(text).length;
    return bytes <= LOG_FIELD_MAX_BYTES ? v : { truncated: true, bytes, head };
  } catch {
    return { truncated: true, bytes: -1, head: '' };
  }
}


/**
 * `person`: a person's own action (an answered approval: deny, allow once, allow for the site; a
 * verdict a person decided; a kill-switch change; a pins reset, grant revoke, settings write or reset), and the
 * firewall's own rows no page causes (`pins-migrated`, `policy`). Trimmed by age, past LOG_MAX_PERSON_EVENTS of
 * them (oldest first), or past LOG_MAX_EVENTS when nothing else is left (see the file header). Nothing a page can cause carries it.
 * `keep`: a never-throttled event a page can cause (the first `firewall_inactive` of each reason,
 * `log-throttled` markers, `approval-requested`, approvals and verdicts nobody answered (timeout,
 * cancelled), `decoy-hit`): kept apart from unmarked events, at most LOG_MAX_PAGE_WARNINGS of them.
 * An event is in one class only: `person` wins over `keep` (the stored copy drops `keep`).
 * `tid`: the trace id of the call or form submit the row belongs to (schema v3). The engine mints it
 * when it starts tracking a call (worker-generated, never derived from page data: a page picks its
 * callIds, so a callId is no trace key) and stamps it on every row logged for that call. Rows from
 * before v3 have none and are not traceable. A call replayed after a worker restart gets a new tid
 * (its earlier rows keep the old one).
 */
export type LogEvent = { seq?: number; t: number; tabId: number | null; origin: string | null; keep?: true; person?: true; tid?: string } & (
  | { type: 'registration'; tool: LoggedTool; regId: string; script: string | null; thirdParty: boolean; stripped: string[] }
  | { type: 'unregistration'; name: string; regId: string }
  // script/thirdParty: superset of recorder v1
  | { type: 'registration-error'; name: string; error: string; handling: 'thrown'; script: string | null; thirdParty: boolean }
  /**
   * regId, script, thirdParty: the called registration's (schema v3; older events lack them). A
   * stand-in (no known registration) logs the call's regId, `script: null`, `thirdParty: true`.
   */
  | { type: 'call'; callId: string; tool: string; args: unknown; caller: CallerKind; definition: LoggedTool | null; regId?: string; script?: string | null; thirdParty?: boolean }
  | { type: 'result'; callId: string; ok: boolean; output: string | TruncatedField }
  /**
   * tool: the cleaned tool name; pinned: the pinned definition, only when a `pin-changed-*` finding
   * is present (schema v3; older verdicts lack both).
   */
  | { type: 'verdict'; callId: string; outcome: Outcome; findings: Finding[]; decidedBy: DecidedBy; reason?: string; tool?: string; pinned?: LoggedTool }
  /** An approval window was asked for (never throttled). */
  | { type: 'approval-requested'; approvalId: string; callId: string; tool: string }
  /** The person's answer, the timeout, or `cancelled` (the page stopped waiting); never throttled. */
  | {
      type: 'approval';
      approvalId: string;
      callId: string;
      choice: 'deny' | 'allow-once' | 'allow-site' | 'timeout' | 'cancelled';
      /** The person chose "Allow on this site" but it was applied once: the organization's policy lets no choice be remembered (milestone 3). */
      notRemembered?: 'policy';
    }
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
  /**
   * A decoy tool was called, or its canary came back in a call's arguments (Task 15): the first
   * hit of a top document. `caller` and `callerScript` (cleaned and cut; page-provided) say who
   * called, so the person can see why the tab's tools were blocked.
   */
  | { type: 'decoy-hit'; callId: string; tool: string; via: 'call' | 'canary'; caller?: CallerKind; callerScript?: string | null }
  /**
   * A person reset pins (Task 8): one tool, every pin of the site (`tool: null`), or every pin of
   * every site (`site: null`, M3); `removed`: how many.
   */
  | { type: 'pins-reset'; site: string | null; tool: string | null; removed: number }
  /** A person revoked a session grant (`${site}|${tool}`). */
  | { type: 'grants-revoke'; key: string }
  /** A person saved or reset the settings: the names of the fields that changed, never their values (rules can hold private data). */
  | { type: 'settings-write'; fields: string[] }
  | { type: 'settings-reset'; fields: string[] }
  /**
   * The firewall moved the remembered tool versions of an earlier version to one entry per site
   * (logged at start, only when some were not kept or the old store was unreadable). `dropped`:
   * versions not kept (past a cap, or malformed); a dropped tool is remembered again on its next
   * registration, so a change made before then is trusted as new. Not page-caused: stored in the
   * person class, which pages cannot push out.
   */
  | { type: 'pins-migrated'; migrated: number; dropped: number; discarded: boolean }
  /**
   * The organization's effective policy changed (or is in force at the first worker of a browser
   * session): whether one is in force, the fields it sets and its issues (`${field}: ${error}`, at
   * most 20, each at most 300 characters), never its values or rules. Written once per change
   * (engine/policy-sync.ts), never for a browser that has never had a policy. Not page-caused:
   * stored in the person class, which pages cannot push out.
   */
  | { type: 'policy'; managed: boolean; fields: string[]; issues: string[] }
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
 * Never throttled (final review 2): approval events (`approval-requested`, `approval`), verdicts
 * decided by a person or a timeout, kill-switch changes, the first `firewall_inactive` of each
 * reason per tab and top navigation, and the `log-throttled` markers (one per category). Of these,
 * a person's own actions are marked `person` and the rest (page-caused: a page can open approval
 * windows nobody answers) `keep` (Task 6; see LogEvent). Approval events are bounded per tab: at most
 * MAX_PENDING_PER_TAB windows waiting at once, MAX_APPROVAL_WINDOWS_PER_TAB per top navigation, of which at most
 * MAX_CANCELLED_APPROVALS_PER_TAB cancelled, and APPROVAL_WINDOWS_PER_TAB_PER_MINUTE windows in any
 * minute across navigations; past any of these, asks become blocks with no window (logged as
 * decisions, in their caller's budget).
 *
 * What a page can still make the log lose (residual, owner's list): past its budgets, its own
 * events (registrations, first-party calls and results, repeated inactive details) and the full
 * form (arguments, findings, outputs) of external and third-party calls; after 2,000 full plus
 * 5,000 compact forged external or third-party ask/block decisions on one tab, later non-person
 * decisions (an agent's included) are only counted (`StatusView.logDropped`, the compact marker),
 * as are allowed external calls past the budget. A person's approvals and decisions are always
 * logged; a full store drops them last, only past LOG_MAX_EVENTS with nothing else left, past
 * LOG_MAX_PERSON_EVENTS of them, or after the retention period (LOG_RETENTION_DAYS_DEFAULT days
 * by default). Page-caused kept events (unanswered approvals among them) keep at most
 * LOG_MAX_PAGE_WARNINGS, the oldest going first. The engine marks a page-caused event `keep` only
 * within its bounds (one `firewall_inactive` per reason and one `log-throttled` per category per
 * site and hour, KEPT_ROWS_PER_TAB_PER_HOUR per tab); past them it is logged unmarked in its own
 * per-tab, per-navigation budget (LOG_DEMOTED_PER_TAB, charging no other budget), and only past
 * that is it counted as dropped (`StatusView.logDropped`).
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

/**
 * What `page()` filters on; every field is matched exactly. `outcome` matches events that have one.
 * `site`: a site key (`siteKey`), matched against the site key of an http(s) `origin`, so one site
 * covers both schemes. It reads no index of its own.
 */
export interface LogFilter {
  tabId?: number;
  origin?: string;
  site?: string;
  types?: LogEvent['type'][];
  outcome?: Outcome;
  /** Only events with `t >= since`. */
  since?: number;
  /** Only events with `t <= until`. */
  until?: number;
}

/** Where a page ended: the next page starts strictly before (t, seq), newest first. */
export interface LogCursor {
  t: number;
  seq: number;
}

export interface LogPageQuery extends LogFilter {
  before?: LogCursor;
  pageSize: number;
}

export interface LogPage {
  /** Newest first. */
  events: (LogEvent & { seq: number })[];
  /** Pass as `before` for the next page; null when the range is exhausted. */
  next: LogCursor | null;
  /** Records read for this page. */
  scanned: number;
  /** The walk stopped at LOG_SCAN_MAX records before filling the page (`next` continues it). */
  scanCapped: boolean;
}

/** `pageSize` is clamped to 1..LOG_PAGE_MAX (a non-finite one is LOG_PAGE_MAX). */
export const LOG_PAGE_MAX = 200;
/** Records read per `page()` or `trace()` call at most. */
export const LOG_SCAN_MAX = 5000;
/** Events a trace returns at most (the oldest). */
export const TRACE_MAX = 50;
/** A `types` filter longer than this matches nothing (there are fewer event types). */
const MAX_FILTER_TYPES = 32;

export type IndexPlan = { index: 'tab_t' | 'origin_t' | 'type_t' | 't'; prefix: [number] | [string] | null };

const isTabId = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x);
const OUTCOMES: readonly unknown[] = ['allow', 'ask', 'block'] satisfies Outcome[];

/**
 * The index a filter reads: tabId → tab_t; else origin → origin_t; else exactly one type → type_t
 * [type]; else an outcome with no types → type_t ['verdict'] (compact verdicts only when the caller
 * lists ['verdict', 'verdict-compact'], which walks t); else t. A value of the wrong type is no prefix.
 */
export function planQuery(f: LogFilter): IndexPlan {
  if (isTabId(f.tabId)) return { index: 'tab_t', prefix: [f.tabId] };
  if (typeof f.origin === 'string') return { index: 'origin_t', prefix: [f.origin] };
  if (Array.isArray(f.types) && f.types.length === 1 && typeof f.types[0] === 'string') return { index: 'type_t', prefix: [f.types[0]] };
  if (f.outcome !== undefined && f.types === undefined) return { index: 'type_t', prefix: ['verdict'] };
  return { index: 't', prefix: null };
}

/** A page query checked field by field; `lower`/`upper` bound `t` (inclusive). */
interface CleanPageQuery {
  filter: LogFilter;
  types: Set<string> | null;
  lower: number;
  upper: number;
  before: LogCursor | null;
  pageSize: number;
}

const EMPTY_PAGE = (): LogPage => ({ events: [], next: null, scanned: 0, scanCapped: false });

/**
 * The query as plain values of the expected types, or null when it can match nothing (a filter
 * value of the wrong type, an empty or over-long `types`, an empty time range). A non-finite
 * cursor is ignored (the walk starts at the newest); a NaN time bound is no bound. Never throws.
 */
function cleanPageQuery(q: unknown): CleanPageQuery | null {
  try {
    if (q === null || typeof q !== 'object') return null;
    const r = q as Record<string, unknown>;
    const filter: LogFilter = {};
    const { tabId, origin, site, types, outcome, since, until, before, pageSize } = r;
    if (tabId !== undefined) {
      if (!isTabId(tabId)) return null;
      filter.tabId = tabId;
    }
    if (origin !== undefined) {
      if (typeof origin !== 'string') return null;
      filter.origin = origin;
    }
    if (site !== undefined) {
      if (typeof site !== 'string') return null;
      filter.site = site;
    }
    let typeSet: Set<string> | null = null;
    if (types !== undefined) {
      if (!Array.isArray(types) || types.length === 0 || types.length > MAX_FILTER_TYPES) return null;
      const list: string[] = [];
      for (const x of types as unknown[]) {
        if (typeof x !== 'string') return null;
        list.push(x);
      }
      typeSet = new Set(list);
      filter.types = [...typeSet] as LogEvent['type'][];
    }
    if (outcome !== undefined) {
      if (!OUTCOMES.includes(outcome)) return null;
      filter.outcome = outcome as Outcome;
    }
    const bound = (x: unknown, absent: number): number | null => (x === undefined ? absent : typeof x !== 'number' ? null : Number.isNaN(x) ? absent : x);
    const lower = bound(since, -Infinity);
    let upper = bound(until, Infinity);
    if (lower === null || upper === null) return null;
    if (lower !== -Infinity) filter.since = lower;
    if (upper !== Infinity) filter.until = upper;
    let cursor: LogCursor | null = null;
    if (before !== null && typeof before === 'object' && !Array.isArray(before)) {
      const { t, seq } = before as Record<string, unknown>;
      if (typeof t === 'number' && Number.isFinite(t) && typeof seq === 'number' && Number.isFinite(seq)) cursor = { t, seq };
    }
    if (cursor !== null) upper = Math.min(upper, cursor.t);
    if (lower > upper) return null;
    if (typeof pageSize !== 'number') return null;
    const size = Number.isNaN(pageSize) ? LOG_PAGE_MAX : Math.min(LOG_PAGE_MAX, Math.max(1, Math.floor(pageSize)));
    return { filter, types: typeSet, lower, upper, before: cursor, pageSize: size };
  } catch {
    return null;
  }
}

/** The site key of an http(s) origin, or null for any other value. Never throws. */
export function siteOfOrigin(origin: unknown): string | null {
  if (typeof origin !== 'string' || !(origin.startsWith('http://') || origin.startsWith('https://'))) return null;
  try {
    return siteKey(new URL(origin).origin);
  } catch {
    return null;
  }
}

function matchesPage(e: LogEvent, q: CleanPageQuery): boolean {
  const f = q.filter;
  if (e.t < q.lower || e.t > q.upper) return false;
  if (f.tabId !== undefined && e.tabId !== f.tabId) return false;
  if (f.origin !== undefined && e.origin !== f.origin) return false;
  if (f.site !== undefined && siteOfOrigin(e.origin) !== f.site) return false;
  if (q.types !== null && !q.types.has(e.type)) return false;
  if (f.outcome !== undefined && !('outcome' in e && e.outcome === f.outcome)) return false;
  return true;
}

/** Whether `e` is in the index range `plan` and `q` describe (what the IndexedDB range selects). */
function inPlanRange(e: LogEvent, plan: IndexPlan, q: CleanPageQuery): boolean {
  if (typeof e.t !== 'number' || e.t < q.lower || e.t > q.upper) return false;
  if (plan.prefix === null) return true;
  const key = plan.index === 'tab_t' ? e.tabId : plan.index === 'origin_t' ? e.origin : e.type;
  return key === plan.prefix[0];
}

type Step = 'next' | 'jump' | 'stop';

/**
 * One page's walk, newest first, shared by both stores. Records at the cursor's time with
 * `seq >= before.seq` were on an earlier page: the first such record asks for a `jump` (IndexedDB:
 * `continuePrimaryKey` to `before.seq`), so at most two of them are read. Past `pageSize` matches
 * one more record is read only to learn whether more exist.
 */
class PageWalk {
  readonly events: (LogEvent & { seq: number })[] = [];
  scanned = 0;
  next: LogCursor | null = null;
  capped = false;
  private jumped = false;
  constructor(private readonly q: CleanPageQuery) {}

  visit(record: unknown, seq: number): Step {
    this.scanned++;
    const e = record as Stored;
    const b = this.q.before;
    if (b !== null && e.t === b.t && seq >= b.seq) {
      if (this.scanned >= LOG_SCAN_MAX) return this.stop(b, true);
      if (seq > b.seq && !this.jumped) {
        this.jumped = true;
        return 'jump';
      }
      return 'next';
    }
    if (this.events.length >= this.q.pageSize) {
      const last = this.events.at(-1)!;
      return this.stop({ t: last.t, seq: last.seq }, false);
    }
    if (matchesPage(e, this.q)) this.events.push(fromStored(e) as LogEvent & { seq: number });
    if (this.scanned >= LOG_SCAN_MAX) return this.stop({ t: e.t, seq }, this.events.length < this.q.pageSize);
    return 'next';
  }

  result(): LogPage {
    return { events: this.events, next: this.next, scanned: this.scanned, scanCapped: this.capped };
  }

  private stop(next: LogCursor, capped: boolean): Step {
    this.next = next;
    this.capped = capped;
    return 'stop';
  }
}

/** A trace's arguments checked, or null when they can match nothing. */
function cleanTraceArgs(tid: unknown, tabId: unknown): { tid: string; tabId: number | null } | null {
  if (typeof tid !== 'string') return null;
  if (tabId !== null && !isTabId(tabId)) return null;
  return { tid, tabId };
}

/**
 * `append` stored the event (its `seq` is given) but the trim after it failed. Distinct from a
 * failed write, so a caller that retries a refused row (the policy sync) does not write it twice.
 */
export class LogTrimError extends Error {
  constructor(
    readonly seq: number,
    cause: unknown,
  ) {
    super('the log could not be trimmed', { cause });
    this.name = 'LogTrimError';
  }
}

/** Oldest first: by time, then by seq. */
const oldestFirst = (a: LogEvent, b: LogEvent): number => a.t - b.t || (a.seq ?? 0) - (b.seq ?? 0);

export interface LogStore {
  /**
   * Stores a copy of the event (any `seq` it carries is ignored) and returns its new `seq`. Rejects
   * with `LogTrimError` when the event was stored but the trim that followed failed.
   */
  append(e: LogEvent): Promise<number>;
  query(q: LogQuery): Promise<LogEvent[]>;
  /** Deletes events older than `retentionDays` before `now`; returns how many. */
  prune(now: number, retentionDays: number): Promise<number>;
  /**
   * One page, newest first, read from one index range (`planQuery`), at most LOG_SCAN_MAX records.
   * A query that can match nothing answers an empty page; only a storage failure rejects.
   */
  page(q: LogPageQuery): Promise<LogPage>;
  /**
   * The events stamped with trace id `tid` (see `LogEvent.tid`) on tab `tabId` (exactly; null
   * matches null), oldest first, at most TRACE_MAX (the oldest), from at most LOG_SCAN_MAX records
   * of the `tid` index.
   */
  trace(tid: string, tabId: number | null): Promise<LogEvent[]>;
}

const DAY_MS = 86_400_000;
const STORE = 'events';
const T_INDEX = 't';
/**
 * Kept events only, by time: an IndexedDB record of a `keep` event carries `kt` (its `t`; a boolean
 * is no valid index key). Records without it are not in this index. Stripped from query results.
 */
const KEPT_INDEX = 'kt';
const TAB_INDEX = 'tab_t';
const ORIGIN_INDEX = 'origin_t';
const TYPE_INDEX = 'type_t';
const TRACE_INDEX = 'tid';
/** The person class by time: a record of a `person` event carries `pt` (its `t`), like `kt`. Stripped from query results. */
const PERSON_INDEX = 'pt';
const SCANS = 'scans';
const SITE_INDEX = 'site_t';
const DB_VERSION = 3;
/** After a failed or blocked open, calls reject without a new open for this long. */
export const OPEN_RETRY_MS = 30_000;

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

/** Whether a record a v2 store kept (`keep`) is a person's own action (see `LogEvent.person`). */
function isPersonAction(v: unknown): boolean {
  if (v === null || typeof v !== 'object') return false;
  const r = v as Record<string, unknown>;
  if (r.type === 'approval') return r.choice === 'deny' || r.choice === 'allow-once' || r.choice === 'allow-site';
  if (r.type === 'verdict') return r.decidedBy === 'person';
  return r.type === 'kill-switch';
}

/**
 * Inside the v3 upgrade (Task 6): one cursor pass over the `kt` index (at most the v2 kept cap,
 * 10,000 records) moves each kept record of a person's action to the person class (`person`,
 * `pt` = its `kt`; `keep` and `kt` dropped). Never throws and never aborts the upgrade: a record of
 * an unexpected shape is skipped, and a failed read or write only ends the pass or leaves that
 * record kept (its error is not let through to the transaction).
 */
function movePersonRecords(store: IDBObjectStore): void {
  let req: IDBRequest<IDBCursorWithValue | null>;
  try {
    req = store.index(KEPT_INDEX).openCursor();
  } catch {
    return;
  }
  req.onerror = (ev) => ev.preventDefault();
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    try {
      const v: unknown = cursor.value;
      const kt = (v as { kt?: unknown } | null)?.kt;
      if (isPersonAction(v) && typeof kt === 'number') {
        const moved: Record<string, unknown> = { ...(v as object), person: true, pt: kt };
        delete moved.kt;
        delete moved.keep;
        cursor.update(moved).onerror = (ev) => ev.preventDefault();
      }
    } catch {
      // an unexpected shape: left as it is
    }
    // A record left behind (a failed update, an odd shape) simply stays in the kept class.
    try {
      cursor.continue();
    } catch {
      // the pass ends here; the rest stays kept
    }
  };
}

/**
 * `late`: called with a connection that opened after the open had already rejected as blocked; it
 * returns whether it adopted the connection (else it is closed).
 */
function open(dbName: string, late: (db: IDBDatabase) => boolean = () => false): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, DB_VERSION);
    req.onupgradeneeded = (ev) => {
      const d = req.result;
      const store = ev.oldVersion < 1 ? d.createObjectStore(STORE, { keyPath: 'seq', autoIncrement: true }) : req.transaction!.objectStore(STORE);
      if (ev.oldVersion < 1) store.createIndex(T_INDEX, 't');
      // Version 1 records have no `kt`: they count as unmarked.
      if (ev.oldVersion < 2) store.createIndex(KEPT_INDEX, 'kt');
      if (ev.oldVersion < 3) {
        // Built by IndexedDB over the existing records; a throw here aborts the upgrade (the old version stays).
        store.createIndex(TAB_INDEX, ['tabId', 't']);
        store.createIndex(ORIGIN_INDEX, ['origin', 't']);
        store.createIndex(TYPE_INDEX, ['type', 't']);
        store.createIndex(TRACE_INDEX, 'tid');
        store.createIndex(PERSON_INDEX, 'pt');
        d.createObjectStore(SCANS, { keyPath: 'id', autoIncrement: true }).createIndex(SITE_INDEX, ['site', 't']);
        // Version 1 had no `keep`: nothing to move.
        if (ev.oldVersion >= 2) movePersonRecords(store);
      }
    };
    let gaveUp = false;
    req.onsuccess = () => {
      const db = req.result;
      // Let a newer version (or a delete) proceed; the next call reopens.
      db.onversionchange = () => db.close();
      // Opened after we already rejected as blocked: adopted by the connection, or closed.
      if (gaveUp) {
        if (!late(db)) db.close();
        return;
      }
      resolve(db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => {
      gaveUp = true;
      reject(new Error('log database blocked'));
    };
  });
}

/**
 * One connection to the log database, opened on first use. A failed open is retried, no sooner
 * than OPEN_RETRY_MS later (until then every call rejects with its error); a connection closed by a
 * version change is reopened once.
 */
function connection(dbName: string): (store: string, mode: IDBTransactionMode) => Promise<IDBTransaction> {
  let dbPromise: Promise<IDBDatabase> | null = null;
  let failedAt = -Infinity;
  let lastError: unknown = null;
  const db = (): Promise<IDBDatabase> => {
    if (!dbPromise) {
      if (Date.now() - failedAt < OPEN_RETRY_MS) return Promise.reject(lastError);
      const opening = open(dbName, (d) => {
        // A blocked open completed: use it now (and forget the failure) unless a newer open is under way.
        if (dbPromise !== null) return false;
        dbPromise = Promise.resolve(d);
        failedAt = -Infinity;
        lastError = null;
        return true;
      });
      dbPromise = opening;
      // A failed open is retried later (unless a newer open already replaced it).
      opening.catch((e: unknown) => {
        if (dbPromise !== opening) return;
        dbPromise = null;
        failedAt = Date.now();
        lastError = e;
      });
    }
    return dbPromise;
  };
  return async (store, mode) => {
    const current = db();
    const d = await current;
    try {
      return d.transaction(store, mode);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'InvalidStateError')) throw err;
      // The connection was closed (e.g. on a version change): reopen once. Only drop the cached
      // promise if no concurrent call has already replaced it, so no second connection is opened.
      if (dbPromise === current) dbPromise = null;
      return (await db()).transaction(store, mode);
    }
  };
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

/** Events an IndexedDB log may hold past its cap before one trim brings it back to the cap (M4). */
export const LOG_TRIM_SLACK = 1000;

type Stored = LogEvent & { kt?: number; pt?: number };

/** The event as the caller appended it: no internal index field. */
function fromStored(v: unknown): LogEvent {
  const e = v as Stored;
  delete e.kt;
  delete e.pt;
  return e;
}

/** A copy of `e` for storing: no `seq`, and in one class only (`person` drops `keep`). */
function toRecord(e: LogEvent): LogEvent {
  const record = withoutSeq(e);
  if (record.person === true) delete record.keep;
  return record;
}

/**
 * Trims with slack: the store is counted once, then the counts (all, kept and person events) are
 * kept by hand; only past `maxEvents + slack` events, `maxKept + slack` kept or `maxPerson + slack`
 * person events is it trimmed back to the caps in one pass (see the file header), so appends at
 * the cap do not each cost a count and a delete. One trim runs at a time: appends that finish
 * while it runs join it, and at most one more follows if the counts are still over. A trim's walk
 * for unmarked events steps over the kept and person events (each at most its cap + slack) older
 * than the unmarked events it deletes. (Fix round 1 measured the alternative, an index over
 * unmarked events only: filling it for up to 50,000 existing records would rewrite them all inside
 * the v3 upgrade, so the walk stays on `t`.)
 */
export function idbLogStore(
  dbName = 'webmcp-firewall-log',
  maxEvents = LOG_MAX_EVENTS,
  slack = LOG_TRIM_SLACK,
  maxKept = LOG_MAX_PAGE_WARNINGS,
  maxPerson = LOG_MAX_PERSON_EVENTS,
): LogStore {
  /** Events in the store as last counted plus appends since; null until the first count. */
  let known: number | null = null;
  /** Kept events, likewise. */
  let knownKept = 0;
  /** Person events, likewise. */
  let knownPerson = 0;
  /** The trim under way, if any; `again`: an append finished over the caps while it ran. */
  let trimming: Promise<void> | null = null;
  let again = false;
  /** Appends counted by hand since the running trim was started (added to its counts). */
  let appendedSince = { all: 0, kept: 0, person: 0 };
  const over = (): boolean => known === null || known > maxEvents + slack || knownKept > maxKept + slack || knownPerson > maxPerson + slack;
  /** Starts a trim, or joins the one under way (asking for one follow-up). */
  const trimOnce = (): Promise<void> => {
    if (trimming !== null) {
      again = true;
      return trimming;
    }
    appendedSince = { all: 0, kept: 0, person: 0 };
    const run = trim().finally(() => {
      trimming = null;
      if (again) {
        again = false;
        if (over()) trimOnce().catch(() => undefined);
      }
    });
    trimming = run;
    return run;
  };
  const connect = connection(dbName);
  const tx = (mode: IDBTransactionMode): Promise<IDBTransaction> => connect(STORE, mode);

  return {
    async append(e) {
      const record: Stored = toRecord(e);
      const keep = record.keep === true;
      const person = record.person === true;
      if (person) record.pt = record.t;
      else if (keep) record.kt = record.t;
      const t = await tx('readwrite');
      // Await both together so neither rejection is left unhandled.
      const [seq] = await Promise.all([request(t.objectStore(STORE).add(record)), done(t)]);
      if (known !== null) known++;
      if (keep) knownKept++;
      if (person) knownPerson++;
      if (trimming !== null) {
        appendedSince.all++;
        if (keep) appendedSince.kept++;
        if (person) appendedSince.person++;
      }
      if (over()) {
        // An append that joined a trim already under way does not report its failure: the append
        // that started it does (each failed trim is reported once, not by every row it covered).
        const joined = trimming !== null;
        try {
          await trimOnce();
        } catch (err) {
          if (!joined) throw new LogTrimError(seq as number, err);
        }
      }
      return seq as number;
    },
    async query(q) {
      const limit = limitOf(q);
      const out: LogEvent[] = [];
      if (limit === 0) return out;
      if (q.since !== undefined && q.until !== undefined && q.since > q.until) return out;
      const t = await tx('readonly');
      const walked = walkNewestFirst(t.objectStore(STORE).index(T_INDEX), timeRange(q.since, q.until), (cursor) => {
        const e = fromStored(cursor.value);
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
      await trimOnce();
      return deleted;
    },
    async page(q) {
      const clean = cleanPageQuery(q);
      if (clean === null) return EMPTY_PAGE();
      const plan = planQuery(clean.filter);
      const p = plan.prefix;
      const range = p === null ? IDBKeyRange.bound(clean.lower, clean.upper) : IDBKeyRange.bound([p[0], clean.lower], [p[0], clean.upper]);
      const walk = new PageWalk(clean);
      const t = await tx('readonly');
      const walked = new Promise<void>((resolve, reject) => {
        const req = t.objectStore(STORE).index(plan.index).openCursor(range, 'prev');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return resolve();
          try {
            const step = walk.visit(cursor.value, cursor.primaryKey as number);
            if (step === 'stop') resolve();
            // Valid by construction: same key, a primary key below the cursor's (direction prev).
            else if (step === 'jump') cursor.continuePrimaryKey(cursor.key, clean.before!.seq);
            else cursor.continue();
          } catch (e) {
            reject(e);
          }
        };
      });
      await Promise.all([walked, done(t)]);
      return walk.result();
    },
    async trace(tid, tabId) {
      const args = cleanTraceArgs(tid, tabId);
      if (args === null) return [];
      const out: LogEvent[] = [];
      let read = 0;
      const t = await tx('readonly');
      const walked = walkNewestFirst(
        t.objectStore(STORE).index(TRACE_INDEX),
        IDBKeyRange.only(args.tid),
        (cursor) => {
          read++;
          const e = cursor.value as Stored;
          if (e.tabId === args.tabId) out.push(fromStored(e));
          return out.length < TRACE_MAX && read < LOG_SCAN_MAX;
        },
        'next',
      );
      await Promise.all([walked, done(t)]);
      return out.sort(oldestFirst);
    },
  };

  /**
   * Counts the store, then drops the oldest kept events beyond `maxKept`, the oldest person events
   * beyond `maxPerson`, and the oldest events beyond `maxEvents`: unmarked first, then kept, then
   * person events. Afterwards the counts are the store's plus the appends that finished meanwhile.
   */
  async function trim(): Promise<void> {
    const t = await tx('readwrite');
    const store = t.objectStore(STORE);
    const byTime = store.index(T_INDEX);
    const kept = store.index(KEPT_INDEX);
    const person = store.index(PERSON_INDEX);
    let total = 0;
    let keptCount = 0;
    let personCount = 0;
    /** Deletes up to `n` events from the oldest in `index`, those `pick` accepts; returns how many. */
    const dropOldest = (index: IDBIndex, n: number, pick: (v: Stored) => boolean): Promise<number> => {
      let left = n;
      if (left <= 0) return Promise.resolve(0);
      return walkNewestFirst(
        index,
        null,
        (cursor) => {
          if (!pick(cursor.value as Stored)) return true;
          cursor.delete();
          return --left > 0;
        },
        'next',
      ).then(() => n - left);
    };
    const trimmed = Promise.all([request(store.count()), request(kept.count()), request(person.count())])
      .then(async ([n, k, p]) => {
        total = n;
        keptCount = k;
        personCount = p;
        const keptOver = await dropOldest(kept, keptCount - maxKept, () => true);
        total -= keptOver;
        keptCount -= keptOver;
        const personOver = await dropOldest(person, personCount - maxPerson, () => true);
        total -= personOver;
        personCount -= personOver;
        const unmarked = await dropOldest(byTime, total - maxEvents, (v) => v.kt === undefined && v.pt === undefined);
        total -= unmarked;
        const keptLast = await dropOldest(kept, total - maxEvents, () => true);
        total -= keptLast;
        keptCount -= keptLast;
        const personLast = await dropOldest(person, total - maxEvents, () => true);
        total -= personLast;
        personCount -= personLast;
      })
      .finally(() => {
        known = total + appendedSince.all;
        knownKept = keptCount + appendedSince.kept;
        knownPerson = personCount + appendedSince.person;
      });
    await Promise.all([trimmed, done(t)]);
  }
}

/** The same trimming as idbLogStore, without slack: three lists (unmarked, kept, person), each oldest first. */
export function memoryLogStore(maxEvents = LOG_MAX_EVENTS, maxKept = LOG_MAX_PAGE_WARNINGS, maxPerson = LOG_MAX_PERSON_EVENTS): LogStore {
  const unmarked: LogEvent[] = [];
  const kept: LogEvent[] = [];
  const person: LogEvent[] = [];
  const all = (): LogEvent[] => [...unmarked, ...kept, ...person];
  let nextSeq = 1;
  const newestFirst = (a: LogEvent, b: LogEvent) => b.t - a.t || (b.seq ?? 0) - (a.seq ?? 0);
  /** Inserts keeping the list oldest first (appends are usually the newest: a push). */
  const insert = (list: LogEvent[], e: LogEvent): void => {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (newestFirst(list[mid]!, e) >= 0) lo = mid + 1;
      else hi = mid;
    }
    if (lo === list.length) list.push(e);
    else list.splice(lo, 0, e);
  };
  const trim = (): void => {
    if (kept.length > maxKept) kept.splice(0, kept.length - maxKept);
    if (person.length > maxPerson) person.splice(0, person.length - maxPerson);
    let over = unmarked.length + kept.length + person.length - maxEvents;
    for (const list of [unmarked, kept, person]) {
      if (over <= 0) return;
      const n = Math.min(over, list.length);
      list.splice(0, n);
      over -= n;
    }
  };
  return {
    async append(e) {
      const record = toRecord(e);
      record.seq = nextSeq++;
      insert(record.person === true ? person : record.keep === true ? kept : unmarked, record);
      trim();
      return record.seq;
    },
    async query(q) {
      const found = all().filter((e) => matches(e, q)).sort(newestFirst);
      return structuredClone(found.slice(0, limitOf(q)));
    },
    async prune(now, retentionDays) {
      const cutoff = cutoffOf(now, retentionDays);
      let deleted = 0;
      for (const list of [unmarked, kept, person]) {
        const recent = list.filter((e) => e.t >= cutoff);
        deleted += list.length - recent.length;
        list.splice(0, list.length, ...recent);
      }
      trim();
      return deleted;
    },
    /** The same walk as idbLogStore over the same range, sorted as the index orders it. */
    async page(q) {
      const clean = cleanPageQuery(q);
      if (clean === null) return EMPTY_PAGE();
      const plan = planQuery(clean.filter);
      const range = all().filter((e) => inPlanRange(e, plan, clean)).sort(newestFirst);
      const walk = new PageWalk(clean);
      const b = clean.before;
      for (let i = 0; i < range.length; i++) {
        const step = walk.visit(range[i], range[i]!.seq!);
        if (step === 'stop') break;
        // Like continuePrimaryKey: on to the first record at or below the cursor.
        if (step === 'jump') while (i + 1 < range.length && range[i + 1]!.t === b!.t && range[i + 1]!.seq! > b!.seq) i++;
      }
      const page = walk.result();
      return { ...page, events: structuredClone(page.events) };
    },
    async trace(tid, tabId) {
      const args = cleanTraceArgs(tid, tabId);
      if (args === null) return [];
      // The tid index's order: by seq.
      const indexed = all().filter((e) => e.tid === args.tid).sort((a, b) => a.seq! - b.seq!);
      const out = indexed.slice(0, LOG_SCAN_MAX).filter((e) => e.tabId === args.tabId).slice(0, TRACE_MAX);
      return structuredClone(out).sort(oldestFirst);
    },
  };
}

/**
 * Scan reports (milestone 2), kept in the log database's `scans` store. A report holds a site and
 * origins only, never a page path or query (the producer's rule, Task 8); `put` stores it under a
 * plain site key (`siteKey` of an http(s) origin: host and non-default port, nothing else) and
 * refuses a report whose JSON is over SCAN_REPORT_MAX_BYTES. Stored values are copies. A refused
 * report or a storage failure rejects; `list` of anything but a plain site key answers [].
 */
export interface ScanStore<T> {
  put(site: string, t: number, report: T): Promise<void>;
  /** Newest first, at most MAX_SCANS_PER_SITE. */
  list(site: string): Promise<{ t: number; report: T }[]>;
  /** Each site key that has a stored report, once, sorted (at most MAX_SCAN_SITES are kept). */
  sites(): Promise<string[]>;
}

export const MAX_SCANS_PER_SITE = 10;
/** Past this many sites, the reports of the site scanned least recently are deleted. */
export const MAX_SCAN_SITES = 100;
/** A report's JSON is at most this many UTF-8 bytes (1 MiB). */
export const SCAN_REPORT_MAX_BYTES = 1_048_576;
const MAX_SITE_KEY_CHARS = 300;

/** A site key as `siteKey` makes it from an http(s) origin: lower-case host, optional port, no scheme, credentials, path, query or fragment. */
export function isPlainSiteKey(site: unknown): site is string {
  if (typeof site !== 'string' || site.length === 0 || site.length > MAX_SITE_KEY_CHARS) return false;
  return siteKey(`http://${site}`) === site && siteKey(`http://${site}/`) === site;
}

/** Rejects (with the reason) a put that must not be stored; else resolves to the report's copy. */
function checkScan<T>(site: unknown, t: unknown, report: T): T {
  if (!isPlainSiteKey(site)) throw new Error('scan store: not a plain site key');
  if (typeof t !== 'number' || !Number.isFinite(t)) throw new Error('scan store: time must be a finite number');
  const json = JSON.stringify(report);
  if (typeof json !== 'string') throw new Error('scan store: report is not JSON');
  if (json.length * 3 > SCAN_REPORT_MAX_BYTES && new TextEncoder().encode(json).length > SCAN_REPORT_MAX_BYTES) throw new Error('scan store: report too large');
  return structuredClone(report);
}

interface ScanRecord<T> {
  id?: number;
  site: string;
  t: number;
  report: T;
}

/** Same database as idbLogStore (`dbName`), its own connection. */
export function idbScanStore<T>(dbName = 'webmcp-firewall-log'): ScanStore<T> {
  const connect = connection(dbName);
  const siteRange = (site: string): IDBKeyRange => IDBKeyRange.bound([site, -Infinity], [site, Infinity]);
  return {
    async put(site, t, report) {
      const record: ScanRecord<T> = { site, t, report: checkScan(site, t, report) };
      const tr = await connect(SCANS, 'readwrite');
      const store = tr.objectStore(SCANS);
      const bySite = store.index(SITE_INDEX);
      const deleteOldest = (range: IDBKeyRange, n: number): Promise<void> => {
        let left = n;
        if (left <= 0) return Promise.resolve();
        return walkNewestFirst(bySite, range, (c) => (c.delete(), --left > 0), 'next');
      };
      const work = request(store.add(record))
        .then(() => request(bySite.count(siteRange(site))))
        .then((n) => deleteOldest(siteRange(site), n - MAX_SCANS_PER_SITE))
        .then(async () => {
          // Each site's newest scan, one read per site: from a site's newest key, jump below the site.
          const newest: { site: string; t: number }[] = [];
          await new Promise<void>((resolve, reject) => {
            const req = bySite.openKeyCursor(null, 'prev');
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
              const c = req.result;
              if (!c) return resolve();
              const [s, at] = c.key as [string, number];
              newest.push({ site: s, t: at });
              c.continue([s, -Infinity]);
            };
          });
          const stalest = newest.filter((x) => x.site !== site).sort((a, b) => a.t - b.t);
          for (const x of stalest.slice(0, Math.max(0, newest.length - MAX_SCAN_SITES))) await deleteOldest(siteRange(x.site), Infinity);
        });
      await Promise.all([work, done(tr)]);
    },
    async list(site) {
      if (!isPlainSiteKey(site)) return [];
      const out: { t: number; report: T }[] = [];
      const tr = await connect(SCANS, 'readonly');
      const walked = walkNewestFirst(tr.objectStore(SCANS).index(SITE_INDEX), siteRange(site), (c) => {
        const r = c.value as ScanRecord<T>;
        out.push({ t: r.t, report: r.report });
        return out.length < MAX_SCANS_PER_SITE;
      });
      await Promise.all([walked, done(tr)]);
      return out;
    },
    async sites() {
      const out: string[] = [];
      const tr = await connect(SCANS, 'readonly');
      // One key read per site: from a site's first key, jump past the site.
      const walked = new Promise<void>((resolve, reject) => {
        const req = tr.objectStore(SCANS).index(SITE_INDEX).openKeyCursor(null, 'next');
        req.onerror = () => reject(req.error);
        req.onsuccess = () => {
          const c = req.result;
          if (!c || out.length > MAX_SCAN_SITES) return resolve();
          const [s] = c.key as [string, number];
          out.push(s);
          c.continue([s, Infinity]);
        };
      });
      await Promise.all([walked, done(tr)]);
      return out.sort();
    },
  };
}

/** The same caps as idbScanStore, in memory. */
export function memoryScanStore<T>(): ScanStore<T> {
  /** Per site, newest first (a later put of the same time first, as the index orders it). */
  const sites = new Map<string, { t: number; report: T }[]>();
  return {
    async put(site, t, report) {
      const copy = checkScan(site, t, report);
      const list = sites.get(site) ?? [];
      const at = list.findIndex((r) => r.t <= t);
      list.splice(at < 0 ? list.length : at, 0, { t, report: copy });
      list.splice(MAX_SCANS_PER_SITE);
      sites.set(site, list);
      if (sites.size <= MAX_SCAN_SITES) return;
      const stalest = [...sites].filter(([s]) => s !== site).sort((a, b) => a[1][0]!.t - b[1][0]!.t);
      for (const [s] of stalest.slice(0, sites.size - MAX_SCAN_SITES)) sites.delete(s);
    },
    async list(site) {
      if (!isPlainSiteKey(site)) return [];
      return structuredClone(sites.get(site) ?? []);
    },
    async sites() {
      return [...sites.keys()].sort();
    },
  };
}
