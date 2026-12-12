/**
 * The toolbar popup: the tab's firewall status, call counts, unwrapped-tool alert and the
 * per-site kill switch, and buttons to the dashboard (and, in Advanced mode, a scan of this tab).
 * Tool names and hosts come from the page: rendered as Preact text nodes only. A subdomain switched
 * off by a parent host's switch (`StatusView.killSwitchVia`) shows the switch on and disabled: only
 * the dashboard changes the parent's switch. A site the organization keeps switched off
 * (`StatusView.killSwitchLocked`) shows the switch on and disabled with "Set by your organization"
 * (the worker refuses the turn-off anyway). A toggle reloads the tab only when the worker answers
 * that it took; otherwise it says why.
 */
import { useEffect, useState } from 'preact/hooks';
import type { StatusView } from '../../engine/engine';
import { MAX_PERSON_KILL_SWITCHES } from '../../engine/killswitch';
import { LOCKED_TEXT } from '../../shared/locks';
import type { PageResponses } from '../../shared/page-api';
import type { FirewallApi } from '../shared/api';
import { FOOTER_TEXT, inactiveText, POPUP_NOT_RESPONDING, shown, shownInline } from '../shared/text';

export const UNWRAPPED_ALERT = "A tool on this page bypassed the firewall. Use the kill switch to stop this site's tools.";
/**
 * A decoy (trap tool) was used on this tab (StatusView.decoyHit). Not "every tool call": the site's
 * own calls still run. Fixed text: the decoy's name is the firewall's own, but it is not shown.
 */
export const DECOY_ALERT =
  "A trap tool was used on this page. The firewall is blocking tool calls from assistants and other websites' scripts on this tab until you reload it. If you did not expect this, use the kill switch.";
/** M7: what the firewall does, said once, on a page with no tools (the popup a new person opens first). */
export const POPUP_IDLE_INTRO = 'The firewall checks tool calls on pages that have WebMCP tools.';
/** A subdomain switched off by a parent host's switch: the popup cannot change that one. */
export const killSwitchViaText = (host: string): string => `Off because ${shownInline(host)} is off. Change it in the dashboard, under Sites.`;
export const KILL_SWITCH_FAILED = 'The kill switch could not be changed. Try again.';
export const KILL_SWITCH_NO_PAGE = 'There is no website in this tab to switch off.';
export const KILL_SWITCH_FULL = `You have switched off tools on ${MAX_PERSON_KILL_SWITCHES.toLocaleString('en-US')} sites, the most allowed. Turn one back on in the dashboard, under Sites, to add another.`;
/** The organization keeps the site switched off, and the person's own switch for it (or a parent host) is on too. */
export const KILL_SWITCH_ALSO_YOURS = 'You switched it off yourself too.';

/** What the popup says when a toggle did not take. */
export function killSwitchError(r: PageResponses['kill-switch'] | undefined): string {
  if (typeof r !== 'object' || r === null || r.ok === true) return KILL_SWITCH_FAILED;
  if (r.error === 'locked') return LOCKED_TEXT;
  if (r.error === 'no-page') return KILL_SWITCH_NO_PAGE;
  if (r.error === 'full') return KILL_SWITCH_FULL;
  return KILL_SWITCH_FAILED;
}

/** Unwrapped names listed at most (the engine keeps 50 plus a "(more)" entry). */
const MAX_NAMES = 51;

/** `?tab=<id>` (e2e), else the active tab of the current window; null if there is none. Never rejects. */
export async function findTabId(search: string, query: (q: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>): Promise<number | null> {
  const param = new URLSearchParams(search).get('tab');
  if (param !== null) {
    const n = Number(param);
    return /^\d+$/.test(param) && Number.isSafeInteger(n) ? n : null;
  }
  try {
    const [tab] = await query({ active: true, currentWindow: true });
    return typeof tab?.id === 'number' && tab.id >= 0 ? tab.id : null;
  } catch {
    return null;
  }
}

export interface PopupProps {
  api: FirewallApi;
  tabId: number | null;
  reload(tabId: number): void;
  openDashboard(): void;
  /** Opens the dashboard's Scan section for the tab. */
  openScan(tabId: number): void;
}

const count = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0);

/** The status line, its explanation, and whether to show the grey `!`. */
const KILL_SWITCH_ON = 'Kill switch on for this site';

/** The status line, its explanation, whether to show the grey `!`, and a second kill-switch line. */
function statusLine(v: StatusView): { text: string; explain?: string; bang: boolean; alsoKillSwitch?: boolean } {
  // A cause that fails open always wins: calls run unchecked, whatever else greyed the tab first.
  const failOpen = typeof v.failOpen === 'object' && v.failOpen !== null ? v.failOpen : null;
  if (failOpen !== null) {
    const t = inactiveText(failOpen.reason, failOpen.detail, { failOpen: true });
    return { text: t.headline, explain: t.explain, bang: true, alsoKillSwitch: v.killSwitch === true || v.status === 'kill-switch' };
  }
  if (v.killSwitch === true || v.status === 'kill-switch') return { text: KILL_SWITCH_ON, bang: false };
  if (v.status === 'inactive') {
    const t = inactiveText(v.reason, v.detail);
    return { text: t.headline, explain: t.explain, bang: true };
  }
  if (v.status === 'idle') return { text: 'No WebMCP tools on this page', bang: false };
  return { text: 'Active', bang: false };
}

