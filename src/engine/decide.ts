/**
 * The layered decision (spec §6): first-party page callers are only logged, then managed rules,
 * user rules and the preset, highest first; a session grant turns an `ask` into `allow` but never
 * lifts a block. Pure, and total: an internal error gives an `allow` decided by `fail-open`, which
 * the engine reports as `firewall_inactive`.
 */
import type { CallerKind, DecidedBy, Finding, FindingKind, Outcome } from '../shared/types';
import type { Preset } from './presets';
import { firstMatchingRule, type Rule } from './rules';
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
  'unwrapped-tool',
  'directive-description',
  'consequential',
];

/** Outcomes for the kinds the presets do not rate (spec §6: same in every preset). */
const UNRATED: Record<'decoy-called' | 'unwrapped-tool', Outcome> = {
  // Every call on the tab is blocked once a decoy is called (milestone 2).
  'decoy-called': 'block',
  // An unwrapped tool's calls cannot be gated; the finding is an alert, not a verdict.
  'unwrapped-tool': 'allow',
};

const RANK: Record<Outcome, number> = { allow: 0, ask: 1, block: 2 };

function outcomeOf(preset: Preset, kind: FindingKind): Outcome {
  return kind === 'decoy-called' || kind === 'unwrapped-tool' ? UNRATED[kind] : preset.findings[kind];
}

function presetLayer(i: DecisionInput): { outcome: Outcome; reason: string } {
  if (i.findings.length === 0) {
    const readOnly = isReadOnlyClaim(i.reg.tool) && !isConsequentialShaped(i.reg.tool);
    return { outcome: readOnly ? i.preset.otherwise.readOnly : i.preset.otherwise.write, reason: 'no findings' };
  }
  const rated = i.findings.map((f) => ({ f, outcome: outcomeOf(i.preset, f.kind) }));
  const outcome = rated.reduce<Outcome>((best, r) => (RANK[r.outcome] > RANK[best] ? r.outcome : best), 'allow');
  const reason = rated
    .filter((r) => r.outcome === outcome)
    .map((r) => r.f)
    .sort((a, b) => FINDING_ORDER.indexOf(a.kind) - FINDING_ORDER.indexOf(b.kind))
    .map((f) => f.reason)
    .join('; ');
  return { outcome, reason };
}

function decideUnsafe(i: DecisionInput): Decision {
  const findings = i.findings;
  if (i.caller === 'page-first-party') return { outcome: 'allow', decidedBy: 'first-party', reason: 'called by the site itself', findings };
  const tool = i.reg.tool.name;
  let result: Decision;
  const managed = firstMatchingRule(i.managedRules, i.site, tool, i.args);
  const user = managed === null ? firstMatchingRule(i.userRules, i.site, tool, i.args) : null;
  if (managed !== null) result = { outcome: managed.action, decidedBy: 'managed-rule', reason: managed.note ?? 'rule', findings };
  else if (user !== null) result = { outcome: user.action, decidedBy: 'user-rule', reason: user.note ?? 'rule', findings };
  else result = { ...presetLayer(i), decidedBy: 'preset', findings };
  if (result.outcome === 'ask' && i.grants.has(`${i.site}|${tool}`)) return { ...result, outcome: 'allow', decidedBy: 'session-grant' };
  return result;
}

/** Never throws: an internal error (e.g. hostile cyclic args under a rule condition) fails open. */
export function decide(i: DecisionInput): Decision {
  try {
    return decideUnsafe(i);
  } catch (e) {
    const detail = e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error';
    return { outcome: 'allow', decidedBy: 'fail-open', reason: `internal error: ${detail}`, findings: Array.isArray(i?.findings) ? i.findings : [] };
  }
}
