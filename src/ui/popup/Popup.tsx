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
import { LOCKED_TEXT } from '../../shared/locks';
import type { PolicyState } from '../../engine/policy-state';
import type { PageResponses } from '../../shared/page-api';
import type { FirewallApi } from '../shared/api';
import { AppMark } from '../shared/AppMark';
import { Icon, type IconName } from '../shared/Icon';
import { killSwitchNotApplied, policyHasProblem } from '../shared/policy';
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
export const KILL_SWITCH_FULL = 'You have reached the most sites you can switch tools off for. Switch tools back on for a site that no longer needs them switched off, in the dashboard under Sites, then try again.';
/** The organization keeps the site switched off, and the person's own switch for it (or a parent host) is on too. */
export const KILL_SWITCH_ALSO_YOURS = 'You switched it off yourself too.';
/** Some or all of the organization's policy could not be used (only in a browser that is or was managed). */
export const POPUP_POLICY_NOTICE = "Some or all of your organization's policy could not be used. See the dashboard.";
/** The organization's list names this site, but its rule could not be installed. */
export const POPUP_KILL_SWITCH_NOT_APPLIED = 'Your organization switches tools off on this site, but this could not be applied.';
export const POPUP_KILL_SWITCH_NOT_APPLIED_ON = "This site's tools are not switched off.";
export const POPUP_KILL_SWITCH_NOT_APPLIED_YOURS = 'They are off because you switched them off, and your organization does not let you turn them back on.';
/** The switch is on, but this open page still has its tools: they stay usable until it is reloaded. */
export const POPUP_RELOAD_HINT = 'Reload the page for this to take effect.';
/** The installed switches could not be read: neither on nor off is claimed. */
export const KILL_SWITCH_UNKNOWN = 'The firewall could not check whether tools are switched off on this site.';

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
  /** Calls back when the organization's policy changed (`subscribePolicyChanges`); returns the unsubscribe. */
  subscribePolicy?(onChange: () => void): () => void;
}

const count = (x: unknown): number => (typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0);

/** The status line, its explanation, and whether to show the grey `!`. */
const KILL_SWITCH_ON = 'Kill switch on for this site';

/** The status line, its explanation, whether to show the grey `!`, and a second kill-switch line. */
function statusLine(v: StatusView): { text: string; explain?: string; bang: boolean; alsoKillSwitch?: boolean } {
  const unknown = v.killSwitchUnknown === true;
  // A cause that fails open always wins: calls run unchecked, whatever else greyed the tab first.
  const failOpen = typeof v.failOpen === 'object' && v.failOpen !== null ? v.failOpen : null;
  if (failOpen !== null) {
    const t = inactiveText(failOpen.reason, failOpen.detail, { failOpen: true });
    return { text: t.headline, explain: t.explain, bang: true, alsoKillSwitch: !unknown && (v.killSwitch === true || v.status === 'kill-switch') };
  }
  // The switches could not be read: the last known state is not claimed (KILL_SWITCH_UNKNOWN says so below).
  if (unknown && (v.killSwitch === true || v.status === 'kill-switch')) return { text: KILL_SWITCH_UNKNOWN, bang: true };
  if (v.killSwitch === true || v.status === 'kill-switch') return { text: KILL_SWITCH_ON, bang: false };
  if (v.status === 'inactive') {
    const t = inactiveText(v.reason, v.detail);
    return { text: t.headline, explain: t.explain, bang: true };
  }
  if (v.status === 'idle') return { text: 'No WebMCP tools on this page', bang: false };
  return { text: 'Active', bang: false };
}

/** What the status block shows: its `data-state`, its icon, and whether it is a grey box. */
type BlockState = 'active' | 'idle' | 'inactive' | 'kill-switch';
const BLOCK_ICON: Readonly<Record<BlockState, IconName>> = Object.freeze({ active: 'check', idle: 'info', inactive: 'off', 'kill-switch': 'off' });

/** The block follows the line it shows: a grey `!` line is inactive, whatever else greyed the tab. */
function blockState(v: StatusView, line: ReturnType<typeof statusLine>): BlockState {
  if (line.bang) return 'inactive';
  if (line.text === KILL_SWITCH_ON) return 'kill-switch';
  return v.status === 'idle' ? 'idle' : 'active';
}

/**
 * An alert's words: its first sentence bold, after the alert icon (so an error looks unlike a note
 * without colour), then the rest. The text is unchanged: the bold part is the sentence as written.
 */
function AlertText({ text }: { text: string }) {
  const end = text.indexOf('. ');
  const head = end < 0 ? text : text.slice(0, end + 1);
  return (
    <>
      <strong>
        <Icon name="alert" />
        {head}
      </strong>
      {end < 0 ? '' : text.slice(end + 1)}
    </>
  );
}

