/**
 * Settings: the sites with remembered tool versions, with how many and how much space each takes
 * (from the worker's index, so every site is listed, not only the first tools), "Forget all for this
 * site" per site, and "Forget all remembered versions" with a confirmation step. A full share
 * keeps new tools out (nothing is forgotten on its own), so this is how a person makes room.
 *
 * Site names come from pages: shown as text through `shownInline`, cut. A failed read says so
 * (never an empty list); a failed action says so on its row or under the button. After an action the
 * list is read again and `onChanged` lets the tool list read again too. Nothing here can block a site.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { PinSiteSummary } from '../../shared/page-api';
import { AlertText } from '../shared/AlertText';
import type { FirewallApi } from '../shared/api';
import { LIST_FAILED } from '../shared/plain';
import { shownInline } from '../shared/text';
import { StackCell } from '../shared/StackCell';
import { EMPTY_HELP, EmptyState } from '../shared/EmptyState';

/** Rows rendered at most. */
export const MAX_SITE_ROWS = 200;
const CELL_CHARS = 200;

/** A size in plain units (the worker counts UTF-8 bytes). */
export function sizeText(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${Math.round(bytes)} bytes`;
  if (bytes < 1_048_576) return `${Math.ceil(bytes / 1024).toLocaleString('en-US')} KB`;
  return `${(bytes / 1_048_576).toFixed(1)} MB`;
}

export const PIN_SITES_TEXT = Object.freeze({
  title: 'Sites with remembered tool versions',
  help: 'How many tool versions the firewall remembers for each site, and the space they take. When a share is full, new tools are not remembered until you forget some here.',
  empty: 'No site has remembered tool versions.',
  filter: 'Find a site',
  noMatch: 'No site with remembered tool versions matches.',
  site: 'Site',
  count: 'Versions',
  size: 'Size',
  forgetSite: 'Forget all for this site',
  forgetSiteHelp: "The next time the site registers its tools, the firewall remembers those versions as the new normal. A change made before then is not reported.",
  forgetSiteFailed: "This site's versions could not be forgotten. Try again.",
  forgetAll: 'Forget all remembered versions',
  confirm:
    'Forget every remembered tool version, on every site? The firewall then remembers each tool as it next sees it, so a change made before then is not reported. This cannot be undone.',
  confirmYes: 'Forget all',
  confirmNo: 'Cancel',
  forgetAllFailed: 'The remembered versions could not be forgotten. Try again.',
  forgotAll: (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'version' : 'versions'} forgotten.`,
  loading: 'Loading…',
  failed: LIST_FAILED,
  retry: 'Try again',
  truncated: (n: number) => `Showing the first ${n} sites.`,
});
const T = PIN_SITES_TEXT;

type State = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; items: PinSiteSummary[]; truncated: boolean };

const isSummary = (x: unknown): x is PinSiteSummary =>
  typeof x === 'object' && x !== null && typeof (x as PinSiteSummary).site === 'string' && typeof (x as PinSiteSummary).count === 'number' && typeof (x as PinSiteSummary).bytes === 'number';

