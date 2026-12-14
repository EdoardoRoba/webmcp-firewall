/**
 * Fail-open history (Advanced log): the sites where the firewall stopped checking calls, from
 * `api.failOpenHistory(since)` (the worker groups `firewall_inactive` rows by origin and leaves
 * out the greys that still blocked). A failed read is said, never shown as an empty history.
 * Origins come from pages: shown as text through `shownInline`, never as links.
 */
import { useEffect, useState } from 'preact/hooks';
import { FAIL_OPEN_FLAG_COUNT, FAIL_OPEN_SCAN_MAX, MAX_SITES_LISTED, type FailOpenSite } from '../../shared/page-api';
import { AlertText } from '../shared/AlertText';
import type { FirewallApi } from '../shared/api';
import { FAIL_OPEN, FAIL_OPEN_PAST, inactiveText } from '../shared/text';
import { fieldText, LOG_FAILED, localTime } from './log-text';
import { StackCell } from '../shared/StackCell';
import { EmptyState } from '../shared/EmptyState';

/** How far back the history looks at most; less when the log keeps fewer days. */
export const FAIL_OPEN_DAYS = 30;
const DAY_MS = 86_400_000;
const MAX_REASONS = 10;

/** I3: the days the history covers, as text: min(30, retention), or, with no settings, both bounds said. */
const lastDays = (retention: number | null): string =>
  retention === null ? `in the last ${FAIL_OPEN_DAYS} days, or as far back as the log keeps entries if that is less` : `in the last ${lookBackDays(retention)} ${lookBackDays(retention) === 1 ? 'day' : 'days'}`;

/** min(30, retention): the log holds nothing older than its retention. */
export const lookBackDays = (retention: number | null): number => (retention !== null && Number.isSafeInteger(retention) && retention > 0 ? Math.min(FAIL_OPEN_DAYS, retention) : FAIL_OPEN_DAYS);

export const FAIL_OPEN_TEXT = Object.freeze({
  title: 'Fail-open history',
  intro: (retention: number | null) => `Sites where the firewall stopped checking tool calls ${lastDays(retention)}. Calls there ran without its checks.`,
  columns: ['Site', 'Times', 'Last time', 'Why'] as const,
  loading: 'Loading…',
  retry: 'Try again',
  empty: (retention: number | null) => `The firewall did not fail open on any site ${lastDays(retention)}.`,
  truncated: `Only the latest ${FAIL_OPEN_SCAN_MAX.toLocaleString('en-US')} entries were checked; there may be more.`,
  flag: 'Keeps failing open',
  flagHint: `Keeps failing open: ${FAIL_OPEN_FLAG_COUNT} or more times in the last 24 hours.`,
  /** An entry whose reasons were not recorded (never a bare "Why:"). */
  noReasons: 'Not recorded',
});

/** A fail-open reason in words: the popup's own explanation (`inactiveText`); an unknown reason is shown as text. */
const reasonWords = (r: unknown): string => {
  const t = inactiveText(typeof r === 'string' ? r : '', undefined, { failOpen: true });
  // A history: "ran", not "run" (the page may be checked again now).
  return `${t.status}. ${t.explain.replace(FAIL_OPEN, FAIL_OPEN_PAST)}`;
};

type State = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; items: FailOpenSite[]; truncated: boolean };

/** `retentionDays`: the log's retention from settings, or null when they are not loaded. */
export function FailOpen({ api, retentionDays = null, now = Date.now }: { api: FirewallApi; retentionDays?: number | null; now?: () => number }) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const load = async (): Promise<void> => {
    setState({ kind: 'loading' });
    let a: unknown;
    try {
      a = await api.failOpenHistory(now() - lookBackDays(retentionDays) * DAY_MS);
    } catch {
      a = undefined;
    }
    const r = a as { ok?: unknown; items?: unknown; truncated?: unknown } | null | undefined;
    if (typeof r !== 'object' || r === null || r.ok !== true || !Array.isArray(r.items)) return setState({ kind: 'failed' });
    const items = (r.items as unknown[]).filter((x): x is FailOpenSite => typeof x === 'object' && x !== null).slice(0, MAX_SITES_LISTED);
    setState({ kind: 'ready', items, truncated: r.truncated === true });
  };
  useEffect(() => {
    void load();
  }, [retentionDays]);

  return (
    <div data-testid="fail-open">
      <h3 id="fail-open-title">{FAIL_OPEN_TEXT.title}</h3>
      {/* It describes calls that ran unchecked: plain words, never the calm blue of a note. */}
      <p>{FAIL_OPEN_TEXT.intro(retentionDays)}</p>
      {state.kind === 'loading' && <p class="explain">{FAIL_OPEN_TEXT.loading}</p>}
      {state.kind === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid="fail-open-error">
            <AlertText text={LOG_FAILED} />
          </p>
          <button type="button" data-testid="fail-open-retry" onClick={() => void load()}>
            {FAIL_OPEN_TEXT.retry}
          </button>
        </div>
      )}
      {state.kind === 'ready' && state.items.length === 0 && <EmptyState title={FAIL_OPEN_TEXT.empty(retentionDays)} />}
      {state.kind === 'ready' && state.truncated && (
        <p class="notice" data-testid="fail-open-truncated">
          {FAIL_OPEN_TEXT.truncated}
        </p>
      )}
      {state.kind === 'ready' && state.items.length > 0 && (
        <>
          <table class="log stack" aria-labelledby="fail-open-title">
            <thead>
              <tr>
                {FAIL_OPEN_TEXT.columns.map((c) => (
                  <th key={c} scope="col">
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {state.items.map((s, i) => (
                <tr key={i} data-testid="fail-open-site">
                  <th scope="row" class="value">
                    {fieldText(s.origin)}
                    {s.flagged === true && (
                      <>
                        {' '}
                        <strong class="badge third-party" data-testid="fail-open-flag">
                          {FAIL_OPEN_TEXT.flag}
                        </strong>
                      </>
                    )}
                  </th>
                  <StackCell label={FAIL_OPEN_TEXT.columns[1]}>{typeof s.count === 'number' && Number.isSafeInteger(s.count) && s.count >= 0 ? String(s.count) : ''}</StackCell>
                  <StackCell label={FAIL_OPEN_TEXT.columns[2]}>{localTime(s.last)}</StackCell>
                  <StackCell label={FAIL_OPEN_TEXT.columns[3]}>
                    {Array.isArray(s.reasons) && s.reasons.length > 0 ? (
                      <ul class="plain">
                        {(s.reasons as unknown[]).slice(0, MAX_REASONS).map((r, k) => (
                          <li key={k}>{reasonWords(r)}</li>
                        ))}
                      </ul>
                    ) : (
                      FAIL_OPEN_TEXT.noReasons
                    )}
                  </StackCell>
                </tr>
              ))}
            </tbody>
          </table>
          {state.items.some((s) => s.flagged === true) && <p class="explain">{FAIL_OPEN_TEXT.flagHint}</p>}
        </>
      )}
    </div>
  );
}
