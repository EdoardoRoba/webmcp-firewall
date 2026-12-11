/** Toolbar badge per tab: the pending approval count, or why the firewall is not gating the tab. */

/**
 * 'active': the firewall gates tools on this tab. 'inactive': it failed open (grey "!").
 * 'kill-switch': the site's tools are switched off. 'idle': no WebMCP tools seen on this tab.
 */
export type TabStatus = 'active' | 'inactive' | 'kill-switch' | 'idle';

export const ACTIVE_COLOR = '#b3261e';
export const GREY_COLOR = '#777777';

export interface Badge {
  text: string;
  color: string;
  /** Draw the grey icon. */
  grey: boolean;
}

export function badgeFor(status: TabStatus, pendingApprovals: number): Badge {
  if (status === 'inactive') return { text: '!', color: GREY_COLOR, grey: true };
  if (status === 'kill-switch') return { text: 'off', color: GREY_COLOR, grey: true };
  const n = Number.isFinite(pendingApprovals) ? Math.floor(pendingApprovals) : 0;
  return { text: n <= 0 ? '' : n > 99 ? '99+' : String(n), color: ACTIVE_COLOR, grey: false };
}
