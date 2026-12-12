/**
 * Log (Advanced): the audit log, one page of LOG_UI_PAGE rows per request, filtered by a typed
 * `LogFilter`; each row opens the call's trace (Trace.tsx); below it, the fail-open history
 * (FailOpen.tsx). Needs no settings: it renders with `view: null` (it reads only the log retention,
 * for the history's range, when they are loaded), so the log stays readable exactly when the
 * settings are not.
 *
 * This section shows the most hostile data in the product. Every string from a row is rendered as
 * a Preact text node through `log-text.ts` (`shownInline` and friends), each cell cut to
 * CELL_CHARS; nothing from a row reaches an attribute (the row button's name is built from the
 * time and the type label only), and script URLs and origins are text, never links.
 *
 * Bounded: "Load older" appends a page, but the table never holds more than LOG_UI_MAX_ROWS rows;
 * past it the newest rows are taken off the top, with a note. Filters are checked here before they
 * are sent: a site must be an http(s) origin or a site key, a tab a non-negative integer, a date one the input
 * can read; a value that is not is left out with a note beside its input, and a combination that
 * cannot match (From after To, an outcome on a type that has none) is not sent at all. The filter
 * shown is reported to the shell (`setLogFilter`), for the log export in Import and export.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import { LOG_SCAN_MAX, type LogCursor, type LogEvent, type LogFilter, type LogPage, type LogPageQuery } from '../../engine/log';
import { siteKey } from '../../engine/rules';
import { LOG_EVENT_TYPES, MAX_REQUEST_STRING } from '../../shared/page-api';
import type { Outcome } from '../../shared/types';
import { AlertText } from '../shared/AlertText';
import { Boundary } from '../shared/Boundary';
import type { SectionProps } from './Dashboard';
import { FailOpen } from './FailOpen';
import { LOG_FAILED, OUTCOME_LABELS, rowSummary, TYPE_LABELS, UNKNOWN_TYPE, UNSHOWN_ROW, type RowSummary } from './log-text';
import { READ_ONLY_NOTE } from './shell-text';
import { policyShown } from '../shared/policy';
import { EntryDetails, isTraced, Trace } from './Trace';
import { StackCell } from '../shared/StackCell';
import { EMPTY_HELP } from '../shared/EmptyState';

export { rowSummary } from './log-text';

/** Rows asked for per request. */
export const LOG_UI_PAGE = 100;
/** Rows the table holds at most; older loads past it drop the newest rows from the top. */
export const LOG_UI_MAX_ROWS = 1000;

export const LOG_TEXT = Object.freeze({
  title: 'Log',
  timeZone: "Times are in your computer's local time.",
  filters: 'Filter the log',
  tab: 'Tab',
  site: 'Site',
  siteHint: 'for example shop.example',
  type: 'Type',
  outcome: 'Outcome',
  since: 'From',
  until: 'To',
  any: 'Any',
  apply: 'Show',
  entries: 'Entries',
  more: 'Load older',
  retry: 'Try again',
  loading: 'Loading…',
  empty: 'No log entries match.',
  noneYet: 'No matching entries in the part of the log searched so far.',
  failed: LOG_FAILED,
  scanCapped: `Searched ${LOG_SCAN_MAX.toLocaleString('en-US')} entries; load older to keep searching.`,
  unknownType: UNKNOWN_TYPE,
  unshown: UNSHOWN_ROW,
  dropped: `Only ${LOG_UI_MAX_ROWS.toLocaleString('en-US')} entries are kept on screen: the newest ones were taken off the top. Press Show to see the newest again.`,
  badSite: 'This is not a valid site (write it like shop.example or localhost:5190), so it was left out.',
  badTab: 'A tab is a whole number of 0 or more, so this was left out.',
  badDate: 'This date could not be read, so it was left out.',
  filterInvalid: 'That filter could not be used.',
  columns: ['Time', 'Site', 'Type', 'Tool', 'Outcome'] as const,
});

