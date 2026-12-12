/**
 * Scan (Advanced): a read-only report of the tools a tab has registered and what the firewall
 * thinks of each, built by the worker (`scan-now`, src/engine/scan.ts) and kept per site
 * (`scan-history`). The section only reads: it never writes settings and never changes pins.
 *
 * A deep link (`?scan=<tabId>`) never starts a scan on its own: it shows "Scan this tab", and the
 * scan runs on that click only (one at a time). The tab id is only a number: the site shown comes
 * from the worker's report, never from the URL, and no tab is looked up before a scan. Read-only
 * (Simple mode) shows the section but no scan can start.
 *
 * Every string in a report (site, tool names, titles, descriptions, script URLs, finding reasons,
 * list names, notes) can come from a web page: each is rendered as a Preact text node through
 * `shownInline`/`shown`/`findingText`, cut to SCAN_CELL_CHARS (each finding reason too). Nothing
 * from a report reaches an attribute except `data-tool`, the name cut to SCAN_CELL_CHARS code
 * units with `headUnits`; script URLs are text, never links. The worker caps a report at 500 tools
 * and 1 MiB of JSON, so the rendered work is bounded by that and by the cuts here; a cut report
 * (`truncated`) says so above the table, with the engine's notes.
 *
 * A scan answer can arrive late. A failed rescan never clears what is shown (the error says which
 * scan is still below); a successful one updates the latest report and the history, but a saved
 * scan the person opened after clicking stays open, with "A newer scan is ready." With no report
 * shown, the sites with saved scans (`scan-sites`) are offered in a select whose option values are
 * indexes, never site strings.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SchemaFlag, ScanReport, ScanTool } from '../../engine/scan';
import { headUnits } from '../../shared/args-text';
import type { StatusView } from '../../engine/engine';
import type { Finding, PresetName } from '../../shared/types';
import { AlertText } from '../shared/AlertText';
import { Icon } from '../shared/Icon';
import { download as saveFile } from '../shared/download';
import { SCAN_INCOMPLETE, scanJson, scanMarkdown, scanPartyText } from '../shared/export';
import { cut, findingText, inactiveText, PARTIAL_HEADLINE, shown, shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';
import { READ_ONLY_NOTE } from './shell-text';
import { StackCell } from '../shared/StackCell';
import { EmptyState } from '../shared/EmptyState';

/** Every page-written cell (and the `data-tool` name) is cut to this many characters. */
export const SCAN_CELL_CHARS = 300;

const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/**
 * Findings that describe a tool rather than accuse it: a tool that may move money or change
 * something (`consequential`, on any ordinary shop) and input the firewall could not read in full
 * (`incomplete-input`). They keep their icon and words in the text's own weight and colour; every
 * other kind (a lookalike, a hidden form, a page directive, a liar, a changed outside tool, a decoy
 * call, tainted data or an echoed canary) is a red warning.
 */
const CALM_FINDINGS: ReadonlySet<string> = new Set(['consequential', 'incomplete-input']);
const calmFinding = (f: Finding): boolean => CALM_FINDINGS.has(f.kind);

