/**
 * What the policy source reports (src/engine/policy.ts `managedPolicySource`), and the state of a
 * browser with no managed policy. Its own module, with type imports only, so that settings.ts
 * (`noManagedPolicy`) and policy.ts (which imports the settings checks) do not import each other's
 * values.
 */
import type { ManagedPolicy, PolicyIssue } from './policy';

export interface PolicyState {
  /** The effective policy sets at least one field. */
  managed: boolean;
  /** The effective policy: the managed value after the fallback (a broken field keeps its last valid value or is unset). */
  policy: ManagedPolicy;
  /** At most `POLICY_LIMITS.maxIssues`, each text at most `maxIssueChars`. */
  issues: PolicyIssue[];
  /**
   * When the managed area was last read successfully by this worker; null before that. With
   * `readError` null, a field absent from `policy` was absent from what Chrome handed over.
   */
  readAt: number | null;
  /**
   * Null when the last read of the managed area succeeded. Otherwise why the policy in force is not
   * a fresh read (cut to `maxIssueChars`): the read failed, or it has not answered yet
   * (`POLICY_READ_TEXT.notReadYet`). A field absent from `policy` then says nothing about what the
   * administrator set: a consumer must not undo an earlier effect of the policy because of it.
   */
  readError: string | null;
  /**
   * Whether a last valid policy existed before this read: `none` (session storage held none, the
   * first worker of this browser session, or it could not be read), `session` (an earlier worker of
   * this browser session kept one), `this-worker` (an earlier read of this worker).
   */
  lastValidFrom: LastValidFrom;
  /**
   * The policy is known to be the one Chrome delivers, not one it has not handed over yet (at
   * browser start a cloud policy can arrive after the first read, which then reads as empty): the
   * read returned at least one field, or a non-empty last valid policy existed (`lastValidFrom`;
   * an empty one may be a read Chrome answered before it handed the policy over), or the source
   * was told so (`confirm()`: a `chrome.storage.onChanged` event for the managed area, or the
   * worker's later re-read, see policy-sync.ts). Once true in a worker it stays true. Destructive
   * effects of an absent field (pruning the log, removing the policy's kill-switch rule) wait for it.
   */
  confirmed: boolean;
  /**
   * This browser profile has had a managed policy (`STORAGE_KEYS.policyEverManaged`, or a read of
   * this worker returned a field). Without it, a policy that has not been read yet is no failure:
   * nothing is waited for long and nothing is greyed.
   */
  everManaged: boolean;
  /**
   * Only in the state shown to the person (`withKillSwitchInstalled`): the policy does not set
   * `killSwitchSites`, but sites switched off by an earlier policy stay off because the policy
   * still sets another key (`killSwitchKeptWhileAbsent`). They are listed in `policy.killSwitchSites`.
   */
  killSwitchFromEarlier?: true;
}

export type LastValidFrom = 'none' | 'session' | 'this-worker';

/** No managed policy: nothing set, nothing wrong, never read. */
export const UNMANAGED: PolicyState = Object.freeze({
  managed: false,
  policy: Object.freeze({}) as ManagedPolicy,
  issues: Object.freeze([]) as unknown as PolicyIssue[],
  readAt: null,
  readError: null,
  lastValidFrom: 'none',
  confirmed: false,
  everManaged: false,
});