/** The parent host whose switch covers this tab's host, or null. */
const viaOf = (v: StatusView): string | null => (v.killSwitch === true && typeof v.killSwitchVia === 'string' && v.killSwitchVia !== '' ? v.killSwitchVia : null);
/** The organization's installed rule switches this site off (not only the person's own switch). */
const orgInForce = (v: StatusView): boolean => v.killSwitchBy === 'organization' || v.killSwitchBy === 'both';
/** The site is off and the organization's rule keeps it so: its switch cannot be turned off here. */
const lockedOf = (v: StatusView): boolean => v.killSwitch === true && v.killSwitchLocked === true && orgInForce(v);
/** The organization's list names the site but its rule is not installed (the worker reports it could not be applied). */
const notAppliedOf = (v: StatusView, policy: PolicyState | null): boolean => v.killSwitchLocked === true && !orgInForce(v) && killSwitchNotApplied(policy);

/** On by the person's own switch while the organization's list (not applied) names the site: the worker refuses turning it off. */
const refusedOff = (v: StatusView, policy: PolicyState | null): boolean => v.killSwitch === true && notAppliedOf(v, policy);

type State = { kind: 'loading' } | { kind: 'no-tab' } | { kind: 'not-responding' } | { kind: 'ready'; view: StatusView };

