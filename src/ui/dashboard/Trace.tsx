/**
 * The trace of one call (Advanced log): every row stamped with the clicked row's trace id
 * (`LogEvent.tid`, minted by the engine), read with `api.logTrace(tid, tabId)`. A row without a
 * trace id opens no request: it says no call history is stored. A call replayed after a worker
 * restart has a second trace id; only the clicked row's is shown, and nothing here claims the
 * history is complete. The worker returns at most TRACE_MAX rows (the oldest): when that many came
 * back, the panel says so.
 *
 * Every string from a row is shown as text: names, script URLs and reasons through
 * `shownInline`/`fieldText`, arguments through `argsText`, descriptions cut to DESCRIPTION_CHARS
 * and made visible, the diff on those cut inputs (`lineDiff` is bounded). The panel is a labelled
 * region that takes focus when it opens (LogView returns focus to the row when it closes).
 */
import { Fragment } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { TRACE_MAX, type LogEvent } from '../../engine/log';
import { APPROVAL_FAILED_REASON, APPROVALS_CANCELLED_REASON, APPROVALS_CAPPED_REASON, APPROVALS_RATE_REASON, TOO_MANY_PENDING } from '../../shared/constants';
import type { CallerKind, DecidedBy, Finding } from '../../shared/types';
import { AlertText } from '../shared/AlertText';
import type { FirewallApi } from '../shared/api';
import { descriptionDiff, type DescriptionDiff } from '../shared/diff';
import { DiffView } from '../shared/DiffView';
import { argsText, ARGS_MAX_CHARS, DESCRIPTION_CHARS, findingText, inactiveText, SHORT_CHARS, shown } from '../shared/text';
import { fieldBlock, fieldText, LOG_FAILED, localTime, NOT_REMEMBERED_TEXT, outcomeLabel, rowSummary, typeLabel, UNSHOWN_ROW } from './log-text';

/** Output characters shown in the Result line. */
const RESULT_CHARS = 2000;
/** Findings listed at most. */
const MAX_FINDINGS = 50;
const MAX_ID_CHARS = 256;

export const TRACE_TEXT = Object.freeze({
  title: 'Call history',
  close: 'Close',
  loading: 'Loading…',
  retry: 'Try again',
  noTrace: 'No call history is stored for this entry.',
  capped: `Showing the first ${TRACE_MAX} entries of this call.`,
  tool: 'Tool',
  owner: 'Owner script',
  caller: 'Called by',
  args: 'Arguments',
  description: 'Description',
  diff: 'Remembered vs current version',
  why: 'Why',
  verdict: 'Decision',
  decidedBy: 'Decided by',
  result: 'Result',
  entries: 'Entries of this call',
  notRecorded: 'Not recorded',
  noFindings: 'No findings.',
  compactFindings: 'Not recorded: this decision was logged in short form.',
  noResult: 'No result was recorded.',
  cancelled: "Asked. The page stopped waiting for the answer, so the call may have run without the firewall's checks.",
  unanswered: 'Asked. No final decision was recorded.',
  noFinal: 'No final decision',
  afterwards: 'Afterwards',
  lied: 'Afterwards: the tool said it only reads data but it changed something.',
  fromFirst: ` (from the first ${TRACE_MAX} entries)`,
  argsIncomplete: 'Some of the input is not shown.',
  inline: 'Inline or bundled code',
  firstParty: "the site's own script",
  thirdParty: "another website's script",
  partyUnknown: 'owner not known',
  callers: Object.freeze({
    external: 'An outside caller (an AI assistant, or page code that hid where it came from)',
    'page-first-party': "This site's own script",
    'page-third-party': 'A script from another website',
  }) as Readonly<Record<CallerKind, string>>,
  decidedByWords: Object.freeze({
    preset: 'Protection level',
    'user-rule': 'Rule (yours)',
    'managed-rule': "Rule (your organization's)",
    'session-grant': 'Your earlier answer (Allow this tool on this site)',
    person: 'Person',
    timeout: 'No answer in 2 minutes',
    'first-party': "The site's own script (logged only)",
    'fail-open': 'Fail-open (the firewall could not check)',
    'site-list': 'Site setting',
    decoy: 'Trap tool (one was used on this page)',
    policy: 'Your organization (calls that need approval are blocked)',
  } satisfies Record<DecidedBy, string>) as Readonly<Record<DecidedBy, string>>,
  choices: Object.freeze({ deny: 'Deny', 'allow-once': 'Allow once', 'allow-site': 'Allow this tool on this site', timeout: 'no answer', cancelled: 'cancelled by the page' }) as Readonly<Record<string, string>>,
  /** The approval caps' reasons, read as what they are. */
  capReasons: Object.freeze({
    [APPROVALS_RATE_REASON]: 'approval limit: too many approval requests from this tab in a minute',
    [APPROVALS_CAPPED_REASON]: 'approval limit: this page asked for approval too many times',
    [APPROVALS_CANCELLED_REASON]: 'approval limit: approvals on this page were cancelled repeatedly',
    [TOO_MANY_PENDING]: 'approval limit: too many approvals were waiting on this tab',
    [APPROVAL_FAILED_REASON]: 'the approval window could not be opened',
  }) as Readonly<Record<string, string>>,
});