export const SCAN_TEXT = Object.freeze({
  title: 'Scan',
  intro: 'A scan lists the tools a page has registered and what the firewall thinks of each. It changes nothing.',
  noTab: 'Open the page you want to scan, then use "Scan this site" in the toolbar popup.',
  ready: 'Ready to scan the tab you came from.',
  scan: 'Scan this tab',
  again: 'Scan again',
  scanning: 'Scanning…',
  done: 'Scan finished.',
  noAnswer: 'The firewall did not answer, so the tab was not scanned. Try again.',
  noPage: 'This tab has no WebMCP tools the firewall has seen.',
  inactive: 'The firewall is not checking this tab right now, so a scan of it would be incomplete. It was not scanned.',
  inactiveBlocking: 'The firewall is not working normally on this tab, so a scan would be incomplete. It was not scanned.',
  inactiveUnknown: 'The firewall is not checking this tab normally right now, so a scan would be incomplete. It was not scanned.',
  settings: 'The firewall could not read its settings, so it cannot scan. Tool calls may be running without its checks right now.',
  storage: "The firewall could not read what it has saved about this site's tools, so it cannot scan. Try again.",
  failed: 'The scan report could not be built. Try again.',
  kept: (time: string) => `The new scan did not work. Below is the scan from ${time}.`,
  newer: 'A newer scan is ready.',
  showNewer: 'Show the newer scan',
  closeSaved: 'Close the saved scan',
  notStored: 'This scan was not saved to the history.',
  latest: (site: string) => `Scan of ${site}`,
  saved: (time: string) => `Saved scan from ${time}`,
  back: 'Back to the latest scan',
  site: (site: string) => `Site: ${site}`,
  scannedAt: (time: string) => `Scanned: ${time}`,
  level: (level: string) => `Protection level: ${level}`,
  snapshot: 'Tools can change after a scan.',
  status: {
    active: 'The firewall was checking this tab.',
    'kill-switch': "This site's tools were turned off (kill switch).",
    idle: 'The firewall had seen no WebMCP tools on this tab.',
  } as Readonly<Record<string, string>>,
  unknownStatus: (s: string) => `Tab status: ${s}`,
  levels: { relaxed: 'Relaxed', balanced: 'Balanced', strict: 'Strict' } as Readonly<Record<PresetName, string>>,
  incomplete: SCAN_INCOMPLETE,
  showing: (n: number) => `Showing ${plural(n, 'tool', 'tools')}.`,
  toolsCaption: (n: number) => `Tools (${n.toLocaleString('en-US')})`,
  noTools: 'No tools were registered on this page when it was scanned.',
  columns: ['Tool', 'Description', 'From', 'Owner script', 'What it declares', 'Findings', 'Since first seen'] as const,
  subframe: 'in a frame inside the page',
  unknownScript: 'Not known',
  flags: {
    'consequential-fields': 'Has inputs named like payments, payees or passwords',
    'uri-field': 'Takes a web address as input',
    'url-shaped': 'Looks like it sends or fetches data (by its name, description or inputs)',
    'read-only-claim': 'The page says it only reads data (the firewall watches whether it writes or sends data while it runs)',
    'schema-unavailable': 'Its inputs could not be read',
  } as Readonly<Record<SchemaFlag, string>>,
  directiveStripped: 'Its description held instructions aimed at AI assistants; the firewall removed them',
  noFlags: 'Nothing of note',
  noFindings: 'None',
  pin: {
    same: 'Unchanged since first seen',
    changed: 'Changed since first seen',
    new: 'Not remembered: no first-seen version is saved to compare with',
  } as Readonly<Record<ScanTool['pin'], string>>,
  pinUncompared: "Could not be compared: the tool's input description could not be read",
  unknownPin: 'Not known',
  decoy: 'Trap tool',
  unreadableTool: 'This tool could not be shown.',
  unwrappedTitle: 'Tools the firewall could not see being registered',
  formsTitle: 'Forms',
  formsExplain: 'Forms on the page that work as tools.',
  guarded: 'checked by the firewall when submitted',
  none: 'None.',
  notesTitle: 'Notes from the firewall',
  downloadNote: 'Files hold text that web pages wrote: open them as data, never as a web page.',
  exportJson: 'Download JSON',
  exportMd: 'Download Markdown',
  downloadFailed: 'The file could not be saved.',
  historyTitle: 'Earlier scans of this site',
  historyNoReport: 'Scan a tab, or choose a site above, to list its earlier scans.',
  /** The same place when no site has saved scans, so no picker is shown above (Task 7 fix round 1, M6). */
  historyNoSites: 'Earlier scans of a site are listed here after you scan it.',
  sitesLabel: 'Saved scans for',
  sitesChoose: 'Choose a site',
  sitesLoading: 'Loading…',
  sitesFailed: 'The sites with saved scans could not be listed. Try again.',
  sitesEmpty: 'No scans are saved yet.',
  sitesTruncated: 'Only some of the sites are listed.',
  historyLoading: 'Loading…',
  historyFailed: 'Earlier scans could not be read. Try again.',
  historyInvalid: 'Earlier scans cannot be listed for this site.',
  historyEmpty: 'No saved scans of this site.',
  historyTruncated: 'Only the newest saved scans are listed.',
  historyItem: (time: string, site: string) => `${time}, ${site}`,
  historyShown: ' (shown)',
  tryAgain: 'Try again',
  unknownTime: 'an unknown time',
});
const T = SCAN_TEXT;