export function Popup({ api, tabId, reload, openDashboard, openScan, subscribePolicy }: PopupProps) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Advanced mode only adds a button: settings the worker cannot give mean Simple.
  const [advanced, setAdvanced] = useState(false);
  const [policy, setPolicy] = useState<PolicyState | null>(null);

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

  const readSettings = async (): Promise<void> => {
    try {
      const a = await api.settingsGet();
      setAdvanced(a?.ok === true && a.settings.advanced === true);
      setPolicy(typeof a === 'object' && a !== null && 'policy' in a && typeof a.policy === 'object' ? a.policy : null);
    } catch {
      setAdvanced(false);
    }
  };

  useEffect(() => {
    void readSettings();
  }, []);

  // The organization's policy changed: read the status and the policy again (focus stays where it is).
  useEffect(() => {
    if (subscribePolicy === undefined) return;
    try {
      return subscribePolicy(() => {
        void load();
        void readSettings();
      });
    } catch {
      return undefined;
    }
  }, [tabId]);

  const toggle = async (): Promise<void> => {
    if (busy || tabId === null || state.kind !== 'ready' || viaOf(state.view) !== null || lockedOf(state.view) || state.view.killSwitchUnknown === true || refusedOff(state.view, policy)) return;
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

  const heading = (
    <h1 class="brand">
      <AppMark />
      WebMCP Firewall
    </h1>
  );
  const dashboardButtons = (
    <>
      <button type="button" data-testid="open-dashboard" onClick={openDashboard}>
        Open dashboard
      </button>
      {advanced && tabId !== null && (
        <button type="button" data-testid="scan-site" onClick={() => openScan(tabId)}>
          Scan this site
        </button>
      )}
    </>
  );
  const footer = <footer data-testid="footer">{FOOTER_TEXT}</footer>;

  if (state.kind !== 'ready') {
    const text = state.kind === 'loading' ? 'Loading…' : state.kind === 'no-tab' ? 'No tab to show.' : POPUP_NOT_RESPONDING;
    return (
      <main class="popup">
        {heading}
        {/* Not responding is a fail-open state: the grey box, never a calm note. */}
        <p class={state.kind === 'not-responding' ? 'grey-box' : 'notice'}>{text}</p>
        <div class="buttons">{dashboardButtons}</div>
        {footer}
      </main>
    );
  }

  const v = state.view;
  const line = statusLine(v);
  const unwrapped = Array.isArray(v.unwrapped) ? v.unwrapped.slice(0, MAX_NAMES).map((n) => shown(String(n))) : [];
  const cancelled = count(v.cancelled);
  const dropped = count(v.logDropped);
  const stats: [id: string, label: string, n: number][] = [
    ['count-tools', 'Tools', count(v.tools)],
    ['count-allowed', 'Allowed', count(v.allowed)],
    ['count-asked', 'Asked', count(v.asked)],
    ['count-blocked', 'Blocked', count(v.blocked)],
    ...(cancelled > 0 ? [['count-cancelled', 'Cancelled', cancelled] as [string, string, number]] : []),
  ];
  const block = blockState(v, line);
  const on = v.killSwitch === true;
  const unknown = v.killSwitchUnknown === true;
  // Nothing about who switched it off while the switch could not be checked.
  const locked = !unknown && lockedOf(v);
  // A parent host the organization switched off is not one the dashboard can change: only its note shows.
  const via = locked || unknown ? null : viaOf(v);
  const notApplied = !unknown && notAppliedOf(v, policy);
  const yoursRefused = !unknown && refusedOff(v, policy);
  // The switch is on but this page was loaded before: its tools are still there until a reload.
  const needsReload = !unknown && on && count(v.tools) > 0;

  return (
    <main class="popup">
      {heading}
      {/* Red alerts first: a trap hit, a bypassed tool or an unusable policy outranks the status card. */}
      {typeof v.decoyHit === 'string' && v.decoyHit !== '' && (
        <p class="alert" role="alert" data-testid="decoy-alert">
          <AlertText text={DECOY_ALERT} />
        </p>
      )}
      {unwrapped.length > 0 && (
        <div class="alert" role="alert" data-testid="unwrapped">
          <p>
            <AlertText text={UNWRAPPED_ALERT} />
          </p>
          <ul class="value">
            {unwrapped.map((n, i) => (
              <li key={i}>{n}</li>
            ))}
          </ul>
        </div>
      )}
      {policyHasProblem(policy) && (
        <p class="alert" role="alert" data-testid="policy-notice">
          <AlertText text={POPUP_POLICY_NOTICE} />
        </p>
      )}
      <section class={block === 'inactive' || block === 'kill-switch' ? 'status-block grey-box' : 'status-block'} data-state={block} aria-labelledby="status">
        <div class="status-head">
          <span class="status-icon">
            <Icon name={BLOCK_ICON[block]} size={20} />
          </span>
          <p class={line.bang ? 'status grey' : 'status'} id="status" data-testid="status">
            {line.bang && <span class="bang">!</span>}
            {line.bang && ' '}
            {line.text}
          </p>
        </div>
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
        <dl class="stats" data-testid="counts">
          {stats.map(([id, label, n]) => (
            <div key={id}>
              <dt>{label}</dt>
              <dd data-testid={id}>{n}</dd>
            </div>
          ))}
        </dl>
        {dropped > 0 && (
          <p class="explain" data-testid="log-dropped">
            {dropped === 1 ? '1 log entry was not recorded.' : `${dropped} log entries were not recorded.`}
          </p>
        )}
      </section>
      {notApplied && (
        <p class="alert" id="kill-switch-not-applied" data-testid="kill-switch-not-applied">
          <AlertText text={`${POPUP_KILL_SWITCH_NOT_APPLIED} ${on ? POPUP_KILL_SWITCH_NOT_APPLIED_YOURS : POPUP_KILL_SWITCH_NOT_APPLIED_ON}`} />
        </p>
      )}
      {needsReload && (
        <p class="explain" data-testid="kill-switch-reload">
          {POPUP_RELOAD_HINT}
        </p>
      )}
      {/* Not known whether the site is switched off: a state the firewall could not check, grey. */}
      {unknown && line.text !== KILL_SWITCH_UNKNOWN && (
        <p class="grey-box" data-testid="kill-switch-unknown">
          {KILL_SWITCH_UNKNOWN}
        </p>
      )}
      <div class="buttons">
        {dashboardButtons}
        {!unknown && (
          <button
            type="button"
            class="danger"
            data-testid="kill-switch"
            disabled={busy || via !== null || locked || yoursRefused}
            aria-describedby={yoursRefused ? 'kill-switch-not-applied' : locked ? 'kill-switch-locked' : via !== null ? 'kill-switch-via' : undefined}
            onClick={() => void toggle()}
          >
            {on ? 'Turn kill switch off' : 'Kill switch for this site'}
          </button>
        )}
      </div>
      {locked && (
        <p class="notice" id="kill-switch-locked" data-testid="kill-switch-locked">
          <Icon name="lock" />
          {LOCKED_TEXT}
        </p>
      )}
      {locked && v.killSwitchBy === 'both' && (
        <p class="explain" data-testid="kill-switch-also-yours">
          {KILL_SWITCH_ALSO_YOURS}
        </p>
      )}
      {/* Always there (empty until a toggle is refused), so screen readers hear the text when it comes. An empty .alert draws nothing.
          A refusal by the organization's lock is a note with the lock icon, as the lock is everywhere else; any other refusal is an alert. */}
      <p class={error === LOCKED_TEXT ? 'notice' : 'alert'} role="status" data-testid="kill-switch-error">
        {error === null ? (
          ''
        ) : error === LOCKED_TEXT ? (
          <>
            <Icon name="lock" />
            {LOCKED_TEXT}
          </>
        ) : (
          <AlertText text={error} />
        )}
      </p>
      {via !== null && (
        <p class="explain" id="kill-switch-via" data-testid="kill-switch-via">
          {killSwitchViaText(via)}
        </p>
      )}
      {footer}
    </main>
  );
}
