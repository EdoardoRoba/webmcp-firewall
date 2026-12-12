/**
 * Scan reports (milestone 2): a read-only description of the tools a tab exposes right now and what
 * the firewall thinks of each, for the dashboard to show and export.
 *
 * `buildScanReport` is pure: no storage, no chrome.*, no clock, and it never throws. The engine
 * gathers its input (`Engine.scanInput`) without changing any protection state; the page API stores
 * the report (`ScanStore`, which refuses a report over SCAN_MAX_JSON_BYTES, so the report is built to
 * fit).
 *
 * Every string in a report comes from a web page (names, titles, descriptions, annotations, script
 * URLs, finding texts that name tools): each is cut, names and titles also cleaned of control and
 * bidi characters; annotations keep plain JSON data only, bounded. Descriptions are the original
 * text, cut (invisible characters kept: they are evidence, and pages render text visibly). A
 * report holds the site and the top origin only, and owner scripts as origin + path: never a page
 * path, a query or a fragment (they can hold personal data).
 */
import { headUnits } from '../shared/args-text';
import type { Finding, PresetName } from '../shared/types';
import type { TabStatus } from './badge';
import { checkConsequential, checkDirective, checkLiar, checkPin, checkThirdPartyLookalike, type CallContext } from './checks';
import { cleanText } from './engine';
import { SCAN_REPORT_MAX_BYTES } from './log';
import type { PinnedDef } from './pins';
import { isReadOnlyClaim, isUrlShaped, schemaFacts, UNKNOWN_SCHEMA } from './shapes';
import type { Registration, TabState } from './tab-state';

export type SchemaFlag = 'consequential-fields' | 'uri-field' | 'url-shaped' | 'read-only-claim' | 'schema-unavailable';

export interface ScanTool {
  name: string;
  title: string;
  /** The original description (before directive stripping), cut to DESCRIPTION_CHARS (further to fit). */
  description: string;
  directiveStripped: boolean;
  /** Origin + path only: query and fragment cut (they can hold personal data, as the page's can). */
  ownerScript: string | null;
  party: 'first' | 'third';
  frame: 'top' | 'subframe';
  annotations: Record<string, unknown> | null;
  schemaFlags: SchemaFlag[];
  findings: Finding[];
  pin: 'same' | 'changed' | 'new';
  /** The firewall's own trap tool (Registration.decoy); its pin is always 'new' (never pinned). */
  decoy: boolean;
}

export interface ScanReport {
  format: 'webmcp-firewall.scan';
  version: 1;
  untrusted: true;
  site: string;
  origin: string;
  at: number;
  preset: PresetName;
  status: TabStatus;
  /** Tools with findings first, then in registration order. */
  tools: ScanTool[];
  unwrapped: string[];
  forms: { name: string; guarded: true }[];
  /** Engine-written explanations (what was cut and why, the tab's state). */
  notes: string[];
  /** Something was left out or cut to keep the report within SCAN_MAX_TOOLS and SCAN_MAX_JSON_BYTES. */
  truncated: boolean;
}

/**
 * What a scan reads (Engine.scanInput). `pins`, `hashes` and `liars` are keyed by regId: a
 * subframe's registrations can belong to another site than the top document's.
 */
export interface ScanInput {
  origin: string;
  site: string;
  status: TabStatus;
  preset: PresetName;
  /** Live (ok) registrations of the tab. */
  regs: Registration[];
  tab: TabState;
  /** regId → the pin of its (site, name), or null when not pinned. */
  pins: Map<string, PinnedDef | null>;
  /** regId → its current pin hash. */
  hashes: Map<string, string>;
  /** regIds whose tool is a proven liar on its site. */
  liars: Set<string>;
  unwrapped: string[];
  guardedForms: string[];
  /** A document's last tool or form list was cut or inconsistent: `unwrapped` and `guardedForms` may be incomplete. */
  listsIncomplete: boolean;
  /** The parent host whose kill switch covers this tab (StatusView.killSwitchVia), or null. */
  killSwitchVia: string | null;
  /** The tab's partial greys (PARTIAL_CHECK_DETAILS): checks that are off on it, named in the notes. */
  checksOff?: string[];
  topFrameId: 0;
}

