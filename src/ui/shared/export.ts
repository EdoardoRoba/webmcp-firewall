/**
 * Exporters: the audit log as JSON or CSV, a scan report as JSON or Markdown, the person's rules as
 * a rules v1 file. Everything here is pure except `exportLog`, which pulls log pages through the
 * page API. The files are full of text that web pages wrote, so each format is made safe to open in
 * the program it is meant for:
 *
 * - CSV (spreadsheets): every cell quoted, quotes doubled. A cell whose first character other than
 *   whitespace (spreadsheet apps trim it) is `=`, `+`, `-`, `@`, their full-width or small forms,
 *   or the minus sign U+2212, or that starts with tab or CR, gets a leading `'`, so no formula or DDE call runs. Then every control
 *   character but LF (tab and CR included), every bidi, zero-width or other invisible character and
 *   every lone surrogate is written as a token like ⟨U+202E⟩, so a cell cannot hide or reorder its
 *   content; LF stays, inside the quotes. Rows end in CRLF (RFC 4180). The file starts with a UTF-8
 *   BOM: Excel reads UTF-8 only with one, and other readers skip it.
 * - Markdown (viewers): `mdText` on every page string (see there).
 * - JSON (text editors, other tools): an envelope with `"untrusted": true` and UNTRUSTED_NOTE.
 *   Rows are written exactly as stored (`JSON.stringify`: NaN and Infinity become null, as JSON
 *   has no form for them). A row that cannot be written (a cycle, a BigInt) becomes
 *   `{"unreadable": true, "seq": n}`, never a missing file. A `__proto__` key in a row is written
 *   as a key; `JSON.parse` reads it back as an own data property.
 *
 * Log exports are bounded: the parts are built one row at a time (an array of strings for a Blob)
 * and stop before EXPORT_MAX_BYTES UTF-8 bytes, with CUT_NOTE. The log keeps changing while it is
 * read page by page (SNAPSHOT_NOTE). Every log file ends with how it ended (`complete`, `end`, and
 * a last CSV line), so a short file never passes for a complete one.
 */
import { LOG_PAGE_MAX, type LogCursor, type LogEvent, type LogFilter, type LogPage } from '../../engine/log';
import type { RuleSet } from '../../engine/rules';
import { siteKey } from '../../engine/rules';
import type { ScanReport } from '../../engine/scan';
import { invisibleToken } from '../../shared/args-text';
import { invisiblePattern } from '../../shared/invisible';
import type { FirewallApi } from './api';
import { visibleInline } from './text';

export const UNTRUSTED_NOTE = 'Strings in this file come from web pages and are untrusted. Do not open them as HTML or run them.';
export const SNAPSHOT_NOTE =
  'The log was read page by page, newest first, while the firewall kept running: entries written or removed during the export may be missing, and entries written after it started are not included.';
export const EXPORT_MAX_BYTES = 52_428_800;
export const CUT_NOTE = 'export cut at 50 MiB; narrow the filter';
export const READ_FAILED_NOTE = 'the log could not be read to the end; this file is incomplete';
export const COMPLETE_NOTE = 'complete';
export const CSV_COLUMNS = ['seq', 'time', 'type', 'tabId', 'origin', 'tool', 'caller', 'outcome', 'decidedBy', 'reason', 'details'] as const;
/** The UTF-8 byte order mark that starts a CSV export. */
export const CSV_BOM = String.fromCharCode(0xfeff);
/** Bytes kept free for the end of a file (its last line or the envelope's end). */
const END_RESERVE_BYTES = 2048;

export type LogEnd = 'complete' | 'cut' | 'read-failed';
const END_NOTES: Record<LogEnd, string> = { complete: COMPLETE_NOTE, cut: CUT_NOTE, 'read-failed': READ_FAILED_NOTE };

// ---- text --------------------------------------------------------------------------------------

/** UTF-8 length of `s` as a Blob writes it: a lone surrogate becomes U+FFFD (3 bytes). */
export function utf8Bytes(s: string): number {
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4;
      i++;
    } else n += 3;
  }
  return n;
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
const surrogateToken = (ch: string): string => `⟨U+${ch.charCodeAt(0).toString(16).toUpperCase()}⟩`;
const withoutLoneSurrogates = (s: string): string => s.replace(LONE_SURROGATE, surrogateToken);

