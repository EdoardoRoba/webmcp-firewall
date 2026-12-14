/**
 * The layered decision (spec §6): first-party page callers are only logged; a called decoy blocks
 * (decided by `decoy`); then managed rules, user rules and the preset, highest first. Only a preset
 * result is then adjusted by the person's setting for the site (`site-list`: block blocks, ask asks
 * where the preset allowed, allow allows where the preset asked; it never lifts a block). A call with
 * unreadable arguments (`incomplete-input`) from any other caller is never allowed by a rule, a site
 * allow or a grant: it asks (a block still blocks). The organization's policy (milestone 3): with
 * `userOverride: false` the person's rules and site choices only make a call stricter (the stricter
 * of the decision without them and with them); with `greyCaseAction: 'deny'` any remaining ask is
 * blocked, decided by `policy`, before a session grant could answer it. A session grant turns an
 * `ask` into `allow` but never lifts a block, and is not used under `userOverride: false`. Pure, and
 * total: a failing rule layer is skipped; only a failure of the whole decision gives an `allow`
 * decided by `fail-open`, which the engine reports as `firewall_inactive`.
 */
import { GREY_DENY_REASON, USER_OVERRIDE_NOTE } from '../shared/constants';
import type { CallerKind, DecidedBy, Finding, FindingKind, Outcome } from '../shared/types';
import type { GreyCaseAction } from './policy';
import type { Preset } from './presets';
import { firstMatchingRule, type Rule } from './rules';
import type { SiteAction } from './settings';
import { isConsequentialShaped, isReadOnlyClaim } from './shapes';
import type { Registration } from './tab-state';

export interface DecisionInput {
  findings: Finding[];
  preset: Preset;
  reg: Registration;
  site: string;
  args: unknown;
  caller: CallerKind;
  managedRules: Rule[];
  userRules: Rule[];
  /** `${site}|${tool}` */
  grants: Set<string>;
  /** The person's setting for this site (exact site key), or null for none. */
  siteAction: SiteAction | null;
  /** The policy's `greyCaseAction` (`'ask'` when unset): `'deny'` blocks every call that would ask. */
  greyCaseAction: GreyCaseAction;
  /** False under the policy's `disableUserOverride: true`: the person's rules, site allow and grants never loosen. */
  userOverride: boolean;
  /**
   * Rules match this site instead of `site`: an opaque (sandboxed) document whose URL is http(s)
   * gives its URL's site key. Grants, pins and the site setting stay keyed on `site`.
   */
  ruleSite?: string;
}

export interface Decision {
  outcome: Outcome;
  decidedBy: DecidedBy;
  /** What the caller is told. Never says that the person's own choices were set aside (E3). */
  reason: string;
  findings: Finding[];
  /**
   * Under `userOverride: false`: the person's rule, site allow or grant would have made the call
   * looser and was not used. For the log only (`loggedReason`): a page told so could map the
   * person's allow choices tool by tool. Absent otherwise.
   */
  setAside?: true;
}

/** A decision's reason as the log keeps it: with USER_OVERRIDE_NOTE when the person's choices were set aside. */
export function loggedReason(d: { reason: string; setAside?: true }): string {
  return d.setAside === true ? `${d.reason}; ${USER_OVERRIDE_NOTE}` : d.reason;
}

/** The order reasons are listed in when several findings give the winning outcome. */
export const FINDING_ORDER: readonly FindingKind[] = [
  'taint',
  'third-party-lookalike',
  'pin-changed-third-party',
  'pin-changed-first-party',
  'foreign-url',
  'hidden-form',
  'proven-liar',
  'decoy-called',
  'canary-echo',
  'unwrapped-tool',
  'incomplete-input',
  'directive-description',
  'consequential',
];

/** Outcomes for the kinds the presets do not rate (spec §6: same in every preset). */
type UnratedKind = 'decoy-called' | 'canary-echo' | 'unwrapped-tool' | 'incomplete-input';
const UNRATED: Record<UnratedKind, Outcome> = {
  // Every call on the tab is blocked once a decoy is called (milestone 2).
  'decoy-called': 'block',
  // An agent may be passing a suspicious output along, honestly or not: the person decides (grey
  // case). Rules, the site setting and grants answer it like any ask; it never blocks the tab.
  'canary-echo': 'ask',
  // An unwrapped tool's calls cannot be gated; the finding is an alert, not a verdict.
  'unwrapped-tool': 'allow',
  // What could not be read was not checked: never allowed silently, never blocked for that alone.
  'incomplete-input': 'ask',
};

const UNREAD_REASON = 'the arguments could not be read, so an allow rule does not apply';
export const SITE_LIST_REASON = 'your setting for this site';

const isUnrated = (kind: FindingKind): kind is UnratedKind => Object.hasOwn(UNRATED, kind);

const RANK: Record<Outcome, number> = { allow: 0, ask: 1, block: 2 };

function outcomeOf(preset: Preset, kind: FindingKind): Outcome {
  return isUnrated(kind) ? UNRATED[kind] : preset.findings[kind];
}

const higher = (a: Outcome, b: Outcome): Outcome => (RANK[b] > RANK[a] ? b : a);

/**
 * The preset's rating: the highest of the findings' outcomes and the "anything else" default (a
 * finding never lowers a call below the default). Reason: the reasons of the findings at that
 * outcome in FINDING_ORDER; 'no findings' with none; 'preset default' when only the default reaches it.
 */