/** A report time in the computer's local time. */
export function scanTimeText(at: unknown): string {
  if (typeof at !== 'number' || !Number.isFinite(at)) return T.unknownTime;
  try {
    return new Date(at).toLocaleString();
  } catch {
    return T.unknownTime;
  }
}

/** Digits only, from the report's time (`YYYYMMDDHHMMSS`, local time): the file name never holds a site. */
function fileStamp(at: unknown): string {
  try {
    if (typeof at !== 'number' || !Number.isFinite(at)) return '0';
    const d = new Date(at);
    const p = (x: number) => String(x).padStart(2, '0');
    const s = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    return /^\d+$/.test(s) ? s : '0';
  } catch {
    return '0';
  }
}

const str = (x: unknown): string => (typeof x === 'string' ? x : x === undefined || x === null ? '' : String(x));
const arr = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const cell = (x: unknown): string => shownInline(str(x), SCAN_CELL_CHARS);
/** A script URL with a break chance after each `/` (text unchanged): it wraps between its parts, not mid-word. */
const urlCell = (x: unknown) =>
  cell(x)
    .split(/(?<=\/)/)
    .map((part, i) => (i === 0 ? part : [<wbr key={i} />, part]));
const own = <V,>(table: Readonly<Record<string, V>>, key: unknown): V | undefined => (typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined);

type ScanError = 'no-answer' | 'no-page' | 'inactive' | 'settings' | 'storage' | 'failed';
type HistoryItem = { t: number; report: ScanReport };
type History =
  | { phase: 'none' }
  | { phase: 'loading' }
  | { phase: 'ok'; items: HistoryItem[]; truncated: boolean }
  | { phase: 'failed' }
  | { phase: 'invalid' };

type Sites = { phase: 'loading' } | { phase: 'ok'; items: string[]; truncated: boolean } | { phase: 'failed' };

/**
 * The sentence for an `inactive` answer, from the tab's status (the answer carries no detail): a
 * tab greyed by the approval caps still blocks, one that failed open runs unchecked.
 */
function inactiveSentence(v: StatusView | null | undefined): string {
  if (!isObj(v)) return T.inactiveUnknown;
  const failOpen = isObj(v.failOpen) ? v.failOpen : null;
  if (failOpen !== null) return `${T.inactive} ${inactiveText(failOpen.reason, failOpen.detail, { failOpen: true }).explain}`;
  if (v.status !== 'inactive') return T.inactiveUnknown;
  const t = inactiveText(v.reason, v.detail);
  // Approval caps still block; a partial grey still checks: neither tab is "not checking".
  return `${t.blocking || t.headline === PARTIAL_HEADLINE ? T.inactiveBlocking : T.inactive} ${t.explain}`;
}

const ERRORS: Record<Exclude<ScanError, 'inactive'>, string> = { 'no-answer': T.noAnswer, 'no-page': T.noPage, settings: T.settings, storage: T.storage, failed: T.failed };

