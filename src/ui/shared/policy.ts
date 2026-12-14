/**
 * What the extension's pages (dashboard, popup, approval window) need to know about the
 * organization's policy as the worker reports it (`PolicyState` in a `settings-get` answer), and the
 * one way they hear that it changed. Pure, except `subscribePolicyChanges`.
 *
 * A browser that has never had a policy (`!everManaged && !managed`) shows nothing about one: no
 * section, no notice, no issue (a private person is never told about an organization). Issue texts
 * are the policy model's (bounded there); pages render them as text only, through `shown()`.
 */
import { KILL_SWITCH_NOT_APPLIED, POLICY_FIELDS, POLICY_READ_TEXT, type PolicyField } from '../../engine/policy';
import type { PolicyState } from '../../engine/policy-state';
import { isPolicyChangedFromWorker } from '../../shared/page-api';

/** Characters of an issue text shown at most (the model already cuts them to 300). */
export const ISSUE_CHARS = 300;

const isState = (p: unknown): p is PolicyState => typeof p === 'object' && p !== null && typeof (p as PolicyState).policy === 'object' && (p as PolicyState).policy !== null;

/** The browser is or was managed: only then is anything about a policy shown. */
export function policyShown(p: PolicyState | null | undefined): p is PolicyState {
  try {
    return isState(p) && (p.managed === true || p.everManaged === true);
  } catch {
    return false;
  }
}

const issuesOf = (p: PolicyState): PolicyState['issues'] => (Array.isArray(p.issues) ? p.issues.filter((i) => typeof i === 'object' && i !== null && typeof i.error === 'string') : []);

/**
 * Issues that are not about the organization's policy: a read still out, and a copy of the policy
 * that could not be saved for this browser session (the policy read is in use all the same).
 */
const NOT_A_PROBLEM: ReadonlySet<string> = new Set([POLICY_READ_TEXT.notReadYet, POLICY_READ_TEXT.notSaved]);
const problemIssues = (p: PolicyState): PolicyState['issues'] => issuesOf(p).filter((i) => !NOT_A_PROBLEM.has(i.error));

/**
 * The worker's read of the policy has not answered yet (it reads again shortly), or, in a profile
 * that has had a policy, it answered empty and that is not confirmed yet (at browser start Chrome
 * may answer {} before it hands the policy over; the engine greys a tab's calls meanwhile): not a
 * problem, nothing failed. An empty unconfirmed read that also has a real problem shows the problem.
 */
export function policyBeingRead(p: PolicyState | null | undefined): boolean {
  if (!policyShown(p)) return false;
  if (p.readError === POLICY_READ_TEXT.notReadYet) return true;
  return p.everManaged === true && !p.managed && p.readError === null && p.confirmed !== true && problemIssues(p).length === 0;
}

/** Something in the policy could not be used (an issue, or the last read failed), in a browser that is or was managed. A read still out, or a copy not saved, is not one. */
export function policyHasProblem(p: PolicyState | null | undefined): boolean {
  if (!policyShown(p)) return false;
  return problemIssues(p).length > 0 || (typeof p.readError === 'string' && p.readError !== '' && p.readError !== POLICY_READ_TEXT.notReadYet);
}

/** No policy is set, nothing about one failed, and the empty read is confirmed: the calm case of a browser that was managed. */
export function policyNoneSet(p: PolicyState | null | undefined): boolean {
  return policyShown(p) && !p.managed && problemIssues(p).length === 0 && p.readError === null && p.confirmed === true;
}

/** A policy is in force, but its copy for this browser session could not be saved (it may be read again later). */
export function policyNotSaved(p: PolicyState | null | undefined): boolean {
  return policyShown(p) && p.managed && issuesOf(p).some((i) => i.error === POLICY_READ_TEXT.notSaved);
}

/**
 * A problem with the policy as a whole, said once: the last read failed or has not answered, the
 * managed value is not a policy at all, or the last valid policy could not be read. `reason` is the
 * model's text; `keptLast` whether earlier valid settings are still in force; `someApplied` (only
 * when the last valid policy could not be read) whether the fields that could be used are applied
 * while the others have no earlier value. Null when every problem is about one field.
 */