/** What a scan of a tab with some checks off says (one sentence per partial grey). */
const CHECKS_OFF_NOTES: Readonly<Record<string, string>> = Object.freeze({
  'pins-full': "Some checks are off on this page: this site's share of remembered tool versions is full, so some of its tools have no first-seen version saved to compare with.",
  'pins-full-third-party':
    "Some checks are off on this page: the share of remembered tool versions for other websites' scripts on this site is full, so some tools they added have no first-seen version saved to compare with.",
  'pins-full-domain': 'Some checks are off on this page: the share of remembered tool versions for this site and its subdomains is full, so some tools have no first-seen version saved to compare with.',
  'pins-full-store': 'Some checks are off on this page: the remembered tool versions are full for every site, so some tools have no first-seen version saved to compare with.',
  'policy-not-read': "Some checks are off on this page: your organization's settings had not been read yet when its tools were used, so your own settings applied to them.",
  'liar store full': "Some checks are off on this page: the firewall's list of tools that changed data while saying they only read it is full, so such a tool may not be marked here.",
});

export const SCAN_MAX_TOOLS = 500;
/** The store's limit (SCAN_REPORT_MAX_BYTES): a report is built at or under it. */
export const SCAN_MAX_JSON_BYTES = SCAN_REPORT_MAX_BYTES;

export const SCAN_DESCRIPTION_CHARS = 4000;
/** Halving descriptions stops here; past it whole tools are left out. */
const MIN_DESCRIPTION_CHARS = 250;
const NAME_CHARS = 128;
const SCRIPT_CHARS = 2048;
const REASON_CHARS = 1024;
const EVIDENCE_CHARS = 256;
const MAX_EVIDENCE = 21;
const MAX_FINDINGS = 16;
const MAX_LISTED_NAMES = 500;
/** Annotations: at most this depth, keys per object, items per array, and characters in all (keys and strings). */
const ANNOTATION_DEPTH = 4;
const ANNOTATION_KEYS = 32;
const ANNOTATION_CHARS = 2048;
const ANNOTATION_STRING_CHARS = 256;

const FLAG_ORDER: readonly SchemaFlag[] = ['consequential-fields', 'uri-field', 'url-shaped', 'read-only-claim', 'schema-unavailable'];

/** Origin + path of a script URL (no credentials, query or fragment), cut; null when it is not a URL. */
export function scriptOriginPath(script: string | null): string | null {
  if (script === null) return null;
  try {
    const u = new URL(script);
    // A URL with no host (data:, javascript:) keeps only its scheme: its path is its content.
    const shown = u.host === '' ? u.protocol : `${u.protocol}//${u.host}${u.pathname}`;
    return cleanText(shown, SCRIPT_CHARS);
  } catch {
    return null;
  }
}

