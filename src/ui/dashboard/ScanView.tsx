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
 * (`truncated`) says so above the table. A failed scan never leaves an older report standing for it.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SchemaFlag, ScanReport, ScanTool } from '../../engine/scan';
import { headUnits } from '../../shared/args-text';
import type { ScanNowAnswer } from '../../shared/page-api';
import type { Finding, PresetName } from '../../shared/types';
import { download as saveFile } from '../shared/download';
import { scanJson, scanMarkdown } from '../shared/export';
import { cut, findingText, inactiveText, shown, shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';
import { READ_ONLY_NOTE } from './shell-text';

/** Every page-written cell (and the `data-tool` name) is cut to this many characters. */
export const SCAN_CELL_CHARS = 300;

const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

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
  couldNot: 'The scan could not be done. Try again.',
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
    'kill-switch': 'The kill switch was on for this site.',
    idle: 'The firewall had seen no WebMCP tools on this tab.',
  } as Readonly<Record<string, string>>,
  unknownStatus: (s: string) => `Tab status: ${s}`,
  levels: { relaxed: 'Relaxed', balanced: 'Balanced', strict: 'Strict' } as Readonly<Record<PresetName, string>>,
  incomplete: 'This report is not complete: some of it was left out or cut to keep it small. The notes below say what.',
  showing: (n: number) => `Showing ${plural(n, 'tool', 'tools')}.`,
  toolsCaption: (n: number) => `Tools (${n.toLocaleString('en-US')})`,
  noTools: 'No tools were registered on this page when it was scanned.',
  columns: ['Tool', 'Description', 'From', 'Owner script', 'What it declares', 'Findings', 'Since first seen'] as readonly string[],
  party: { first: 'From this site', third: 'From another website' } as Readonly<Record<string, string>>,
  unknownParty: 'Not known',
  subframe: 'in a frame inside the page',
  unknownScript: 'Not known',
  flags: {
    'consequential-fields': 'Has inputs named like payments, payees or passwords',
    'uri-field': 'Takes a web address as input',
    'url-shaped': 'Looks like it sends or fetches data (by its name, description or inputs)',
    'read-only-claim': 'The page says it only reads data (a claim the firewall does not check)',
    'schema-unavailable': 'Its inputs could not be read',
  } as Readonly<Record<SchemaFlag, string>>,
  directiveStripped: 'Its description held instructions aimed at AI agents; the firewall removed them',
  noFlags: 'Nothing of note',
  noFindings: 'None',
  pin: {
    same: 'Unchanged since first seen',
    changed: 'Changed since first seen',
    new: 'Not pinned: no first-seen version is saved to compare with',
  } as Readonly<Record<ScanTool['pin'], string>>,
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
  historyNoReport: 'Earlier scans of a site are listed here after you scan it.',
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
const own = <V,>(table: Readonly<Record<string, V>>, key: unknown): V | undefined => (typeof key === 'string' && Object.hasOwn(table, key) ? table[key] : undefined);

type ScanError = 'no-answer' | 'no-page' | 'inactive' | 'could-not';
type HistoryItem = { t: number; report: ScanReport };
type History =
  | { phase: 'none' }
  | { phase: 'loading' }
  | { phase: 'ok'; items: HistoryItem[]; truncated: boolean }
  | { phase: 'failed' }
  | { phase: 'invalid' };

function errorText(e: ScanError, reason: unknown): string {
  if (e === 'no-page') return T.noPage;
  if (e === 'inactive') return `${T.inactive} ${inactiveText(reason).explain}`;
  if (e === 'no-answer') return T.noAnswer;
  return T.couldNot;
}

