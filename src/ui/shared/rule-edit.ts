/**
 * The rule editor's pure part: a rule as form text (`RuleDraft`) and back, reordering, the rule
 * tester and the texts the list shows. One validator and one matcher: `ruleOf` checks a draft with
 * the engine's `validateRuleSet`, and `testRule` runs the engine's `firstMatchingRule` itself
 * (src/engine/rules.ts is pure and already in the dashboard bundle). The worker validates the whole
 * list again on every write.
 *
 * Conditions are JSON text parsed with plain `JSON.parse` (no reviver): it creates every key,
 * `__proto__` included, as an own data property, so no prototype changes; the parsed value is only
 * read and copied by spreading, never merged with `Object.assign`. Stored rules may be malformed
 * (settings edited by hand): every function here is total on them.
 */
import { headUnits } from '../../shared/args-text';
import { boundedCanonicalJson } from '../../shared/canonical';
import type { Outcome } from '../../shared/types';
import { firstMatchingRule, isSiteKey, validateRuleSet, type ArgCondition, type Rule } from '../../engine/rules';

export type RuleDraft = { site: string; tool: string; when: string /* JSON text, '' = none */; action: Outcome; note: string };

const OUTCOMES: readonly Outcome[] = ['allow', 'ask', 'block'];
const isOutcome = (x: unknown): x is Outcome => (OUTCOMES as readonly unknown[]).includes(x);
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);

/** Characters of conditions JSON the editor takes, and of arguments JSON the tester takes. */
const WHEN_MAX_CHARS = 200_000;
const ARGS_MAX_CHARS = 100_000;
/** The conditions summary in the list is cut to this many characters; each value in it to VALUE_CHARS. */
const SUMMARY_CHARS = 200;
const VALUE_CHARS = 40;
/** Conditions read into the summary at most (the rest are counted). */
const SUMMARY_KEYS = 5;

export const RULE_EDIT_TEXT = Object.freeze({
  whenMaxChars: WHEN_MAX_CHARS,
  argsMaxChars: ARGS_MAX_CHARS,
  summaryChars: SUMMARY_CHARS,
  notJson: 'Conditions: not valid JSON',
  whenTooLong: `Conditions: at most ${WHEN_MAX_CHARS.toLocaleString('en-US')} characters`,
  siteSpaces: 'site: must not contain spaces (a site name has none, so it would never match)',
  siteUrl: 'Write the site as bank.test, without https:// or a path.',
  sitePort: 'Leave out the default port.',
  siteIdn: (form: string | null): string => (form === null ? 'Write international names in their xn-- form.' : `Write international names in their xn-- form: ${form}`),
  warnings: Object.freeze({
    everyToolOnSite:
      "This rule lets every call to any tool on this site through without asking, even calls the protection level would ask about or block. Only your organization's rules, a called decoy tool, or a call whose input could not be read in full still stop it.",
    everyToolEverySite:
      "This rule lets every call to any tool on every site through without asking, even calls the protection level would ask about or block. Only your organization's rules, a called decoy tool, or a call whose input could not be read in full still stop it.",
    oneToolEverySite: 'This rule allows this tool on every site without asking. Any site can give a tool this name.',
  }),
  argsNotJson: 'Arguments: not valid JSON',
  argsTooLong: `Arguments: at most ${ARGS_MAX_CHARS.toLocaleString('en-US')} characters`,
  testSite: 'Site: write a site as the firewall sees it, such as example.test or localhost:5190 (lower case, no https://, no path).',
  testTool: 'Tool: write the name of a tool.',
  testFailed: 'These rules could not be tested.',
  noConditions: 'none',
  unreadable: 'this rule could not be read',
});

const asString = (x: unknown): string => (typeof x === 'string' ? x : '');

/** A rule as form text. Total: a malformed stored rule gives the parts that can be read. */
export function draftOf(r: Rule): RuleDraft {
  const o: Record<string, unknown> = isObj(r) ? r : {};
  let when = '';
  if (o.when !== undefined) {
    try {
      when = JSON.stringify(o.when, null, 2) ?? '';
    } catch {
      when = '';
    }
  }
  return { site: asString(o.site), tool: asString(o.tool), when, action: isOutcome(o.action) ? o.action : 'ask', note: asString(o.note) };
}

/**
 * The draft as a rule, checked by the engine's validator (its errors without the `rules[0].`
 * prefix). Conditions: '' (or only spaces) means none; else plain `JSON.parse`. An empty note is
 * left out.
 */