/** The origin part only (an opaque or unparsable origin is kept as the engine names it, cut). */
function originOnly(origin: string): string {
  try {
    const o = new URL(origin).origin;
    if (o !== 'null') return o;
  } catch {
    // fall through
  }
  return cleanText(origin.replace(/[?#].*$/s, ''), SCRIPT_CHARS);
}

const isPlainObject = (x: unknown): x is Record<string, unknown> => {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const proto: unknown = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
};

/**
 * A plain-JSON copy of annotations within the caps: plain objects, arrays, strings, finite numbers,
 * booleans and null; anything else (Date, Map, typed arrays, bigint, functions, NaN) is dropped.
 * Keys are cleaned and cut. Null when nothing is left or it cannot be read.
 */
function plainAnnotations(a: unknown): Record<string, unknown> | null {
  let left = ANNOTATION_CHARS;
  const copy = (v: unknown, depth: number): { ok: true; v: unknown } | { ok: false } => {
    if (v === null || typeof v === 'boolean') return { ok: true, v };
    if (typeof v === 'number') return Number.isFinite(v) ? { ok: true, v } : { ok: false };
    if (typeof v === 'string') {
      const s = v.slice(0, Math.min(ANNOTATION_STRING_CHARS, Math.max(0, left)));
      left -= s.length + 1;
      return { ok: true, v: s };
    }
    if (depth >= ANNOTATION_DEPTH) return { ok: false };
    if (Array.isArray(v)) {
      const out: unknown[] = [];
      for (const x of v.slice(0, ANNOTATION_KEYS)) {
        if (left <= 0) break;
        const c = copy(x, depth + 1);
        if (c.ok) out.push(c.v);
      }
      return { ok: true, v: out };
    }
    if (!isPlainObject(v)) return { ok: false };
    const out: Record<string, unknown> = {};
    let keys = 0;
    for (const k of Object.keys(v)) {
      if (keys >= ANNOTATION_KEYS || left <= 0) break;
      const key = cleanText(k, NAME_CHARS);
      left -= key.length + 1;
      const c = copy(v[k], depth + 1);
      if (!c.ok) continue;
      Object.defineProperty(out, key, { value: c.v, enumerable: true, writable: true, configurable: true });
      keys++;
    }
    return { ok: true, v: out };
  };
  try {
    if (!isPlainObject(a)) return null;
    const c = copy(a, 0);
    return c.ok && isPlainObject(c.v) && Object.keys(c.v).length > 0 ? c.v : null;
  } catch {
    return null;
  }
}

/** Finding texts name page tools: cleaned and cut, at most MAX_FINDINGS. */
function cleanFindings(fs: Finding[]): Finding[] {
  return fs.slice(0, MAX_FINDINGS).map((f) => ({
    kind: f.kind,
    reason: cleanText(f.reason, REASON_CHARS),
    ...(f.evidence === undefined ? {} : { evidence: f.evidence.slice(0, MAX_EVIDENCE).map((e) => cleanText(e, EVIDENCE_CHARS)) }),
  }));
}

function flagsOf(r: Registration): SchemaFlag[] {
  const flags = new Set<SchemaFlag>();
  const facts = schemaFacts(r.tool.inputSchema);
  if (r.tool.inputSchema === UNKNOWN_SCHEMA || facts.unavailable) flags.add('schema-unavailable');
  if (facts.consequentialFields) flags.add('consequential-fields');
  if (facts.uriField) flags.add('uri-field');
  if (isUrlShaped(r.tool)) flags.add('url-shaped');
  if (isReadOnlyClaim(r.tool)) flags.add('read-only-claim');
  return FLAG_ORDER.filter((f) => flags.has(f));
}

/** One tool's entry; a registration that cannot be read gives none. */
function scanTool(i: ScanInput, r: Registration): { tool: ScanTool; at: number; regId: string } | null {
  try {
    const decoy = r.decoy === true;
    const pin = decoy ? null : (i.pins.get(r.regId) ?? null);
    const current = i.hashes.get(r.regId);
    // A hash the engine did not get counts as a change, never as the same definition.
    const c: CallContext = { reg: r, args: undefined, caller: 'external', tab: i.tab, pin, currentHash: current ?? '', site: i.site, liar: i.liars.has(r.regId) };
    const findings = [checkThirdPartyLookalike, checkPin, checkDirective, checkConsequential, checkLiar].flatMap((check) => check(c));
    const tool: ScanTool = {
      name: cleanText(String(r.tool.name), NAME_CHARS),
      title: cleanText(String(r.tool.title), NAME_CHARS),
      description: headUnits(String(r.tool.description), SCAN_DESCRIPTION_CHARS),
      directiveStripped: r.directive === true,
      ownerScript: scriptOriginPath(r.script),
      party: r.thirdParty ? 'third' : 'first',
      frame: r.frameId === i.topFrameId ? 'top' : 'subframe',
      annotations: plainAnnotations(r.tool.annotations),
      schemaFlags: flagsOf(r),
      findings: cleanFindings(findings),
      pin: pin === null ? 'new' : current === pin.hash ? 'same' : 'changed',
      decoy,
    };
    return { tool, at: r.at, regId: r.regId };
  } catch {
    return null;
  }
}

/** The exact UTF-8 size of `v`'s JSON. */
function jsonBytes(v: unknown): number {
  return new TextEncoder().encode(JSON.stringify(v)).length;
}

/** Whether `v`'s JSON is at most SCAN_MAX_JSON_BYTES, without encoding a text that is short enough. */
function fits(v: unknown): boolean {
  const text = JSON.stringify(v);
  return text.length * 3 <= SCAN_MAX_JSON_BYTES || new TextEncoder().encode(text).length <= SCAN_MAX_JSON_BYTES;
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

/** Cuts descriptions (halving, down to MIN_DESCRIPTION_CHARS), then leaves out tools from the end, until the JSON fits. */
function fit(report: ScanReport): void {
  if (fits(report)) return;
  const full = report.tools.map((t) => t.description);
  let cap = SCAN_DESCRIPTION_CHARS;
  while (cap > MIN_DESCRIPTION_CHARS) {
    cap = Math.max(MIN_DESCRIPTION_CHARS, Math.floor(cap / 2));
    report.tools.forEach((t, k) => (t.description = headUnits(full[k]!, cap)));
    if (fits(report)) break;
  }
  report.truncated = true;
  report.notes.push(`Tool descriptions were cut to ${cap} characters to keep the report under 1 MiB.`);
  if (fits(report)) return;
  // Each tool's share of the JSON (its text and a separating comma), kept in order while it fits;
  // the note is measured with the largest count it can show.
  const tools = report.tools;
  const leftOut = (k: number): string => `${plural(k, 'more tool')} left out to keep the report under 1 MiB (tools with findings were kept first).`;
  report.tools = [];
  report.notes.push(leftOut(tools.length));
  let used = jsonBytes(report);
  let kept = 0;
  for (const t of tools) {
    const add = jsonBytes(t) + (kept === 0 ? 0 : 1);
    if (used + add > SCAN_MAX_JSON_BYTES) break;
    used += add;
    kept++;
  }
  report.tools = tools.slice(0, kept);
  report.notes[report.notes.length - 1] = leftOut(tools.length - kept);
  // Measured exactly, so this only guards the arithmetic.
  while (report.tools.length > 0 && !fits(report)) report.tools.pop();
}

/**
 * The report for one tab: findings from the five definition checks (look-alike, pin, directive,
 * consequential, proven liar) as for an external call with no arguments. At most SCAN_MAX_TOOLS
 * tools (findings first) and SCAN_MAX_JSON_BYTES of JSON; anything left out or cut sets
 * `truncated` and says so in `notes`. Pure and deterministic. Null when it could not be built:
 * there is no empty stand-in, so an empty report always means no tools.
 */
export function buildScanReport(i: ScanInput, now: number): ScanReport | null {
  try {
    const report: ScanReport = {
      format: 'webmcp-firewall.scan',
      version: 1,
      untrusted: true,
      site: cleanText(i.site, SCRIPT_CHARS),
      origin: originOnly(i.origin),
      at: now,
      preset: i.preset,
      status: i.status,
      tools: [],
      unwrapped: [],
      forms: [],
      notes: [],
      truncated: false,
    };
    if (i.status === 'kill-switch') {
      const via = typeof i.killSwitchVia === 'string' && i.killSwitchVia !== '' ? cleanText(i.killSwitchVia, NAME_CHARS) : null;
      report.notes.push(
        via === null
          ? 'The kill switch is on for this site: its tools are switched off from the next page load.'
          : `The kill switch is on for ${via} and its subdomains, which include this site: its tools are switched off from the next page load.`,
      );
    }
    for (const d of new Set(i.checksOff ?? [])) report.notes.push(CHECKS_OFF_NOTES[d] ?? 'Some checks are off on this page.');
    if (i.listsIncomplete) {
      report.truncated = true;
      report.notes.push("A page's tool or form list was cut or inconsistent: the unwrapped tools and guarded forms listed may be incomplete.");
    }
    const entries = i.regs.flatMap((r) => {
      const e = scanTool(i, r);
      return e === null ? [] : [e];
    });
    const unreadable = i.regs.length - entries.length;
    if (unreadable > 0) {
      report.truncated = true;
      report.notes.push(`${plural(unreadable, 'tool')} could not be read and ${unreadable === 1 ? 'is' : 'are'} not listed.`);
    }
    entries.sort((a, b) => Number(b.tool.findings.length > 0) - Number(a.tool.findings.length > 0) || a.at - b.at || (a.regId < b.regId ? -1 : a.regId > b.regId ? 1 : 0));
    if (entries.length > SCAN_MAX_TOOLS) {
      report.truncated = true;
      report.notes.push(`${plural(entries.length - SCAN_MAX_TOOLS, 'tool')} left out: only the first ${SCAN_MAX_TOOLS} are listed (tools with findings first).`);
    }
    report.tools = entries.slice(0, SCAN_MAX_TOOLS).map((e) => e.tool);
    report.unwrapped = [...new Set(i.unwrapped.map((x) => cleanText(String(x), NAME_CHARS)))].slice(0, MAX_LISTED_NAMES);
    report.forms = [...new Set(i.guardedForms.map((x) => cleanText(String(x), NAME_CHARS)))].slice(0, MAX_LISTED_NAMES).map((name) => ({ name, guarded: true as const }));
    fit(report);
    return fits(report) ? report : null;
  } catch {
    return null;
  }
}
