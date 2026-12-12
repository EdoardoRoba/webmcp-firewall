/**
 * Text for the Advanced log viewer and its trace (LogView, Trace, FailOpen). Pure. Every log row
 * is stored data a page could shape: any field may be missing, of the wrong type, or a
 * `TruncatedField`. Every string taken from a row goes through `shownInline`/`visible` and is cut
 * to a fixed length; the callers render the results as Preact text nodes only.
 */
import { siteOfOrigin, type LogEvent } from '../../engine/log';
import { POLICY_FIELD_LABELS } from '../../engine/policy';
import { CUT_MARK, headUnits } from '../../shared/args-text';
import type { CallerKind, DecidedBy, Outcome } from '../../shared/types';
import { inactiveText, shownInline, visible, visibleInline } from '../shared/text';

/** A log read that failed: never shown as an empty log. */
export const LOG_FAILED = 'The log could not be read. Try again.';

/** Every table cell is cut to this many characters (before invisible characters are made visible). */
export const CELL_CHARS = 200;

export const TYPE_LABELS: Record<LogEvent['type'], string> = Object.freeze({
  registration: 'Tool registered',
  unregistration: 'Tool removed',
  'registration-error': 'Registration failed',
  call: 'Tool call',
  result: 'Result',
  verdict: 'Decision',
  'approval-requested': 'Approval asked',
  approval: 'Approval',
  'verdict-compact': 'Decision (short form)',
  'form-submit': 'Form submitted',
  firewall_inactive: 'Firewall not fully checking',
  'kill-switch': 'Kill switch',
  'unwrapped-tool': 'Unwrapped tool',
  'unwrapped-tool-resolved': 'Unwrapped tool explained',
  'log-throttled': 'Log limit reached',
  'tool-lied': 'Tool lied',
  'decoy-hit': 'Trap tool used',
  'pins-reset': 'Remembered tool versions forgotten',
  'grants-revoke': 'Removed from Allowed for this browser session',
  'settings-write': 'Settings saved',
  'settings-reset': 'Settings reset',
  'pins-migrated': 'Remembered tool versions moved',
  policy: 'Organization policy read',
});

export const OUTCOME_LABELS: Record<Outcome, string> = Object.freeze({ allow: 'Allowed', ask: 'Asked', block: 'Blocked' });

/** Deciders the Decision row names next to its outcome (the trace names every decider). */
export const DECIDED_BY_LABELS: Partial<Record<DecidedBy, string>> = Object.freeze({ policy: 'Your organization', 'managed-rule': "Your organization's rule" });

/** An approval row whose "Allow this tool on this site" was applied once because of the organization's policy. */
export const NOT_REMEMBERED_TEXT = "not remembered for the site: your organization's policy does not allow it";

export const CHOICE_LABELS: Record<string, string> = Object.freeze({
  deny: 'Denied',
  'allow-once': 'Allowed once',
  'allow-site': 'Allowed this tool on this site',
  timeout: 'No answer in 2 minutes',
  cancelled: 'Cancelled by the page',
});

const CALLER_SHORT: Record<CallerKind, string> = Object.freeze({
  external: 'Outside caller',
  'page-first-party': "The site's own script",
  'page-third-party': "Another website's script",
});

const own = <T extends object>(table: T, key: unknown): key is keyof T => typeof key === 'string' && Object.hasOwn(table, key);

/** A row type that is not a string. */
export const UNKNOWN_TYPE = 'Unknown entry type';
/** A row that could not be read at all (shown in its place, with its time when readable). */
export const UNSHOWN_ROW = 'This entry could not be shown.';

/** `f()`, or `fallback` if it throws: every helper here is total for any input. */
function total<T>(f: () => T, fallback: T): T {
  try {
    return f();
  } catch {
    return fallback;
  }
}

/** The label of a row type; an unknown (future) type is shown as its name; a type that is not a string as UNKNOWN_TYPE. */
export const typeLabel = (type: unknown): string =>
  total(() => (typeof type !== 'string' ? UNKNOWN_TYPE : own(TYPE_LABELS, type) ? TYPE_LABELS[type] : shownInline(type, CELL_CHARS)), UNKNOWN_TYPE);
export const outcomeLabel = (o: unknown): string => total(() => (own(OUTCOME_LABELS, o) ? OUTCOME_LABELS[o] : ''), '');

const isTruncated = (v: unknown): v is { truncated: true; bytes: unknown; head: unknown } => typeof v === 'object' && v !== null && (v as { truncated?: unknown }).truncated === true;

