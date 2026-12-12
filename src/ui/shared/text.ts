/**
 * Display text for the popup and approval pages. Pure. Every input may come from a page (tool
 * names, details, finding reasons): callers render the results as Preact text nodes only.
 */
import { CUT_MARK, headUnits, invisibleToken, visible } from '../../shared/args-text';
import { NOT_FAIL_OPEN_DETAILS, PARTIAL_CHECK_DETAILS } from '../../shared/constants';
import { invisiblePattern } from '../../shared/invisible';
import type { Finding } from '../../shared/types';

// The argument renderer is shared with the worker, which renders an approval's arguments itself.
export {
  ARG_HEAD_CHARS,
  ARG_KEY_CHARS,
  ARG_MAX_DEPTH,
  ARG_MAX_NODES,
  ARG_STRING_CHARS,
  ARG_TAIL_CHARS,
  ARGS_INCOMPLETE,
  ARGS_MAX_CHARS,
  ARGS_NOT_SHOWN,
  argsText,
  CUT_MARK,
  visible,
  type ArgsText,
} from '../../shared/args-text';
/** Short page-provided values (names, URLs, details, reasons) are cut to this length. */
export const SHORT_CHARS = 500;
/** Descriptions are cut to this length. */
export const DESCRIPTION_CHARS = 4000;

/** The footer of the popup and the dashboard. */
export const FOOTER_TEXT =
  'The firewall is tamper-evident, not tamper-proof: a hostile page can try to get around it, and the firewall reports what it notices. Nothing leaves your browser.';

export const NOT_RESPONDING = 'The firewall is not responding. If it has stopped, this call may run unchecked.';
export const POPUP_NOT_RESPONDING = 'The firewall is not responding.';
export const EXPIRED = 'This request has already been answered or has expired.';
/** Shown when the worker cut a call's arguments before sending them to the approval window. */
export const ARGS_TRUNCATED_BY_FIREWALL = 'This input was too large to show in full; the firewall cut it.';
export const APPROVALS_BLOCKED = 'Too many approval requests on this page; further requests are blocked.';

export function cut(s: string, max: number): string {
  return s.length > max ? headUnits(s, max) + CUT_MARK : s;
}

/** Also tab, newline and carriage return: for one-line cells, where they would collapse to spaces. */
const HIDDEN_INLINE = invisiblePattern();

/** `visible`, and tab, newline and carriage return as tokens too. */
export function visibleInline(text: string): string {
  return text.replace(HIDDEN_INLINE, invisibleToken);
}

/** Cut, then made visible: the safe form of a short page-provided value. */
export const shown = (s: string, max = SHORT_CHARS): string => visible(cut(s, max));
/** `shown` for one-line cells (site, tool, script URL). */
export const shownInline = (s: string, max = SHORT_CHARS): string => visibleInline(cut(s, max));

const asText = (x: unknown): string => (typeof x === 'string' ? x : x === undefined || x === null ? '' : String(x));

export interface InactiveText {
  /** The status line with the raw reason (the log and the entry details). */
  status: string;
  /** The popup's status line (M5): plain words, never the raw reason. */
  headline: string;
  /** One sentence on what it means. */
  explain: string;
  /** The tab is grey but its calls are still blocked (approval caps), not failing open. */
  blocking: boolean;
}

