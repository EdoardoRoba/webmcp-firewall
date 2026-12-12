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
import { useEffect, useRef, useState } from 'preact/hooks';
import { TRACE_MAX, type LogEvent } from '../../engine/log';
import { APPROVAL_FAILED_REASON, APPROVALS_CANCELLED_REASON, APPROVALS_CAPPED_REASON, APPROVALS_RATE_REASON, TOO_MANY_PENDING } from '../../shared/constants';
import type { CallerKind, DecidedBy, Finding } from '../../shared/types';
import type { FirewallApi } from '../shared/api';
import { lineDiff, type DiffLine } from '../shared/diff';
import { argsText, ARGS_MAX_CHARS, DESCRIPTION_CHARS, findingText, SHORT_CHARS, shown } from '../shared/text';
import { fieldBlock, fieldText, LOG_FAILED, outcomeLabel, rowSummary } from './log-text';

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
  diff: 'Pinned vs current description',
  why: 'Why',
  verdict: 'Verdict',
  decidedBy: 'Decided by',
  result: 'Result',
  entries: 'Entries of this call',
  notRecorded: 'Not recorded',
  noFindings: 'No findings.',
  compactFindings: 'Not recorded: this decision was logged in short form.',
  noResult: 'No result was recorded.',
  argsIncomplete: 'Some of the input is not shown.',
  inline: 'Inline or bundled code',
  firstParty: 'first party',
  thirdParty: 'third party',
  partyUnknown: 'owner not known',
  callers: Object.freeze({
    external: 'An outside caller (an AI agent, or page code that hid where it came from)',
    'page-first-party': "This site's own script",
    'page-third-party': 'A script from another website',
  }) as Readonly<Record<CallerKind, string>>,
  decidedByWords: Object.freeze({
    preset: 'Preset (protection level)',
    'user-rule': 'Rule (yours)',
    'managed-rule': "Rule (your organization's)",
    'session-grant': 'Earlier answer (allowed on this site)',
    person: 'Person',
    timeout: 'Timeout (no answer in 2 minutes)',
    'first-party': 'First party (logged only)',
    'fail-open': 'Fail-open (the firewall could not check)',
    'site-list': 'Site setting',
    decoy: 'Decoy (a trap tool was used on this page)',
  }) as Readonly<Record<DecidedBy, string>>,
  choices: Object.freeze({ deny: 'Deny', 'allow-once': 'Allow once', 'allow-site': 'Allow on this site', timeout: 'no answer', cancelled: 'cancelled by the page' }) as Readonly<Record<string, string>>,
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

export interface TraceView {
  tool: string;
  owner: string;
  caller: string;
  args: { text: string; incomplete: boolean } | null;
  description: string | null;
  diff: DiffLine[] | null;
  why: string[];
  verdict: string;
  decidedBy: string;
  result: string;
}

/** What the panel shows for a trace's rows (oldest first). Pure; rows are stored data of any shape. */
export function traceView(items: readonly unknown[], clicked: Row): TraceView {
  const rows = items.filter((e): e is Rec => typeof e === 'object' && e !== null);
  const call = typed(rows, 'call')[0];
  const verdicts = typed(rows, 'verdict', 'verdict-compact');
  const final = verdicts.at(-1);
  const approval = typed(rows, 'approval').at(-1);
  const result = typed(rows, 'result').at(-1);
  const named = call ?? final ?? typed(rows, 'approval-requested', 'decoy-hit')[0];
  const form = typed(rows, 'form-submit')[0];
  const tool = named !== undefined ? fieldText(named.tool, SHORT_CHARS) : form !== undefined ? fieldText(form.toolName, SHORT_CHARS) : rowSummary(clicked).tool;
  const callerKind = call?.caller ?? final?.caller;

  let args: TraceView['args'] = null;
  if (call !== undefined) {
    const a = call.args;
    if (typeof a === 'object' && a !== null && (a as Rec).truncated === true) args = { text: fieldBlock(a, ARGS_MAX_CHARS), incomplete: true };
    else args = argsText(a);
  }

  const current = call !== undefined && typeof call.definition === 'object' && call.definition !== null ? descriptionOf(call.definition) : undefined;
  const description = current === undefined ? null : fieldBlock(current, DESCRIPTION_CHARS);
  const pinned = [...verdicts].reverse().find((v) => typeof v.pinned === 'object' && v.pinned !== null)?.pinned;
  const diff = pinned === undefined ? null : lineDiff(fieldBlock(descriptionOf(pinned), DESCRIPTION_CHARS), description ?? '');

  let why: string[] = [TRACE_TEXT.noFindings];
  if (final?.type === 'verdict-compact') why = [TRACE_TEXT.compactFindings];
  else if (final !== undefined && Array.isArray(final.findings)) {
    const list = (final.findings as unknown[]).filter((f): f is Finding => typeof f === 'object' && f !== null).slice(0, MAX_FINDINGS).map(findingText);
    if (list.length > 0) why = list;
  }

  let verdict: string = TRACE_TEXT.notRecorded;
  let decidedBy: string = TRACE_TEXT.notRecorded;
  if (final !== undefined) {
    const asked = final.outcome !== 'ask' && verdicts.some((v) => v.outcome === 'ask');
    const label = outcomeLabel(final.outcome) || TRACE_TEXT.notRecorded;
    const reason = final.outcome === 'allow' ? '' : reasonText(final.reason);
    verdict = `${asked ? `Asked, then ${label}` : label}${reason === '' ? '' : `: ${reason}`}`;
    decidedBy = own(TRACE_TEXT.decidedByWords, final.decidedBy) ? TRACE_TEXT.decidedByWords[final.decidedBy] : fieldText(final.decidedBy) || TRACE_TEXT.notRecorded;
  }
  if (approval !== undefined && own(TRACE_TEXT.choices, approval.choice)) decidedBy = `${decidedBy} (${TRACE_TEXT.choices[approval.choice]})`;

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

  const v = state.kind === 'ready' ? traceView(state.items, row) : null;
  return (
    <section class="trace" role="region" aria-labelledby="trace-title" tabIndex={-1} ref={ref} data-testid="trace">
      <div class="row">
        <h3 id="trace-title">{TRACE_TEXT.title}</h3>
        <button type="button" data-testid="trace-close" onClick={onClose}>
          {TRACE_TEXT.close}
        </button>
      </div>
      {state.kind === 'none' && <p data-testid="trace-none">{TRACE_TEXT.noTrace}</p>}
      {state.kind === 'loading' && <p class="notice">{TRACE_TEXT.loading}</p>}
      {state.kind === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid="trace-error">
            {LOG_FAILED}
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
              <pre class="value diff" data-testid="trace-diff">
                {v.diff.map((l, i) => (
                  <span key={i} class={l.op === '-' ? 'del' : l.op === '+' ? 'add' : 'same'}>{`${l.op} ${l.text}\n`}</span>
                ))}
              </pre>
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
