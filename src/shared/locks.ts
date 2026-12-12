/**
 * Policy locks: which settings an organization's policy sets. Every lockable control renders from
 * one `Locks` object, and the worker refuses a write to a locked field. In milestone 2 every lock
 * is off (`ALL_UNLOCKED`); milestone 3 maps managed policy (spec §8) onto this shape:
 * rules → userRules (and managed rules), preset, decoys, logRetentionDays,
 * killSwitchSites → killSwitchHosts, disableUserOverride → userRules + siteActions.
 * greyCaseAction has no milestone 2 control.
 */
export interface Locks {
  preset: boolean;
  userRules: boolean;
  siteActions: boolean;
  decoys: boolean;
  logRetentionDays: boolean;
  /** Hosts whose kill switch policy forces on (M3: killSwitchSites). */
  killSwitchHosts: readonly string[];
}

/** The settings fields a lock can hold, in settings order. */
export type LockableField = 'preset' | 'userRules' | 'siteActions' | 'decoys' | 'logRetentionDays';
export const LOCKABLE_FIELDS: readonly LockableField[] = Object.freeze(['preset', 'userRules', 'siteActions', 'decoys', 'logRetentionDays'] as const);

export const ALL_UNLOCKED: Locks = Object.freeze({
  preset: false,
  userRules: false,
  siteActions: false,
  decoys: false,
  logRetentionDays: false,
  killSwitchHosts: Object.freeze([]) as readonly string[],
});

export const LOCKED_TEXT = 'Set by your organization';

const isLockable = (k: string): k is LockableField => (LOCKABLE_FIELDS as readonly string[]).includes(k);

/** The own keys of `patch` whose lock is on, in the patch's key order. */
export function lockedPatchFields(patch: object, locks: Locks): string[] {
  return Object.keys(patch).filter((k) => isLockable(k) && locks[k] === true);
}

/** Every field whose lock is on, in settings order. */
export function lockedFields(locks: Locks): LockableField[] {
  return LOCKABLE_FIELDS.filter((k) => locks[k] === true);
}
