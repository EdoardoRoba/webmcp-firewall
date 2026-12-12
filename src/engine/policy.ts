/**
 * The business policy (spec §8): what an organization sets for the firewall through Chrome's
 * managed storage (`schemas/managed_schema.json`, named by the manifest's `storage.managed_schema`).
 * The model (`parsePolicy`, `withFallback`, `locksFrom`, `applyPolicy`) is pure. The policy source
 * (`managedPolicySource`, at the end) reads the managed area through a function it is given and
 * keeps the last valid policy in `chrome.storage.session`; it uses no other chrome.* API.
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
import { canonicalJson } from '../shared/canonical';
import { LOG_RETENTION_DAYS_DEFAULT, STORAGE_KEYS } from '../shared/constants';
import { JSON_MAX_DEPTH, scanJsonText } from '../shared/json-scan';
import { ALL_UNLOCKED, type Locks } from '../shared/locks';
import { sha256Hex, utf16Bytes } from '../shared/sha256';
import type { PresetName } from '../shared/types';
import { isHost, plainHost } from './killswitch';
import { UNMANAGED, type LastValidFrom, type PolicyState } from './policy-state';
import type { RuleSet } from './rules';
import { checkSettingsField, type LoadedSettings, type PolicySource, type Settings } from './settings';

export { UNMANAGED, type LastValidFrom, type PolicyState };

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
  hostForm: 'use a host name such as example.test, or an IPv4 address such as 192.0.2.1 (no web address, port, wildcard or IPv6)',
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
/** A plain object: its prototype is `Object.prototype` or null (no array, Date, Map or class instance). May throw on a proxy. */
function isObj(x: unknown): x is Obj {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const proto: unknown = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
}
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
  // Read once: a proxy or getter cannot answer a small length to the check and a large one to the loop.
  const n = v.length;
  if (n > L.maxKillSwitchSites) return fail(TEXT.sitesTooMany);
  const out = new Set<string>();
  for (let i = 0; i < n; i++) {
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

/**
 * The settings the engine runs with: `applyPolicy` when the stored settings loaded; stored settings
 * that failed pass through unchanged (they fail open, visibly: plan decision 14). Read on every
 * decision, so it copies nothing it does not change: the result shares `userRules` and
 * `siteActions` with `loaded` (the engine never changes settings), and is `loaded` itself when the
 * policy sets none of these fields.
 */
export function effectiveSettings(loaded: LoadedSettings, p: ManagedPolicy): LoadedSettings {
  if (!loaded.ok) return loaded;
  if (p.preset === undefined && p.decoys === undefined && p.logRetentionDays === undefined) return loaded;
  const s = loaded.settings;
  return { ok: true, settings: { ...s, preset: p.preset ?? s.preset, decoys: p.decoys ?? s.decoys, logRetentionDays: p.logRetentionDays ?? s.logRetentionDays } };
}

// ---- the policy source --------------------------------------------------------------------------

/**
 * How long a caller waits for a read of the managed area that has not answered (the first decision
 * after a worker start, or after `invalidate`) in a browser profile that has had a policy
 * (`PolicyState.everManaged`). Chrome answered its first managed read after a browser start in about
 * 2 s on the test machine. Below FAIL_OPEN_MS (3 s), and the engine sends `pending` heartbeats while
 * a call waits, so the hook keeps waiting. Also the bound of the `policyEverManaged` flag read, of a
 * session read and of a write.
 */
export const POLICY_READ_WAIT_MS = 2500;
/** The same wait in a profile that has never had a policy: a policy that is not there is not waited for. */
export const POLICY_NEVER_MANAGED_WAIT_MS = 100;

/** Texts of the states the source reports when the policy in force is not a fresh, complete read. */
export const POLICY_READ_TEXT = Object.freeze({
  readFailed: 'the policy could not be read',
  notReadYet: 'the policy has not been read yet',
  lastValidUnreadable: 'the last valid policy could not be read',
  notSaved: 'the last valid policy could not be saved for this browser session',
  /** Why session storage counts as unreadable when its read has not answered in time. */
  timedOut: 'timed out',
});

/** The policy source the worker uses; `invalidate` is called when the managed area changes. */
export interface ManagedPolicySource extends PolicySource {
  /** The next `getState` reads the managed area again. Reads already under way answer their own callers only. */
  invalidate(): void;
  /**
   * The policy Chrome hands over is the delivered one (an `onChanged` event, or a second read):
   * every state of the current generation and later is `confirmed`; a read that started before the
   * last `invalidate()` is not.
   */
  confirm(): void;
  /** `state` came from this source's current generation (no `invalidate()` since its read started). */
  isCurrent(state: PolicyState): boolean;
  /**
   * The policy is confirmed gone (policy-sync.ts, after the "no policy" row): this profile counts as
   * never managed from now on. The stored `policyEverManaged` flag is removed and the next
   * `getState` reads again (its state says `everManaged: false`). A later read that returns a field
   * sets the flag again.
   */
  forgetManaged(): void;
}

export interface PolicySourceDeps {
  /** Reads the whole managed area (`chrome.storage.managed.get(null)` in the worker). */
  read(): Promise<unknown>;
  /** `chrome.storage.session` in the worker: where the last valid policy is kept. */
  session: chrome.storage.StorageArea;
  /** `chrome.storage.local` in the worker: where `STORAGE_KEYS.policyEverManaged` is kept. */
  local: chrome.storage.StorageArea;
  now(): number;
  /** Resolves after `ms` (default: `setTimeout`); tests pass one they control. */
  wait?(ms: number): Promise<void>;
}

const describeError = (e: unknown): string => {
  try {
    return e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error';
  } catch {
    return 'unknown error';
  }
};

/** The managed policy as kept in session storage: `rules` is the checked rule set (an object), not its JSON text. */
const STORED_CHECKS: typeof CHECKS = {
  ...CHECKS,
  rules: (v) => {
    const error = checkSettingsField('userRules', v);
    return error === null ? { ok: true, value: v as RuleSet } : fail(error);
  },
};

/**
 * The last valid policy read back from session storage, checked again field by field (storage is
 * outside this worker's memory: an older version, or anything that wrote it, may have left other
 * values there). A field that fails its check is dropped (it has no last valid value); a value
 * that is not a plain object is no last valid policy (null). Bounded like `parsePolicy`: the rule
 * set goes through `validateRuleSet`'s limits, hosts through the kill-switch check. Never throws.
 */
export function parseStoredPolicy(raw: unknown): ManagedPolicy | null {
  let obj: Obj;
  try {
    if (!isObj(raw)) return null;
    obj = raw;
  } catch {
    return null;
  }
  const out: ManagedPolicy = {};
  for (const field of POLICY_FIELDS) {
    try {
      const v = Object.hasOwn(obj, field) ? obj[field] : undefined;
      if (v === undefined) continue;
      const checked = STORED_CHECKS[field](v);
      if (checked.ok) (out as Obj)[field] = structuredClone(checked.value);
    } catch {
      // dropped: this field has no last valid value
    }
  }
  return out;
}

function deepFreeze<T>(x: T): T {
  if (typeof x === 'object' && x !== null && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}

function stateOf(policy: ManagedPolicy, issues: PolicyIssue[], readAt: number | null, readError: string | null, lastValidFrom: LastValidFrom, confirmed: boolean, everManaged: boolean): PolicyState {
  const managed = POLICY_FIELDS.some((f) => Object.hasOwn(policy, f));
  return deepFreeze({ managed, policy, issues: issues.slice(0, L.maxIssues), readAt, readError: readError === null ? null : cut(readError), lastValidFrom, confirmed, everManaged });
}

const wholeError = (error: string): { policy: ManagedPolicy; errors: PolicyError[] } => ({ policy: {}, errors: [{ field: 'policy', error }] });
const ignore = (): void => undefined;

/**
 * The organization's policy, read from the managed area and kept as the effective `PolicyState`.
 *
 * `getState` answers one cached state per generation; `invalidate` starts a new generation (the
 * next call reads again). A state that is not a complete read is not kept: a failed managed read,
 * or one whose last valid policy could not be read from session storage, is read again by the next
 * call, which answers the earlier state while that read is out (at most one read in flight). A
 * caller waits for a read that has not answered at most `POLICY_READ_WAIT_MS` (once per read);
 * past it, every call until the read settles gets a state computed then: the last valid policy
 * this worker knows at that moment (none: unmanaged), one `policy` issue and
 * `readError: POLICY_READ_TEXT.notReadYet`.
 *
 * The last valid policy (spec §8: "the last valid value for this browser session") is the
 * effective policy of the latest successful read. It is kept in memory and in
 * `chrome.storage.session` (key `STORAGE_KEYS.policyLastValid`), which survives worker restarts,
 * is cleared when the browser restarts, and stays at its default access level, so content scripts
 * cannot read it (no code changes its access level).
 * - Reading it back: one `get` at a time, bounded by `POLICY_READ_WAIT_MS` (a get that has not
 *   answered by then counts as unreadable for that read; when it lands later it is used, unless
 *   this worker has set a newer value meanwhile). A managed read whose every field is present and
 *   valid applies at once and never waits for it. Nothing else waits behind a get.
 * - Writing it: writes run one at a time on their own chain and store the in-memory copy as it is
 *   when the write runs, so an older value can never land after a newer one. A write that fails,
 *   or has not finished within `POLICY_READ_WAIT_MS`, is reported (a `policy` issue,
 *   `POLICY_READ_TEXT.notSaved`) until a later write succeeds.
 * - Only a read of the current generation changes it: a slow read that started before an
 *   `invalidate` answers its own callers and changes nothing.
 *
 * Failures never loosen what the last valid policy set:
 * - the managed area cannot be read: every field keeps its last valid value (`kept: 'last-valid'`,
 *   error `the policy could not be read`), `readError` says why, `readAt` stays the previous one;
 * - a field fails its check: it keeps its last valid value, or is unset and reported;
 * - session storage cannot be read: the in-memory copy counts; with none, the last valid policy is
 *   unknown, not empty: a broken field is then unset, the failure is reported (a `policy` issue),
 *   nothing is written back, and the next call tries again.
 * A field the administrator removed is not set (never broken) and its last valid value goes.
 *
 * `lastValidFrom` and `confirmed` (see `PolicyState`) let a consumer tell a policy that is really
 * empty from one Chrome has not delivered yet; `confirm()` marks it delivered (policy-sync.ts:
 * from `chrome.storage.onChanged`, or a later second read). Never rejects, never throws.
 */
export function managedPolicySource(deps: PolicySourceDeps): ManagedPolicySource {
  const wait = (ms: number): Promise<void> => {
    try {
      return deps.wait !== undefined ? deps.wait(ms) : new Promise<void>((resolve) => setTimeout(resolve, ms));
    } catch {
      return Promise.resolve();
    }
  };
  const KEY = STORAGE_KEYS.policyLastValid;
  const EVER_KEY = STORAGE_KEYS.policyEverManaged;
  let generation = 0;
  /** The last valid policy; `known` false until session storage answered or a read of this worker set it. */
  let last: { known: false } | { known: true; policy: ManagedPolicy | null; from: LastValidFrom } = { known: false };
  let lastReadAt: number | null = null;
  /**
   * The first generation whose states count as confirmed (Infinity: none yet). `confirm()` and a
   * read that confirms set it; a state of an OLDER generation (a read still in flight when the
   * policy changed) is never stamped confirmed, so it cannot pass for a delivered policy.
   */
  let confirmedFrom = Infinity;
  /** The generation each state this source produced belongs to (`isCurrent`). */
  const genOf = new WeakMap<PolicyState, number>();
  /** The latest write of the last valid policy failed or has not finished in time. */
  let notSaved = false;

  // ---- session storage: reads (bounded, one at a time) and writes (one chain) ----

  type LastValid = { known: true; policy: ManagedPolicy | null; from: LastValidFrom } | { known: false; error: string };
  let pendingGet: Promise<void> | null = null;
  let getError = '';
  const sessionGet = (): Promise<void> => {
    if (pendingGet !== null) return pendingGet;
    const run = (async () => {
      try {
        const got = (await deps.session.get(KEY)) as Record<string, unknown> | undefined;
        const present = typeof got === 'object' && got !== null && Object.hasOwn(got, KEY);
        const stored = present ? parseStoredPolicy(got[KEY]) : null;
        // A read of this worker that set the last valid policy meanwhile is newer than the stored copy.
        if (!last.known) last = { known: true, policy: stored, from: stored !== null ? 'session' : 'none' };
      } catch (e) {
        getError = describeError(e);
      }
    })();
    const p = run.finally(() => {
      pendingGet = null;
    });
    pendingGet = p;
    return p;
  };
  const lastValid = async (): Promise<LastValid> => {
    if (!last.known) {
      getError = POLICY_READ_TEXT.timedOut;
      await Promise.race([sessionGet(), wait(POLICY_READ_WAIT_MS)]);
    }
    return last.known ? { known: true, policy: last.policy, from: last.from } : { known: false, error: getError };
  };

  let writes: Promise<unknown> = Promise.resolve();
  const persist = (): void => {
    writes = writes.then(async () => {
      let done = false;
      void wait(POLICY_READ_WAIT_MS).then(() => {
        if (!done) notSaved = true;
      });
      try {
        await deps.session.set({ [KEY]: last.known ? (last.policy ?? {}) : {} });
        notSaved = false;
      } catch {
        notSaved = true;
      } finally {
        done = true;
      }
    }).catch(ignore);
  };

  const readManaged = async (): Promise<{ ok: true; raw: unknown } | { ok: false; error: string }> => {
    try {
      return { ok: true, raw: await deps.read() };
    } catch (e) {
      return { ok: false, error: describeError(e) };
    }
  };

  const fromNow = (): LastValidFrom => (last.known ? last.from : 'none');
  const priorNow = (): ManagedPolicy | null => (last.known ? last.policy : null);
  /**
   * `confirmed`: the read returned a field, or a NON-EMPTY last valid policy existed before it (an
   * empty one may itself be a read Chrome answered before it handed the policy over). Once a state
   * of generation g is confirmed, every state of g and later is (a later empty read is a removal);
   * states of earlier generations are not.
   */
  const make = (gen: number, policy: ManagedPolicy, issues: PolicyIssue[], readAt: number | null, readError: string | null, from: LastValidFrom, delivered: boolean, prior: ManagedPolicy | null): PolicyState => {
    const own = delivered || (from !== 'none' && prior !== null && Object.keys(prior).length > 0);
    if (own) confirmedFrom = Math.min(confirmedFrom, gen);
    // A non-empty last valid policy of this browser session: a policy was in force, whatever the
    // flag answered (a write that failed); the flag is stored again.
    if (prior !== null && Object.keys(prior).length > 0 && ever !== true) markEver();
    const state = stateOf(policy, issues, readAt, readError, from, own || gen >= confirmedFrom, everNow());
    genOf.set(state, gen);
    return state;
  };

  // ---- ever managed (chrome.storage.local), read once per worker ----

  /** Known: the flag's value, or what this worker learnt since (a read that returned a field). */
  let ever: boolean | null = null;
  /** The session copy's answer when the flag could not be read (a later flag answer wins). */
  let assumedEver: boolean | null = null;
  let everRead: Promise<boolean> | null = null;
  /** Whether the flag is known to be stored: a failed write is tried again by the next read that returns a field. */
  let everSaved: 'no' | 'saving' | 'yes' = 'no';
  const nonEmptyCopy = (): boolean => last.known && last.policy !== null && Object.keys(last.policy).length > 0;
  /** What a state says: the flag (or what this worker learnt), or a non-empty last valid policy of this browser session (a policy is in force). */
  const everNow = (): boolean => (ever ?? assumedEver) === true || nonEmptyCopy();
  /** Writes of the flag run one at a time and store the value in memory when they run, so a set and a removal cannot land out of order. */
  let flagWrites: Promise<unknown> = Promise.resolve();
  const markEver = (): void => {
    ever = true;
    if (everSaved !== 'no') return;
    everSaved = 'saving';
    flagWrites = flagWrites
      .then(async () => {
        if (ever !== true) return;
        try {
          await deps.local.set({ [EVER_KEY]: true });
          if (ever === true) everSaved = 'yes';
        } catch {
          everSaved = 'no'; // known in memory for this worker; tried again by the next read that returns a field
        }
      })
      .catch(ignore);
  };
  const forgetEver = (): void => {
    ever = false;
    assumedEver = false;
    everSaved = 'no';
    flagWrites = flagWrites
      .then(async () => {
        // A read that returned a field meanwhile set it again: nothing to remove.
        if (ever !== false) return;
        await deps.local.remove(EVER_KEY);
      })
      .catch(ignore); // the flag stays: the next browser session greys once more and confirms again
  };
  /**
   * Whether this profile has had a policy, read once per worker. The flag read is waited for up to
   * POLICY_READ_WAIT_MS. It runs beside the decision's own read of the stored settings on the same
   * chrome.storage.local, so it usually answers when that read does (the call waits for that read
   * anyway); in a never-managed profile the caller then waits at most POLICY_NEVER_MANAGED_WAIT_MS
   * more for the managed read (see `start`). A non-empty last
   * valid policy of this browser session answers at once (a policy is in force). When the flag read
   * fails, or has not answered within the bound, the session copy decides: with none, the profile
   * counts as never managed (the case of nearly every browser: no long wait, no false grey). A
   * flag that answers true later counts from then on.
   */
  const everManaged = (): Promise<boolean> => {
    if (ever !== null) return Promise.resolve(ever);
    if (everRead !== null && assumedEver !== null) return Promise.resolve(assumedEver);
    everRead ??= (async () => {
      const asked = (async () => {
        try {
          const got = (await deps.local.get(EVER_KEY)) as Record<string, unknown> | undefined;
          if (typeof got === 'object' && got !== null && got[EVER_KEY] === true) {
            ever = true;
            everSaved = 'yes';
          } else ever ??= false;
        } catch {
          // the session copy decides
        }
      })();
      const copy = sessionGet().then(() => (nonEmptyCopy() ? undefined : new Promise<void>(ignore)), () => new Promise<void>(ignore));
      await Promise.race([asked, copy, wait(POLICY_READ_WAIT_MS)]);
      if (ever !== null) return ever;
      if (!last.known) await Promise.race([sessionGet(), wait(POLICY_NEVER_MANAGED_WAIT_MS)]);
      if (ever !== null) return ever;
      // Not stored in `ever`: a flag that answers later decides for the next reads.
      assumedEver = nonEmptyCopy();
      return assumedEver;
    })();
    return everRead;
  };

  /** The state while the managed area has not answered: the last valid policy known now, one issue. */
  const notReadYet = (gen: number): PolicyState => {
    const policy = last.known && last.policy !== null ? structuredClone(last.policy) : {};
    const kept = Object.keys(policy).length > 0 ? 'last-valid' : 'unset';
    return make(gen, policy, [{ field: 'policy', error: POLICY_READ_TEXT.notReadYet, kept }], lastReadAt, POLICY_READ_TEXT.notReadYet, fromNow(), false, priorNow());
  };

  /** `complete` false: a state the next call reads again (the managed read failed, or the last valid policy was needed and unreadable). */
  async function load(gen: number): Promise<{ state: PolicyState; complete: boolean }> {
    const reading = readManaged();
    // Started together: the session read is not waited for when the managed value needs no fallback.
    const lvAsked = last.known ? null : lastValid();
    const read = await reading;
    const parsed = read.ok ? parsePolicy(read.raw) : null;
    const delivered = parsed !== null && (Object.keys(parsed.policy).length > 0 || parsed.errors.some((e) => e.field !== 'policy'));
    if (delivered) markEver();
    const needsLastValid = parsed === null || parsed.errors.length > 0 || !delivered;
    let lv: LastValid;
    if (needsLastValid && lvAsked !== null) lv = await lvAsked;
    else if (last.known) lv = { known: true, policy: last.policy, from: last.from };
    // Every field present and valid: the fallback is not needed, so the session read is not waited for.
    else lv = { known: false, error: POLICY_READ_TEXT.timedOut };
    const from: LastValidFrom = lv.known ? lv.from : 'none';
    const fb = withFallback(parsed ?? wholeError(POLICY_READ_TEXT.readFailed), lv.known ? lv.policy : null);
    const issues = fb.issues;
    // Without a known last valid policy a broken field may have lost a value: say so, and keep what is stored.
    const lostBecause = !lv.known && issues.length > 0 ? lv.error : null;
    const lastValidLost = lostBecause !== null;
    if (lastValidLost) issues.push({ field: 'policy', error: cut(`${POLICY_READ_TEXT.lastValidUnreadable}: ${lostBecause}`), kept: 'unset' });
    let readAt = lastReadAt;
    if (read.ok) {
      readAt = deps.now();
      if (gen === generation) {
        lastReadAt = readAt;
        if (!lastValidLost) {
          last = { known: true, policy: structuredClone(fb.policy), from: 'this-worker' };
          persist();
        }
      }
    }
    const state = make(gen, fb.policy, issues, readAt, read.ok ? null : `${POLICY_READ_TEXT.readFailed}: ${read.error}`, from, delivered, lv.known ? lv.policy : null);
    return { state, complete: read.ok && !lastValidLost };
  }

  interface Entry {
    gen: number;
    settled: { state: PolicyState; complete: boolean } | null;
    /** The wait for this read has passed: callers get `notReadYet()` computed per call. */
    late: boolean;
    answer: Promise<PolicyState>;
  }
  let current: Entry | null = null;

  /** A read for `gen`. Its callers wait for it at most POLICY_READ_WAIT_MS, or not at all when `meanwhile` (the incomplete state being read again) is given. */
  const start = (gen: number, meanwhile: PolicyState | null): Entry => {
    const entry: Entry = { gen, settled: null, late: false, answer: Promise.resolve(UNMANAGED) };
    const loading = load(gen).then(
      (r) => r,
      (e: unknown) => ({ state: make(gen, notReadYet(gen).policy, [], lastReadAt, `${POLICY_READ_TEXT.readFailed}: ${describeError(e)}`, fromNow(), false, priorNow()), complete: false }),
    );
    void loading.then((r) => {
      entry.settled = r;
    });
    if (meanwhile !== null) entry.answer = Promise.resolve(meanwhile);
    else {
      // `everManaged` is decided when the state is produced: a flag that turns true while this
      // call waits extends its wait to the long bound, counted from the start.
      const long = wait(POLICY_READ_WAIT_MS);
      const timer = (async () => {
        const was = await Promise.race([everManaged(), long.then(() => null)]);
        if (was === false) {
          await Promise.race([wait(POLICY_NEVER_MANAGED_WAIT_MS), long]);
          if ((ever ?? assumedEver) === true) await long;
        } else if (was === true) await long;
        entry.late = true;
        return notReadYet(gen);
      })().catch(() => notReadYet(gen));
      entry.answer = Promise.race([loading.then((r) => r.state), timer]);
    }
    return entry;
  };

  /** What a state says now: `confirm()` and a failed save of the last valid policy apply to the cached state too. */
  let shown: { base: PolicyState; notSaved: boolean; confirmed: boolean; state: PolicyState } | null = null;
  const now = (base: PolicyState): PolicyState => {
    const gen = genOf.get(base) ?? -1;
    const addConfirmed = !base.confirmed && gen >= confirmedFrom;
    if (!notSaved && !addConfirmed) return base;
    if (shown !== null && shown.base === base && shown.notSaved === notSaved && shown.confirmed === addConfirmed) return shown.state;
    const issues = notSaved ? [...base.issues, { field: 'policy' as const, error: POLICY_READ_TEXT.notSaved, kept: 'unset' as const }] : [...base.issues];
    const state = stateOf(structuredClone(base.policy), issues, base.readAt, base.readError, base.lastValidFrom, base.confirmed || addConfirmed, base.everManaged);
    genOf.set(state, gen);
    shown = { base, notSaved, confirmed: addConfirmed, state };
    return state;
  };

  const getState = async (): Promise<PolicyState> => {
    try {
      if (current === null || current.gen !== generation) current = start(generation, null);
      else if (current.settled !== null && !current.settled.complete) current = start(generation, current.settled.state);
      const entry = current;
      if (entry.settled !== null) return now(entry.settled.state);
      if (entry.late) return now(notReadYet(entry.gen));
      return now(await entry.answer);
    } catch {
      return UNMANAGED;
    }
  };

  return {
    getState,
    getLocks: async () => locksFrom((await getState()).policy),
    getManaged: async () => {
      const rules = (await getState()).policy.rules;
      return rules === undefined ? null : { rules: rules.rules };
    },
    invalidate() {
      generation++;
    },
    confirm() {
      confirmedFrom = Math.min(confirmedFrom, generation);
    },
    isCurrent: (state) => genOf.get(state) === generation,
    forgetManaged() {
      try {
        forgetEver();
      } catch {
        // the flag stays: the next browser session greys once more and confirms again
      }
      generation++;
    },
  };
}

/**
 * Whether a consumer may undo an earlier effect of the policy because `state` no longer sets it
 * (policy-sync.ts: remove the policy's kill-switch rule; the log prune of an absent retention): the state is
 * of the source's current generation (not a read that started before the policy changed), it is
 * confirmed (Chrome has handed the policy over), and the managed area was read (`readError` null).
 * Call it immediately before the call that undoes the effect, with no await between the check and
 * that call; if the code awaits anything after the check, check again.
 * Never throws.
 */
export function mayUndoPolicyEffects(source: Pick<ManagedPolicySource, 'isCurrent'>, state: PolicyState): boolean {
  try {
    return source.isCurrent(state) && state.confirmed && state.readError === null;
  } catch {
    return false;
  }
}

// ---- the kill-switch sites as installed ---------------------------------------------------------

/**
 * Whether the organization's switched-off sites stay installed although `state` does not set
 * `killSwitchSites`: the policy still sets (or names, broken) another key. Chrome drops a value of
 * the wrong JSON type before the extension sees it, so a missing list beside other keys may be a
 * typo, and a broken policy never loosens silently. Clearing is explicit (`"killSwitchSites": []`)
 * or by removing the whole policy. Pure.
 */
export function killSwitchKeptWhileAbsent(state: PolicyState): boolean {
  if (state.policy.killSwitchSites !== undefined) return false;
  return Object.keys(state.policy).length > 0 || state.issues.some((i) => i.field !== 'policy' && i.field !== 'killSwitchSites');
}

/** The `killSwitchSites` issue when the organization's kill-switch rule could not be installed as the policy sets it. */
export const KILL_SWITCH_NOT_APPLIED = 'could not be applied';

/**
 * The policy state as the person is shown it, with the kill-switch rule as Chrome holds it.
 * `installed`: the organization's hosts read back from the installed rule, or
 * null when they could not be read (then nothing is added). The rule persists across browser
 * restarts and is only shrunk after a confirmed read, so a host it holds that the state does not
 * name (a late, failed or broken read) is still set by the organization: it is added to
 * `killSwitchSites`. `failed`: the last apply did not install what the policy sets, so the state
 * gains the issue `killSwitchSites: could not be applied` (`kept: 'last-valid'` when an earlier
 * rule stays installed, else `unset`), which the popup and dashboard notice show. Pure; the result
 * shares nothing with `state`.
 */
export function withKillSwitchInstalled(state: PolicyState, installed: readonly string[] | null, failed: boolean): PolicyState {
  const wanted = state.policy.killSwitchSites ?? [];
  const extra = installed === null ? [] : installed.filter((h) => !wanted.includes(h));
  if (extra.length === 0 && !failed) return state;
  // Read and set by the policy's other keys: the sync keeps these hosts until the list is set again.
  const fromEarlier = extra.length > 0 && state.readError === null && killSwitchKeptWhileAbsent(state);
  const policy = structuredClone(state.policy);
  if (extra.length > 0) policy.killSwitchSites = [...wanted, ...extra].slice(0, L.maxKillSwitchSites);
  const issues = state.issues.map((i) => ({ ...i }));
  if (failed && issues.length < L.maxIssues && !issues.some((i) => i.field === 'killSwitchSites' && i.error === KILL_SWITCH_NOT_APPLIED)) {
    issues.push({ field: 'killSwitchSites', error: KILL_SWITCH_NOT_APPLIED, kept: installed !== null && installed.length > 0 ? 'last-valid' : 'unset' });
  }
  return { ...state, managed: state.managed || Object.keys(policy).length > 0, policy, issues, ...(fromEarlier ? { killSwitchFromEarlier: true as const } : {}) };
}

/** The `policy` row's issue text for a kill-switch rule that could not be installed (`policySummary` form). */
export const KILL_SWITCH_NOT_APPLIED_ISSUE = `killSwitchSites: ${KILL_SWITCH_NOT_APPLIED}`;

// ---- what a `policy` log row records -----------------------------------------------------------

/** Issues about this browser's own storage or a read still under way, not about the organization's policy. */
const NOT_POLICY_ISSUES: ReadonlySet<string> = new Set([POLICY_READ_TEXT.notSaved, POLICY_READ_TEXT.notReadYet]);

/** What a `policy` log row says: whether a policy is in force, the fields it sets, and its issues (never values). */
export interface PolicySummary {
  managed: boolean;
  /** The fields the effective policy sets, in `POLICY_FIELDS` order. */
  fields: PolicyField[];
  /** `${field}: ${error}`, at most `POLICY_LIMITS.maxIssues`, each at most `maxIssueChars`; storage and not-read-yet issues left out. */
  issues: string[];
}

export function policySummary(s: PolicyState): PolicySummary {
  return {
    managed: s.managed,
    fields: POLICY_FIELDS.filter((f) => Object.hasOwn(s.policy, f)),
    issues: s.issues
      .filter((i) => !NOT_POLICY_ISSUES.has(i.error))
      .slice(0, L.maxIssues)
      .map((i) => cut(`${i.field}: ${i.error}`)),
  };
}

/**
 * What decides whether the effective policy changed (a new `policy` log row and a `policy-changed`
 * broadcast): the summary plus a SHA-256 of the effective VALUES (canonical JSON), so a change of
 * value (strict to relaxed, one more rule) counts, while the row itself still names fields only.
 * `readAt`, `confirmed`, `lastValidFrom` and `everManaged` are left out: a re-read of the same
 * policy is no change. `extra`: other effects that belong to the policy's outcome (policy-sync.ts:
 * whether the kill-switch rule could be applied), so their failure is logged once per change, not per wake.
 */
export function policyFingerprint(s: PolicyState, extra: Readonly<Record<string, string | number | boolean | null>> = {}): string {
  const values = sha256Hex(utf16Bytes(canonicalJson(s.policy)));
  const summary = policySummary(s);
  // An issue whose text carries a varying cause (why session storage could not be read) counts by
  // its kind, so a flaky read does not look like a change of policy.
  const issues = summary.issues.map((i) => {
    const at = i.indexOf(POLICY_READ_TEXT.lastValidUnreadable);
    return at < 0 ? i : i.slice(0, at + POLICY_READ_TEXT.lastValidUnreadable.length);
  });
  return JSON.stringify({ ...summary, issues, values, extra: canonicalJson(extra) });
}

// ---- log retention ------------------------------------------------------------------------------

/**
 * The log retention in force: the policy's when it sets one (its last valid value included), else
 * the person's (the default when the settings cannot be read). Null when it cannot be known: the
 * policy has not been read or could not be, or its retention is broken with no last valid value;
 * the organization may require a longer one, so nothing is pruned then.
 */
export function effectiveRetention(stored: LoadedSettings, state: PolicyState): number | null {
  if (state.policy.logRetentionDays !== undefined) return state.policy.logRetentionDays;
  if (state.readError !== null) return null;
  if (state.issues.some((i) => i.field === 'logRetentionDays')) return null;
  return stored.ok ? stored.settings.logRetentionDays : LOG_RETENTION_DAYS_DEFAULT;
}

/**
 * Prunes the log when the effective retention differs from the one it last pruned with (the first
 * known one always prunes). `apply` answers whether the retention was known (the log is now pruned
 * with it), false when nothing could be pruned. Never throws.
 */
export function retentionPruner(prune: (now: number, days: number) => Promise<unknown>, now: () => number): { apply(stored: LoadedSettings, state: PolicyState): boolean } {
  let pruned: number | null = null;
  return {
    apply(stored, state) {
      try {
        const days = effectiveRetention(stored, state);
        if (days === null) return false;
        if (days === pruned) return true;
        pruned = days;
        prune(now(), days).catch(ignore);
        return true;
      } catch {
        // the log is pruned at the next change
        return false;
      }
    },
  };
}
