/** Toolbar badge and icon per tab: the pending approval count, or why the firewall is not gating the tab. */

/**
 * 'active': the firewall gates tools on this tab. 'inactive': it failed open (grey "!").
 * 'kill-switch': the site's tools are switched off. 'idle': no WebMCP tools seen on this tab.
 */
export type TabStatus = 'active' | 'inactive' | 'kill-switch' | 'idle';

/**
 * Badge colours. Each stands out 3:1 or more on Chrome's light and (assumed) dark toolbar, and white
 * badge text is 4.5:1 or more on each (tests/unit/badge.test.ts, app-icon.ts REFERENCE_TOOLBARS).
 */
export const ACTIVE_COLOR = '#d33a2f';
export const GREY_COLOR = '#6f767e';
export const BADGE_TEXT_COLOR = '#ffffff';

export interface Badge {
  text: string;
  color: string;
  textColor: string;
  /** Show the grey (hollow) icon. */
  grey: boolean;
}

/** The toolbar icons, as built into the extension (`assets/icons/*.png`, copied to `icons/`). */
export const ICON_PATHS: Readonly<{ active: Record<16 | 32, string>; grey: Record<16 | 32, string> }> = Object.freeze({
  active: Object.freeze({ 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' }),
  grey: Object.freeze({ 16: 'icons/grey-16.png', 32: 'icons/grey-32.png' }),
});

/**
 * `alert`: a trap tool was used on the tab, or a tool bypassed the firewall (the popup's red
 * alerts). It shows `!` on the active colour with the active icon (the firewall still works), over
 * a pending count; a grey state keeps its own `!` or `off`.
 */
export function badgeFor(status: TabStatus, pendingApprovals: number, alert = false): Badge {
  if (status === 'inactive') return { text: '!', color: GREY_COLOR, textColor: BADGE_TEXT_COLOR, grey: true };
  if (status === 'kill-switch') return { text: 'off', color: GREY_COLOR, textColor: BADGE_TEXT_COLOR, grey: true };
  if (alert) return { text: '!', color: ACTIVE_COLOR, textColor: BADGE_TEXT_COLOR, grey: false };
  const n = Number.isFinite(pendingApprovals) ? Math.floor(pendingApprovals) : 0;
  return { text: n <= 0 ? '' : n > 99 ? '99+' : String(n), color: ACTIVE_COLOR, textColor: BADGE_TEXT_COLOR, grey: false };
}

/** The part of `chrome.action` the badge uses. */
export interface ActionApi {
  setBadgeText(d: { tabId?: number; text: string }): Promise<void>;
  setBadgeBackgroundColor(d: { tabId?: number; color: string }): Promise<void>;
  setBadgeTextColor(d: { tabId?: number; color: string }): Promise<void>;
  setIcon(d: { tabId?: number; path: Record<number, string> }): Promise<void>;
}

/** How one `setIcon` ended: `ok`, or the error it gave (`error`). */
export type IconOutcome = { ok: true } | { ok: false; error: string };

export interface BadgeSetter {
  /** Sets a tab's badge (null: the default for every tab) from `b`. Never throws. */
  set(tabId: number | null, b: Badge): void;
  /** The tab closed: drop its icon state (a call in flight ends without a follow-up). */
  forget(tabId: number): void;
  /** Tabs with icon state kept (tests). */
  size(): number;
}

/**
 * The toolbar for every tab. The engine derives each badge from the tab's state every time (also
 * after a worker restart, from the state the relays replay); nothing here remembers what was shown
 * to skip a call.
 *
 * Text and colours are set at once, text first, so the state is in words even if the rest fails.
 * The icon is set by path, which the worker fetches and decodes before Chrome takes it, so two
 * calls a few ms apart could finish out of order and leave a blue icon on a grey tab. So icon
 * changes are serialised per tab and the latest wins: one call in flight per tab; a change wanted
 * meanwhile replaces any other waiting one and runs when the call ends, even if it names the same
 * icon (Chrome clears a tab's icon on navigation, so it is set again). A flood of changes makes at
 * most two calls. A call that throws or rejects (a closed tab, an icon that cannot be read) stops
 * no other call and leaks no rejection. `onIcon` hears how each icon call ended (the test build
 * records it).
 */
export function badgeSetter(action: ActionApi, onIcon?: (tabId: number | null, grey: boolean, o: IconOutcome) => void): BadgeSetter {
  interface IconState {
    grey: boolean;
    /** Bumped by every wanted change; a call that ends with an older one runs again. */
    seq: number;
    running: boolean;
  }
  const icons = new Map<number | null, IconState>();
  const quiet = (f: () => Promise<void>): void => {
    try {
      f().catch(() => undefined);
    } catch {
      // the tab is gone, or the API is missing
    }
  };
  const told = (tabId: number | null, grey: boolean, o: IconOutcome): void => {
    try {
      onIcon?.(tabId, grey, o);
    } catch {
      // a listener's fault is not the badge's
    }
  };
  const run = (tabId: number | null, st: IconState): void => {
    st.running = true;
    const { grey, seq } = st;
    const target = tabId === null ? {} : { tabId };
    let call: Promise<void>;
    try {
      call = Promise.resolve(action.setIcon({ ...target, path: grey ? ICON_PATHS.grey : ICON_PATHS.active }));
    } catch (e) {
      call = Promise.reject(e);
    }
    call
      .then(
        () => told(tabId, grey, { ok: true }),
        (e: unknown) => told(tabId, grey, { ok: false, error: e instanceof Error ? e.message : String(e) }),
      )
      .then(() => {
        if (icons.get(tabId) !== st) return; // forgotten (the tab closed)
        if (st.seq !== seq) run(tabId, st);
        else st.running = false;
      })
      .catch(() => undefined);
  };
  return {
    set(tabId, b) {
      const target = tabId === null ? {} : { tabId };
      quiet(() => action.setBadgeText({ ...target, text: b.text }));
      quiet(() => action.setBadgeBackgroundColor({ ...target, color: b.color }));
      quiet(() => action.setBadgeTextColor({ ...target, color: b.textColor }));
      try {
        let st = icons.get(tabId);
        if (st === undefined) {
          st = { grey: b.grey, seq: 0, running: false };
          icons.set(tabId, st);
        }
        st.grey = b.grey;
        st.seq++;
        if (!st.running) run(tabId, st);
      } catch {
        // never let the toolbar reach a decision
      }
    },
    forget(tabId) {
      icons.delete(tabId);
    },
    size: () => icons.size,
  };
}