/** One tool's row. A tool that cannot be read is one row saying so. */
function ToolRow({ t }: { t: unknown }) {
  if (!isObj(t)) {
    return (
      <tr data-testid="scan-tool">
        <td colSpan={T.columns.length}>{T.unreadableTool}</td>
      </tr>
    );
  }
  const name = str(t.name);
  const title = str(t.title);
  const party = own(T.party, t.party) ?? T.unknownParty;
  const flags = arr(t.schemaFlags)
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
      <td>{shown(str(t.description), SCAN_CELL_CHARS)}</td>
      <td>
        {party}
        {t.frame === 'subframe' && <div class="explain">{T.subframe}</div>}
      </td>
      <td>{t.ownerScript === null || t.ownerScript === undefined ? T.unknownScript : cell(t.ownerScript)}</td>
      <td>
        {flags.length === 0 ? (
          T.noFlags
        ) : (
          <ul class="plain">
            {flags.map((f) => (
              <li key={f}>{f}</li>
            ))}
          </ul>
        )}
      </td>
      <td>
        {findings.length === 0 ? (
          T.noFindings
        ) : (
          <ul class="plain">
            {findings.map((f, i) => (
              <li key={i} data-testid="scan-finding">
                {findingText({ ...f, reason: cut(str(f.reason), SCAN_CELL_CHARS) })}
              </li>
            ))}
          </ul>
        )}
      </td>
      <td>{own(T.pin, t.pin) ?? T.unknownPin}</td>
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

/** The shown report: header, cut notice, tools table, lists and notes. */
function Report({ r, saved, stored, headingRef, onBack }: { r: ScanReport; saved: boolean; stored: boolean; headingRef: { current: HTMLHeadingElement | null }; onBack: (() => void) | null }) {
  const o: Record<string, unknown> = isObj(r) ? (r as unknown as Record<string, unknown>) : {};
  const site = cell(o.site);
  const time = scanTimeText(o.at);
  const tools = arr(o.tools);
  const unwrapped = arr(o.unwrapped).map(cell);
  const forms = arr(o.forms).map((f) => (isObj(f) ? `${cell(f.name)}${f.guarded === true ? ` (${T.guarded})` : ''}` : cell(f)));
  const notes = arr(o.notes).map((x) => shown(str(x), SCAN_CELL_CHARS * 2));
  return (
    <div data-testid="scan-report">
      <div data-testid="scan-header">
        <h3 id="scan-heading" data-testid="scan-heading" tabIndex={-1} ref={headingRef}>
          {saved ? T.saved(time) : T.latest(site)}
        </h3>
        {onBack !== null && (
          <button type="button" data-testid="scan-back" onClick={onBack}>
            {T.back}
          </button>
        )}
        <ul class="plain">
          {saved && <li>{T.site(site)}</li>}
          <li>{T.scannedAt(time)}</li>
          <li>{T.level(own(T.levels, o.preset) ?? cell(o.preset))}</li>
          <li>{own(T.status, o.status) ?? T.unknownStatus(cell(o.status))}</li>
          <li>{T.snapshot}</li>
        </ul>
        {!saved && !stored && (
          <p class="notice" role="status" data-testid="scan-not-stored">
            {T.notStored}
          </p>
        )}
      </div>
      {o.truncated === true && (
        <p class="alert" data-testid="scan-incomplete">
          {T.showing(tools.length)} {T.incomplete}
        </p>
      )}
      {tools.length === 0 ? (
        <p>{T.noTools}</p>
      ) : (
        <table class="log scan">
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
              <ToolRow t={t} key={i} />
            ))}
          </tbody>
        </table>
      )}
      <NameList id="scan-unwrapped" title={T.unwrappedTitle} names={unwrapped} />
      <NameList id="scan-forms" title={T.formsTitle} names={forms} explain={T.formsExplain} />
      {notes.length > 0 && <NameList id="scan-notes" title={T.notesTitle} names={notes} />}
    </div>
  );
}

const isReport = (x: unknown): x is ScanReport => isObj(x) && x.format === 'webmcp-firewall.scan';

