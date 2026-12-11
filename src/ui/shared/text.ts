/**
 * Display text for the popup and approval pages. Pure. Every input may come from a page (tool
 * names, details, finding reasons): callers render the results as Preact text nodes only.
 */
import type { Finding } from '../../shared/types';

export const CUT_MARK = '… (cut)';
/** Pretty-printed arguments are cut to this length. */
export const ARGS_CHARS = 2000;
/** Short page-provided values (names, URLs, details, reasons) are cut to this length. */
export const SHORT_CHARS = 500;
/** Descriptions are cut to this length. */
export const DESCRIPTION_CHARS = 4000;

export const NOT_RESPONDING = 'The firewall is not responding. The request will be denied when it times out.';
export const EXPIRED = 'This request has already been answered or has expired.';
export const APPROVALS_BLOCKED = 'Too many approval requests on this page; further requests are blocked.';

export function cut(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + CUT_MARK : s;
}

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
  const name = `"${cut(detail.slice(colon + 1), SHORT_CHARS)}"`;
  if (kind === 'form-raced') return `The form tool ${name} was submitted before the firewall could check it.`;
  if (kind === 'form-respondwith') return `The form tool ${name} answered in a way the firewall could not check.`;
  return null;
}

/** Status line and explanation for an inactive tab. Unknown reasons and details are shown raw, as text. */
export function inactiveText(reason: unknown, detail?: unknown): InactiveText {
  const r = asText(reason) || 'unknown';
  const d = asText(detail);
  if (r === 'engine-error' && APPROVAL_CAP_DETAILS.has(d)) {
    return { status: APPROVALS_BLOCKED, explain: "The firewall is still on: this page's calls that need approval are blocked until it is reloaded.", blocking: true };
  }
  const status = `Inactive: ${cut(r, SHORT_CHARS)}`;
  const base = Object.hasOwn(REASONS, r) ? REASONS[r]! : `The firewall stopped checking this page. ${FAIL_OPEN}`;
  let explain = base;
  if (d !== '') {
    const known = Object.hasOwn(DETAILS, d) ? DETAILS[d]! : formDetail(d);
    explain = known ?? `${base} Detail: ${cut(d, SHORT_CHARS)}`;
  }
  return { status, explain, blocking: false };
}

/** The "Why" line for one finding. */
export function findingText(f: Finding): string {
  const reason = cut(asText(typeof f.reason === 'string' ? f.reason : ''), SHORT_CHARS);
  if (f.kind === 'incomplete-input') {
    const sentence = "The firewall could not read all of this call's input.";
    return reason === '' ? sentence : `${sentence} (${reason})`;
  }
  return reason === '' ? cut(asText(f.kind), SHORT_CHARS) : reason;
}

/** Arguments pretty-printed for a `<pre>`, cut at ARGS_CHARS. Never throws. */
export function argsText(args: unknown): string {
  if (args === undefined) return '(no arguments)';
  let s: string;
  try {
    s = typeof args === 'bigint' ? String(args) : (JSON.stringify(args, null, 2) ?? String(args));
  } catch {
    return '(arguments could not be shown)';
  }
  return cut(s, ARGS_CHARS);
}

/** `m:ss`, never below 0:00. */
export function countdown(msLeft: number): string {
  const total = Number.isFinite(msLeft) && msLeft > 0 ? Math.ceil(msLeft / 1000) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
