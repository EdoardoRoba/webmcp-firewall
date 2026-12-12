/**
 * Policy (Advanced only, and only in a browser that is or was managed): what the organization sets
 * for the firewall, in plain words, and what could not be used. `PolicySimple` is the short block
 * Simple mode shows instead.
 *
 * Every value comes from the worker's `PolicyState`, which an administrator wrote: hosts and issue
 * texts are rendered as text through `shown()` / `shownInline()`, cut, and at most MAX_HOSTS_SHOWN
 * hosts are listed. A problem with the whole policy is said once, above the fields; a field's own
 * problem is said under that field. A browser that was managed and has no policy now gets one calm
 * line. Nothing here changes anything.
 */
import { KILL_SWITCH_NOT_APPLIED, POLICY_FIELD_LABELS, POLICY_FIELDS, POLICY_NOT_SET_HINT, POLICY_NOT_SET_TEXT, type ManagedPolicy, type PolicyField } from '../../engine/policy';
import type { PolicyState } from '../../engine/policy-state';
import type { PresetName } from '../../shared/types';
import { AlertText } from '../shared/AlertText';
import { Icon } from '../shared/Icon';
import { fieldIssues, ISSUE_CHARS, killSwitchNotApplied, policyBeingRead, policyNoneSet, policyNotSaved, policyShown, wholeProblem } from '../shared/policy';
import { shown, shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';
import { localTime } from './log-text';

/** Hosts listed at most; the rest are counted. */
export const MAX_HOSTS_SHOWN = 100;
/** Characters of one host shown (a policy host is at most 253). */
const HOST_CHARS = 253;

const plural = (n: number, one: string, many: string): string => `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

export const POLICY_TEXT = Object.freeze({
  title: 'Policy',
  none: 'No organization policy is set for this browser.',
  managed: 'Your organization sets the settings below that show a value. Those cannot be changed here. Settings shown as Not set are yours to choose.',
  notUsable: "Your organization's policy could not be used. Details below.",
  notUsableSimple: "Your organization's policy could not be used.",
  beingRead: 'The policy is still being read.',
  /** After the page stopped reading it again (Dashboard BEING_READ_CHECKS). */
  reloadToCheck: 'Reload this page to check again.',
  beingReadKept: 'The last settings that worked are used meanwhile.',
  lastRead: (t: string) => `Last read: ${t}`,
  lastReadOk: (t: string) => `Last read successfully: ${t}`,
  neverRead: 'The policy has not been read yet.',
  /** Beside a read that failed. */
  neverReadOk: 'The policy has not been read successfully yet.',
  readError: 'The policy could not be read the last time the firewall tried.',
  keptLast: 'The last valid value from this browser session is used instead.',
  keptNone: 'No earlier valid value is known, so this is not set.',
  /** A broken kill-switch list with no earlier valid value, while the installed rule keeps an earlier policy's sites off (listed). */
  keptInstalled: 'The sites listed above stay switched off from an earlier policy until a valid list arrives or the policy is removed.',
  /** `Could not be used: <error>.` (the error is the policy model's text). */
  issue: (error: string) => `Could not be used: ${error.replace(/[.\s]+$/u, '')}.`,
  /** Before the chrome://policy hint (Advanced only). */
  adminHint: (hint: string) => `For administrators: ${hint}`,
  greyAsk: 'Asked',
  greyDeny: 'Blocked, without asking',
  overrideOff: 'Locked; yours are used only where they make the firewall stricter',
  overrideOn: 'Apply as usual',
  /** `${n} rules, listed under Rules` (one rule: singular). */
  rulesCount: (n: number) => `${plural(n, 'rule', 'rules')}, listed under Rules`,
  // Beyond the brief's texts (carried review items a, b, c, g):
  on: 'On',
  off: 'Off',
  hostsMore: (n: number) => `and ${n.toLocaleString('en-US')} more`,
  wholeUnusable: 'The policy could not be used as it was set.',
  wholeKeptLast: 'The last settings that worked are still used.',
  wholeKeptNone: 'No earlier settings from your organization are known, so your own settings apply until it can be read.',
  /** The last valid policy could not be read: this read's valid fields apply, the broken ones have no earlier value. */
  wholeSomeApplied: 'The settings that could be used are applied. For the others, no earlier value is known, so your own settings apply.',
  /** A policy is in force, but its copy for this browser session could not be saved. */
  notSaved: "Your organization's policy is in use, but it could not be saved for this browser session, so it may be read again later.",
  reason: (r: string) => `Reason: ${r}`,
  personalKept: 'Your own choices for the settings your organization sets are kept. They apply again if it stops setting them.',
  killSwitchNotApplied: "Your organization's list of switched-off sites could not be applied.",
  killSwitchKept: 'Sites already switched off for your organization stay off.',
  killSwitchNone: 'Those sites are not switched off now.',
  /** The policy sets other keys but no killSwitchSites: the sites an earlier policy switched off stay off. */
  killSwitchEarlier: 'These sites are still switched off from an earlier policy. To switch them back on, set killSwitchSites to an empty list.',
  /** An empty kill-switch list (set, nothing in it). */
  noSites: 'No sites',
  // Simple mode's short block.
  simpleSets: 'Your organization sets:',
  simpleNote: 'These cannot be changed here.',
  simpleSee: 'See Advanced, Policy, for details.',
  simpleNothing: "Your organization's policy does not change any of the settings here.",
  simpleRules: (n: number) => plural(n, 'rule', 'rules'),
  simpleSites: (n: number) => plural(n, 'site', 'sites'),
});
const T = POLICY_TEXT;

const PRESET_TEXT: Record<PresetName, string> = { relaxed: 'Relaxed', balanced: 'Balanced', strict: 'Strict' };

type ValueField = Exclude<PolicyField, 'killSwitchSites'>;
/** One field's value in words, or null when the policy does not set it. Hosts are handled apart. */
const VALUE_TEXT: { [F in ValueField]: (p: ManagedPolicy, simple: boolean) => string | null } = {
  preset: (p) => (p.preset === undefined ? null : (PRESET_TEXT[p.preset] ?? shownInline(String(p.preset)))),
  rules: (p, simple) => {
    const n = Array.isArray(p.rules?.rules) ? p.rules.rules.length : null;
    return n === null ? null : simple ? T.simpleRules(n) : T.rulesCount(n);
  },
  greyCaseAction: (p) => (p.greyCaseAction === undefined ? null : p.greyCaseAction === 'deny' ? T.greyDeny : T.greyAsk),
  decoys: (p) => (p.decoys === undefined ? null : p.decoys ? T.on : T.off),
  logRetentionDays: (p) => (typeof p.logRetentionDays === 'number' ? p.logRetentionDays.toLocaleString('en-US') : null),
  disableUserOverride: (p) => (p.disableUserOverride === undefined ? null : p.disableUserOverride ? T.overrideOff : T.overrideOn),
};
const valueText = (p: ManagedPolicy, f: ValueField, simple: boolean): string | null => VALUE_TEXT[f](p, simple);

const hostsOf = (p: ManagedPolicy): string[] | null => (Array.isArray(p.killSwitchSites) ? p.killSwitchSites.filter((h): h is string => typeof h === 'string') : null);

function Hosts({ hosts }: { hosts: string[] }) {
  const listed = hosts.slice(0, MAX_HOSTS_SHOWN);
  return (
    <>
      <ul class="value" data-testid="policy-hosts">
        {listed.map((h, i) => (
          <li key={i}>{shownInline(h, HOST_CHARS)}</li>
        ))}
      </ul>
      {hosts.length > listed.length && <p data-testid="policy-hosts-more">{T.hostsMore(hosts.length - listed.length)}</p>}
    </>
  );
}

/** The problem with the whole policy, said once, with what it means for the person. */
function Whole({ p }: { p: PolicyState }) {
  const whole = wholeProblem(p);
  if (whole === null) return null;
  // Still being read: the summary line says so; only what is in force meanwhile is added.
  if (policyBeingRead(p)) {
    return whole.keptLast ? (
      <p class="notice" data-testid="policy-whole">
        {T.beingReadKept}
      </p>
    ) : null;
  }
  return (
    <div class="alert" data-testid="policy-whole">
      <p>
        <AlertText text={typeof p.readError === 'string' && p.readError !== '' ? T.readError : T.wholeUnusable} />
      </p>
      <p>{whole.someApplied ? T.wholeSomeApplied : whole.keptLast ? T.wholeKeptLast : T.wholeKeptNone}</p>
      <p class="value" data-testid="policy-whole-reason">
        {T.reason(shown(whole.reason, ISSUE_CHARS))}
      </p>
    </div>
  );
}

/**
 * A broken kill-switch list with no earlier valid value, while sites are still listed: the policy
 * sets no list then, so the listed sites are the ones the installed rule holds
 * (`withKillSwitchInstalled`), and the sync never removes hosts for a broken list, so they really
 * stay off. Not the "could not be applied" issue (its listed hosts are the policy's, not installed ones).
 */
const keptInstalled = (f: PolicyField, issue: PolicyState['issues'][number], hosts: string[] | null): boolean =>
  f === 'killSwitchSites' && issue.kept === 'unset' && issue.error !== KILL_SWITCH_NOT_APPLIED && hosts !== null && hosts.length > 0;

/** The organization's kill-switch list could not be installed. */
function KillSwitchFailed({ p }: { p: PolicyState }) {
  if (!killSwitchNotApplied(p)) return null;
  const kept = p.issues.some((i) => i.field === 'killSwitchSites' && i.kept === 'last-valid');
  return (
    <p class="alert" data-testid="policy-kill-switch-failed">
      <AlertText text={`${T.killSwitchNotApplied} ${kept ? T.killSwitchKept : T.killSwitchNone}`} />
    </p>
  );
}

export function PolicyView({ policy, checksDone = false, lead }: Pick<SectionProps, 'policy' | 'lead'> & { /** The page stopped reading the policy again while it is still being read. */ checksDone?: boolean }) {
  if (!policyShown(policy)) return null;
  const p = policy;
  const issues = fieldIssues(p);
  const reading = policyBeingRead(p);
  const failed = typeof p.readError === 'string' && p.readError !== '';
  return (
    <section aria-labelledby="section-title" data-testid="policy">
      <h2 id="section-title">{T.title}</h2>
      {lead}
      <p data-testid="policy-summary">{reading ? (checksDone ? `${T.beingRead} ${T.reloadToCheck}` : T.beingRead) : p.managed ? T.managed : policyNoneSet(p) ? T.none : T.notUsable}</p>
      {typeof p.readAt === 'number' && !(reading && !p.managed) ? (
        <p class="explain" data-testid="policy-read">
          {failed ? T.lastReadOk(localTime(p.readAt)) : T.lastRead(localTime(p.readAt))}
        </p>
      ) : (
        !reading && (
          <p class="explain" data-testid="policy-read">
            {failed ? T.neverReadOk : T.neverRead}
          </p>
        )
      )}
      <Whole p={p} />
      {policyNotSaved(p) && (
        <p class="alert" data-testid="policy-not-saved">
          <AlertText text={T.notSaved} />
        </p>
      )}
      <KillSwitchFailed p={p} />
      {(p.managed || issues.size > 0) && (
        <>
          <dl class="facts policy-facts" data-testid="policy-fields">
            {POLICY_FIELDS.map((f) => {
              const issue = issues.get(f);
              const hosts = f === 'killSwitchSites' ? hostsOf(p.policy) : null;
              const value = f === 'killSwitchSites' ? null : valueText(p.policy, f, false);
              return (
                <div key={f} data-testid={`policy-field-${f}`}>
                  <dt>{POLICY_FIELD_LABELS[f]}</dt>
                  <dd>
                    {hosts !== null && hosts.length > 0 ? <Hosts hosts={hosts} /> : hosts !== null ? T.noSites : value !== null ? value : POLICY_NOT_SET_TEXT}
                    {f === 'killSwitchSites' && p.killSwitchFromEarlier === true && hosts !== null && hosts.length > 0 && (
                      <p class="explain" data-testid="policy-kill-switch-earlier">
                        {T.killSwitchEarlier}
                      </p>
                    )}
                    {issue !== undefined && (
                      <p class="alert" data-testid="policy-issue">
                        <AlertText text={`${T.issue(shown(issue.error, ISSUE_CHARS))} ${issue.kept === 'last-valid' ? T.keptLast : keptInstalled(f, issue, hosts) ? T.keptInstalled : T.keptNone}`} />
                      </p>
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
          <p class="explain" data-testid="policy-admin-hint">
            {T.adminHint(POLICY_NOT_SET_HINT)}
          </p>
        </>
      )}
      {p.managed && (
        <p class="explain" data-testid="policy-personal-kept">
          {T.personalKept}
        </p>
      )}
    </section>
  );
}

/** Simple mode: the fields the organization sets, in one short block (nothing in a browser never managed). */
export function PolicySimple({ policy, reachable = true, checksDone = false }: { policy: PolicyState | null; /** The Policy section can be opened (in Advanced). */ reachable?: boolean; /** The page stopped reading the policy again while it is still being read. */ checksDone?: boolean }) {
  if (!policyShown(policy)) return null;
  const p = policy.policy;
  const line = (text: string) => (
    <p class="explain" data-testid="policy-simple">
      {text}
    </p>
  );
  if (!policy.managed) {
    if (policyBeingRead(policy)) return line(checksDone ? `${T.beingRead} ${T.reloadToCheck}` : T.beingRead);
    if (policyNoneSet(policy)) return line(T.none);
    return line(reachable ? `${T.notUsableSimple} ${T.simpleSee}` : T.notUsableSimple);
  }
  const items: { f: PolicyField; text: string }[] = [];
  for (const f of POLICY_FIELDS) {
    if (f === 'killSwitchSites') {
      const hosts = hostsOf(p);
      if (hosts !== null && hosts.length > 0) items.push({ f, text: T.simpleSites(hosts.length) });
      continue;
    }
    const v = valueText(p, f, true);
    if (v !== null) items.push({ f, text: v });
  }
  if (items.length === 0) return line(T.simpleNothing);
  // "Cannot be changed here" only when something listed is set for the person (not `disableUserOverride: false` alone).
  const fixed = items.some(({ f }) => f !== 'disableUserOverride' || p.disableUserOverride === true);
  const note = fixed ? T.simpleNote : null;
  const see = reachable ? T.simpleSee : null;
  const parts: (string | null)[] = [note, see];
  const last = parts.filter((x): x is string => x !== null).join(' ');
  return (
    <div class="notice" data-testid="policy-simple">
      <p>
        <Icon name="lock" />
        {T.simpleSets}
      </p>
      <ul>
        {items.map(({ f, text }) => (
          <li key={f}>
            {POLICY_FIELD_LABELS[f]}: {text}
          </li>
        ))}
      </ul>
      {last !== '' && <p>{last}</p>}
    </div>
  );
}