/** JSON of `v`, or null when it has none (undefined, a function) or cannot be written (a cycle, a BigInt, too deep). */
function jsonOf(v: unknown, indent?: number): string | null {
  try {
    return JSON.stringify(v, null, indent) ?? null;
  } catch {
    return null;
  }
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

// ---- CSV ---------------------------------------------------------------------------------------

/** A tab or CR first. */
const STARTS_TAB_CR = /^[\t\r]/;
/** Whitespace (as spreadsheets trim it), then a sign that starts a formula: ASCII, full width, small form, or the minus sign. */
const FORMULA_SIGN = /^\s*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20\uFE66\uFE62\uFE63\uFE6B\u2212]/;
/** Every invisible or control character. */
const INVISIBLE = invisiblePattern();
/** Every invisible or control character but LF. */
const CSV_HIDDEN = invisiblePattern([0x0a]);

/** Whether a spreadsheet could take the cell as a formula: also behind invisible characters it might drop. */
const formulaLike = (s: string): boolean => STARTS_TAB_CR.test(s) || FORMULA_SIGN.test(s) || FORMULA_SIGN.test(s.replace(INVISIBLE, ''));

function cellText(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v === undefined || v === null) return '';
  if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return String(v);
  return jsonOf(v) ?? '';
}

/** One CSV cell; see the file comment. */
export function csvCell(v: unknown): string {
  let s = cellText(v);
  if (formulaLike(s)) s = `'${s}`;
  s = withoutLoneSurrogates(s.replace(CSV_HIDDEN, invisibleToken));
  return `"${s.replace(/"/g, '""')}"`;
}

export function csvHeader(): string {
  return CSV_COLUMNS.map(csvCell).join(',');
}

function timeText(t: unknown): unknown {
  if (typeof t !== 'number' || !Number.isFinite(t)) return t;
  try {
    return new Date(t).toISOString();
  } catch {
    return t;
  }
}

/** The fields shown in their own columns (taken out of `details`). */
const COLUMN_FIELDS = ['seq', 't', 'type', 'tabId', 'origin', 'caller', 'outcome', 'decidedBy', 'reason'];

/** One row, total on anything: a field in a column of its own leaves `details`, which is the JSON of the rest. */
export function csvRow(e: LogEvent): string {
  const o: Record<string, unknown> = isObj(e) ? e : {};
  // fromEntries defines own data properties: a `__proto__` key stays a key (an assignment would set the prototype).
  const rest: Record<string, unknown> = Object.fromEntries(Object.entries(o).filter(([k]) => !COLUMN_FIELDS.includes(k)));
  // The tool: its name, from whichever field the row type uses; a definition object stays in details.
  let tool: unknown = '';
  if (typeof o.tool === 'string') {
    tool = o.tool;
    delete rest.tool;
  } else if (isObj(o.tool) && typeof o.tool.name === 'string') tool = o.tool.name;
  else if (typeof o.toolName === 'string') {
    tool = o.toolName;
    delete rest.toolName;
  } else if (typeof o.name === 'string') {
    tool = o.name;
    delete rest.name;
  }
  const details = isObj(e) ? (Object.keys(rest).length === 0 ? '' : (jsonOf(rest) ?? '{"unreadable":true}')) : (jsonOf(e) ?? '');
  const cells = [o.seq, timeText(o.t), o.type, o.tabId, o.origin, tool, o.caller, o.outcome, o.decidedBy, o.reason, details];
  return cells.map(csvCell).join(',');
}

/** The last line of a CSV export: how it ended. */
export function csvEnd(end: LogEnd): string {
  return csvCell(end === 'complete' ? `end: ${COMPLETE_NOTE}. ${SNAPSHOT_NOTE}` : `end: ${END_NOTES[end]}`);
}

// ---- JSON --------------------------------------------------------------------------------------

/** The envelope up to the opening of `events`. */
export function logJsonHead(meta: { exportedAt: number; filter: LogFilter }): string {
  const head = {
    format: 'webmcp-firewall.log',
    version: 1,
    untrusted: true,
    note: UNTRUSTED_NOTE,
    snapshot: SNAPSHOT_NOTE,
    exportedAt: meta.exportedAt,
    filter: meta.filter,
  };
  const json = jsonOf(head) ?? jsonOf({ ...head, filter: null })!;
  return `${json.slice(0, -1)},"events":[`;
}

/** One row as JSON, or the unreadable marker. */
export function eventJson(e: unknown): string {
  const json = jsonOf(e);
  if (json !== null) return json;
  const seq = isObj(e) && typeof e.seq === 'number' && Number.isFinite(e.seq) ? e.seq : null;
  return JSON.stringify(seq === null ? { unreadable: true } : { unreadable: true, seq });
}

/** The envelope after the last row. */
export function logJsonTail(end: LogEnd): string {
  return `\n],"complete":${end === 'complete'},"end":${JSON.stringify(end)},"endNote":${JSON.stringify(END_NOTES[end])}}\n`;
}

