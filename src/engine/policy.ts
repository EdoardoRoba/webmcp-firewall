/**
 * The business policy (spec §8): what an organization sets for the firewall through Chrome's
 * managed storage (`schemas/managed_schema.json`, named by the manifest's `storage.managed_schema`).
 * Pure: no chrome.*, no storage. Reading the managed area and keeping the last valid policy is the
 * policy source's job (Task 3); this file only defines the model and checks it.
 *
 * The policy is written by an administrator but read here as untrusted input. `parsePolicy`:
 * - never throws, whatever it is given (getters and proxies included);
 * - reads only the fields in `POLICY_FIELDS`, as own properties: other keys (`__proto__` and
 *   `constructor` included) are never read or iterated, and the result is a fresh plain object;
 * - checks each field alone: a broken field is reported (`PolicyError`) and left out of the
 *   policy, never replaced by a default or a looser value, and the other fields still count;
 * - is bounded: the `rules` text is length-checked before anything reads it, then scanned
 *   (nesting depth, keys written twice) before `JSON.parse`; kill-switch lists are counted before
 *   their entries are read.
 *
 * "Not set" and "broken" stay apart. A field that is absent from the managed value is unset: no
 * error, nothing locked, the person's own setting applies. A field that is present but fails its
 * check is broken: it gives a `PolicyError`, and `withFallback` turns that into a `PolicyIssue`
 * that keeps the last valid value or says the field is unset. Chrome checks the declared JSON type
 * itself and drops a value of the wrong type (a text "true" for a true/false field) before the
 * extension sees it, so such a field reads as unset here: `POLICY_NOT_SET_HINT` is the wording
 * that tells the administrator where to look.
 *
 * Error texts carry no field name (the field is a separate member), use plain words, quote no
 * policy string longer than 64 characters and are at most `maxIssueChars` long.
 */
import { ALL_UNLOCKED, type Locks } from '../shared/locks';
import { JSON_MAX_DEPTH, scanJsonText } from '../shared/json-scan';
import type { PresetName } from '../shared/types';
import { isHost, plainHost } from './killswitch';
import type { RuleSet } from './rules';
import { checkSettingsField, type Settings } from './settings';

export type GreyCaseAction = 'ask' | 'deny';

/** A checked policy: every field present is valid; an absent field is not set by the organization. */
export interface ManagedPolicy {
  preset?: PresetName;
  /** Managed rules, checked by `validateRuleSet`. In managed storage: the rule set as JSON text. */
  rules?: RuleSet;
  greyCaseAction?: GreyCaseAction;
  decoys?: boolean;
  logRetentionDays?: number;
  /** Plain hosts (`plainHost`), each once, in the order given. */
  killSwitchSites?: string[];
  disableUserOverride?: boolean;
}
export type PolicyField = keyof ManagedPolicy;

/** The policy fields, in the order they are shown and reported. The schema declares exactly these. */
export const POLICY_FIELDS: readonly PolicyField[] = Object.freeze([
  'preset',
  'rules',
  'greyCaseAction',
  'decoys',
  'logRetentionDays',
  'killSwitchSites',
  'disableUserOverride',
] as const);

export const POLICY_LIMITS = Object.freeze({
  /** The `rules` text, checked before it is parsed. */
  maxRulesJsonChars: 1_048_576,
  maxKillSwitchSites: 1000,
  maxHostChars: 253,
  /** Issues `withFallback` reports at most. */
  maxIssues: 20,
  /** Every error and issue text is cut to this length. */
  maxIssueChars: 300,
} as const);

/** `field: 'policy'`: the managed value as a whole could not be read as a policy. */
export interface PolicyError {
  field: PolicyField | 'policy';
  error: string;
}
/** A broken field after the fallback: it kept the last valid value, or it is not set. */
export interface PolicyIssue extends PolicyError {
  kept: 'last-valid' | 'unset';
}

export const POLICY_FIELD_LABELS: Readonly<Record<PolicyField, string>> = Object.freeze({
  preset: 'Protection level',
  rules: 'Rules',
  greyCaseAction: 'Calls that need approval',
  decoys: 'Trap tools',
  logRetentionDays: 'Keep the log for (days)',
  killSwitchSites: 'Kill switch on for',
  disableUserOverride: 'Your own rules and site choices',
});

/** Shown for a field the organization does not set (or that Chrome dropped for having the wrong type). */
export const POLICY_NOT_SET_TEXT = 'Not set';
export const POLICY_NOT_SET_HINT = 'If a value you set is shown as Not set here, check chrome://policy for an error on it.';

const L = POLICY_LIMITS;
const count = (n: number): string => n.toLocaleString('en-US');
/** A policy string quoted in an error is cut to this many characters. */
const QUOTE_CHARS = 64;