type Row = LogEvent & { seq?: number };
type Rec = Record<string, unknown>;
const own = <T extends object>(table: T, key: unknown): key is keyof T => typeof key === 'string' && Object.hasOwn(table, key);
const typed = (items: Rec[], ...types: string[]): Rec[] => items.filter((e) => types.includes(e.type as string));

function reasonText(reason: unknown): string {
  if (typeof reason !== 'string' || reason === '') return '';
  return own(TRACE_TEXT.capReasons, reason) ? TRACE_TEXT.capReasons[reason]! : shown(reason, SHORT_CHARS);
}

function ownerText(call: Rec | undefined): string {
  if (call === undefined || !Object.hasOwn(call, 'script')) return TRACE_TEXT.notRecorded;
  const party = call.thirdParty === true ? TRACE_TEXT.thirdParty : call.thirdParty === false ? TRACE_TEXT.firstParty : TRACE_TEXT.partyUnknown;
  const script = typeof call.script === 'string' && call.script !== '' ? fieldText(call.script, SHORT_CHARS) : TRACE_TEXT.inline;
  return `${script} (${party})`;
}

const descriptionOf = (tool: unknown): unknown => (typeof tool === 'object' && tool !== null ? (tool as Rec).description : undefined);
const isCut = (v: unknown): v is { head?: unknown; bytes?: unknown } => typeof v === 'object' && v !== null && (v as Rec).truncated === true;
/** A stored description as text: the string, a cut one's head, else empty. */
const rawText = (v: unknown): string => (typeof v === 'string' ? v : isCut(v) && typeof v.head === 'string' ? v.head : '');
/** Whether two stored descriptions are the same value (two cut ones: same head and size). */
const sameStored = (a: unknown, b: unknown): boolean => a === b || (isCut(a) && isCut(b) && a.head === b.head && a.bytes === b.bytes);

export interface TraceView {
  tool: string;
  owner: string;
  caller: string;
  args: { text: string; incomplete: boolean } | null;
  description: string | null;
  diff: DescriptionDiff | null;
  why: string[];
  /** A `tool-lied` row is in the trace. */
  lied: boolean;
  verdict: string;
  decidedBy: string;
  result: string;
}

