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

/** The worker's read has not answered yet, nothing earlier known. */
export const BEING_READ = policyState({}, { readAt: null, readError: POLICY_READ_TEXT.notReadYet, issues: [{ field: 'policy', error: POLICY_READ_TEXT.notReadYet, kept: 'unset' }], confirmed: false });

/** The worker's read has not answered yet; the last valid policy is used meanwhile. */
export const BEING_READ_KEPT = policyState({ preset: 'strict' }, { readError: POLICY_READ_TEXT.notReadYet, issues: [{ field: 'policy', error: POLICY_READ_TEXT.notReadYet, kept: 'last-valid' }], confirmed: false });

/** The only field set is invalid, with no earlier value: nothing is in force. */
export const ONLY_FIELD_BROKEN = policyState({}, { issues: [{ field: 'logRetentionDays', error: 'must be a whole number of days from 1 to 365', kept: 'unset' }] });

/** The read failed and nothing valid was known before. */
export const READ_FAILED_NONE = policyState(
  {},
  { readAt: null, readError: `${POLICY_READ_TEXT.readFailed}: Error: boom`, issues: POLICY_FIELDS.map((field): PolicyIssue => ({ field, error: POLICY_READ_TEXT.readFailed, kept: 'unset' })) },
);

/** A policy whose only field is an empty kill-switch list: managed, nothing to list. */
export const EMPTY_KILL_LIST = policyState({ killSwitchSites: [] });

/** Once managed, an empty read not confirmed yet (at browser start Chrome may answer {} before it hands the policy over). */
export const EMPTY_UNCONFIRMED = policyState({}, { confirmed: false });

/**
 * A broken kill-switch list beside another key, with no earlier valid value: the sites the installed
 * rule holds from an earlier policy are listed (`withKillSwitchInstalled`) and stay switched off.
 */
export const KILL_BROKEN_KEPT: PolicyState = {
  ...policyState({ preset: 'strict', killSwitchSites: ['example.test'] }, { issues: [{ field: 'killSwitchSites', error: 'entry 2 is not a host name', kept: 'unset' }] }),
  killSwitchFromEarlier: true,
};