/** `… (cut, N bytes)`, or `… (cut)` when the size is unknown. */
export function cutNote(bytes: unknown): string {
  return total(() => cutNoteOf(bytes), '… (cut)');
}
function cutNoteOf(bytes: unknown): string {
  return typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes >= 0 ? `… (cut, ${bytes} bytes)` : '… (cut)';
}

/**
 * A row field as one line of text: a string cut to `max` and made visible; a `TruncatedField` as
 * its head (cut the same way) and `… (cut, N bytes)`; a number or boolean as itself; anything else empty.
 */
export function fieldText(v: unknown, max = CELL_CHARS): string {
  return total(() => fieldTextOf(v, max), '');
}
function fieldTextOf(v: unknown, max: number): string {
  if (typeof v === 'string') return shownInline(v, max);
  if (isTruncated(v)) return `${visibleInline(headUnits(typeof v.head === 'string' ? v.head : '', max))}${cutNote(v.bytes)}`;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return '';
}

/** `fieldText` for a `<pre>`: newlines and tabs kept. */
export function fieldBlock(v: unknown, max: number): string {
  return total(() => fieldBlockOf(v, max), '');
}
function fieldBlockOf(v: unknown, max: number): string {
  if (typeof v === 'string') return v.length > max ? `${visible(headUnits(v, max))}${CUT_MARK}` : visible(v);
  if (isTruncated(v)) return `${visible(headUnits(typeof v.head === 'string' ? v.head : '', max))}${cutNote(v.bytes)}`;
  return fieldText(v, max);
}

/** Local time (the computer's time zone), or empty for a time that is not a number. */
export function localTime(t: unknown): string {
  if (typeof t !== 'number' || !Number.isFinite(t)) return '';
  try {
    return new Date(t).toLocaleString();
  } catch {
    return '';
  }
}

export interface RowSummary {
  time: string;
  site: string;
  type: string;
  tool: string;
  outcome: string;
}

const count = (n: unknown): number | null => (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null);
const MAX_FIELD_NAMES = 30;

/** M6: settings field names as the dashboard labels them; the stored row keeps the field names. */
const FIELD_LABELS: Readonly<Record<string, string>> = Object.freeze({
  preset: 'Protection level',
  userRules: 'Rules',
  siteActions: 'Site settings',
  decoys: 'Trap tools',
  logRetentionDays: 'Keep the log for (days)',
  advanced: 'Dashboard mode',
});

function fieldNames(fields: unknown): string {
  if (!Array.isArray(fields)) return '';
  const names = (fields as unknown[]).slice(0, MAX_FIELD_NAMES).map((f) => (typeof f === 'string' && Object.hasOwn(FIELD_LABELS, f) ? FIELD_LABELS[f]! : fieldText(f, 60)));
  const more = fields.length > MAX_FIELD_NAMES ? ` and ${fields.length - MAX_FIELD_NAMES} more` : '';
  return `Changed: ${names.join(', ')}${more}`;
}

