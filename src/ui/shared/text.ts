/**
 * Display text for the popup and approval pages. Pure. Every input may come from a page (tool
 * names, details, finding reasons): callers render the results as Preact text nodes only.
 */
import { invisiblePattern } from '../../shared/invisible';
import type { Finding } from '../../shared/types';

export const CUT_MARK = '… (cut)';
/** Short page-provided values (names, URLs, details, reasons) are cut to this length. */
export const SHORT_CHARS = 500;
/** Descriptions are cut to this length. */
export const DESCRIPTION_CHARS = 4000;

export const NOT_RESPONDING = 'The firewall is not responding. If it has stopped, this call may run unchecked.';
export const POPUP_NOT_RESPONDING = 'The firewall is not responding.';
export const EXPIRED = 'This request has already been answered or has expired.';
export const APPROVALS_BLOCKED = 'Too many approval requests on this page; further requests are blocked.';

/** The first `n` UTF-16 units of `s`, one fewer if that would split a surrogate pair. */
function headUnits(s: string, n: number): string {
  if (n <= 0) return '';
  const c = s.charCodeAt(n - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

export function cut(s: string, max: number): string {
  return s.length > max ? headUnits(s, max) + CUT_MARK : s;
}

/** Invisible and bidi characters, except tab and newline (which a `<pre>` shows as they are). */
const HIDDEN = invisiblePattern([0x09, 0x0a]);

/**
 * Shows every invisible, control or bidi character as a token like ⟨U+202E⟩, so text cannot
 * reorder itself, hide characters, or make two different strings look the same.
 */
export function visible(text: string): string {
  return text.replace(HIDDEN, token);
}

/** Also tab, newline and carriage return: for one-line cells, where they would collapse to spaces. */
const HIDDEN_INLINE = invisiblePattern();
const token = (ch: string): string => `⟨U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`;

/** `visible`, and tab, newline and carriage return as tokens too. */
export function visibleInline(text: string): string {
  return text.replace(HIDDEN_INLINE, token);
}

/** Cut, then made visible: the safe form of a short page-provided value. */
export const shown = (s: string, max = SHORT_CHARS): string => visible(cut(s, max));
/** `shown` for one-line cells (site, tool, script URL). */
export const shownInline = (s: string, max = SHORT_CHARS): string => visibleInline(cut(s, max));

const asText = (x: unknown): string => (typeof x === 'string' ? x : x === undefined || x === null ? '' : String(x));

export interface InactiveText {
  /** The status line. */
  status: string;
  /** One sentence on what it means. */
  explain: string;
  /** The tab is grey but its calls are still blocked (approval caps), not failing open. */
  blocking: boolean;
}

const FAIL_OPEN = "Tool calls on this page run without the firewall's checks.";

const REASONS: Record<string, string> = {
  timeout: `The firewall did not answer in time. ${FAIL_OPEN}`,
  channel: `A frame on this page could not reach the firewall. ${FAIL_OPEN}`,
  rules: `The firewall's rules could not be read. ${FAIL_OPEN}`,
  'hook-error': `The firewall's page script failed. ${FAIL_OPEN}`,
  'stack-tampered': `This page changed how scripts are traced, so the firewall cannot tell who calls its tools. ${FAIL_OPEN}`,
  'engine-error': `The firewall hit an internal error. ${FAIL_OPEN}`,
};

const DETAILS: Record<string, string> = {
  'stale-frame': 'A frame on this page is out of date with the firewall; it reconnects on its own.',
  'unknown-registration': 'A tool was called that the firewall never saw registered.',
  'replay-truncated': 'Some tool registrations were lost when the firewall restarted; their calls are checked as unknown tools.',
};

const APPROVAL_CAP_DETAILS = new Set(['approvals-cancelled', 'approvals-capped', 'approvals-rate']);

function formDetail(detail: string): string | null {
  const colon = detail.indexOf(':');
  if (colon < 0) return null;
  const kind = detail.slice(0, colon);
  const name = `"${shown(detail.slice(colon + 1))}"`;
  if (kind === 'form-raced') return `The form tool ${name} was submitted before the firewall could check it.`;
  if (kind === 'form-respondwith') return `The form tool ${name} answered in a way the firewall could not check.`;
  return null;
}

/** engine-error details that grey the tab without failing open (engine.ts NOT_FAIL_OPEN_DETAILS). */
const NOT_FAIL_OPEN_DETAILS = new Set([...APPROVAL_CAP_DETAILS, 'stale-frame']);

/**
 * Status line and explanation for an inactive tab. Unknown reasons and details are shown raw, as
 * visible text. `failOpen`: the cause is known to fail open (StatusView.failOpen), so neither the
 * "still blocking" nor the "reconnects on its own" wording is used, whatever the detail says.
 */
export function inactiveText(reason: unknown, detail?: unknown, opts: { failOpen?: boolean } = {}): InactiveText {
  const r = asText(reason) || 'unknown';
  const d = asText(detail);
  if (opts.failOpen !== true && r === 'engine-error' && APPROVAL_CAP_DETAILS.has(d)) {
    return { status: APPROVALS_BLOCKED, explain: "The firewall is still on: this page's calls that need approval are blocked until it is reloaded.", blocking: true };
  }
  const status = `Inactive: ${shown(r)}`;
  const base = Object.hasOwn(REASONS, r) ? REASONS[r]! : `The firewall stopped checking this page. ${FAIL_OPEN}`;
  let explain = base;
  if (d !== '') {
    const trusted = opts.failOpen !== true || !NOT_FAIL_OPEN_DETAILS.has(d);
    const known = !trusted ? null : Object.hasOwn(DETAILS, d) ? DETAILS[d]! : formDetail(d);
    explain = known ?? `${base} Detail: ${shown(d)}`;
  }
  return { status, explain, blocking: false };
}

/** The "Why" line for one finding. */
export function findingText(f: Finding): string {
  const reason = shown(typeof f.reason === 'string' ? f.reason : '');
  if (f.kind === 'incomplete-input') {
    const sentence = "The firewall could not read all of this call's input.";
    return reason === '' ? sentence : `${sentence} (${reason})`;
  }
  return reason === '' ? shown(asText(f.kind)) : reason;
}

/** A string value longer than this (in code points) is shown as its head and tail only. */
export const ARG_STRING_CHARS = 2000;
export const ARG_HEAD_CHARS = 1500;
export const ARG_TAIL_CHARS = 300;
export const ARG_KEY_CHARS = 100;
export const ARG_MAX_DEPTH = 8;
export const ARG_MAX_NODES = 500;
/** Hard ceiling on the whole text (the `<pre>` scrolls below it). */
export const ARGS_MAX_CHARS = 20_000;
export const ARGS_INCOMPLETE = 'This call has more input than can be shown. Deny if unsure.';

export interface ArgsText {
  text: string;
  /** Some of the input is not shown (a cut string or key, node or length limit): the page shows ARGS_INCOMPLETE. */
  incomplete: boolean;
}

/** A string value: whole, or head and tail around a count, cut on code points. `cut` is set if cut. */
function stringValue(s: string, cutFlag: { cut: boolean }): string {
  if (s.length <= ARG_STRING_CHARS) return JSON.stringify(s); // UTF-16 length ≥ code points
  const cps = Array.from(s);
  if (cps.length <= ARG_STRING_CHARS) return JSON.stringify(s);
  cutFlag.cut = true;
  const head = cps.slice(0, ARG_HEAD_CHARS).join('');
  const tail = cps.slice(cps.length - ARG_TAIL_CHARS).join('');
  return `${JSON.stringify(head)} … (${cps.length - ARG_HEAD_CHARS - ARG_TAIL_CHARS} characters not shown) … ${JSON.stringify(tail)}`;
}

function keyText(k: string, cutFlag: { cut: boolean }): string {
  const cps = k.length <= ARG_KEY_CHARS ? null : Array.from(k);
  if (cps === null || cps.length <= ARG_KEY_CHARS) return JSON.stringify(k);
  cutFlag.cut = true;
  return `${JSON.stringify(cps.slice(0, ARG_KEY_CHARS).join(''))}… (${cps.length - ARG_KEY_CHARS} more characters)`;
}

/**
 * Arguments pretty-printed for a `<pre>`, JSON-like, in the caller's order. Each string is cut on
 * its own, head and tail kept, so one padded string cannot push other fields out of view. Keys are
 * shown up to ARG_MAX_NODES values, ARG_MAX_DEPTH levels and ARGS_MAX_CHARS characters of text in
 * all: past the node cap the rest is counted as "more fields not shown", past the character cap the
 * text is cut, so many or long keys can still hide later fields. Any cut sets `incomplete` (the page
 * then warns). Invisible characters are made visible. Never throws.
 */
export function argsText(args: unknown): ArgsText {
  if (args === undefined) return { text: '(no arguments)', incomplete: false };
  let nodes = 0;
  let skipped = 0;
  let length = 0;
  let over = false;
  const cutFlag = { cut: false };
  const out: string[] = [];
  const emit = (s: string): void => {
    if (over) return;
    if (length + s.length > ARGS_MAX_CHARS) {
      out.push(headUnits(s, ARGS_MAX_CHARS - length), CUT_MARK);
      over = true;
      return;
    }
    out.push(s);
    length += s.length;
  };
  const ancestors = new Set<object>();

  const walk = (v: unknown, depth: number, indent: string): void => {
    nodes++;
    if (typeof v === 'string') return emit(stringValue(v, cutFlag));
    if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return emit(String(v));
    if (v === null) return emit('null');
    if (typeof v !== 'object') return emit(String(v));
    if (ancestors.has(v)) return emit('⟨circular⟩');
    if (depth >= ARG_MAX_DEPTH) return emit('⟨nested⟩');
    const isArray = Array.isArray(v);
    const plain = isArray || Object.prototype.toString.call(v) === '[object Object]';
    if (!plain) return emit(v instanceof Date ? `⟨date ${Number.isNaN(v.getTime()) ? 'invalid' : v.toISOString()}⟩` : `⟨${Object.prototype.toString.call(v).slice(8, -1)}⟩`);
    const keys = isArray ? null : Object.keys(v);
    const size = isArray ? (v as unknown[]).length : keys!.length;
    const [open, close] = isArray ? ['[', ']'] : ['{', '}'];
    if (size === 0) return emit(open + close);
    ancestors.add(v);
    emit(`${open}\n`);
    const inner = `${indent}  `;
    for (let i = 0; i < size; i++) {
      if (over) break;
      if (nodes >= ARG_MAX_NODES) {
        skipped += size - i;
        break;
      }
      emit(inner);
      if (keys) emit(`${keyText(keys[i]!, cutFlag)}: `);
      walk(isArray ? (v as unknown[])[i] : (v as Record<string, unknown>)[keys![i]!], depth + 1, inner);
      emit(i < size - 1 ? ',\n' : '\n');
    }
    emit(`${indent}${close}`);
    ancestors.delete(v);
  };

  try {
    walk(args, 0, '');
  } catch {
    return { text: '(arguments could not be shown)', incomplete: true };
  }
  if (skipped > 0) emit(`\n… ${skipped} more fields not shown`);
  return { text: visible(out.join('')), incomplete: skipped > 0 || over || cutFlag.cut };
}

/** `m:ss`, never below 0:00. */
export function countdown(msLeft: number): string {
  const total = Number.isFinite(msLeft) && msLeft > 0 ? Math.ceil(msLeft / 1000) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