export interface WholeProblem {
  reason: string;
  keptLast: boolean;
  someApplied: boolean;
}

/** The error every policy field has (the model gives a whole-policy error to each field), or null. */
function everyFieldError(p: PolicyState): string | null {
  const issues = issuesOf(p);
  const first = issues.find((i) => i.field !== 'policy');
  if (first === undefined) return null;
  return POLICY_FIELDS.every((f) => issues.some((i) => i.field === f && i.error === first.error)) ? first.error : null;
}

export function wholeProblem(p: PolicyState | null | undefined): WholeProblem | null {
  if (!policyShown(p)) return null;
  const issues = problemIssues(p);
  const own = issues.find((i) => i.field === 'policy');
  const readError = typeof p.readError === 'string' && p.readError !== '' ? p.readError : null;
  const reason = readError ?? own?.error ?? everyFieldError(p);
  if (reason === null) return null;
  // The last valid policy could not be read: what is in force is this read's valid fields, not earlier settings.
  if (reason.startsWith(POLICY_READ_TEXT.lastValidUnreadable)) {
    const keptLast = issues.some((i) => i.kept === 'last-valid');
    return { reason, keptLast, someApplied: Object.keys(p.policy).length > 0 };
  }
  const keptLast = issues.some((i) => i.kept === 'last-valid') || Object.keys(p.policy).length > 0;
  return { reason, keptLast, someApplied: false };
}

/** The issues about one field (not the whole-policy one repeated per field), at most one per field, in field order. */
export function fieldIssues(p: PolicyState | null | undefined): Map<PolicyField, PolicyState['issues'][number]> {
  const out = new Map<PolicyField, PolicyState['issues'][number]>();
  if (!policyShown(p)) return out;
  const whole = new Set<string>();
  const every = everyFieldError(p);
  if (every !== null) whole.add(every);
  if (typeof p.readError === 'string') whole.add(p.readError);
  for (const i of issuesOf(p)) {
    if (i.field === 'policy' || whole.has(i.error) || out.has(i.field)) continue;
    // The read failed: every field carries the read's own error (its head), which `readError` says once.
    if (typeof p.readError === 'string' && p.readError.startsWith(i.error)) continue;
    out.set(i.field, i);
  }
  return out;
}

/** The organization's kill-switch list could not be installed as the policy sets it. */
export function killSwitchNotApplied(p: PolicyState | null | undefined): boolean {
  return policyShown(p) && issuesOf(p).some((i) => i.field === 'killSwitchSites' && i.error === KILL_SWITCH_NOT_APPLIED);
}

/** `greyCaseAction: 'deny'` is in force: calls that need approval are blocked without asking. */
export function greyDenied(p: PolicyState | null | undefined): boolean {
  try {
    return isState(p) && p.policy.greyCaseAction === 'deny';
  } catch {
    return false;
  }
}

/** `disableUserOverride: true` is in force. */
export function userOverrideOff(p: PolicyState | null | undefined): boolean {
  try {
    return isState(p) && p.policy.disableUserOverride === true;
  } catch {
    return false;
  }
}

/**
 * Calls `onChange` when the worker says the organization's policy changed (a `policy-changed`
 * broadcast from this extension's worker, never from a tab). Returns the unsubscribe function.
 * Never throws; acting on a message only re-reads, so a forged one costs one read.
 */
export function subscribePolicyChanges(onChange: () => void): () => void {
  const listener = (m: unknown, sender: chrome.runtime.MessageSender): boolean => {
    try {
      if (isPolicyChangedFromWorker(m, sender, chrome.runtime.id)) onChange();
    } catch {
      // a page that cannot re-read keeps what it shows
    }
    return false;
  };
  try {
    chrome.runtime.onMessage.addListener(listener);
  } catch {
    return () => undefined;
  }
  return () => {
    try {
      chrome.runtime.onMessage.removeListener(listener);
    } catch {
      // the page is going away
    }
  };
}