/** The row's tool column and outcome column. */
function details(e: Record<string, unknown>): { tool: string; outcome: string } {
  switch (e.type) {
    case 'registration': {
      const t = e.tool as { name?: unknown } | null | undefined;
      return { tool: fieldText(typeof t === 'object' && t !== null ? t.name : undefined), outcome: e.thirdParty === true ? CALLER_SHORT['page-third-party'] : e.thirdParty === false ? CALLER_SHORT['page-first-party'] : '' };
    }
    case 'unregistration':
    case 'unwrapped-tool':
    case 'unwrapped-tool-resolved':
      return { tool: fieldText(e.name), outcome: '' };
    case 'registration-error':
      return { tool: fieldText(e.name), outcome: fieldText(e.error) };
    case 'call':
      return { tool: fieldText(e.tool), outcome: own(CALLER_SHORT, e.caller) ? CALLER_SHORT[e.caller] : '' };
    case 'result': {
      if (e.ok !== true) return { tool: '', outcome: 'Failed' };
      const out = fieldText(e.output, 80);
      return { tool: '', outcome: out === '' ? 'Succeeded' : `Succeeded: ${out}` };
    }
    case 'verdict':
    case 'verdict-compact': {
      const by = own(DECIDED_BY_LABELS, e.decidedBy) ? DECIDED_BY_LABELS[e.decidedBy] : undefined;
      const outcome = outcomeLabel(e.outcome);
      return { tool: fieldText(e.tool), outcome: by === undefined || outcome === '' ? outcome : `${outcome} (${by})` };
    }
    case 'approval-requested':
      return { tool: fieldText(e.tool), outcome: '' };
    case 'approval':
      return {
        tool: '',
        outcome: `${own(CHOICE_LABELS, e.choice) ? CHOICE_LABELS[e.choice]! : fieldText(e.choice)}${e.notRemembered === 'policy' ? ` (${NOT_REMEMBERED_TEXT})` : ''}`,
      };
    case 'form-submit':
      return { tool: fieldText(e.toolName), outcome: e.agentInvoked === true ? 'By the assistant' : 'Not by the assistant' };
    case 'firewall_inactive':
      return { tool: '', outcome: inactiveText(typeof e.reason === 'string' ? e.reason : '', typeof e.detail === 'string' ? e.detail : undefined).status };
    case 'kill-switch':
      // M4: the kill switch on means the tools are off, as the Sites section's "Tools on" says it.
      return { tool: '', outcome: `${e.on === true ? 'Tools turned off' : 'Tools turned on'} for ${fieldText(e.site)}` };
    case 'log-throttled': {
      // `dropped` counts rows the budget dropped and rows the store refused.
      const n = count(e.dropped);
      return { tool: '', outcome: n === null ? 'Later entries not recorded' : `${n} ${n === 1 ? 'entry' : 'entries'} not recorded` };
    }
    case 'tool-lied':
      return { tool: fieldText(e.name), outcome: `${fieldText(e.effect)}${e.ambiguous === true ? ' (possibly)' : ''}` };
    case 'decoy-hit':
      return {
        tool: fieldText(e.tool),
        outcome: e.via === 'canary' ? 'Its marker came back in a call' : own(CALLER_SHORT, e.caller) ? `Called by: ${CALLER_SHORT[e.caller]}` : 'Called',
      };
    case 'pins-reset': {
      const n = count(e.removed);
      if (e.site === null) return { tool: '', outcome: n === null ? 'Every site' : `Every site: ${n} forgotten` };
      return { tool: fieldText(e.tool), outcome: n === null ? '' : `${n} removed` };
    }
    case 'grants-revoke':
      return { tool: fieldText(e.key), outcome: '' };
    case 'settings-write':
    case 'settings-reset':
      return { tool: '', outcome: fieldNames(e.fields) };
    case 'pins-migrated': {
      if (e.discarded === true) return { tool: '', outcome: 'The old list could not be read and was removed' };
      const moved = count(e.migrated);
      const lost = count(e.dropped);
      return { tool: '', outcome: `${moved ?? 0} kept, ${lost ?? 0} not kept` };
    }
    case 'policy':
      return { tool: '', outcome: policyOutcome(e) };
    default:
      return { tool: '', outcome: '' };
  }
}

/** A `policy` row: the fields set (as the Policy section labels them) and how many have a problem. Never its values. */
function policyOutcome(e: Record<string, unknown>): string {
  const fields = Array.isArray(e.fields) ? (e.fields as unknown[]) : [];
  const names = fields.slice(0, MAX_FIELD_NAMES).map((f) => (typeof f === 'string' && Object.hasOwn(POLICY_FIELD_LABELS, f) ? POLICY_FIELD_LABELS[f as keyof typeof POLICY_FIELD_LABELS] : fieldText(f, 60)));
  const more = fields.length > MAX_FIELD_NAMES ? ` and ${fields.length - MAX_FIELD_NAMES} more` : '';
  const set = e.managed === true && names.length > 0 ? `Sets: ${names.join(', ')}${more}` : 'No policy in force';
  const n = Array.isArray(e.issues) ? e.issues.length : 0;
  return n === 0 ? set : `${set}; ${n === 1 ? '1 problem' : `${n} problems`}`;
}

/** One table row's cells. Pure; every page string through `shownInline`, cut to CELL_CHARS. Never throws. */
export function rowSummary(e: LogEvent): RowSummary {
  try {
    const r = e as unknown as Record<string, unknown>;
    // I2: the site key, as every other screen names a site; the origin is in the entry's details.
    const site = typeof r.origin === 'string' && r.origin !== '' ? shownInline(siteOfOrigin(r.origin) ?? r.origin, CELL_CHARS) : '';
    let d = { tool: '', outcome: '' };
    try {
      d = details(r);
    } catch {
      // a malformed row: its time, site and type still show
    }
    return { time: localTime(r.t), site, type: typeLabel(r.type), ...d };
  } catch {
    return { time: total(() => localTime((e as { t?: unknown }).t), ''), site: '', type: UNSHOWN_ROW, tool: '', outcome: '' };
  }
}
