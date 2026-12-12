/**
 * The layered decision (spec §6): first-party page callers are only logged; a called decoy blocks
 * (decided by `decoy`); then managed rules, user rules and the preset, highest first. Only a preset
 * result is then adjusted by the person's setting for the site (`site-list`: block blocks, ask asks
 * where the preset allowed, allow allows where the preset asked; it never lifts a block). A session
 * grant turns an `ask` into `allow` but never lifts a block. A call with unreadable arguments
 * (`incomplete-input`) from any other caller is never allowed by a rule, a site allow or a grant: it
 * asks (a block still blocks). Pure, and total: a failing rule layer is skipped; only a failure of
 * the whole decision gives an `allow` decided by `fail-open`, which the engine reports as `firewall_inactive`.
 */
import type { CallerKind, DecidedBy, Finding, FindingKind, Outcome } from '../shared/types';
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
}

export interface Decision {
  outcome: Outcome;
  decidedBy: DecidedBy;
  reason: string;
  findings: Finding[];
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
    return firstMatchingRule(rules, i.site, i.reg.tool.name, i.args);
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

function decideUnsafe(i: DecisionInput): Decision {
  const findings = i.findings;
  if (i.caller === 'page-first-party') return { outcome: 'allow', decidedBy: 'first-party', reason: 'called by the site itself', findings };
  // A called decoy blocks every call on the tab, whatever a rule, the site list or a grant says.
  const decoy = findings.find((f) => f.kind === 'decoy-called');
  if (decoy !== undefined) return { outcome: 'block', decidedBy: 'decoy', reason: decoy.reason, findings };
  const tool = i.reg.tool.name;
  // Final review R1: arguments that could not be read were not checked (a padded call skips every
  // argument condition and check). Neither an allow rule, a site allow nor a session grant answers
  // for them: the person is asked. A block still blocks.
  const unread = findings.some((f) => f.kind === 'incomplete-input');
  let result: Decision;
  const managed = ruleLayer(i.managedRules, i);
  const user = managed === null ? ruleLayer(i.userRules, i) : null;
  if (managed !== null) result = { outcome: managed.action, decidedBy: 'managed-rule', reason: managed.note ?? 'rule', findings };
  else if (user !== null) result = { outcome: user.action, decidedBy: 'user-rule', reason: user.note ?? 'rule', findings };
  else result = siteLayer({ ...presetLayer(i), decidedBy: 'preset', findings }, i.siteAction, unread);
  if (unread) {
    if (result.outcome === 'allow') return { ...result, outcome: 'ask', reason: `${UNREAD_REASON} (${result.reason})` };
    return result;
  }
  if (result.outcome === 'ask' && i.grants.has(`${i.site}|${tool}`)) return { ...result, outcome: 'allow', decidedBy: 'session-grant' };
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