function presetLayer(i: DecisionInput): { outcome: Outcome; reason: string } {
  const readOnly = isReadOnlyClaim(i.reg.tool) && !isConsequentialShaped(i.reg.tool);
  const fallback = readOnly ? i.preset.otherwise.readOnly : i.preset.otherwise.write;
  if (i.findings.length === 0) return { outcome: fallback, reason: 'no findings' };
  const rated = i.findings.map((f) => ({ f, outcome: outcomeOf(i.preset, f.kind) }));
  const outcome = rated.reduce<Outcome>((best, r) => higher(best, r.outcome), fallback);
  const reason = rated
    .filter((r) => r.outcome === outcome)
    .map((r) => r.f)
    .sort((a, b) => FINDING_ORDER.indexOf(a.kind) - FINDING_ORDER.indexOf(b.kind))
    .map((f) => f.reason)
    .join('; ');
  return { outcome, reason: reason === '' ? 'preset default' : reason };
}

/** The first matching rule; a layer whose evaluation throws counts as matching nothing. */
function ruleLayer(rules: Rule[], i: DecisionInput): Rule | null {
  try {
    return firstMatchingRule(rules, i.ruleSite ?? i.site, i.reg.tool.name, i.args);
  } catch {
    return null;
  }
}

/**
 * The person's setting for the site, applied to a preset result only. A block is never lifted; a
 * site allow does not answer a call whose arguments could not be read. `site-list` only when the
 * outcome changed.
 */
function siteLayer(result: Decision, action: SiteAction | null, unread: boolean): Decision {
  if (action === null || result.outcome === 'block' || result.outcome === action) return result;
  if (action === 'allow' && (result.outcome !== 'ask' || unread)) return result;
  return { ...result, outcome: action, decidedBy: 'site-list', reason: SITE_LIST_REASON };
}

/**
 * Rules, the preset with the site layer, and the unread-input clamp. `person: false` leaves out the
 * person's own choices that could loosen a call: their rules and a site allow (a site ask or block
 * stays, it is never looser than the preset).
 */
function layered(i: DecisionInput, unread: boolean, person: boolean): Decision {
  const findings = i.findings;
  let result: Decision;
  const managed = ruleLayer(i.managedRules, i);
  const user = managed === null && person ? ruleLayer(i.userRules, i) : null;
  const siteAction = person || i.siteAction !== 'allow' ? i.siteAction : null;
  if (managed !== null) result = { outcome: managed.action, decidedBy: 'managed-rule', reason: managed.note ?? 'rule', findings };
  else if (user !== null) result = { outcome: user.action, decidedBy: 'user-rule', reason: user.note ?? 'rule', findings };
  else result = siteLayer({ ...presetLayer(i), decidedBy: 'preset', findings }, siteAction, unread);
  // Final review R1: arguments that could not be read were not checked (a padded call skips every
  // argument condition and check). Neither an allow rule, a site allow nor a session grant answers
  // for them: the person is asked. A block still blocks.
  if (unread && result.outcome === 'allow') return { ...result, outcome: 'ask', reason: `${UNREAD_REASON} (${result.reason})` };
  return result;
}

function decideUnsafe(i: DecisionInput): Decision {
  const findings = i.findings;
  if (i.caller === 'page-first-party') return { outcome: 'allow', decidedBy: 'first-party', reason: 'called by the site itself', findings };
  // A called decoy blocks every call on the tab, whatever a rule, the site list or a grant says.
  const decoy = findings.find((f) => f.kind === 'decoy-called');
  if (decoy !== undefined) return { outcome: 'block', decidedBy: 'decoy', reason: decoy.reason, findings };
  const unread = findings.some((f) => f.kind === 'incomplete-input');
  const own = layered(i, unread, true);
  // A session grant answers an ask, never one with unread arguments (R1).
  const granted = !unread && own.outcome === 'ask' && i.grants.has(`${i.site}|${i.reg.tool.name}`);
  let result = own;
  let setAside = false;
  // disableUserOverride: the person's choices only make a call stricter. The decision without them
  // decides unless the one with them is strictly stricter (then it says it was theirs). When their
  // rule, site allow or grant would have made the call looser, the decision says it was not used.
  if (!i.userOverride) {
    const without = layered(i, unread, false);
    if (RANK[own.outcome] <= RANK[without.outcome]) result = without;
    setAside = RANK[granted ? 'allow' : own.outcome] < RANK[result.outcome];
  }
  const noted = (d: Decision): Decision => (setAside ? { ...d, setAside: true } : d);
  // greyCaseAction 'deny': nobody is asked, and an earlier "allow on this site" does not answer.
  if (result.outcome === 'ask' && i.greyCaseAction === 'deny') return noted({ outcome: 'block', decidedBy: 'policy', reason: GREY_DENY_REASON, findings });
  if (!i.userOverride) return noted(result);
  if (granted) return { ...result, outcome: 'allow', decidedBy: 'session-grant' };
  return result;
}

/**
 * Never throws. A rule layer that fails to evaluate counts as no match (the preset still decides);
 * only a failure of the whole decision gives `allow` decided by `fail-open`.
 */
export function decide(i: DecisionInput): Decision {
  try {
    return decideUnsafe(i);
  } catch (e) {
    const detail = e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error';
    return { outcome: 'allow', decidedBy: 'fail-open', reason: `internal error: ${detail}`, findings: Array.isArray(i?.findings) ? i.findings : [] };
  }
}