/** A whole JSON log file of `events` (one row per part). */
export function logJsonParts(events: Iterable<LogEvent>, meta: { exportedAt: number; filter: LogFilter; end?: LogEnd }): string[] {
  const parts = [logJsonHead(meta)];
  let first = true;
  for (const e of events) {
    parts.push(`${first ? '\n' : ',\n'}${eventJson(e)}`);
    first = false;
  }
  parts.push(logJsonTail(meta.end ?? 'complete'));
  return parts;
}

/** Exactly the rules v1 file (format, version, rules), 2-space indent. */
export function rulesJson(r: RuleSet): string {
  return JSON.stringify({ format: 'webmcp-firewall.rules', version: 1, rules: r.rules }, null, 2);
}

/** A scan report as JSON, labelled untrusted with the note. Total. */
export function scanJson(r: ScanReport): string {
  const o: Record<string, unknown> = isObj(r) ? r : {};
  const { format, version, untrusted: _u, ...rest } = o;
  void _u;
  const doc = { format: format ?? 'webmcp-firewall.scan', version: version ?? 1, untrusted: true, note: UNTRUSTED_NOTE, ...rest };
  return jsonOf(doc, 2) ?? JSON.stringify({ format: 'webmcp-firewall.scan', version: 1, untrusted: true, note: UNTRUSTED_NOTE, unreadable: true }, null, 2);
}

// ---- Markdown ----------------------------------------------------------------------------------

