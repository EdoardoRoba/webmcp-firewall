/**
 * Import and export (Advanced): save the person's rules and the audit log as files on this
 * computer, and load rules from a file. Files are made by src/ui/shared/export.ts and read by
 * src/ui/shared/import.ts; nothing leaves the browser (`download` is a Blob and an `<a download>`).
 *
 * Needs no settings: with `view: null` the log exports work and the rules part says the rules
 * cannot be read. The log export uses the filter the Log section shows (`logFilter`, kept by the
 * shell), or the whole log; it shows how many entries it has read, can be cancelled (nothing is
 * saved), and a page that cannot be read stops it: nothing is saved unless the person asks for
 * the part that was read, which says in the file that it is incomplete.
 *
 * Import never writes on its own: a file is read only when it is at most IMPORT_MAX_BYTES (by
 * `File.size`, before reading), checked, and summed up (how many rules, how many Allow rules, how
 * many need the wide-rule warning, how many sites can never match); then Import writes it through
 * the shell's `write`, replacing the saved rules, or with "Add to my rules instead" after them.
 * Unsaved rule changes in the Rules section must be discarded first (said, with a button), so an
 * import never silently drops them. A save refused with `conflict` writes nothing and says so;
 * the preview then counts from the latest saved rules, and Import again writes on top of them.
 * Locked rules (`locks.userRules`) and read-only show the import disabled; exports change nothing
 * and stay available. Text from the file is shown only as cut, visible text.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { LogFilter } from '../../engine/log';
import { RULESET_LIMITS, validateRuleSet, type Rule, type RuleSet } from '../../engine/rules';
import { AlertText } from '../shared/AlertText';
import { download as saveFile } from '../shared/download';
import { exportLog, rulesJson, type LogExport } from '../shared/export';
import { IMPORT_MAX_BYTES, IMPORT_TEXT, parseRulesImport, type ImportSummary } from '../shared/import';
import { Locked } from '../shared/Locked';
import { shown, shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';
import { OUTCOME_LABELS, TYPE_LABELS } from './log-text';
import { DRAFT_LOCKED, READ_ONLY_NOTE } from './shell-text';

const MAX_RULES = RULESET_LIMITS.maxRules;
/** Errors listed at most. */
const MAX_ERRORS = 20;
const RULES_FILE = 'webmcp-firewall-rules.json';

const count = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
const rules = (n: number): string => count(n, 'rule', 'rules');

export const IMPORT_EXPORT_TEXT = Object.freeze({
  title: 'Import and export',
  intro: 'Files are saved on this computer only. Log files hold text that web pages wrote: open them as data, never as a web page.',
  rulesTitle: 'Rules',
  rulesUnavailable: 'Rules cannot be read right now.',
  exportRules: 'Export rules',
  exportSaved: 'Export rules saves your saved rules, not the unsaved changes in the Rules section.',
  rulesExported: 'Rules saved to a file.',
  storedUnreadable: 'Your saved rules could not be read, so they were not exported.',
  importRules: 'Import rules',
  importHelp: 'Choose a rules file (.json, at most 1 MiB). Nothing changes until you press Import.',
  oneFile: 'Choose one file.',
  readFailed: 'The file could not be read.',
  replacePreview: (n: number) => `${rules(n)} will replace your rules`,
  replaceRemoves: (n: number) => `Your ${count(n, 'saved rule', 'saved rules')} will be removed.`,
  appendPreview: (n: number) => `${rules(n)} will be added`,
  appendOrder: (existing: number) => `They go after your ${rules(existing)}, so yours are checked first.`,
  allowCount: (n: number) => `${count(n, 'is an Allow rule', 'are Allow rules')}.`,
  wideCount: (n: number) => `${count(n, 'Allow rule lets', 'Allow rules let')} calls through widely, without asking: check them in the Rules section after the import.`,
  neverCount: (n: number) => `${count(n, 'rule has a site that can', 'rules have a site that can')} never match.`,
  append: 'Add to my rules instead',
  appendUnreadable: 'Your saved rules could not be read, so the file can only replace them.',
  overLimit: (total: number) => `That would make ${rules(total)}; at most ${MAX_RULES.toLocaleString('en-US')} are allowed. Replace your rules instead, or import fewer.`,
  draftsFirst: 'You have unsaved changes in the Rules section. Discard them before importing, or save them there first.',
  discardDrafts: 'Discard unsaved rule changes',
  confirm: 'Import',
  cancel: 'Cancel',
  imported: (n: number) => `Imported ${rules(n)}.`,
  notImported: 'Nothing was imported.',
  conflict: 'Your rules or settings changed elsewhere meanwhile, so nothing was imported. Check the counts above and press Import again.',
  conflictReplace: 'Your rules or settings changed elsewhere meanwhile, so nothing was imported. Press Import again to replace them.',
  logTitle: 'Log',
  wholeLog: 'The log export saves the whole log.',
  filterUsed: (desc: string) => `The log export uses the filter shown in the Log section: ${desc}.`,
  exportJson: 'Export log as JSON',
  exportCsv: 'Export log as CSV',
  snapshot: 'The log keeps changing while it is read; the file says so, and says whether it was read to the end.',
  exporting: 'Exporting the log…',
  progress: (n: number) => `${count(n, 'entry', 'entries')} read`,
  searching: (n: number) => `${count(n, 'entry', 'entries')} read, still searching`,
  cancelExport: 'Cancel',
  saved: (n: number) => `Saved ${count(n, 'entry', 'entries')}.`,
  cut: (n: number) => `Saved ${count(n, 'entry', 'entries')}. The export was cut at 50 MiB: narrow the filter in the Log section to save the rest.`,
  cancelled: 'Export cancelled. Nothing was saved.',
  failed: (n: number) =>
    n === 0 ? 'The log could not be read, so nothing was saved. Try again in a moment.' : `The log could not be read to the end: ${count(n, 'entry was', 'entries were')} read. Nothing was saved.`,
  savePartial: 'Save what was read (the file says it is incomplete)',
  discardPartial: 'Discard',
  partialSaved: (n: number) => `Saved ${count(n, 'entry', 'entries')} in a file marked incomplete.`,
  saveFailed: 'The file could not be saved.',
});
const T = IMPORT_EXPORT_TEXT;