const TEXT = Object.freeze({
  notObject: 'the policy must be a set of named values (a JSON object)',
  unreadable: 'could not be read',
  rulesNotText: 'must be text: a rule set written as JSON',
  rulesTooLong: `at most ${count(L.maxRulesJsonChars)} characters`,
  rulesTooDeep: `nests lists or objects more than ${JSON_MAX_DEPTH} levels deep`,
  rulesNotJson: 'is not valid JSON',
  rulesDuplicate: (key: string) => `names "${cutTo(key, QUOTE_CHARS)}" twice in one object, so it is not clear which value counts`,
  greyCase: 'must be ask or deny',
  trueOrFalse: 'must be true or false',
  sitesNotList: 'must be a list of host names',
  sitesTooMany: `at most ${count(L.maxKillSwitchSites)} sites`,
  entry: (i: number, what: string) => `entry ${count(i + 1)} (counting from 1): ${what}`,
  hostNotText: 'must be a host name such as example.test',
  hostTooLong: `at most ${L.maxHostChars} characters`,
  hostForm: 'use a host name or IPv4 address, such as example.test (no address, port, wildcard or IPv6)',
});

/** `s` at most `max` characters, `...` marking a cut; a surrogate pair is never split. */
function cutTo(s: string, max: number): string {
  if (s.length <= max) return s;
  let end = max - 3;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--;
  return `${s.slice(0, end)}...`;
}
const cut = (s: string): string => cutTo(s, L.maxIssueChars);

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
type Checked<T> = { ok: true; value: T } | { ok: false; error: string };
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

function checkRules(v: unknown): Checked<RuleSet> {
  if (typeof v !== 'string') return fail(TEXT.rulesNotText);
  if (v.length > L.maxRulesJsonChars) return fail(TEXT.rulesTooLong);
  const scan = scanJsonText(v);
  if (scan.tooDeep) return fail(TEXT.rulesTooDeep);
  let value: unknown;
  try {
    // No reviver: every key, `__proto__` included, becomes an own data property of a fresh object.
    value = JSON.parse(v);
  } catch {
    // The engine's message quotes the text: never shown.
    return fail(TEXT.rulesNotJson);
  }
  if (scan.duplicate !== null) return fail(TEXT.rulesDuplicate(scan.duplicate));
  const error = checkSettingsField('userRules', value);
  return error === null ? { ok: true, value: value as RuleSet } : fail(error);
}

const ASCII = /^[\x21-\x7e]*$/;
const LABEL = /^[a-z0-9_-]{1,63}$/;

/**
 * A host as one `requestDomains` entry of the policy's kill-switch rule must be: Chrome refuses
 * the whole rule for one bad entry. Lower-case ASCII (punycode for other names), labels of 1 to 63
 * characters, no port, path, user name or wildcard, no IPv6 literal; an IPv4 address only in its
 * usual dotted form. `h` is already `plainHost`.
 */
function isPolicyHost(h: string): boolean {
  return h.split('.').every((label) => LABEL.test(label)) && isHost(h);
}

function checkKillSwitchSites(v: unknown): Checked<string[]> {
  if (!Array.isArray(v)) return fail(TEXT.sitesNotList);
  if (v.length > L.maxKillSwitchSites) return fail(TEXT.sitesTooMany);
  const out = new Set<string>();
  for (let i = 0; i < v.length; i++) {
    const e: unknown = v[i];
    if (typeof e !== 'string' || e.length === 0) return fail(TEXT.entry(i, TEXT.hostNotText));
    // Length first (one trailing dot allowed), so a huge entry is never lower-cased; ASCII before
    // lower-casing, which maps some non-ASCII letters (the Kelvin sign) to ASCII ones.
    if (e.length > L.maxHostChars + 1) return fail(TEXT.entry(i, TEXT.hostTooLong));
    if (!ASCII.test(e)) return fail(TEXT.entry(i, TEXT.hostForm));
    const h = plainHost(e);
    if (h.length > L.maxHostChars) return fail(TEXT.entry(i, TEXT.hostTooLong));
    if (!isPolicyHost(h)) return fail(TEXT.entry(i, TEXT.hostForm));
    out.add(h);
  }
  return { ok: true, value: [...out] };
}

const settingsCheck =
  <T>(field: 'preset' | 'decoys' | 'logRetentionDays') =>
  (v: unknown): Checked<T> => {
    const error = checkSettingsField(field, v);
    return error === null ? { ok: true, value: v as T } : fail(error);
  };
const booleanCheck = (v: unknown): Checked<boolean> => (typeof v === 'boolean' ? { ok: true, value: v } : fail(TEXT.trueOrFalse));

/** One check per field. The settings fields reuse the settings checks (`checkSettingsField`). */
const CHECKS: { [K in PolicyField]-?: (v: unknown) => Checked<NonNullable<ManagedPolicy[K]>> } = {
  preset: settingsCheck<PresetName>('preset'),
  rules: checkRules,
  greyCaseAction: (v) => (v === 'ask' || v === 'deny' ? { ok: true, value: v } : fail(TEXT.greyCase)),
  decoys: settingsCheck<boolean>('decoys'),
  logRetentionDays: settingsCheck<number>('logRetentionDays'),
  killSwitchSites: checkKillSwitchSites,
  disableUserOverride: booleanCheck,
};