/** What the panel shows for a trace's rows (oldest first). Pure; rows are stored data of any shape. */
export function traceView(items: readonly unknown[], clicked: Row, capped = false): TraceView {
  const rows = items.filter((e): e is Rec => typeof e === 'object' && e !== null);
  const call = typed(rows, 'call')[0];
  const verdicts = typed(rows, 'verdict', 'verdict-compact');
  const final = verdicts.at(-1);
  const approval = typed(rows, 'approval').at(-1);
  const result = typed(rows, 'result').at(-1);
  const named = call ?? final ?? typed(rows, 'approval-requested', 'decoy-hit')[0];
  const form = typed(rows, 'form-submit')[0];
  const tool = named !== undefined ? fieldText(named.tool, SHORT_CHARS) : form !== undefined ? fieldText(form.toolName, SHORT_CHARS) : rowSummary(clicked).tool;
  // A decoy-hit row carries its caller too (the call row may be missing: compact or throttled).
  const callerKind = call?.caller ?? final?.caller ?? typed(rows, 'decoy-hit')[0]?.caller;

  let args: TraceView['args'] = null;
  if (call !== undefined) {
    const a = call.args;
    if (typeof a === 'object' && a !== null && (a as Rec).truncated === true) args = { text: fieldBlock(a, ARGS_MAX_CHARS), incomplete: true };
    else args = argsText(a);
  }

  const current = call !== undefined && typeof call.definition === 'object' && call.definition !== null ? descriptionOf(call.definition) : undefined;
  const description = current === undefined ? null : fieldBlock(current, DESCRIPTION_CHARS);
  const pinned = [...verdicts].reverse().find((v) => typeof v.pinned === 'object' && v.pinned !== null)?.pinned;
  let diff: DescriptionDiff | null = null;
  if (pinned !== undefined) {
    // Compared on the full stored values (before any cut), so a change padded past the cut is still told.
    const before = descriptionOf(pinned);
    // A pin stored only in part (`storedCut`): the pinned row exists only with a pin finding, so the
    // definitions differ even where the stored copies are the same; the change is in a part not stored.
    const storedCut = (pinned as Rec).storedCut === true;
    const d = descriptionDiff(rawText(before), rawText(current), { differ: storedCut || !sameStored(before, current), alreadyCut: isCut(before) || isCut(current), bothCut: isCut(before) && isCut(current), beforeCut: isCut(before), afterCut: isCut(current) });
    diff = storedCut && d.hidden && (sameStored(before, current) || rawText(before) === rawText(current)) ? { ...d, storedSame: true } : d;
  }

  let why: string[] = [TRACE_TEXT.noFindings];
  if (final?.type === 'verdict-compact') why = [TRACE_TEXT.compactFindings];
  else if (final !== undefined && Array.isArray(final.findings)) {
    const list = (final.findings as unknown[]).filter((f): f is Finding => typeof f === 'object' && f !== null).slice(0, MAX_FINDINGS).map(findingText);
    if (list.length > 0) why = list;
  }

  const requested = typed(rows, 'approval-requested');
  const words = (by: unknown): string => (own(TRACE_TEXT.decidedByWords, by) ? TRACE_TEXT.decidedByWords[by] : fieldText(by) || TRACE_TEXT.notRecorded);
  let verdict: string = TRACE_TEXT.notRecorded;
  let decidedBy: string = TRACE_TEXT.notRecorded;
  // An ask is never the end state: with no later verdict, say what is known instead.
  const pending = final === undefined ? requested.length > 0 : final.outcome === 'ask';
  if (pending) {
    const cancelledLast = approval !== undefined && approval.choice === 'cancelled' && (final === undefined || rows.indexOf(approval) > rows.indexOf(final));
    verdict = cancelledLast ? TRACE_TEXT.cancelled : TRACE_TEXT.unanswered;
    decidedBy = `${TRACE_TEXT.noFinal} (asked because of: ${final === undefined ? TRACE_TEXT.notRecorded : words(final.decidedBy)})`;
  } else if (final !== undefined) {
    const asked = verdicts.some((v) => v.outcome === 'ask');
    const label = outcomeLabel(final.outcome) || TRACE_TEXT.notRecorded;
    const reason = final.outcome === 'allow' ? '' : reasonText(final.reason);
    verdict = `${asked ? `Asked, then ${label}` : label}${reason === '' ? '' : `: ${reason}`}`;
    decidedBy = words(final.decidedBy);
    // The person's answer; a timeout already says itself.
    if (final.decidedBy === 'person' && approval !== undefined && own(TRACE_TEXT.choices, approval.choice)) {
      decidedBy = `${decidedBy} (${TRACE_TEXT.choices[approval.choice]}${approval.notRemembered === 'policy' ? `; ${NOT_REMEMBERED_TEXT}` : ''})`;
    }
  }
  if (capped) {
    verdict += TRACE_TEXT.fromFirst;
    decidedBy += TRACE_TEXT.fromFirst;
  }

  let resultText: string = TRACE_TEXT.noResult;
  if (result !== undefined) {
    const out = result.ok === true ? fieldBlock(result.output, RESULT_CHARS) : '';
    resultText = result.ok === true ? (out === '' ? 'Succeeded' : `Succeeded: ${out}`) : 'Failed';
  }

  return {
    tool,
    owner: ownerText(call),
    caller: own(TRACE_TEXT.callers, callerKind) ? TRACE_TEXT.callers[callerKind] : TRACE_TEXT.notRecorded,
    args,
    description,
    diff,
    why,
    lied: typed(rows, 'tool-lied').length > 0,
    verdict,
    decidedBy,
    result: resultText,
  };
}

type State = { kind: 'none' } | { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; items: Rec[]; capped: boolean };

const tidOf = (row: Row): string | null => (typeof row.tid === 'string' && row.tid !== '' && row.tid.length <= MAX_ID_CHARS ? row.tid : null);
const tabOf = (row: Row): number | null => (typeof row.tabId === 'number' && Number.isSafeInteger(row.tabId) && row.tabId >= 0 ? row.tabId : null);

export interface TraceProps {
  api: FirewallApi;
  row: Row;
  onClose(): void;
}