export function ScanView({ api, readOnly, scanTab, download }: SectionProps) {
  const save = download ?? saveFile;
  const [latest, setLatest] = useState<{ report: ScanReport; stored: boolean } | null>(null);
  const [savedShown, setSavedShown] = useState<HistoryItem | null>(null);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<{ e: ScanError; reason?: unknown } | null>(null);
  const [status, setStatus] = useState('');
  const [history, setHistory] = useState<History>({ phase: 'none' });
  const [downloadFailed, setDownloadFailed] = useState(false);
  const [focusRound, setFocusRound] = useState(0);
  const runningRef = useRef(false);
  const mounted = useRef(true);
  const historyToken = useRef(0);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    mounted.current = true;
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
    setHistory({ phase: 'loading' });
    let a: Awaited<ReturnType<typeof api.scanHistory>>;
    try {
      a = await api.scanHistory(site);
    } catch {
      a = undefined;
    }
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
    setRunning(true);
    setError(null);
    setDownloadFailed(false);
    setStatus(T.scanning);
    let a: ScanNowAnswer | undefined;
    try {
      a = await api.scanNow(scanTab);
    } catch {
      a = undefined;
    }
    runningRef.current = false;
    if (!mounted.current) return;
    setRunning(false);
    if (isObj(a) && a.ok === true && isReport(a.report)) {
      setLatest({ report: a.report, stored: a.stored !== false });
      setSavedShown(null);
      setStatus(T.done);
      setFocusRound((n) => n + 1);
      void loadHistory(str(a.report.site));
      return;
    }
    // A failure never leaves an older report standing for this scan.
    setLatest(null);
    setSavedShown(null);
    historyToken.current++;
    setHistory({ phase: 'none' });
    setStatus('');
    if (!isObj(a)) return setError({ e: 'no-answer' });
    if (a.ok === false && a.error === 'no-page') return setError({ e: 'no-page' });
    if (a.ok === false && a.error === 'inactive') return setError({ e: 'inactive', reason: a.reason });
    setError({ e: 'could-not' });
  };

  const shownReport = savedShown?.report ?? latest?.report ?? null;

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
    setSavedShown(item);
    setDownloadFailed(false);
    setFocusRound((n) => n + 1);
  };

  return (
    <section aria-labelledby="section-title" data-testid="scan">
      <h2 id="section-title">{T.title}</h2>
      {readOnly && (
        <p class="notice" data-testid="read-only">
          {READ_ONLY_NOTE}
        </p>
      )}
      <p class="explain">{T.intro}</p>
      {scanTab === null ? (
        <p data-testid="scan-no-tab">{T.noTab}</p>
      ) : (
        <div class="row">
          {latest === null && <p>{T.ready}</p>}
          <button type="button" data-testid="scan-run" disabled={readOnly || running} onClick={() => void run()}>
            {latest === null ? T.scan : T.again}
          </button>
        </div>
      )}
      <p class="notice" role="status" aria-live="polite" data-testid="scan-status">
        {status}
      </p>
      {error !== null && (
        <p class="alert" role="alert" data-testid="scan-error">
          {errorText(error.e, error.reason)}
        </p>
      )}
      {shownReport !== null && (
        <>
          <Report r={shownReport} saved={savedShown !== null} stored={latest?.stored !== false} headingRef={headingRef} onBack={savedShown !== null && latest !== null ? () => open(null) : null} />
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
              {T.downloadFailed}
            </p>
          )}
        </>
      )}
      <div data-testid="scan-history">
        <h3>{T.historyTitle}</h3>
        {history.phase === 'none' && <p class="explain">{T.historyNoReport}</p>}
        {history.phase === 'loading' && <p class="notice">{T.historyLoading}</p>}
        {history.phase === 'invalid' && <p class="notice">{T.historyInvalid}</p>}
        {history.phase === 'failed' && (
          <div class="row">
            <p class="alert" role="alert" data-testid="scan-history-error">
              {T.historyFailed}
            </p>
            {latest !== null && (
              <button type="button" data-testid="scan-history-retry" onClick={() => void loadHistory(str(latest.report.site))}>
                {T.tryAgain}
              </button>
            )}
          </div>
        )}
        {history.phase === 'ok' &&
          (history.items.length === 0 ? (
            <p>{T.historyEmpty}</p>
          ) : (
            <>
              <ul class="plain">
                {history.items.map((item, i) => (
                  <li key={`${item.t}-${i}`}>
                    <button type="button" data-testid="scan-history-item" aria-current={savedShown === item ? 'true' : undefined} onClick={() => open(item)}>
                      {T.historyItem(scanTimeText(item.t), cell(item.report.site))}
                    </button>
                    {savedShown === item && T.historyShown}
                  </li>
                ))}
              </ul>
              {history.truncated && <p class="notice">{T.historyTruncated}</p>}
            </>
          ))}
      </div>
    </section>
  );
}