/** A site pattern that holds a scheme, a path, user info or a query: no site key has one. */
const URL_PARTS = /[/@]|\?[^?*]*[=&]/;
/** Anything but printable ASCII: no site key holds it (spaces and controls are refused before this). */
const NON_ASCII = /[^ -~]/;

/** The site pattern with each international label in its xn-- form, or null when a label also holds a wildcard. */
function idnForm(site: string): string | null {
  const m = /^(.*?)(:[0-9*?]+)?$/s.exec(site)!;
  const labels = m[1]!.split('.').map((label) => {
    if (!NON_ASCII.test(label)) return label;
    if (/[*?]/.test(label)) return null;
    try {
      return new URL(`http://${label}/`).hostname;
    } catch {
      return null;
    }
  });
  return labels.includes(null) ? null : `${labels.join('.')}${m[2] ?? ''}`;
}

/** Why a site pattern can never match a site key as the engine makes it, or null. Upper case is not a reason (matching ignores case). */
function siteProblem(site: string): string | null {
  if (/\s/.test(site)) return RULE_EDIT_TEXT.siteSpaces;
  if (URL_PARTS.test(site)) return RULE_EDIT_TEXT.siteUrl;
  if (NON_ASCII.test(site)) return RULE_EDIT_TEXT.siteIdn(idnForm(site));
  return null;
}

/**
 * Whether a stored rule's site pattern can never match: it holds a space, a scheme, a path, user
 * info, a query or a non-ASCII character, none of which a site key has. (A default port is refused
 * in the editor but is not listed here: `host:443` is the key of an http site on port 443.)
 */
export function siteNeverMatches(site: unknown): boolean {
  return typeof site === 'string' && siteProblem(site) !== null;
}

export function ruleOf(d: RuleDraft): { ok: true; rule: Rule } | { ok: false; errors: string[] } {
  const problem = siteProblem(d.site);
  if (problem !== null) return { ok: false, errors: [problem] };
  if (/:(443|80)$/.test(d.site)) return { ok: false, errors: [RULE_EDIT_TEXT.sitePort] };
  let when: unknown;
  if (d.when.length > WHEN_MAX_CHARS) return { ok: false, errors: [RULE_EDIT_TEXT.whenTooLong] };
  if (d.when.trim() !== '') {
    try {
      when = JSON.parse(d.when);
    } catch {
      return { ok: false, errors: [RULE_EDIT_TEXT.notJson] };
    }
  }
  // Matching ignores case; the stored pattern is lower case, as site keys are.
  const rule: Record<string, unknown> = { site: d.site.toLowerCase(), tool: d.tool };
  if (when !== undefined) rule.when = when;
  rule.action = d.action;
  if (d.note !== '') rule.note = d.note;
  const r = validateRuleSet({ format: 'webmcp-firewall.rules', version: 1, rules: [rule] });
  if (!r.ok) return { ok: false, errors: r.errors.map((e) => e.replace(/^rules\[0\]\./, '')) };
  return { ok: true, rule: rule as unknown as Rule };
}

/** The list with the rule at `from` moved to `to`; a copy in the same order when either is not an index of the list. */
export function moveRule(rules: Rule[], from: number, to: number): Rule[] {
  const out = rules.slice();
  const ok = (i: number) => Number.isInteger(i) && i >= 0 && i < rules.length;
  if (!ok(from) || !ok(to) || from === to) return out;
  const [moved] = out.splice(from, 1);
  out.splice(to, 0, moved!);
  return out;
}

/**
 * The first of `rules` (in order) that a call with these site, tool and arguments matches, by the
 * engine's own matcher. `site` must be a site key, as the engine passes it. Empty arguments are a
 * call with none (`{}`). Rules only: nothing else the engine weighs is simulated.
 */
export function testRule(rules: Rule[], site: string, tool: string, argsText: string): { ok: true; match: number; action: Outcome | null } | { ok: false; error: string } {
  if (!isSiteKey(site)) return { ok: false, error: RULE_EDIT_TEXT.testSite };
  if (tool === '') return { ok: false, error: RULE_EDIT_TEXT.testTool };
  if (argsText.length > ARGS_MAX_CHARS) return { ok: false, error: RULE_EDIT_TEXT.argsTooLong };
  let args: unknown = {};
  if (argsText.trim() !== '') {
    try {
      args = JSON.parse(argsText);
    } catch {
      return { ok: false, error: RULE_EDIT_TEXT.argsNotJson };
    }
  }
  try {
    const hit = firstMatchingRule(rules, site, tool, args);
    if (hit === null) return { ok: true, match: -1, action: null };
    return { ok: true, match: rules.indexOf(hit), action: hit.action };
  } catch {
    // The engine counts a rule list it cannot evaluate as matching nothing; here it is said plainly.
    return { ok: false, error: RULE_EDIT_TEXT.testFailed };
  }
}