export const showing = (n: number): string => `Showing ${n.toLocaleString('en-US')} ${n === 1 ? 'entry' : 'entries'}.`;
/** The row button's accessible name: time and type only (no page string beyond the treated type of an unknown row). */
const openName = (time: string, type: string): string => (time === '' ? `Show the call history of ${type}` : `Show the call history of ${time}, ${type}`);
/** A row that is not part of a call opens the details of that entry. */
const detailsName = (time: string, type: string): string => (time === '' ? `Show details of ${type}` : `Show details of ${type} at ${time}`);

interface Cells {
  key: string | number;
  seq: number | null;
  s: RowSummary;
  name: string;
}

/** One row's cells and button name. Total: a row that cannot be read is replaced by UNSHOWN_ROW. */
function cellsOf(e: Row, i: number): Cells {
  try {
    const s = rowSummary(e);
    const seq = typeof e.seq === 'number' && Number.isFinite(e.seq) ? e.seq : null;
    return { key: seq ?? `i${i}`, seq, s, name: isTraced(e) ? openName(s.time, s.type) : detailsName(s.time, s.type) };
  } catch {
    return { key: `i${i}`, seq: null, s: { time: '', site: '', type: UNSHOWN_ROW, tool: '', outcome: '' }, name: detailsName('', UNSHOWN_ROW) };
  }
}