export const FAIL_OPEN = "Tool calls on this page run without the firewall's checks.";
/** FAIL_OPEN for a history (Fail-open history): what happened then, not what holds now. */
export const FAIL_OPEN_PAST = "Tool calls there ran without the firewall's checks.";
export const NOT_CHECKING = 'Not checking this page';
/** A stale frame's grey (not failing open): calls are still decided, and the frame reconnects. */
const STALE_HEADLINE = 'Part of this page is reconnecting to the firewall';
const STALE_TOP_HEADLINE = 'An earlier page in this tab is still sending messages';
/** The log could not be trimmed (not failing open): calls are still checked. */
const LOG_TRIM_HEADLINE = "The firewall's log could not be trimmed";
/** A grey where only some checks are off (PARTIAL_CHECK_DETAILS): calls are still decided by the rest. */
export const PARTIAL_HEADLINE = 'Some checks are off on this page';
/** The status line (log, entry details) of such a grey. */
export const PARTIAL_STATUS = 'Some checks off';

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
  'log-trim-failed': 'The firewall saved a log entry but could not remove old entries to keep the log within its size limit. It tries again with the next entry. Tool calls on this page are still checked.',
  'stale-top': 'An earlier page in this tab sent the firewall a late message, which it ignored. Tool calls on this page are still checked. This clears when this page next uses its tools, or when you reload it.',
  'unknown-registration': 'A tool was called that the firewall never saw registered.',
  'replay-truncated': 'Some tool registrations were lost when the firewall restarted; their calls are checked as unknown tools.',
  'relay-stopped': 'The firewall lost contact with part of this page for a while. Tool calls there in that time ran without its checks, and may still.',
  'queue-truncated': 'The firewall lost some reports from this page while it was out of contact. Tool calls there may not have been fully checked.',
  'decoy-restore-late': 'The firewall restarted and was slow to restore that a trap tool had been used on this page. Tool calls made in that moment may not have been blocked for it.',
  'calls-evicted': 'Too many tool calls were running on this page at once, so the firewall lost track of some of them. Their results and side effects were not checked.',
  'policy-not-read': "Your organization's settings had not been read yet when this page's tools were used. Your own settings applied to them; other checks still ran.",
  'liar store full': "The firewall's list of tools that changed data while saying they only read it is full. A tool that did so on this page is not remembered, so its later calls are not treated as suspect.",
  'pins-full':
    "The firewall remembers at most 200 tool versions (1 MB) per site, and this site has reached that. Some of its tools are not remembered, so a later change to them is not noticed. Other checks still run. You can forget this site's versions in Settings.",
  'pins-full-third-party':
    "Tools added by other websites' scripts on this site may use at most a quarter of its remembered tool versions (50 versions or 256 KB per site, 250 or 1 MB for a site and its subdomains), so that ordinary widgets from other websites leave room for the site's own tools. That is reached: some tools added by other websites' scripts on this site are not remembered, so a later change to them is not noticed. The site's own tools are still remembered. Other checks still run.",
  'pins-full-domain':
    'The firewall remembers at most 1,000 tool versions (4 MB), on at most 100 sites, for a site and its subdomains together, and that is reached. Some tools on this page are not remembered, so a later change to them is not noticed. Other checks still run. You can forget versions in Settings.',
  'pins-full-store':
    "The firewall's memory of tool versions is full for every site (10,000 versions, 32 MB or 2,000 sites in all). Tools on this page that it had not seen before are not remembered, so a later change to them is not noticed. Other checks still run. Forget versions in Settings to make room.",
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

/**
 * Status line and explanation for an inactive tab. Unknown reasons and details are shown raw, as
 * visible text. `failOpen`: the cause is known to fail open (StatusView.failOpen), so neither the
 * "still blocking" nor the "reconnects on its own" wording is used, whatever the detail says.
 */
export function inactiveText(reason: unknown, detail?: unknown, opts: { failOpen?: boolean } = {}): InactiveText {
  const r = asText(reason) || 'unknown';
  const d = asText(detail);
  if (opts.failOpen !== true && r === 'engine-error' && APPROVAL_CAP_DETAILS.has(d)) {
    return { status: APPROVALS_BLOCKED, headline: APPROVALS_BLOCKED, explain: "The firewall is still on: this page's calls that need approval are blocked until it is reloaded.", blocking: true };
  }
  const partial = opts.failOpen !== true && r === 'engine-error' && PARTIAL_CHECK_DETAILS.has(d);
  const status = partial ? PARTIAL_STATUS : opts.failOpen !== true && r === 'engine-error' && d === 'log-trim-failed' ? LOG_TRIM_HEADLINE : `Not checking (${shown(r)})`;
  const stale = opts.failOpen !== true && r === 'engine-error';
  const headline = partial ? PARTIAL_HEADLINE : stale && d === 'stale-frame' ? STALE_HEADLINE : stale && d === 'stale-top' ? STALE_TOP_HEADLINE : stale && d === 'log-trim-failed' ? LOG_TRIM_HEADLINE : NOT_CHECKING;
  const base = Object.hasOwn(REASONS, r) ? REASONS[r]! : `The firewall stopped checking this page. ${FAIL_OPEN}`;
  let explain = base;
  if (d !== '') {
    const trusted = opts.failOpen !== true || !NOT_FAIL_OPEN_DETAILS.has(d);
    const known = !trusted ? null : Object.hasOwn(DETAILS, d) ? DETAILS[d]! : formDetail(d);
    explain = known ?? `${base} Detail: ${shown(d)}`;
  }
  return { status, headline, explain, blocking: false };
}

/** The "Why" line for one finding. */
export function findingText(f: Finding): string {
  const reason = shown(typeof f.reason === 'string' ? f.reason : '');
  if (f.kind === 'canary-echo') return 'It repeats a marker the firewall put in an earlier suspicious tool output. An assistant may be passing that output along.';
  if (f.kind === 'incomplete-input') {
    const sentence = "The firewall could not read all of this call's input.";
    return reason === '' ? sentence : `${sentence} (${reason})`;
  }
  return reason === '' ? shown(asText(f.kind)) : reason;
}

/** `m:ss`, never below 0:00. */
export function countdown(msLeft: number): string {
  const total = Number.isFinite(msLeft) && msLeft > 0 ? Math.ceil(msLeft / 1000) : 0;
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}