export function Trace({ api, row, onClose }: TraceProps) {
  const tid = tidOf(row);
  const [state, setState] = useState<State>(tid === null ? { kind: 'none' } : { kind: 'loading' });
  const ref = useRef<HTMLElement>(null);

  const load = async (): Promise<void> => {
    if (tid === null) return;
    setState({ kind: 'loading' });
    let a: unknown;
    try {
      a = await api.logTrace(tid, tabOf(row));
    } catch {
      a = undefined;
    }
    const ok = typeof a === 'object' && a !== null && (a as Rec).ok === true && Array.isArray((a as Rec).items);
    if (!ok) return setState({ kind: 'failed' });
    const all = ((a as Rec).items as unknown[]).filter((e): e is Rec => typeof e === 'object' && e !== null);
    // Only the clicked row's trace id (the worker reads that index; this guards a stray row).
    const items = all.filter((e) => e.tid === tid).slice(0, TRACE_MAX);
    // No rows left for the id (pruned by age or size): nothing is stored, as for a row without one.
    setState(items.length === 0 ? { kind: 'none' } : { kind: 'ready', items, capped: all.length >= TRACE_MAX });
  };

  useEffect(() => {
    ref.current?.focus();
    void load();
  }, []);

  const v = state.kind === 'ready' ? traceView(state.items, row, state.capped) : null;
  return (
    <section class="trace panel" role="region" aria-labelledby="trace-title" tabIndex={-1} ref={ref} data-testid="trace">
      <div class="row panel-head">
        <h3 id="trace-title">{TRACE_TEXT.title}</h3>
        <button type="button" data-testid="trace-close" onClick={onClose}>
          {TRACE_TEXT.close}
        </button>
      </div>
      {state.kind === 'none' && <p data-testid="trace-none">{TRACE_TEXT.noTrace}</p>}
      {state.kind === 'loading' && <p class="explain">{TRACE_TEXT.loading}</p>}
      {state.kind === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid="trace-error">
            <AlertText text={LOG_FAILED} />
          </p>
          <button type="button" data-testid="trace-retry" onClick={() => void load()}>
            {TRACE_TEXT.retry}
          </button>
        </div>
      )}
      {state.kind === 'ready' && v !== null && (
        <>
          {state.capped && (
            <p class="notice" data-testid="trace-capped">
              {TRACE_TEXT.capped}
            </p>
          )}
          <dl class="facts">
            <dt>{TRACE_TEXT.tool}</dt>
            <dd class="value" data-testid="trace-tool">
              {v.tool}
            </dd>
            <dt>{TRACE_TEXT.owner}</dt>
            <dd class="value" data-testid="trace-owner">
              {v.owner}
            </dd>
            <dt>{TRACE_TEXT.caller}</dt>
            <dd data-testid="trace-caller">{v.caller}</dd>
            <dt>{TRACE_TEXT.verdict}</dt>
            <dd class="value" data-testid="trace-verdict">
              {v.verdict}
            </dd>
            <dt>{TRACE_TEXT.decidedBy}</dt>
            <dd data-testid="trace-decided-by">{v.decidedBy}</dd>
            {v.lied && (
              <>
                <dt>{TRACE_TEXT.afterwards}</dt>
                <dd class="warn" data-testid="trace-lied">
                  {TRACE_TEXT.lied}
                </dd>
              </>
            )}
            <dt>{TRACE_TEXT.result}</dt>
            <dd>
              <pre class="value" data-testid="trace-result">
                {v.result}
              </pre>
            </dd>
          </dl>
          <h4>{TRACE_TEXT.args}</h4>
          {v.args === null ? (
            <p>{TRACE_TEXT.notRecorded}</p>
          ) : (
            <>
              <pre class="value" data-testid="trace-args">
                {v.args.text}
              </pre>
              {v.args.incomplete && <p class="notice">{TRACE_TEXT.argsIncomplete}</p>}
            </>
          )}
          {v.description !== null && (
            <>
              <h4>{TRACE_TEXT.description}</h4>
              <pre class="value boxed" data-testid="trace-description">
                {v.description}
              </pre>
            </>
          )}
          {v.diff !== null && (
            <>
              <h4>{TRACE_TEXT.diff}</h4>
              <DiffView diff={v.diff} testId="trace-diff" />
            </>
          )}
          <h4>{TRACE_TEXT.why}</h4>
          <ul data-testid="trace-findings">
            {v.why.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
          <h4>{TRACE_TEXT.entries}</h4>
          <ol>
            {state.items.map((e, i) => {
              const s = rowSummary(e as unknown as LogEvent);
              return (
                <li key={i} data-testid="trace-entry">
                  {[s.time, s.type, s.tool, s.outcome].filter((x) => x !== '').join(' · ')}
                </li>
              );
            })}
          </ol>
        </>
      )}
    </section>
  );
}