export function PinSites({ api, readOnly, round, onChanged }: { api: FirewallApi; readOnly: boolean; round: number; onChanged(): void }) {
  const [list, setList] = useState<State>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [allResult, setAllResult] = useState<{ ok: true; removed: number } | { ok: false } | null>(null);
  const [filter, setFilter] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  const confirmNo = useRef<HTMLButtonElement>(null);
  const filterRef = useRef('');
  /** Only the latest read is shown (a slower earlier answer for another filter is dropped). */
  const reads = useRef(0);

  const load = async (): Promise<void> => {
    const read = ++reads.current;
    const match = filterRef.current.trim();
    let r: Awaited<ReturnType<FirewallApi['pinsSites']>>;
    try {
      r = await api.pinsSites(match === '' ? undefined : match);
    } catch {
      r = undefined;
    }
    if (read !== reads.current) return;
    setList(r?.ok === true && Array.isArray(r.items) ? { kind: 'ready', items: r.items.filter(isSummary), truncated: r.truncated === true } : { kind: 'failed' });
  };
  useEffect(() => {
    void load();
  }, [round]);
  // Focus follows the confirmation: to Cancel when it opens, back to Forget all when it closes.
  const forgetAllButton = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  useEffect(() => {
    if (confirming) confirmNo.current?.focus();
    else if (wasConfirming.current) forgetAllButton.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);

  const forgetSite = async (site: string): Promise<void> => {
    if (busy || readOnly) return;
    setBusy(true);
    let ok = false;
    try {
      ok = (await api.pinsReset(site))?.ok === true;
    } catch {
      ok = false;
    }
    setRowError(ok ? null : site);
    if (ok) {
      onChanged();
      await load();
      heading.current?.focus();
    }
    setBusy(false);
  };

  const forgetAll = async (): Promise<void> => {
    if (busy || readOnly) return;
    setBusy(true);
    let r: Awaited<ReturnType<FirewallApi['pinsResetAll']>>;
    try {
      r = await api.pinsResetAll();
    } catch {
      r = undefined;
    }
    setConfirming(false);
    setAllResult(r?.ok === true && typeof r.removed === 'number' ? { ok: true, removed: r.removed } : { ok: false });
    if (r?.ok === true) {
      onChanged();
      await load();
    }
    heading.current?.focus();
    setBusy(false);
  };

  const onFilter = (value: string): void => {
    filterRef.current = value;
    setFilter(value);
    void load();
  };
  // The worker filters on the stored name (so a site past the first listed ones is found); the shown
  // text is filtered too, the same plain substring with case ignored.
  const q = filter.trim().toLowerCase();
  const matches = (s: PinSiteSummary): boolean => q === '' || s.site.toLowerCase().includes(q) || shownInline(s.site, CELL_CHARS).toLowerCase().includes(q);
  const shown = list.kind === 'ready' ? list.items.filter(matches).slice(0, MAX_SITE_ROWS) : [];
  const cut = list.kind === 'ready' && (list.truncated || list.items.length > MAX_SITE_ROWS);

  return (
    <div class="list" data-testid="pin-sites">
      <h3 id="pin-sites-title" tabIndex={-1} ref={heading}>
        {T.title}
      </h3>
      <p class="explain">{T.help}</p>
      <p id="pin-sites-forget-help" class="explain">
        {T.forgetSiteHelp}
      </p>
      <div class="row">
        <label>
          {T.filter}{' '}
          <input type="search" data-testid="pin-sites-filter" value={filter} maxLength={200} onInput={(e) => onFilter((e.currentTarget as HTMLInputElement).value)} />
        </label>
      </div>
      {list.kind === 'loading' && <p class="explain">{T.loading}</p>}
      {list.kind === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid="pin-sites-error">
            <AlertText text={T.failed} />
          </p>
          <button type="button" data-testid="pin-sites-retry" onClick={() => void load()}>
            {T.retry}
          </button>
        </div>
      )}
      {list.kind === 'ready' && shown.length === 0 && (
        // A search that matches nothing is not an empty list: no help then.
        <EmptyState testid="pin-sites-empty" title={q === '' ? T.empty : T.noMatch}>
          {q === '' ? EMPTY_HELP.pinSites : undefined}
        </EmptyState>
      )}
      {cut && (
        <p class="notice" data-testid="pin-sites-truncated">
          {T.truncated(shown.length)}
        </p>
      )}
      {shown.length > 0 && (
        <table class="sites stack">
          <thead>
            <tr>
              <th scope="col">{T.site}</th>
              <th scope="col">{T.count}</th>
              <th scope="col">{T.size}</th>
              <th scope="col">{T.forgetSite}</th>
            </tr>
          </thead>
          <tbody>
            {shown.map((s, i) => {
              const nameId = `pin-sites-row-${i}`;
              return (
                <tr key={`${i}-${s.site}`} data-testid="pin-site-row">
                  <th scope="row" id={nameId}>
                    {shownInline(s.site, CELL_CHARS)}
                  </th>
                  <StackCell label={T.count}>{s.count.toLocaleString('en-US')}</StackCell>
                  <StackCell label={T.size}>{sizeText(s.bytes)}</StackCell>
                  <td>
                    <button
                      type="button"
                      class="danger"
                      id={`pin-sites-button-${i}`}
                      data-testid="pin-site-forget"
                      disabled={busy || readOnly || s.count === 0}
                      aria-labelledby={`pin-sites-button-${i} ${nameId}`}
                      aria-describedby="pin-sites-forget-help"
                      onClick={() => void forgetSite(s.site)}
                    >
                      {T.forgetSite}
                    </button>
                    {rowError === s.site && (
                      <p class="alert" role="alert" data-testid="pin-site-error">
                        <AlertText text={T.forgetSiteFailed} />
                      </p>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {!confirming && (
        <div class="row">
          <button type="button" class="danger" ref={forgetAllButton} data-testid="pins-forget-all" disabled={busy || readOnly} onClick={() => (setAllResult(null), setConfirming(true))}>
            {T.forgetAll}
          </button>
        </div>
      )}
      {confirming && (
        <div class="row" role="group" aria-labelledby="pins-forget-all-confirm-text" data-testid="pins-forget-all-confirmation">
          <p id="pins-forget-all-confirm-text">{T.confirm}</p>
          <button type="button" class="danger strong" data-testid="pins-forget-all-confirm" disabled={busy || readOnly} onClick={() => void forgetAll()}>
            {T.confirmYes}
          </button>
          <button type="button" ref={confirmNo} data-testid="pins-forget-all-cancel" disabled={busy} onClick={() => setConfirming(false)}>
            {T.confirmNo}
          </button>
        </div>
      )}
      {/* Always in the page, so the result put in it is announced. */}
      <div role="status" data-testid="pins-forget-all-status">
        {allResult !== null && allResult.ok && (
          <p class="notice" data-testid="pins-forget-all-result">
            {T.forgotAll(allResult.removed)}
          </p>
        )}
      </div>
      {allResult !== null && !allResult.ok && (
        <p class="alert" role="alert" data-testid="pins-forget-all-result">
          <AlertText text={T.forgetAllFailed} />
        </p>
      )}
    </div>
  );
}