/** The live region announces the running count at most once per this many entries. */
const ANNOUNCE_EVERY = 2000;

/** A local date and time stamp of digits and hyphens, for file names. */
function stamp(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
}

/** The filter in words. Every value is the person's own, made visible anyway. */
function filterText(f: LogFilter): string | null {
  const parts: string[] = [];
  if (typeof f.tabId === 'number') parts.push(`tab ${f.tabId}`);
  if (typeof f.origin === 'string') parts.push(`site ${shownInline(f.origin)}`);
  if (typeof f.site === 'string') parts.push(`site ${shownInline(f.site)}`);
  if (Array.isArray(f.types)) parts.push(`type ${f.types.map((t) => (Object.hasOwn(TYPE_LABELS, t) ? TYPE_LABELS[t] : shownInline(String(t)))).join(' or ')}`);
  if (typeof f.outcome === 'string' && Object.hasOwn(OUTCOME_LABELS, f.outcome)) parts.push(`outcome ${OUTCOME_LABELS[f.outcome]}`);
  const date = (t: number) => {
    try {
      return new Date(t).toLocaleString();
    } catch {
      return String(t);
    }
  };
  if (typeof f.since === 'number') parts.push(`from ${date(f.since)}`);
  if (typeof f.until === 'number') parts.push(`to ${date(f.until)}`);
  return parts.length === 0 ? null : parts.join('; ');
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

function storedRules(view: SectionProps['view']): Rule[] | null {
  try {
    const r = view?.settings.userRules.rules;
    return Array.isArray(r) ? r : null;
  } catch {
    return null;
  }
}

type Pending = { rules: Rule[]; summary: ImportSummary };
type ImportStatus = { kind: 'imported'; n: number } | { kind: 'not-imported' } | { kind: 'conflict'; append: boolean } | { kind: 'locked' } | null;
type Format = 'json' | 'csv';
type ExportState =
  | { phase: 'idle' }
  /** `searching`: the last page added no entries (the filter matched none there). */
  | { phase: 'running'; n: number; searching: boolean }
  | { phase: 'done'; n: number; cut: boolean }
  | { phase: 'cancelled' }
  | { phase: 'failed'; n: number; result: LogExport; format: Format }
  | { phase: 'partial-saved'; n: number }
  | { phase: 'save-failed' };

const TYPES: Record<Format, 'application/json' | 'text/csv'> = { json: 'application/json', csv: 'text/csv' };

export function ImportExport({ api, view, write, readOnly, rulesDraft, logFilter, download, lead }: SectionProps) {
  const save = download ?? saveFile;
  const filter: LogFilter = isObj(logFilter) ? logFilter : {};
  const locked = view?.locks?.userRules === true;
  const stored = storedRules(view);
  const drafts = rulesDraft?.value != null;

  const [pending, setPending] = useState<Pending | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [append, setAppend] = useState(false);
  const [importStatus, setImportStatus] = useState<ImportStatus>(null);
  const [rulesStatus, setRulesStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [exp, setExp] = useState<ExportState>({ phase: 'idle' });
  const fileRef = useRef<HTMLInputElement>(null);
  const readToken = useRef(0);
  const cancelRef = useRef(false);
  const mounted = useRef(true);

  // Leaving the section cancels a running export: nothing is saved.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      cancelRef.current = true;
    };
  }, []);

  // The organization starts setting the rules while an import waits for confirmation: the preview
  // would sit inside the disabled fieldset (its Cancel too). It is dropped, and that is said.
  useEffect(() => {
    if (!locked) return;
    readToken.current++;
    if (pending !== null) setImportStatus({ kind: 'locked' });
    setPending(null);
    setErrors([]);
    clearFile();
  }, [locked]);

  // ---- rules -------------------------------------------------------------------------------------

  const exportRules = (): void => {
    if (stored === null) return setRulesStatus(T.storedUnreadable);
    const set: RuleSet = { format: 'webmcp-firewall.rules', version: 1, rules: stored };
    if (!validateRuleSet(set).ok) return setRulesStatus(T.storedUnreadable);
    try {
      save(RULES_FILE, [rulesJson(set)], 'application/json');
      setRulesStatus(T.rulesExported);
    } catch {
      setRulesStatus(T.saveFailed);
    }
  };

  const clearFile = (): void => {
    if (fileRef.current !== null) {
      try {
        fileRef.current.value = '';
      } catch {
        // a test double or an old browser: the next choice still reads
      }
    }
  };

  const choose = async (e: Event): Promise<void> => {
    const mine = ++readToken.current;
    setPending(null);
    setErrors([]);
    setImportStatus(null);
    setAppend(false);
    if (readOnly || locked) return;
    const files = (e.currentTarget as HTMLInputElement).files;
    if (files === null || files.length === 0) return;
    // Every refusal clears the input, so choosing the same (fixed) file again fires `change`.
    const refuse = (errs: string[]): void => {
      setErrors(errs);
      clearFile();
    };
    if (files.length !== 1) return refuse([T.oneFile]);
    const file = files[0]!;
    // No read at all past the size limit.
    if (typeof file.size !== 'number' || !(file.size <= IMPORT_MAX_BYTES)) return refuse([IMPORT_TEXT.tooLarge]);
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (mine === readToken.current) refuse([T.readFailed]);
      return;
    }
    if (mine !== readToken.current) return;
    const r = parseRulesImport(text, file.size);
    if (!r.ok) return refuse(r.errors);
    setPending({ rules: r.rules.rules, summary: r.summary });
  };

  const canAppend = stored !== null;
  const appending = append && canAppend;
  const total = pending === null ? 0 : appending ? stored!.length + pending.rules.length : pending.rules.length;
  const overLimit = pending !== null && total > MAX_RULES;
  const blocked = readOnly || locked || busy;
  const canConfirm = pending !== null && !blocked && !drafts && !overLimit;

  const confirm = async (): Promise<void> => {
    if (!canConfirm || pending === null) return;
    const next = appending ? [...stored!, ...pending.rules] : pending.rules;
    const set: RuleSet = { format: 'webmcp-firewall.rules', version: 1, rules: next };
    const check = validateRuleSet(set);
    if (!check.ok) {
      setErrors(check.errors.map((x) => shown(x)));
      setImportStatus({ kind: 'not-imported' });
      return;
    }
    setBusy(true);
    setErrors([]);
    setImportStatus(null);
    const r = await write({ userRules: set }, { handled: ['invalid', 'conflict'] });
    if (!mounted.current) return;
    setBusy(false);
    if (r.ok) {
      setPending(null);
      setAppend(false);
      clearFile();
      setImportStatus({ kind: 'imported', n: pending.rules.length });
      return;
    }
    if (r.error === 'conflict') return setImportStatus({ kind: 'conflict', append: appending });
    if (r.error === 'invalid') setErrors(Array.isArray(r.errors) ? r.errors.filter((x): x is string => typeof x === 'string').map((x) => shown(x)) : []);
    setImportStatus({ kind: 'not-imported' });
  };

  const cancelImport = (): void => {
    readToken.current++;
    setPending(null);
    setErrors([]);
    setAppend(false);
    clearFile();
  };

  // ---- log ---------------------------------------------------------------------------------------

  const running = exp.phase === 'running';
  const fileName = (format: Format, suffix = ''): string => `webmcp-firewall-log-${stamp()}${suffix}.${format}`;

  const runExport = async (format: Format): Promise<void> => {
    if (running) return;
    cancelRef.current = false;
    setExp({ phase: 'running', n: 0, searching: false });
    let last = 0;
    const r = await exportLog(api, filter, format, {
      onProgress: (n) => {
        const searching = n === last;
        last = n;
        if (mounted.current && !cancelRef.current) setExp({ phase: 'running', n, searching });
      },
      isCancelled: () => cancelRef.current,
    });
    if (!mounted.current) return;
    if (r.cancelled) return setExp({ phase: 'cancelled' });
    if (r.failed) return setExp({ phase: 'failed', n: r.events, result: r, format });
    try {
      save(fileName(format, r.cut ? '-cut' : ''), r.parts, TYPES[format]);
      setExp({ phase: 'done', n: r.events, cut: r.cut });
    } catch {
      setExp({ phase: 'save-failed' });
    }
  };

  const savePartial = (): void => {
    if (exp.phase !== 'failed') return;
    try {
      save(fileName(exp.format, '-incomplete'), exp.result.parts, TYPES[exp.format]);
      setExp({ phase: 'partial-saved', n: exp.n });
    } catch {
      setExp({ phase: 'save-failed' });
    }
  };

  // The live region: while running it speaks only each ANNOUNCE_EVERY entries (the count beside it is not live).
  const announced = exp.phase === 'running' ? Math.floor(exp.n / ANNOUNCE_EVERY) * ANNOUNCE_EVERY : 0;
  const progressText =
    exp.phase === 'running'
      ? announced === 0
        ? T.exporting
        : T.progress(announced)
      : exp.phase === 'done'
        ? exp.cut
          ? T.cut(exp.n)
          : T.saved(exp.n)
        : exp.phase === 'cancelled'
          ? T.cancelled
          : exp.phase === 'partial-saved'
            ? T.partialSaved(exp.n)
            : exp.phase === 'save-failed'
              ? T.saveFailed
              : '';
  const desc = filterText(filter);
  const rulesFailed = rulesStatus !== '' && rulesStatus !== T.rulesExported;
  const s = pending?.summary;

  return (
    <section aria-labelledby="section-title" data-testid="import-export">
      <h2 id="section-title">{T.title}</h2>
      {lead}
      {readOnly && (
        <p class="notice" data-testid="read-only">
          {READ_ONLY_NOTE}
        </p>
      )}
      <p class="explain">{T.intro}</p>

      <h3>{T.rulesTitle}</h3>
      {view === null ? (
        <p class="alert" data-testid="rules-unavailable">
          <AlertText text={T.rulesUnavailable} />
        </p>
      ) : (
        <>
          {drafts && (
            <p class="notice" data-testid="export-drafts-note">
              {T.exportSaved}
            </p>
          )}
          <div class="row">
            <button type="button" data-testid="export-rules" onClick={exportRules}>
              {T.exportRules}
            </button>
            {/* Saved is a note; not exported or not saved is an alert (the same region, so it is announced). */}
            <p class={rulesFailed ? 'alert' : 'notice'} role="status" aria-live="polite" data-testid="export-rules-status">
              {rulesFailed ? <AlertText text={rulesStatus} /> : rulesStatus}
            </p>
          </div>
          <Locked locked={locked}>
            <fieldset class="plain" disabled={readOnly || busy}>
              <label>
                {T.importRules}{' '}
                <input type="file" ref={fileRef} data-testid="import-rules-file" accept="application/json,.json" aria-describedby="import-help" onChange={(e) => void choose(e)} />
              </label>
              <p id="import-help" class="explain">
                {T.importHelp}
              </p>
              {errors.length > 0 && (
                <ul class="alert" role="alert" data-testid="import-errors">
                  {errors.slice(0, MAX_ERRORS).map((x, i) => (
                    <li key={i}>{x}</li>
                  ))}
                </ul>
              )}
              {pending !== null && s !== undefined && (
                <div data-testid="import-review">
                  <div data-testid="import-preview">
                    <p>{appending ? T.appendPreview(s.rules) : T.replacePreview(s.rules)}</p>
                    {!appending && stored !== null && stored.length > 0 && (
                      <p class="alert">
                        <AlertText text={T.replaceRemoves(stored.length)} />
                      </p>
                    )}
                    <ul class="explain">
                      <li>{T.allowCount(s.allow)}</li>
                      {s.wide > 0 && <li class="alert">{T.wideCount(s.wide)}</li>}
                      {s.neverMatch > 0 && <li class="alert">{T.neverCount(s.neverMatch)}</li>}
                      {appending && <li>{T.appendOrder(stored!.length)}</li>}
                    </ul>
                  </div>
                  <label>
                    <input type="checkbox" data-testid="import-append" checked={appending} disabled={!canAppend} onChange={(e) => setAppend(e.currentTarget.checked)} /> {T.append}
                  </label>
                  {!canAppend && (
                    <p class="alert">
                      <AlertText text={T.appendUnreadable} />
                    </p>
                  )}
                  {overLimit && (
                    <p class="alert" role="alert" data-testid="import-over-limit">
                      <AlertText text={T.overLimit(total)} />
                    </p>
                  )}
                  {drafts && (
                    <div class="row">
                      <p class="alert" role="alert" data-testid="import-drafts">
                        <AlertText text={T.draftsFirst} />
                      </p>
                      <button type="button" data-testid="import-discard-drafts" onClick={() => rulesDraft?.set(null)}>
                        {T.discardDrafts}
                      </button>
                    </div>
                  )}
                  <div class="row main-actions">
                    <button type="button" class="primary" data-testid="import-confirm" disabled={!canConfirm} onClick={() => void confirm()}>
                      {T.confirm}
                    </button>
                    <button type="button" data-testid="import-cancel" onClick={cancelImport}>
                      {T.cancel}
                    </button>
                  </div>
                </div>
              )}
            </fieldset>
          </Locked>
          {/* One live region for every outcome: anything but an import that took looks like an alert. */}
          <p class={importStatus === null || importStatus.kind === 'imported' ? 'notice' : 'alert'} role="status" aria-live="polite" data-testid="import-status">
            {importStatus === null ? '' : importStatus.kind === 'imported' ? T.imported(importStatus.n) : <AlertText text={importStatus.kind === 'locked' ? DRAFT_LOCKED : importStatus.kind === 'conflict' ? (importStatus.append ? T.conflict : T.conflictReplace) : T.notImported} />}
          </p>
        </>
      )}

      <h3>{T.logTitle}</h3>
      <p data-testid="export-filter">{desc === null ? T.wholeLog : T.filterUsed(desc)}</p>
      <p class="explain">{T.snapshot}</p>
      <div class="row">
        <button type="button" data-testid="export-log-json" disabled={running} onClick={() => void runExport('json')}>
          {T.exportJson}
        </button>
        <button type="button" data-testid="export-log-csv" disabled={running} onClick={() => void runExport('csv')}>
          {T.exportCsv}
        </button>
        {running && (
          <button
            type="button"
            data-testid="export-cancel"
            onClick={() => {
              cancelRef.current = true;
            }}
          >
            {T.cancelExport}
          </button>
        )}
      </div>
      {exp.phase === 'running' && (
        <p class="explain" data-testid="export-count">
          {exp.searching ? T.searching(exp.n) : T.progress(exp.n)}
        </p>
      )}
      <p class={exp.phase === 'save-failed' ? 'alert' : 'notice'} role="status" aria-live="polite" data-testid="export-progress">
        {exp.phase === 'save-failed' ? <AlertText text={progressText} /> : progressText}
      </p>
      {exp.phase === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid="export-error">
            <AlertText text={T.failed(exp.n)} />
          </p>
          {exp.n > 0 && (
            <>
              <button type="button" data-testid="export-partial-save" onClick={savePartial}>
                {T.savePartial}
              </button>
              <button type="button" data-testid="export-partial-discard" onClick={() => setExp({ phase: 'idle' })}>
                {T.discardPartial}
              </button>
            </>
          )}
        </div>
      )}
    </section>
  );
}