/** One tool's row. A tool that cannot be read is one row saying so. */
function ToolRow({ t, site }: { t: unknown; site: unknown }) {
  if (!isObj(t)) {
    return (
      <tr data-testid="scan-tool">
        <td colSpan={T.columns.length}>{T.unreadableTool}</td>
      </tr>
    );
  }
  const name = str(t.name);
  const title = str(t.title);
  const party = scanPartyText(t, site);
  const flagList = arr(t.schemaFlags);
  const pin = t.pin === 'changed' && flagList.includes('schema-unavailable') ? T.pinUncompared : (own(T.pin, t.pin) ?? T.unknownPin);
  const flags = flagList
    .map((f) => own(T.flags, f))
    .filter((f): f is string => f !== undefined);
  if (t.directiveStripped === true) flags.push(T.directiveStripped);
  const findings = arr(t.findings).filter(isObj) as unknown as Finding[];
  return (
    <tr data-testid="scan-tool" data-tool={headUnits(name, SCAN_CELL_CHARS)}>
      <th scope="row">
        {cell(name)}
        {title !== '' && title !== name && <div class="explain">{cell(title)}</div>}
        {t.decoy === true && (
          <>
            {' '}
            <span class="badge" data-testid="scan-decoy">
              {T.decoy}
            </span>
          </>
        )}
      </th>
      <StackCell label={T.columns[1]}>{shown(str(t.description), SCAN_CELL_CHARS)}</StackCell>
      <StackCell label={T.columns[2]}>
        {party}
        {t.frame === 'subframe' && <div class="explain">{T.subframe}</div>}
      </StackCell>
      <StackCell label={T.columns[3]}>{t.ownerScript === null || t.ownerScript === undefined ? T.unknownScript : urlCell(t.ownerScript)}</StackCell>
      <StackCell label={T.columns[4]}>
        {flags.length === 0 ? (
          T.noFlags
        ) : (
          <ul class="plain">
            {flags.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        )}
      </StackCell>
      <StackCell label={T.columns[5]}>
        {findings.length === 0 ? (
          T.noFindings
        ) : (
          <ul class="plain">
            {findings.map((f, i) => (
              <li key={i} class={calmFinding(f) ? 'finding-calm' : 'warn'} data-testid="scan-finding">
                <Icon name="alert" />
                {findingText({ ...f, reason: cut(str(f.reason), SCAN_CELL_CHARS) })}
              </li>
            ))}
          </ul>
        )}
      </StackCell>
      <StackCell label={T.columns[6]}>{pin}</StackCell>
    </tr>
  );
}

function NameList({ id, title, names, explain }: { id: string; title: string; names: string[]; explain?: string }) {
  return (
    <div data-testid={id}>
      <h4>{title}</h4>
      {explain !== undefined && <p class="explain">{explain}</p>}
      {names.length === 0 ? (
        <p>{T.none}</p>
      ) : (
        <ul>
          {names.map((x, i) => (
            <li key={i}>{x}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** The shown report: header, cut notice and notes, tools table, lists. */
function Report({ r, saved, headingRef, onBack, backText }: { r: ScanReport; saved: boolean; headingRef: { current: HTMLHeadingElement | null }; onBack: (() => void) | null; backText: string }) {
  const o: Record<string, unknown> = isObj(r) ? (r as unknown as Record<string, unknown>) : {};
  const site = cell(o.site);
  const time = scanTimeText(o.at);
  const tools = arr(o.tools);
  const unwrapped = arr(o.unwrapped).map(cell);
  const forms = arr(o.forms).map((f) => (isObj(f) ? `${cell(f.name)}${f.guarded === true ? ` (${T.guarded})` : ''}` : cell(f)));
  const notes = arr(o.notes).map((x) => shown(str(x), SCAN_CELL_CHARS * 2));
  return (
    <div class="panel" data-testid="scan-report">
      <div data-testid="scan-header">
        <div class="row panel-head">
          <h3 id="scan-heading" data-testid="scan-heading" tabIndex={-1} ref={headingRef}>
            {saved ? T.saved(time) : T.latest(site)}
          </h3>
          {onBack !== null && (
            <button type="button" data-testid="scan-back" onClick={onBack}>
              {backText}
            </button>
          )}
        </div>
        <ul class="plain">
          {saved && <li>{T.site(site)}</li>}
          <li>{T.scannedAt(time)}</li>
          <li>{T.level(own(T.levels, o.preset) ?? cell(o.preset))}</li>
          <li>{own(T.status, o.status) ?? T.unknownStatus(cell(o.status))}</li>
          <li>{T.snapshot}</li>
        </ul>
      </div>
      {o.truncated === true && (
        <p class="alert" data-testid="scan-incomplete">
          <AlertText text={`${T.showing(tools.length)} ${T.incomplete}`} whole />
        </p>
      )}
      {notes.length > 0 && <NameList id="scan-notes" title={T.notesTitle} names={notes} />}
      {tools.length === 0 ? (
        <p>{T.noTools}</p>
      ) : (
        <table class="log scan stack">
          <caption>{T.toolsCaption(tools.length)}</caption>
          <thead>
            <tr>
              {T.columns.map((c) => (
                <th scope="col" key={c}>
                  {c}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {tools.map((t, i) => (
              <ToolRow t={t} site={o.site} key={i} />
            ))}
          </tbody>
        </table>
      )}
      <NameList id="scan-unwrapped" title={T.unwrappedTitle} names={unwrapped} />
      <NameList id="scan-forms" title={T.formsTitle} names={forms} explain={T.formsExplain} />
    </div>
  );
}

const isReport = (x: unknown): x is ScanReport => isObj(x) && x.format === 'webmcp-firewall.scan';

async function ask<A>(f: () => Promise<A>): Promise<A | undefined> {
  try {
    return await f();
  } catch {
    return undefined;
  }
}

export function ScanView({ api, readOnly, scanTab, download, lead }: SectionProps) {
  const save = download ?? saveFile;
  const [latest, setLatest] = useState<ScanReport | null>(null);
  const [savedShown, setSavedShown] = useState<HistoryItem | null>(null);
  /** A rescan finished while the person had a saved scan open: the latest is ready to show. */
  const [newerReady, setNewerReady] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<{ text: string; keptTime: string | null } | null>(null);
  const [status, setStatus] = useState('');
  const [history, setHistory] = useState<History>({ phase: 'none' });
  const [sites, setSites] = useState<Sites>({ phase: 'loading' });
  const [pickedSite, setPickedSite] = useState('');
  const [downloadFailed, setDownloadFailed] = useState(false);
  const [focusRound, setFocusRound] = useState(0);
  const runningRef = useRef(false);
  const mounted = useRef(true);
  const historyToken = useRef(0);
  /** The site whose history was last asked for (the list beside the report is that site's). */
  const historyOf = useRef<string | null>(null);
  /** Bumped each time the person opens or closes a saved scan. */
  const openRound = useRef(0);
  const savedRef = useRef<HistoryItem | null>(null);
  savedRef.current = savedShown;
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  const loadSites = async (): Promise<void> => {
    setSites({ phase: 'loading' });
    const a = await ask(() => api.scanSites());
    if (!mounted.current) return;
    if (isObj(a) && a.ok === true && Array.isArray(a.items)) {
      setSites({ phase: 'ok', items: a.items.filter((x): x is string => typeof x === 'string'), truncated: a.truncated === true });
    } else setSites({ phase: 'failed' });
  };

  useEffect(() => {
    mounted.current = true;
    // A read only: which sites have saved scans.
    void loadSites();
    return () => {
      mounted.current = false;
    };
  }, []);

  // Focus follows the report: after a scan, and when a saved one or the latest is opened.
  useEffect(() => {
    if (focusRound > 0) headingRef.current?.focus();
  }, [focusRound]);

  const loadHistory = async (site: string): Promise<void> => {
    const mine = ++historyToken.current;
    historyOf.current = site;
    setHistory({ phase: 'loading' });
    const a = await ask(() => api.scanHistory(site));
    if (!mounted.current || mine !== historyToken.current) return;
    if (!isObj(a)) return setHistory({ phase: 'failed' });
    if (a.ok === true && Array.isArray(a.items)) {
      const items = a.items.filter((x): x is HistoryItem => isObj(x) && typeof x.t === 'number' && Number.isFinite(x.t) && isReport(x.report));
      // Newest first, whatever order the answer has.
      items.sort((p, q) => q.t - p.t);
      return setHistory({ phase: 'ok', items, truncated: a.truncated === true });
    }
    setHistory(a.ok === false && a.error === 'invalid' ? { phase: 'invalid' } : { phase: 'failed' });
  };

  const run = async (): Promise<void> => {
    if (runningRef.current || readOnly || scanTab === null) return;
    runningRef.current = true;
    const round = openRound.current;
    setRunning(true);
    setError(null);
    setStatus(T.scanning);
    const a = await ask(() => api.scanNow(scanTab));
    let text: string | null = null;
    if (!(isObj(a) && a.ok === true && isReport(a.report))) {
      if (!isObj(a)) text = T.noAnswer;
      else if (a.ok === false && a.error === 'inactive') text = inactiveSentence(await ask(() => api.status(scanTab)));
      else text = a.ok === false && Object.hasOwn(ERRORS, a.error) ? ERRORS[a.error as keyof typeof ERRORS] : T.failed;
    }
    runningRef.current = false;
    if (!mounted.current) return;
    setRunning(false);
    if (text === null && isObj(a) && a.ok === true) {
      setLatest(a.report);
      setStatus(a.stored === false ? `${T.done} ${T.notStored}` : T.done);
      // A saved scan opened while this one ran stays open; otherwise the new report is shown.
      const kept = savedRef.current !== null && openRound.current !== round ? savedRef.current : null;
      if (kept !== null) setNewerReady(true);
      else {
        setSavedShown(null);
        setNewerReady(false);
        setDownloadFailed(false);
        setFocusRound((n) => n + 1);
      }
      // The history beside a saved scan of another site stays that site's until the new scan is shown.
      const answered = str(a.report.site);
      if (kept === null || str(kept.report.site) === answered) {
        setPickedSite('');
        void loadHistory(answered);
      }
      return;
    }
    // A failure never clears what is shown: it says which scan is still there.
    setStatus('');
    const shownNow = savedRef.current?.report ?? latest;
    setError({ text: text ?? T.failed, keptTime: shownNow === null ? null : scanTimeText(isObj(shownNow) ? shownNow.at : null) });
  };

  const shownReport = savedShown?.report ?? latest;

  const saveAs = (format: 'json' | 'md'): void => {
    if (shownReport === null) return;
    try {
      const name = `webmcp-firewall-scan-${fileStamp(isObj(shownReport) ? shownReport.at : null)}.${format}`;
      if (format === 'json') save(name, [scanJson(shownReport)], 'application/json');
      else save(name, [scanMarkdown(shownReport)], 'text/markdown');
      setDownloadFailed(false);
    } catch {
      setDownloadFailed(true);
    }
  };

  const open = (item: HistoryItem | null): void => {
    openRound.current++;
    setSavedShown(item);
    if (item === null) setNewerReady(false);
    // Back to the latest scan: its own site's history, if another site's is shown.
    if (item === null && latest !== null && historyOf.current !== str(latest.site)) {
      setPickedSite('');
      void loadHistory(str(latest.site));
    }
    setError(null);
    setDownloadFailed(false);
    if (item !== null || latest !== null) setFocusRound((n) => n + 1);
  };

  const pickSite = (value: string): void => {
    if (sites.phase !== 'ok') return;
    const i = /^\d+$/.test(value) ? Number(value) : -1;
    const site = i >= 0 && i < sites.items.length ? sites.items[i]! : null;
    setPickedSite(site === null ? '' : value);
    if (site === null) {
      historyToken.current++;
      setHistory({ phase: 'none' });
    } else void loadHistory(site);
  };

  /** The scan ran but its report was not kept in the history: a partial failure. */
  const statusFailed = status.endsWith(T.notStored);
  const historySite =
    savedShown !== null ? str(savedShown.report.site) : latest !== null ? str(latest.site) : sites.phase === 'ok' && pickedSite !== '' ? (sites.items[Number(pickedSite)] ?? null) : null;

  return (
    <section aria-labelledby="section-title" data-testid="scan">
      <h2 id="section-title">{T.title}</h2>
      {lead}
      {readOnly && (
        <p class="notice" data-testid="read-only">
          {READ_ONLY_NOTE}
        </p>
      )}
      <p class="explain">{T.intro}</p>
      {scanTab === null ? (
        <EmptyState testid="scan-no-tab" title={T.noTab} />
      ) : (
        <div class="row main-actions">
          {latest === null && <p>{T.ready}</p>}
          <button type="button" class="primary" data-testid="scan-run" disabled={readOnly || running} onClick={() => void run()}>
            {latest === null ? T.scan : T.again}
          </button>
        </div>
      )}
      {/* A quiet status line; a scan that finished but was not saved says so as an alert. */}
      <p class={statusFailed ? 'alert' : 'explain'} role="status" aria-live="polite" data-testid="scan-status">
        {statusFailed ? <AlertText text={status} whole /> : status}
      </p>
      {error !== null && (
        <div class="alert" role="alert">
          <p data-testid="scan-error">
            <AlertText text={error.text} />
          </p>
          {error.keptTime !== null && <p data-testid="scan-kept">{T.kept(error.keptTime)}</p>}
        </div>
      )}
      {shownReport === null && latest === null && (
        <div data-testid="scan-saved-sites">
          {sites.phase === 'loading' && <p class="explain">{T.sitesLoading}</p>}
          {sites.phase === 'failed' && (
            <div class="row">
              <p class="alert" role="alert" data-testid="scan-sites-error">
                <AlertText text={T.sitesFailed} />
              </p>
              <button type="button" data-testid="scan-sites-retry" onClick={() => void loadSites()}>
                {T.tryAgain}
              </button>
            </div>
          )}
          {sites.phase === 'ok' &&
            (sites.items.length === 0 ? (
              <EmptyState title={T.sitesEmpty} />
            ) : (
              <>
                <label>
                  {T.sitesLabel}{' '}
                  <select data-testid="scan-sites" value={pickedSite} onChange={(e) => pickSite(e.currentTarget.value)}>
                    <option value="">{T.sitesChoose}</option>
                    {sites.items.map((site, i) => (
                      <option value={String(i)} key={i}>
                        {cell(site)}
                      </option>
                    ))}
                  </select>
                </label>
                {sites.truncated && <p class="notice">{T.sitesTruncated}</p>}
              </>
            ))}
        </div>
      )}
      {/* Always in the page, so "A newer scan is ready." is announced when it appears. */}
      <div role="status" data-testid="scan-newer-status">
        {newerReady && savedShown !== null && <p class="notice">{T.newer}</p>}
      </div>
      {newerReady && savedShown !== null && (
        <div class="row" data-testid="scan-newer">
          <button type="button" data-testid="scan-show-newer" onClick={() => open(null)}>
            {T.showNewer}
          </button>
        </div>
      )}
      {shownReport !== null && (
        <>
          <Report r={shownReport} saved={savedShown !== null} headingRef={headingRef} onBack={savedShown !== null ? () => open(null) : null} backText={latest !== null ? T.back : T.closeSaved} />
          <p class="explain">{T.downloadNote}</p>
          <div class="row">
            <button type="button" data-testid="scan-export-json" onClick={() => saveAs('json')}>
              {T.exportJson}
            </button>
            <button type="button" data-testid="scan-export-md" onClick={() => saveAs('md')}>
              {T.exportMd}
            </button>
          </div>
          {downloadFailed && (
            <p class="alert" role="alert" data-testid="scan-download-error">
              <AlertText text={T.downloadFailed} />
            </p>
          )}
        </>
      )}
      <div data-testid="scan-history">
        <h3>{T.historyTitle}</h3>
        {history.phase === 'none' && <p class="explain">{sites.phase === 'ok' && sites.items.length > 0 ? T.historyNoReport : T.historyNoSites}</p>}
        {history.phase === 'loading' && <p class="explain">{T.historyLoading}</p>}
        {history.phase === 'invalid' && (
          <p class="explain">{T.historyInvalid}</p>
        )}
        {history.phase === 'failed' && (
          <div class="row">
            <p class="alert" role="alert" data-testid="scan-history-error">
              <AlertText text={T.historyFailed} />
            </p>
            {historySite !== null && (
              <button type="button" data-testid="scan-history-retry" onClick={() => void loadHistory(historySite)}>
                {T.tryAgain}
              </button>
            )}
          </div>
        )}
        {history.phase === 'ok' &&
          (history.items.length === 0 ? (
            <EmptyState title={T.historyEmpty} />
          ) : (
            <>
              <ul class="plain">
                {history.items.map((item, i) => {
                  // By site and time: a history read again gives new objects for the same saved scans.
                  const current = savedShown !== null && savedShown.t === item.t && str(savedShown.report.site) === str(item.report.site);
                  return (
                    <li key={`${item.t}-${i}`}>
                      <button type="button" data-testid="scan-history-item" aria-current={current ? 'true' : undefined} onClick={() => open(item)}>
                        {T.historyItem(scanTimeText(item.t), cell(item.report.site))}
                      </button>
                      {current && T.historyShown}
                    </li>
                  );
                })}
              </ul>
              {history.truncated && <p class="notice">{T.historyTruncated}</p>}
            </>
          ))}
      </div>
    </section>
  );
}