/**
 * The managed value as a policy. A field absent from `raw` (or `undefined`) is unset; a field that
 * fails its check gives one error and is left out; keys outside `POLICY_FIELDS` are ignored. A
 * `raw` that is not a plain object gives one `{ field: 'policy' }` error and no fields. Never throws.
 */
export function parsePolicy(raw: unknown): { policy: ManagedPolicy; errors: PolicyError[] } {
  const policy: ManagedPolicy = {};
  const errors: PolicyError[] = [];
  let whole: boolean;
  try {
    whole = isObj(raw);
  } catch {
    whole = false;
  }
  if (!whole) return { policy, errors: [{ field: 'policy', error: TEXT.notObject }] };
  const obj = raw as Obj;
  for (const field of POLICY_FIELDS) {
    let checked: Checked<unknown> | null;
    try {
      const v = Object.hasOwn(obj, field) ? obj[field] : undefined;
      checked = v === undefined ? null : CHECKS[field](v);
    } catch {
      checked = fail(TEXT.unreadable);
    }
    if (checked === null) continue;
    if (checked.ok) (policy as Obj)[field] = checked.value;
    else errors.push({ field, error: cut(checked.error) });
  }
  return { policy, errors };
}

/** A copy of a policy value; null when it cannot be copied (never from `parsePolicy`'s output). */
function copyOf(v: unknown): { v: unknown } | null {
  try {
    return { v: structuredClone(v) };
  } catch {
    return null;
  }
}

/**
 * The effective policy after a parse: a broken field keeps `lastValid`'s value for it when there is
 * one (`kept: 'last-valid'`), else it is unset (`kept: 'unset'`); a `'policy'` error does that for
 * every field. A field without an error is the parsed one, and a field absent from the parse is
 * unset whatever `lastValid` had (an administrator removing a value is no error). At most
 * `maxIssues` issues, one per field, texts cut. The result shares nothing with its inputs.
 * `lastValid` is trusted as a checked policy: a caller that reads it from storage parses it first.
 */
export function withFallback(parsed: { policy: ManagedPolicy; errors: PolicyError[] }, lastValid: ManagedPolicy | null): { policy: ManagedPolicy; issues: PolicyIssue[] } {
  const fieldErrors = new Map<PolicyField, string>();
  let wholeError: string | null = null;
  for (const e of parsed.errors) {
    if (e.field === 'policy') wholeError ??= e.error;
    else if (POLICY_FIELDS.includes(e.field) && !fieldErrors.has(e.field)) fieldErrors.set(e.field, e.error);
  }
  const policy: ManagedPolicy = {};
  const issues: PolicyIssue[] = [];
  for (const field of POLICY_FIELDS) {
    const error = fieldErrors.get(field) ?? wholeError;
    if (error === null) {
      const now = Object.hasOwn(parsed.policy, field) ? parsed.policy[field] : undefined;
      const copy = now === undefined ? null : copyOf(now);
      if (copy !== null) (policy as Obj)[field] = copy.v;
      continue;
    }
    const last = lastValid !== null && Object.hasOwn(lastValid, field) ? lastValid[field] : undefined;
    const copy = last === undefined ? null : copyOf(last);
    if (copy !== null) (policy as Obj)[field] = copy.v;
    if (issues.length < L.maxIssues) issues.push({ field, error: cut(error), kept: copy !== null ? 'last-valid' : 'unset' });
  }
  return { policy, issues };
}

/**
 * The locks a policy sets: the protection level, trap tools and log retention while the policy
 * sets them; the person's own rules and site choices while `disableUserOverride` is true; the
 * policy's kill-switch hosts. `rules` and `greyCaseAction` lock no control.
 */
export function locksFrom(p: ManagedPolicy): Locks {
  const userOff = p.disableUserOverride === true;
  return Object.freeze({
    ...ALL_UNLOCKED,
    preset: p.preset !== undefined,
    decoys: p.decoys !== undefined,
    logRetentionDays: p.logRetentionDays !== undefined,
    userRules: userOff,
    siteActions: userOff,
    killSwitchHosts: Object.freeze([...(p.killSwitchSites ?? [])]),
  });
}

/** The settings the engine runs with: a copy of `s` with the policy's preset, decoys and log retention where it sets them. */
export function applyPolicy(s: Settings, p: ManagedPolicy): Settings {
  const out = structuredClone(s);
  if (p.preset !== undefined) out.preset = p.preset;
  if (p.decoys !== undefined) out.decoys = p.decoys;
  if (p.logRetentionDays !== undefined) out.logRetentionDays = p.logRetentionDays;
  return out;
}