// ---- one entry that is not part of a call ----------------------------------------------------

/** Fields listed at most for an entry, and characters per value. */
const MAX_ENTRY_FIELDS = 30;
const ENTRY_VALUE_CHARS = 2000;
/** Fields every row has, shown in their own lines (or not at all). */
const COMMON_FIELDS = new Set(['seq', 't', 'tabId', 'origin', 'keep', 'person', 'tid', 'type']);

export const ENTRY_TEXT = Object.freeze({
  title: 'Entry details',
  close: 'Close',
  type: 'Type',
  time: 'Time',
  site: 'Site',
  tab: 'Tab',
  status: 'Status',
  explain: 'What it means',
  detail: 'Detail',
  host: 'Host',
  state: 'Kill switch',
  on: "Turned on: this site's tools are switched off",
  off: "Turned off: this site's tools are back",
  fields: 'Settings changed',
  none: 'none',
  unreadable: UNSHOWN_ROW,
});

/** `tid` usable as a trace key: the row is part of a call. */
export const isTraced = (row: Row): boolean => {
  try {
    return tidOf(row) !== null;
  } catch {
    return false;
  }
};

function valueText(v: unknown): string {
  if (v === null) return ENTRY_TEXT.none;
  if (typeof v === 'string' || isCut(v)) return fieldBlock(v, ENTRY_VALUE_CHARS);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'object') return argsText(v).text;
  return '';
}

/** The lines of one entry's details, as [label, text] pairs. Total: an unreadable row gives one line saying so. */
export function entryFacts(row: Row): [string, string][] {
  try {
    const r = row as unknown as Rec;
    const facts: [string, string][] = [
      [ENTRY_TEXT.type, typeLabel(r.type)],
      [ENTRY_TEXT.time, localTime(r.t)],
      [ENTRY_TEXT.site, fieldText(r.origin)],
    ];
    if (typeof r.tabId === 'number') facts.push([ENTRY_TEXT.tab, fieldText(r.tabId)]);
    const shownKeys = new Set(COMMON_FIELDS);
    if (r.type === 'firewall_inactive') {
      const t = inactiveText(typeof r.reason === 'string' ? r.reason : '', typeof r.detail === 'string' ? r.detail : undefined);
      facts.push([ENTRY_TEXT.status, t.status], [ENTRY_TEXT.explain, t.explain]);
      // An unknown detail is already part of the explanation: shown once.
      if (typeof r.detail === 'string' && !t.explain.endsWith(` Detail: ${shown(r.detail)}`)) facts.push([ENTRY_TEXT.detail, fieldBlock(r.detail, SHORT_CHARS)]);
      shownKeys.add('reason').add('detail');
    } else if (r.type === 'settings-write' || r.type === 'settings-reset') {
      facts.push([ENTRY_TEXT.fields, rowSummary(row).outcome]);
      shownKeys.add('fields');
    } else if (r.type === 'kill-switch') {
      facts.push([ENTRY_TEXT.host, fieldText(r.site)], [ENTRY_TEXT.state, r.on === true ? ENTRY_TEXT.on : ENTRY_TEXT.off]);
      shownKeys.add('site').add('on');
    }
    let n = 0;
    for (const k of Object.keys(r)) {
      if (shownKeys.has(k)) continue;
      if (n++ >= MAX_ENTRY_FIELDS) break;
      facts.push([fieldText(k, 60), valueText(r[k])]);
    }
    return facts;
  } catch {
    return [[ENTRY_TEXT.type, ENTRY_TEXT.unreadable]];
  }
}

export function EntryDetails({ row, onClose }: { row: Row; onClose(): void }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const facts = entryFacts(row);
  const ids: Record<string, string> = { [ENTRY_TEXT.type]: 'entry-type', [ENTRY_TEXT.time]: 'entry-time', [ENTRY_TEXT.site]: 'entry-site' };
  return (
    <section class="trace panel" role="region" aria-labelledby="entry-title" tabIndex={-1} ref={ref} data-testid="entry">
      <div class="row panel-head">
        <h3 id="entry-title">{ENTRY_TEXT.title}</h3>
        <button type="button" data-testid="entry-close" onClick={onClose}>
          {ENTRY_TEXT.close}
        </button>
      </div>
      <dl class="facts">
        {facts.map(([label, text], i) => (
          <Fragment key={i}>
            <dt>{label}</dt>
            <dd class="value" data-testid={i < 3 ? ids[label] : undefined}>
              {text}
            </dd>
          </Fragment>
        ))}
      </dl>
    </section>
  );
}