/** The parent host whose switch covers this tab's host, or null. */
const viaOf = (v: StatusView): string | null => (v.killSwitch === true && typeof v.killSwitchVia === 'string' && v.killSwitchVia !== '' ? v.killSwitchVia : null);
/** The site is off and the organization keeps it so: its switch cannot be turned off here. */
const lockedOf = (v: StatusView): boolean => v.killSwitch === true && v.killSwitchLocked === true;

type State = { kind: 'loading' } | { kind: 'no-tab' } | { kind: 'not-responding' } | { kind: 'ready'; view: StatusView };

export function Popup({ api, tabId, reload, openDashboard, openScan }: PopupProps) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Advanced mode only adds a button: settings the worker cannot give mean Simple.
  const [advanced, setAdvanced] = useState(false);

  const load = async (): Promise<void> => {
    if (tabId === null) return setState({ kind: 'no-tab' });
    try {
      const v = await api.status(tabId);
      setState(typeof v === 'object' && v !== null ? { kind: 'ready', view: v } : { kind: 'not-responding' });
    } catch {
      setState({ kind: 'not-responding' });
    }
  };

  useEffect(() => {
    void load();
  }, [tabId]);

  useEffect(() => {
    void (async () => {
      try {
        const a = await api.settingsGet();
        setAdvanced(a?.ok === true && a.settings.advanced === true);
      } catch {
        setAdvanced(false);
      }
    })();
  }, []);

  const toggle = async (): Promise<void> => {
    if (busy || tabId === null || state.kind !== 'ready' || viaOf(state.view) !== null || lockedOf(state.view)) return;
    setBusy(true);
    setError(null);
    let r: PageResponses['kill-switch'] | undefined;
    try {
      r = await api.killSwitch(tabId, !state.view.killSwitch);
    } catch {
      r = undefined;
    }
    // Only a change that took reloads the page; the status below shows what holds now.
    if (typeof r === 'object' && r !== null && r.ok === true) reload(tabId);
    else setError(killSwitchError(r));
    await load();
    setBusy(false);
  };

  const footer = (
    <>
      <div class="buttons">
        {advanced && tabId !== null && (
          <button type="button" data-testid="scan-site" onClick={() => openScan(tabId)}>
            Scan this site
          </button>
        )}
        <button type="button" data-testid="open-dashboard" onClick={openDashboard}>
          Open dashboard
        </button>
      </div>
      <footer data-testid="footer">{FOOTER_TEXT}</footer>
    </>
  );

  if (state.kind !== 'ready') {
    const text = state.kind === 'loading' ? 'Loading…' : state.kind === 'no-tab' ? 'No tab to show.' : POPUP_NOT_RESPONDING;
    return (
      <main class="popup">
        <h1>WebMCP Firewall</h1>
        <p class="notice">{text}</p>
        {footer}
      </main>
    );
  }

  const v = state.view;
  const line = statusLine(v);
  const unwrapped = Array.isArray(v.unwrapped) ? v.unwrapped.slice(0, MAX_NAMES).map((n) => shown(String(n))) : [];
  const cancelled = count(v.cancelled);
  const dropped = count(v.logDropped);
  const counts = `${count(v.tools)} tools / ${count(v.allowed)} allowed / ${count(v.asked)} asked / ${count(v.blocked)} blocked${cancelled > 0 ? ` / ${cancelled} cancelled` : ''}`;
  const on = v.killSwitch === true;
  const locked = lockedOf(v);
  // A parent host the organization switched off is not one the dashboard can change: only its note shows.
  const via = locked ? null : viaOf(v);

  return (
    <main class="popup">
      <h1>WebMCP Firewall</h1>
      <p class={line.bang ? 'status grey' : 'status'} data-testid="status">
        {line.bang && <span class="bang">!</span>}
        {line.bang && ' '}
        {line.text}
      </p>
      {line.explain !== undefined && <p class="explain">{line.explain}</p>}
      {v.status === 'idle' && !line.bang && v.killSwitch !== true && (
        <p class="explain" data-testid="intro">
          {POPUP_IDLE_INTRO}
        </p>
      )}
      {line.alsoKillSwitch === true && (
        <p class="status" data-testid="kill-switch-status">
          {KILL_SWITCH_ON}
        </p>
      )}
      <p data-testid="counts">{counts}</p>
      {dropped > 0 && <p class="explain">Some log entries were dropped ({dropped})</p>}
      {typeof v.decoyHit === 'string' && v.decoyHit !== '' && (
        <p class="alert" role="alert" data-testid="decoy-alert">
          {DECOY_ALERT}
        </p>
      )}
      {unwrapped.length > 0 && (
        <div class="alert" role="alert" data-testid="unwrapped">
          <p>{UNWRAPPED_ALERT}</p>
          <ul class="value">
            {unwrapped.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      )}
      <button type="button" data-testid="kill-switch" disabled={busy || via !== null || locked} onClick={() => void toggle()}>
        {on ? 'Turn kill switch off' : 'Kill switch for this site'}
      </button>
      {locked && <p data-testid="kill-switch-locked">{LOCKED_TEXT}</p>}
      {locked && v.killSwitchBy === 'both' && (
        <p class="explain" data-testid="kill-switch-also-yours">
          {KILL_SWITCH_ALSO_YOURS}
        </p>
      )}
      {/* Always there (empty until a toggle is refused), so screen readers hear the text when it comes. */}
      <p class="notice" role="status" data-testid="kill-switch-error">
        {error ?? ''}
      </p>
      {via !== null && (
        <p class="explain" data-testid="kill-switch-via">
          {killSwitchViaText(via)}
        </p>
      )}
      {footer}
    </main>
  );
}