/** Every ASCII punctuation character but & < > (written as entities): CommonMark lets each be escaped. */
const MD_PUNCTUATION = /[!"#$%'()*+,\-./:;=?@[\\\]^_`{|}~]/g;

/**
 * A page string as Markdown text that renders as exactly that text, on one line. Invisible and
 * control characters and lone surrogates become ⟨U+XXXX⟩ tokens (newlines too: `visibleInline`
 * leaves none to turn into spaces, so a value cannot end a table row or a list item); `&`, `<`,
 * `>` become entities (no HTML, no `<…>` autolink); every other ASCII punctuation character is
 * backslash-escaped (no link, image, emphasis, heading, list, code span or fence, table border,
 * math). GFM also links bare `https://…`, `www.…` and `a@b.c` with no punctuation at all, so
 * those are defanged first, visibly: `://` → `[:]//`, every `www.` (any case, whatever is before
 * it) → `www[.]`, `@` → `[@]`.
 */
export function mdText(s: string): string {
  const text = typeof s === 'string' ? s : cellText(s);
  return withoutLoneSurrogates(visibleInline(text))
    .replace(/:\/\//g, '[:]//')
    .replace(/(www)\./gi, '$1[.]')
    .replace(/@/g, '[@]')
    .replace(MD_PUNCTUATION, '\\$&')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const md = (x: unknown): string => mdText(cellText(x));

function findingsText(fs: unknown): string {
  const reasons = arr(fs).map((f) => (isObj(f) ? (typeof f.reason === 'string' && f.reason !== '' ? f.reason : cellText(f.kind)) : ''));
  return reasons.filter((r) => r !== '').map(mdText).join('; ');
}

/** What a cut scan report says, in the dashboard and in Markdown. */
export const SCAN_INCOMPLETE = 'This report is not complete.';

/**
 * Where a scanned tool comes from, in words (the dashboard and the Markdown export): from this
 * site; from another website only when its owner script is an http(s) URL on another site than the
 * report's; otherwise (another extension, an opaque document, no script known, or a script on this
 * site the engine still counts as third-party) not from this site's own scripts.
 */
export function scanPartyText(tool: unknown, site: unknown): string {
  const t = isObj(tool) ? tool : {};
  if (t.party === 'first') return 'From this site';
  if (typeof t.ownerScript === 'string') {
    try {
      const u = new URL(t.ownerScript);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && siteKey(u.origin) !== site) return 'From another website';
    } catch {
      // not a URL
    }
  }
  return "Not from this site's own scripts";
}

/** A scan report as Markdown: every value from the report goes through `mdText`. Total. */
export function scanMarkdown(r: ScanReport): string {
  const o: Record<string, unknown> = isObj(r) ? r : {};
  const tools = arr(o.tools).map((t) => (isObj(t) ? t : {}));
  const out: string[] = ['# WebMCP Firewall scan report', '', UNTRUSTED_NOTE, ''];
  out.push(`- Site: ${md(o.site)}`, `- Origin: ${md(o.origin)}`, `- Scanned at: ${md(timeText(o.at))}`, `- Protection level: ${md(o.preset)}`, `- Status: ${md(o.status)}`);
  if (o.truncated === true) out.push(`- ${SCAN_INCOMPLETE}`);
  out.push('', `## Tools (${tools.length})`, '');
  if (tools.length === 0) out.push('No tools.');
  else {
    out.push('| # | Tool | Party | Owner script | Findings |', '|---|---|---|---|---|');
    tools.forEach((t, i) => out.push(`| ${i + 1} | ${md(t.name)} | ${mdText(scanPartyText(t, o.site))} | ${md(t.ownerScript)} | ${findingsText(t.findings)} |`));
    out.push('', '## Tool descriptions', '');
    tools.forEach((t, i) => out.push(`${i + 1}. ${md(t.name)}: ${md(t.description)}`));
  }
  const unwrapped = arr(o.unwrapped);
  out.push('', '## Tools the firewall could not wrap', '');
  out.push(...(unwrapped.length === 0 ? ['None.'] : unwrapped.map((n) => `- ${md(n)}`)));
  const forms = arr(o.forms);
  out.push('', '## Form tools', '');
  out.push(...(forms.length === 0 ? ['None.'] : forms.map((f) => `- ${md(isObj(f) ? f.name : f)}${isObj(f) && f.guarded === true ? ' (guarded)' : ''}`)));
  const notes = arr(o.notes);
  if (notes.length > 0) out.push('', '## Notes', '', ...notes.map((n) => `- ${md(n)}`));
  out.push('');
  return out.join('\n');
}

// ---- the log walk ------------------------------------------------------------------------------

export interface LogExport {
  parts: string[];
  /** Rows written. */
  events: number;
  /** Stopped at EXPORT_MAX_BYTES. */
  cut: boolean;
  /** Every page was read to the end of the log. */
  complete: boolean;
  /** A page could not be read: the parts end with READ_FAILED_NOTE. */
  failed: boolean;
  /** Cancelled: no parts. */
  cancelled: boolean;
}

export interface ExportOptions {
  exportedAt?: number;
  /** Rows read so far, after each page. */
  onProgress?(events: number): void;
  /** Checked before each page and after it: true stops the walk with nothing kept. */
  isCancelled?(): boolean;
}

const isCursor = (c: unknown): c is LogCursor => isObj(c) && Number.isFinite(c.t) && Number.isFinite(c.seq);
const isPage = (p: unknown): p is LogPage => isObj(p) && Array.isArray(p.events) && (p.next === null || isCursor(p.next));
/** Whether `next` is strictly older than `before` (by time, then seq): the walk only ever moves back. */
const olderThan = (next: LogCursor, before: LogCursor | undefined): boolean => before === undefined || next.t < before.t || (next.t === before.t && next.seq < before.seq);

/**
 * Pulls the log, LOG_PAGE_MAX rows a page, newest first, until `next` is null, a page fails, the
 * next row would pass EXPORT_MAX_BYTES, or it is cancelled. A page whose `next` cursor is not
 * strictly older than the last `before` (time, then seq) counts as failed (never a loop).
 */
export async function exportLog(api: FirewallApi, filter: LogFilter, format: 'json' | 'csv', opts: ExportOptions = {}): Promise<LogExport> {
  const cancelled = (): boolean => opts.isCancelled?.() === true;
  const parts: string[] = [format === 'json' ? logJsonHead({ exportedAt: opts.exportedAt ?? Date.now(), filter }) : `${CSV_BOM}${csvHeader()}\r\n`];
  let bytes = utf8Bytes(parts[0]!);
  let events = 0;
  let before: LogCursor | undefined;
  let end: LogEnd = 'complete';
  walk: for (;;) {
    if (cancelled()) break;
    let page: unknown;
    try {
      page = await api.logPage(before === undefined ? { ...filter, pageSize: LOG_PAGE_MAX } : { ...filter, pageSize: LOG_PAGE_MAX, before });
    } catch {
      page = undefined;
    }
    if (cancelled()) break;
    if (!isPage(page)) {
      end = 'read-failed';
      break;
    }
    for (const e of page.events.slice(0, LOG_PAGE_MAX)) {
      const line = format === 'json' ? `${events === 0 ? '\n' : ',\n'}${eventJson(e)}` : `${csvRow(e)}\r\n`;
      const b = utf8Bytes(line);
      if (bytes + b + END_RESERVE_BYTES > EXPORT_MAX_BYTES) {
        end = 'cut';
        break walk;
      }
      parts.push(line);
      bytes += b;
      events++;
    }
    opts.onProgress?.(events);
    if (page.next === null) break;
    if (!olderThan(page.next, before)) {
      end = 'read-failed';
      break;
    }
    before = page.next;
  }
  if (cancelled()) return { parts: [], events, cut: false, complete: false, failed: false, cancelled: true };
  parts.push(format === 'json' ? logJsonTail(end) : `${csvEnd(end)}\r\n`);
  return { parts, events, cut: end === 'cut', complete: end === 'complete', failed: end === 'read-failed', cancelled: false };
}
