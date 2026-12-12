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

export function badgeFor(status: TabStatus, pendingApprovals: number): Badge {
  if (status === 'inactive') return { text: '!', color: GREY_COLOR, textColor: BADGE_TEXT_COLOR, grey: true };
  if (status === 'kill-switch') return { text: 'off', color: GREY_COLOR, textColor: BADGE_TEXT_COLOR, grey: true };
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

/**
 * Sets a tab's badge (null: the default for every tab) from `b`, which the engine derives from the
 * tab's state each time (never from what was shown before: a restarted worker sets it again).
 * The text is set first, so the state is in words even if the colours or the icon fail. Each call
 * stands alone: one that throws or rejects (a closed tab, an icon that cannot be read) stops none of
 * the others, and nothing here throws, so no decision ever waits on or fails with the toolbar.
 * `onIcon` hears how the icon change ended (the test build records it).
 */
export function applyBadge(action: ActionApi, tabId: number | null, b: Badge, onIcon?: (o: IconOutcome) => void): void {
  const target = tabId === null ? {} : { tabId };
  const quiet = (f: () => Promise<void>): void => {
    try {
      f().catch(() => undefined);
    } catch {
      // the tab is gone, or the API is missing
    }
  };
  quiet(() => action.setBadgeText({ ...target, text: b.text }));
  quiet(() => action.setBadgeBackgroundColor({ ...target, color: b.color }));
  quiet(() => action.setBadgeTextColor({ ...target, color: b.textColor }));
  const told = (o: IconOutcome): void => {
    try {
      onIcon?.(o);
    } catch {
      // a listener's fault is not the badge's
    }
  };
  const failed = (e: unknown): void => told({ ok: false, error: e instanceof Error ? e.message : String(e) });
  try {
    action.setIcon({ ...target, path: b.grey ? ICON_PATHS.grey : ICON_PATHS.active }).then(() => told({ ok: true }), failed);
  } catch (e) {
    failed(e);
  }
}