/** A tab filter: a non-negative safe integer, or null. */
export function parseTab(s: string): number | null {
  const v = s.trim();
  if (!/^\d+$/.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * A site filter, or null: an http(s) URL gives its origin (that scheme only); a site key as the
 * table shows it (`shop.example`, `localhost:5190`, any case) gives that site key, both schemes.
 */
export function parseSite(s: string): { origin: string } | { site: string } | null {
  const v = s.trim();
  if (v === '' || v.length > MAX_REQUEST_STRING) return null;
  try {
    if (/^https?:\/\//i.test(v)) {
      const o = new URL(v).origin;
      return o !== 'null' && o.length <= MAX_REQUEST_STRING ? { origin: o } : null;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return null;
    const u = new URL(`http://${v}`);
    if (u.username !== '' || u.password !== '' || u.pathname !== '/' || u.search !== '' || u.hash !== '' || /[/?#@\s]/.test(v)) return null;
    // An explicit port that is http's default (80) is kept: `host:80` is the key of https on 80
    // (M2 ruling on default ports), read through https, which keeps that port.
    const site = u.port === '' && /:\d+$/.test(v) ? siteKey(new URL(`https://${v}`).origin) : siteKey(u.origin);
    return site !== '' && site.length <= MAX_REQUEST_STRING ? { site } : null;
  } catch {
    return null;
  }
}

/** A `datetime-local` value (`YYYY-MM-DDTHH:MM[:SS[.sss]]`, read as local time) as epoch ms, or null. */
export function parseLocalDate(s: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(s)) return null;
  const t = new Date(s).getTime();
  return Number.isFinite(t) ? t : null;
}

type Row = LogEvent & { seq: number };
type Notes = { site?: string; tab?: string; since?: string; until?: string };
const DECISIONS: readonly LogEvent['type'][] = ['verdict', 'verdict-compact'];
const OUTCOMES: readonly Outcome[] = ['allow', 'ask', 'block'];

interface Form {
  tab: string;
  site: string;
  type: string;
  outcome: string;
  since: string;
  until: string;
}
const EMPTY_FORM: Form = { tab: '', site: '', type: '', outcome: '', since: '', until: '' };

/** The filter the form asks for, notes for the values left out, and whether it can be sent at all. */
function buildFilter(f: Form, badInput: { since: boolean; until: boolean }): { filter: LogFilter; notes: Notes; invalid: boolean } {
  const filter: LogFilter = {};
  const notes: Notes = {};
  if (f.tab.trim() !== '') {
    const n = parseTab(f.tab);
    if (n === null) notes.tab = LOG_TEXT.badTab;
    else filter.tabId = n;
  }
  if (f.site.trim() !== '') {
    const o = parseSite(f.site);
    if (o === null) notes.site = LOG_TEXT.badSite;
    else if ('origin' in o) filter.origin = o.origin;
    else filter.site = o.site;
  }
  const type = (LOG_EVENT_TYPES as readonly string[]).includes(f.type) ? (f.type as LogEvent['type']) : null;
  const outcome = (OUTCOMES as readonly string[]).includes(f.outcome) ? (f.outcome as Outcome) : null;
  if (type !== null) filter.types = [type];
  if (outcome !== null) {
    filter.outcome = outcome;
    // With no type, both decision forms (an outcome alone reads full decisions only).
    if (type === null) filter.types = [...DECISIONS];
  }
  for (const k of ['since', 'until'] as const) {
    if (f[k] === '' && !badInput[k]) continue;
    const t = parseLocalDate(f[k]);
    if (t === null) notes[k] = LOG_TEXT.badDate;
    else filter[k] = t;
  }
  const invalid = (filter.since !== undefined && filter.until !== undefined && filter.since > filter.until) || (outcome !== null && type !== null && !DECISIONS.includes(type));
  return { filter, notes, invalid };
}

const isCursor = (c: unknown): c is LogCursor => typeof c === 'object' && c !== null && Number.isFinite((c as LogCursor).t) && Number.isFinite((c as LogCursor).seq);
const isPage = (p: unknown): p is LogPage => typeof p === 'object' && p !== null && Array.isArray((p as LogPage).events) && ((p as LogPage).next === null || isCursor((p as LogPage).next));
const rowsOf = (p: LogPage): Row[] => p.events.slice(0, LOG_UI_PAGE * 2).filter((e): e is Row => typeof e === 'object' && e !== null);

type Phase = 'loading' | 'ready' | 'failed' | 'more' | 'more-failed';
interface List {
  phase: Phase;
  rows: Row[];
  next: LogCursor | null;
  capped: boolean;
  /** Rows were taken off the top to stay within LOG_UI_MAX_ROWS. */
  dropped: boolean;
}
const START: List = { phase: 'loading', rows: [], next: null, capped: false, dropped: false };

export function LogView({ api, view, readOnly, setLogFilter, policy, lead }: SectionProps) {
  // The organization's policy rows exist only in a browser that is or was managed: no such filter otherwise.
  const types = policyShown(view?.policy ?? policy) ? LOG_EVENT_TYPES : LOG_EVENT_TYPES.filter((t) => t !== 'policy');
  const [list, setList] = useState<List>(START);
  const [form, setForm] = useState<Form>(EMPTY_FORM);
  const [notes, setNotes] = useState<Notes>({});
  const [invalid, setInvalid] = useState(false);
  // The open row and its table key: the panel's key is the row's list key, never built from row fields here.
  const [opened, setOpened] = useState<{ row: Row; key: string } | null>(null);
  const open = opened === null ? null : opened.row;
  const setOpen = (row: Row | null, key = ''): void => setOpened(row === null ? null : { row, key });
  const filterRef = useRef<LogFilter>({});
  const token = useRef(0);
  const sinceRef = useRef<HTMLInputElement>(null);
  const untilRef = useRef<HTMLInputElement>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const wasOpen = useRef(false);

  const read = async (q: LogPageQuery): Promise<LogPage | null> => {
    try {
      const p = await api.logPage(q);
      return isPage(p) ? p : null;
    } catch {
      return null;
    }
  };

  const first = async (filter: LogFilter): Promise<void> => {
    const mine = ++token.current;
    filterRef.current = filter;
    // The shell keeps the filter shown, for the log export.
    setLogFilter?.(filter);
    setList(START);
    const p = await read({ ...filter, pageSize: LOG_UI_PAGE });
    if (mine !== token.current) return;
    setList(p === null ? { ...START, phase: 'failed' } : { phase: 'ready', rows: rowsOf(p), next: p.next, capped: p.scanCapped === true, dropped: false });
  };

  const more = async (): Promise<void> => {
    const was = list;
    if (was.next === null || was.phase === 'more' || was.phase === 'loading') return;
    const mine = ++token.current;
    setList({ ...was, phase: 'more' });
    const p = await read({ ...filterRef.current, pageSize: LOG_UI_PAGE, before: was.next });
    if (mine !== token.current) return;
    if (p === null) return setList({ ...was, phase: 'more-failed' });
    const all = was.rows.concat(rowsOf(p));
    const over = all.length > LOG_UI_MAX_ROWS;
    setList({ phase: 'ready', rows: over ? all.slice(all.length - LOG_UI_MAX_ROWS) : all, next: p.next, capped: p.scanCapped === true, dropped: was.dropped || over });
  };

  useEffect(() => {
    void first({});
  }, []);

  // Focus returns to the row that opened the trace when it closes.
  useEffect(() => {
    if (open === null && wasOpen.current && opener.current?.isConnected === true) opener.current.focus();
    wasOpen.current = open !== null;
  }, [open]);

  const apply = (e: Event): void => {
    e.preventDefault();
    const built = buildFilter(form, { since: sinceRef.current?.validity?.badInput === true, until: untilRef.current?.validity?.badInput === true });
    setNotes(built.notes);
    setInvalid(built.invalid);
    if (!built.invalid) void first(built.filter);
  };

  const set =
    (k: keyof Form) =>
    (e: Event): void => {
      const v = (e.currentTarget as HTMLInputElement | HTMLSelectElement).value;
      setForm((f) => ({ ...f, [k]: v }));
    };

  const status =
    list.phase === 'loading' ? LOG_TEXT.loading : list.phase === 'failed' ? '' : list.rows.length > 0 ? showing(list.rows.length) : list.capped ? LOG_TEXT.noneYet : LOG_TEXT.empty;
  const failed = list.phase === 'failed' || list.phase === 'more-failed';
  const retry = (): void => void (list.phase === 'failed' ? first(filterRef.current) : more());

  const note = (k: keyof Notes) =>
    notes[k] !== undefined && (
      <span class="notice" data-testid={`log-filter-${k}-note`}>
        {notes[k]}
      </span>
    );

  const logEmpty = status === LOG_TEXT.empty || status === LOG_TEXT.noneYet;
  return (
    <section aria-labelledby="section-title">
      <h2 id="section-title">{LOG_TEXT.title}</h2>
      {lead}
      {readOnly && (
        <p class="notice" data-testid="read-only">
          {READ_ONLY_NOTE}
        </p>
      )}
      <p class="explain">{LOG_TEXT.timeZone}</p>
      <form class="log-filters" aria-label={LOG_TEXT.filters} onSubmit={apply}>
        <label>
          {LOG_TEXT.tab}{' '}
          <input type="text" inputMode="numeric" data-testid="log-filter-tab" value={form.tab} onInput={set('tab')} />
          {note('tab')}
        </label>
        <label>
          {LOG_TEXT.site}{' '}
          <input type="text" data-testid="log-filter-site" placeholder={LOG_TEXT.siteHint} maxLength={MAX_REQUEST_STRING} value={form.site} onInput={set('site')} />
          {note('site')}
        </label>
        <label>
          {LOG_TEXT.type}{' '}
          <select data-testid="log-filter-type" value={form.type} onChange={set('type')}>
            <option value="">{LOG_TEXT.any}</option>
            {types.map((t) => (
              <option key={t} value={t}>
                {TYPE_LABELS[t]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {LOG_TEXT.outcome}{' '}
          <select data-testid="log-filter-outcome" value={form.outcome} onChange={set('outcome')}>
            <option value="">{LOG_TEXT.any}</option>
            {OUTCOMES.map((o) => (
              <option key={o} value={o}>
                {OUTCOME_LABELS[o]}
              </option>
            ))}
          </select>
        </label>
        <label>
          {LOG_TEXT.since}{' '}
          <input type="datetime-local" ref={sinceRef} data-testid="log-filter-since" value={form.since} onInput={set('since')} />
          {note('since')}
        </label>
        <label>
          {LOG_TEXT.until}{' '}
          <input type="datetime-local" ref={untilRef} data-testid="log-filter-until" value={form.until} onInput={set('until')} />
          {note('until')}
        </label>
        <button type="submit" data-testid="log-apply">
          {LOG_TEXT.apply}
        </button>
      </form>
      {invalid && (
        <p class="alert" role="alert" data-testid="log-filter-invalid">
          <AlertText text={LOG_TEXT.filterInvalid} />
        </p>
      )}
      {open !== null && (
        <Boundary key={opened!.key}>
          {isTraced(open) ? <Trace api={api} row={open} onClose={() => setOpen(null)} /> : <EntryDetails row={open} onClose={() => setOpen(null)} />}
        </Boundary>
      )}
      {/* A quiet count line; nothing to show is an empty state with the same markup as EmptyState
          (div.empty-state > p.empty-title + p.explain). The status line stays the same element, so it
          is announced, never remounted. */}
      <div class={logEmpty ? 'empty-state' : undefined}>
        <p class={logEmpty ? 'empty-title' : 'explain'} role="status" aria-live="polite" data-testid="log-status">
          {status}
        </p>
        {/* Task 7: a filter that matched nothing says what to try (not for an empty log with no filter). */}
        {status === LOG_TEXT.empty && Object.values(filterRef.current).some((v) => v !== undefined) && (
          <p class="explain" data-testid="log-empty-help">
            {EMPTY_HELP.logFiltered}
          </p>
        )}
      </div>
      {failed && (
        <div class="row">
          <p class="alert" role="alert" data-testid="log-error">
            <AlertText text={LOG_TEXT.failed} />
          </p>
          <button type="button" data-testid="log-retry" onClick={retry}>
            {LOG_TEXT.retry}
          </button>
        </div>
      )}
      {list.dropped && (
        <p class="notice" data-testid="log-dropped">
          {LOG_TEXT.dropped}
        </p>
      )}
      {list.rows.length > 0 && (
        <Boundary>
          <h3 id="log-entries">{LOG_TEXT.entries}</h3>
          <table class="log stack" aria-labelledby="log-entries">
            <thead>
              <tr>
                {LOG_TEXT.columns.map((c) => (
                  <th key={c} scope="col">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {list.rows.map((e, i) => {
                const { key, seq, s, name } = cellsOf(e, i);
                return (
                  <tr key={key} data-testid="log-row" data-seq={seq === null ? undefined : String(seq)}>
                    <td class="time">
                      <button
                        type="button"
                        class="link"
                        aria-label={name}
                        onClick={(ev) => {
                          opener.current = ev.currentTarget;
                          setOpen(e, String(key));
                        }}
                      >
                        {s.time}
                      </button>
                    </td>
                    <StackCell label={LOG_TEXT.columns[1]} class="value">
                      {s.site}
                    </StackCell>
                    <StackCell label={LOG_TEXT.columns[2]}>{s.type}</StackCell>
                    <StackCell label={LOG_TEXT.columns[3]} class="value">
                      {s.tool}
                    </StackCell>
                    <StackCell label={LOG_TEXT.columns[4]} class="value">
                      {s.outcome}
                    </StackCell>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </Boundary>
      )}
      {list.capped && (list.phase === 'ready' || list.phase === 'more' || list.phase === 'more-failed') && (
        <p class="notice" data-testid="log-scan-capped">
          {LOG_TEXT.scanCapped}
        </p>
      )}
      {list.next !== null && list.phase !== 'loading' && list.phase !== 'failed' && (
        <button type="button" data-testid="log-more" disabled={list.phase === 'more'} onClick={() => void more()}>
          {LOG_TEXT.more}
        </button>
      )}
      <Boundary>
        <FailOpen api={api} retentionDays={view?.settings.logRetentionDays ?? null} />
      </Boundary>
    </section>
  );
}