/** A glob made only of wildcards with at least one `*`: it matches every value (`*`), or every one of a few characters or more. */
const wildcardOnly = (glob: unknown): boolean => typeof glob === 'string' && /^[*?]+$/.test(glob) && glob.includes('*');

/**
 * The warning an allow rule with no conditions needs, or null: every tool on one site, every tool
 * on every site, or one tool on every site (any site can give a tool that name).
 */
export function ruleWarning(r: Rule): string | null {
  if (!isObj(r) || r.action !== 'allow') return null;
  if (!(r.when === undefined || (isObj(r.when) && Object.keys(r.when).length === 0))) return null;
  const W = RULE_EDIT_TEXT.warnings;
  const everySite = wildcardOnly(r.site);
  if (wildcardOnly(r.tool)) return everySite ? W.everyToolEverySite : W.everyToolOnSite;
  return everySite ? W.oneToolEverySite : null;
}

/** An allow rule with no conditions for every tool. */
export const allowsEverything = (r: Rule): boolean => {
  const w = ruleWarning(r);
  return w === RULE_EDIT_TEXT.warnings.everyToolOnSite || w === RULE_EDIT_TEXT.warnings.everyToolEverySite;
};

/** A comparable key of a rule list: field order fixed, an empty note the same as none. A list that cannot be read gets a key of its own. */
let unreadableKeys = 0;
export function rulesKey(rules: readonly unknown[]): string {
  try {
    return JSON.stringify(rules.map((r) => (isObj(r) ? [r.site, r.tool, r.when, r.action, r.note === '' ? undefined : r.note] : r)));
  } catch {
    return `\u0000${++unreadableKeys}`;
  }
}

const valueText = (v: unknown): string => {
  const json = boundedCanonicalJson(v);
  if (json === null) return '?';
  return json.length > VALUE_CHARS ? `${headUnits(json, VALUE_CHARS)}…` : json;
};

const OPS: readonly [keyof ArgCondition, string][] = [
  ['eq', 'is'],
  ['ne', 'is not'],
  ['gt', '>'],
  ['gte', '≥'],
  ['lt', '<'],
  ['lte', '≤'],
  ['in', 'is one of'],
  ['notIn', 'is none of'],
  ['glob', 'matches'],
];

function conditionText(name: string, c: unknown): string {
  const n = name.length > VALUE_CHARS ? `${headUnits(name, VALUE_CHARS)}…` : name;
  if (!isObj(c)) return `${n} ?`;
  const parts: string[] = [];
  for (const [k, word] of OPS) {
    if (!Object.hasOwn(c, k)) continue;
    const v = c[k];
    // A list shows its first items only: the summary stays short whatever the list holds.
    parts.push(`${word} ${Array.isArray(v) ? valueText(v.slice(0, 5)) : valueText(v)}`);
  }
  return parts.length === 0 ? n : `${n} ${parts.join(', ')}`;
}

/**
 * The conditions in words, at most SUMMARY_CHARS (plus a short count of the rest). Raw text: the
 * caller makes it visible (`shownInline`). Total on malformed conditions.
 */
export function conditionsSummary(when: Rule['when']): string {
  try {
    if (when === undefined) return RULE_EDIT_TEXT.noConditions;
    if (!isObj(when)) return RULE_EDIT_TEXT.unreadable;
    const names = Object.keys(when);
    if (names.length === 0) return RULE_EDIT_TEXT.noConditions;
    const text = names
      .slice(0, SUMMARY_KEYS)
      .map((k) => conditionText(k, when[k]))
      .join('; ');
    const cut = text.length > SUMMARY_CHARS ? `${headUnits(text, SUMMARY_CHARS)}…` : text;
    const rest = names.length - SUMMARY_KEYS;
    return rest > 0 ? `${cut} (+${rest} more)` : cut;
  } catch {
    return RULE_EDIT_TEXT.unreadable;
  }
}
