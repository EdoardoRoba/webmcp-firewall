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
}

/** No managed policy: nothing set, nothing wrong, never read. */
export const UNMANAGED: PolicyState = Object.freeze({
  managed: false,
  policy: Object.freeze({}) as ManagedPolicy,
  issues: Object.freeze([]) as unknown as PolicyIssue[],
  readAt: null,
  readError: null,
});
