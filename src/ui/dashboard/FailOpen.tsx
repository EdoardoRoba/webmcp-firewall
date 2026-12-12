/**
 * Fail-open history (Advanced log): the sites where the firewall stopped checking calls, from
 * `api.failOpenHistory(since)` (the worker groups `firewall_inactive` rows by origin and leaves
 * out the greys that still blocked). A failed read is said, never shown as an empty history.
 * Origins come from pages: shown as text through `shownInline`, never as links.
 */
import { useEffect, useState } from 'preact/hooks';
import { FAIL_OPEN_FLAG_COUNT, FAIL_OPEN_SCAN_MAX, MAX_SITES_LISTED, type FailOpenSite } from '../../shared/page-api';
import type { FirewallApi } from '../shared/api';
import { inactiveText } from '../shared/text';
import { fieldText, LOG_FAILED, localTime } from './log-text';

/** How far back the history looks. */
export const FAIL_OPEN_DAYS = 30;
const DAY_MS = 86_400_000;
const MAX_REASONS = 10;

export const FAIL_OPEN_TEXT = Object.freeze({
  title: 'Fail-open history',
  intro: `Sites where the firewall stopped checking tool calls in the last ${FAIL_OPEN_DAYS} days. Calls there ran without its checks.`,
  columns: ['Site', 'Times', 'Last time', 'Why'] as readonly string[],
  loading: 'Loading…',
  retry: 'Try again',
  empty: `The firewall did not fail open on any site in the last ${FAIL_OPEN_DAYS} days.`,
  truncated: `Only the latest ${FAIL_OPEN_SCAN_MAX.toLocaleString('en-US')} entries were checked; there may be more.`,
  flag: 'Keeps failing open',
  flagHint: `Keeps failing open: ${FAIL_OPEN_FLAG_COUNT} or more times in the last 24 hours.`,
});

/** A fail-open reason in words: the popup's own explanation (`inactiveText`); an unknown reason is shown as text. */
const reasonWords = (r: unknown): string => {
  const t = inactiveText(typeof r === 'string' ? r : '', undefined, { failOpen: true });
  return `${t.status}. ${t.explain}`;
};

type State = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; items: FailOpenSite[]; truncated: boolean };

export function FailOpen({ api, now = Date.now }: { api: FirewallApi; now?: () => number }) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const load = async (): Promise<void> => {
    setState({ kind: 'loading' });
    let a: unknown;
    try {
      a = await api.failOpenHistory(now() - FAIL_OPEN_DAYS * DAY_MS);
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
  }, []);

  return (
    <div data-testid="fail-open">
      <h3 id="fail-open-title">{FAIL_OPEN_TEXT.title}</h3>
      <p class="notice">{FAIL_OPEN_TEXT.intro}</p>
      {state.kind === 'loading' && <p class="notice">{FAIL_OPEN_TEXT.loading}</p>}
      {state.kind === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid="fail-open-error">
            {LOG_FAILED}
          </p>
          <button type="button" data-testid="fail-open-retry" onClick={() => void load()}>
            {FAIL_OPEN_TEXT.retry}
          </button>
        </div>
      )}
      {state.kind === 'ready' && state.items.length === 0 && <p>{FAIL_OPEN_TEXT.empty}</p>}
      {state.kind === 'ready' && state.truncated && (
        <p class="notice" data-testid="fail-open-truncated">
          {FAIL_OPEN_TEXT.truncated}
        </p>
      )}
      {state.kind === 'ready' && state.items.length > 0 && (
        <>
          <table class="log" aria-labelledby="fail-open-title">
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
                  <td>{typeof s.count === 'number' && Number.isSafeInteger(s.count) && s.count >= 0 ? String(s.count) : ''}</td>
                  <td>{localTime(s.last)}</td>
                  <td>
                    <ul>
                      {(Array.isArray(s.reasons) ? (s.reasons as unknown[]).slice(0, MAX_REASONS) : []).map((r, k) => (
                        <li key={k}>{reasonWords(r)}</li>
                      ))}
                    </ul>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {state.items.some((s) => s.flagged === true) && <p class="notice">{FAIL_OPEN_TEXT.flagHint}</p>}
        </>
      )}
    </div>
  );
}
