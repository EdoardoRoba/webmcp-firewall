/** Policy states for UI tests (obviously fake hosts, the model's own issue texts). */
import { KILL_SWITCH_NOT_APPLIED, POLICY_FIELDS, POLICY_READ_TEXT, type ManagedPolicy, type PolicyIssue } from '../../src/engine/policy';
import { UNMANAGED, type PolicyState } from '../../src/engine/policy-state';

export const T_READ = Date.UTC(2026, 11, 12, 9, 0);

export function policyState(policy: ManagedPolicy, over: Partial<PolicyState> = {}): PolicyState {
  return { ...UNMANAGED, managed: Object.keys(policy).length > 0, policy, issues: [], readAt: T_READ, readError: null, lastValidFrom: 'this-worker', confirmed: true, everManaged: true, ...over };
}

/** A managed browser with three fields set. */
export const MANAGED = policyState({ preset: 'strict', greyCaseAction: 'deny', killSwitchSites: ['example.test'] });

/** Once managed, no policy now. */
export const ONCE_MANAGED = policyState({});

/** One broken field that kept its last value, one that is unset. */
export const BROKEN = policyState(
  { preset: 'strict', decoys: true },
  {
    issues: [
      { field: 'preset', error: 'unknown protection level', kept: 'last-valid' },
      { field: 'logRetentionDays', error: 'must be a whole number of days from 1 to 365', kept: 'unset' },
    ],
  },
);

/** The managed read failed: every field carries the read's error; the last valid policy is used. */
export const READ_FAILED = policyState(
  { preset: 'strict' },
  {
    readError: `${POLICY_READ_TEXT.readFailed}: Error: boom`,
    issues: POLICY_FIELDS.map((field): PolicyIssue => ({ field, error: POLICY_READ_TEXT.readFailed, kept: field === 'preset' ? 'last-valid' : 'unset' })),
  },
);

/** The organization's kill-switch rule could not be installed (none was before). */
export const KILL_NOT_APPLIED = policyState({ killSwitchSites: ['example.test'] }, { issues: [{ field: 'killSwitchSites', error: KILL_SWITCH_NOT_APPLIED, kept: 'unset' }] });

/** disableUserOverride in force. */
export const OVERRIDE_OFF = policyState({ disableUserOverride: true });

/** A browser never managed that reports an issue anyway (a session-storage problem): nothing may be shown. */
export const NEVER_MANAGED_WITH_ISSUE: PolicyState = { ...UNMANAGED, issues: [{ field: 'policy', error: POLICY_READ_TEXT.notSaved, kept: 'unset' }] };
