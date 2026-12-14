/**
 * Stored settings (`chrome.storage.local`) and their writer, the managed-policy source, and the
 * small key sets the engine keeps in `chrome.storage.session` (proven liars, session grants).
 *
 * Nothing here throws synchronously. `loadSettings` never rejects: unreadable or malformed settings
 * come back as `ok: false`, which the engine turns into a visible fail-open (`firewall_inactive: rules`)
 * and which a page shows as "settings could not be read" (the writer's `reset` repairs them).
 */
import { LOG_RETENTION_DAYS_DEFAULT, STORAGE_KEYS } from '../shared/constants';
import { ALL_UNLOCKED, lockedFields, lockedPatchFields, type Locks } from '../shared/locks';
import type { PresetName } from '../shared/types';
import { UNMANAGED, type PolicyState } from './policy-state';
import { PRESETS } from './presets';
import { isSiteKey, legacySiteKey, plainSiteKey, validateRuleSet, type Rule, type RuleSet } from './rules';

export type SiteAction = 'allow' | 'ask' | 'block';
export interface SiteSetting {
  /** A site key (`siteKey`), matched exactly. */
  site: string;
  action: SiteAction;
}

export interface Settings {
  preset: PresetName;
  userRules: RuleSet;
  /** At most one entry per site. */
  siteActions: SiteSetting[];
  decoys: boolean;
  logRetentionDays: number;
  advanced: boolean;
  /** Bumped by every write; a write names the revision it was based on. */
  rev: number;
}

export const MAX_SITE_ACTIONS = 500;
export const LOG_RETENTION_MIN_DAYS = 1;
export const LOG_RETENTION_MAX_DAYS = 365;
/** Longest site key a site action holds (the rules' string limit). */
const MAX_SITE_CHARS = 1000;

/** Balanced, no user rules, no site actions, decoys off: what a fresh install runs with. */
export const DEFAULT_SETTINGS: Settings = Object.freeze({
  preset: 'balanced',
  userRules: Object.freeze({ format: 'webmcp-firewall.rules', version: 1, rules: Object.freeze([]) as unknown as Rule[] }),
  siteActions: Object.freeze([]) as unknown as SiteSetting[],
  decoys: false,
  logRetentionDays: LOG_RETENTION_DAYS_DEFAULT,
  advanced: false,
  rev: 0,
}) as Settings;

/** `transient`: the storage read failed (worth retrying); otherwise the stored settings are invalid. */
export type LoadedSettings = { ok: true; settings: Settings } | { ok: false; error: string; transient?: true };

const describe = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error');

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const SITE_ACTIONS: readonly unknown[] = ['allow', 'ask', 'block'] satisfies SiteAction[];
const SITE_SETTING_KEYS = ['site', 'action'];

type FieldCheck = (v: unknown) => string | null;

function checkSiteActions(v: unknown): string | null {
  if (!Array.isArray(v)) return 'siteActions: must be an array';
  if (v.length > MAX_SITE_ACTIONS) return `siteActions: at most ${MAX_SITE_ACTIONS} sites`;
  const seen = new Set<string>();
  for (let i = 0; i < v.length; i++) {
    const e: unknown = v[i];
    const at = `siteActions[${i}]`;
    if (!isObj(e)) return `${at}: must be an object`;
    const extra = Object.keys(e).find((k) => !SITE_SETTING_KEYS.includes(k));
    if (extra !== undefined) return `${at}: unknown key "${extra.slice(0, 64)}"`;
    if (typeof e.site !== 'string' || e.site.length === 0 || e.site.length > MAX_SITE_CHARS) return `${at}.site: must be a site of 1 to ${MAX_SITE_CHARS} characters`;
    // Only the form the engine looks up (`siteKey`): any other spelling would be stored and never match.
    if (!isSiteKey(e.site)) return `${at}.site: must be a site key such as example.test or localhost:5180`;
    if (!SITE_ACTIONS.includes(e.action)) return `${at}.action: must be one of allow, ask, block`;
    if (seen.has(e.site)) return `${at}.site: listed twice`;
    seen.add(e.site);
  }
  return null;
}

/** The settings fields `checkSettingsField` checks; `siteActions` errors name their entry, so they keep their own prefix. */
export type CheckedSettingsField = 'preset' | 'userRules' | 'decoys' | 'logRetentionDays' | 'advanced';

/** Each check's error without the field name: the managed policy (policy.ts) reports its field separately. */
const PLAIN_CHECKS: Record<CheckedSettingsField, FieldCheck> = {
  preset: (v) => (typeof v === 'string' && Object.hasOwn(PRESETS, v) ? null : 'must be relaxed, balanced or strict'),
  userRules: (v) => {
    const r = validateRuleSet(v);
    return r.ok ? null : r.errors.slice(0, 5).join('; ');
  },
  decoys: (v) => (typeof v === 'boolean' ? null : 'must be true or false'),
  logRetentionDays: (v) =>
    Number.isInteger(v) && (v as number) >= LOG_RETENTION_MIN_DAYS && (v as number) <= LOG_RETENTION_MAX_DAYS
      ? null
      : `must be a whole number from ${LOG_RETENTION_MIN_DAYS} to ${LOG_RETENTION_MAX_DAYS}`,
  advanced: (v) => (typeof v === 'boolean' ? null : 'must be true or false'),
};
const FIELD_PREFIX: Record<CheckedSettingsField, string> = {
  preset: 'preset',
  userRules: 'user rules',
  decoys: 'decoys',
  logRetentionDays: 'logRetentionDays',
  advanced: 'advanced',
};

/**
 * The settings check for one field: null when `value` passes, else the error without the field's
 * name (`must be true or false`). The one copy of these checks: stored settings, patches and the
 * managed policy all use it.
 */
export function checkSettingsField(field: CheckedSettingsField, value: unknown): string | null {
  return PLAIN_CHECKS[field](value);
}

const prefixed =
  (k: CheckedSettingsField): FieldCheck =>
  (v) => {
    const e = PLAIN_CHECKS[k](v);
    return e === null ? null : `${FIELD_PREFIX[k]}: ${e}`;
  };

/** One check per settings field (`rev` excepted): the loader, the patch validator and the writer share them. */
const FIELD_CHECKS: Record<keyof SettingsPatch, FieldCheck> = {
  preset: prefixed('preset'),
  userRules: prefixed('userRules'),
  siteActions: checkSiteActions,
  decoys: prefixed('decoys'),
  logRetentionDays: prefixed('logRetentionDays'),
  advanced: prefixed('advanced'),
};
const PATCH_KEYS = Object.keys(FIELD_CHECKS) as (keyof SettingsPatch)[];
const isRev = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

/**
 * The stored value as settings: a missing field takes its default, any field that fails its check
 * gives an error. Keys it does not know are ignored (and dropped by the next write). The result is a copy.
 */
function parseSettings(raw: unknown): { ok: true; settings: Settings } | { ok: false; error: string } {
  if (raw === undefined) return { ok: true, settings: structuredClone(DEFAULT_SETTINGS) };
  if (!isObj(raw)) return { ok: false, error: 'settings: must be an object' };
  const out: Obj = {};
  for (const k of PATCH_KEYS) {
    const v = raw[k] === undefined ? DEFAULT_SETTINGS[k] : raw[k];
    const error = FIELD_CHECKS[k](v);
    if (error !== null) return { ok: false, error };
    out[k] = v;
  }
  const rev = raw.rev === undefined ? 0 : raw.rev;
  if (!isRev(rev)) return { ok: false, error: 'rev: must be a whole number of 0 or more' };
  out.rev = rev;
  return { ok: true, settings: structuredClone(out as unknown as Settings) };
}

/**
 * Missing settings, or a missing field, give the defaults. A preset that is not one of the three,
 * a rule set that fails rules v1 validation (limits included), any other field that fails its check,
 * or a storage failure give `ok: false`. The result is an engine-owned copy.
 */
export async function loadSettings(area: chrome.storage.StorageArea): Promise<LoadedSettings> {
  let raw: unknown;
  try {
    const got = (await area.get(STORAGE_KEYS.settings)) as Record<string, unknown>;
    raw = got[STORAGE_KEYS.settings];
  } catch (e) {
    return { ok: false, error: `settings could not be read: ${describe(e)}`, transient: true };
  }
  return parseSettings(raw);
}

export type SettingsPatch = Partial<Pick<Settings, 'preset' | 'userRules' | 'siteActions' | 'decoys' | 'logRetentionDays' | 'advanced'>>;

/** A patch is an object of known settings fields (never `rev`), each passing the loader's check for it. */
export function validateSettingsPatch(x: unknown): { ok: true; value: SettingsPatch } | { ok: false; errors: string[] } {
  if (!isObj(x)) return { ok: false, errors: ['patch: must be an object'] };
  const errors: string[] = [];
  for (const k of Object.keys(x)) {
    if (!(PATCH_KEYS as string[]).includes(k)) {
      errors.push(`patch: unknown key "${k.slice(0, 64)}"`);
      continue;
    }
    const error = FIELD_CHECKS[k as keyof SettingsPatch](x[k]);
    if (error !== null) errors.push(error);
  }
  return errors.length === 0 ? { ok: true, value: x as SettingsPatch } : { ok: false, errors };
}

/**
 * `policy`: the locks could not be read (`getLocks` failed), so nothing lockable is written.
 * `storage`: a storage read or write failed.
 */
export type WriteResult =
  | { ok: true; settings: Settings }
  | { ok: false; error: 'conflict' | 'locked' | 'invalid' | 'storage' | 'policy'; errors?: string[]; current?: Settings };

/**
 * The stored settings as a page sees them. `invalid`: the stored value fails validation (the engine
 * fails open on it); `raw` is the stored value itself, for a person to save before a reset (data
 * only: never interpreted), and `rev` its revision when that is readable (a write must name it).
 */
export type SettingsRead =
  | { ok: true; settings: Settings }
  | { ok: false; error: 'invalid'; errors: string[]; raw: unknown; rev: number | null }
  | { ok: false; error: 'storage'; errors: string[] };

export interface SettingsWriter {
  /**
   * Applies `patch` on top of the stored value if it is still at `baseRev`; the stored `rev` goes up
   * by one. The patch is merged onto the stored object as it is and the merged whole is validated,
   * so a patch that replaces an invalid field repairs the settings. Refused: `locked` (errors: the
   * locked fields), `policy` (the locks could not be read), `invalid` (the patch, or the merged
   * whole, fails validation; also a stored value that is not an object or has no readable rev:
   * only `reset` repairs those), `conflict` (`current`: the stored settings, when valid),
   * `storage` (a read or the write failed). Never rejects.
   */
  write(baseRev: number, patch: SettingsPatch): Promise<WriteResult>;
  /**
   * Writes `DEFAULT_SETTINGS` with `rev` one past the stored one (1 when the stored value has no
   * readable rev, or its rev is the largest safe integer), also over a stored value that fails
   * validation. Under policy locks it resets only what the person owns: each locked field keeps its
   * stored value when that passes its check, else it gets its default (a broken locked field is
   * repaired, never loosened: the policy's value is what applies while the lock is on, and the
   * person's own value returns when the policy stops setting the field). Refused with `policy` when
   * the locks cannot be read, `storage` when the stored value cannot be read or written. Never rejects.
   */
  reset(): Promise<WriteResult>;
  /** The stored settings, in order with writes and resets. Never rejects. */
  read(): Promise<SettingsRead>;
}

/** Reads the raw stored settings value; rejects on a storage failure. */
async function readRaw(area: chrome.storage.StorageArea): Promise<unknown> {
  const got = (await area.get(STORAGE_KEYS.settings)) as Record<string, unknown>;
  return got[STORAGE_KEYS.settings];
}

/** The stored value's revision: 0 when nothing is stored or it names none, null when it is unreadable. */
function revOf(raw: unknown): number | null {
  if (raw === undefined) return 0;
  if (!isObj(raw)) return null;
  if (raw.rev === undefined) return 0;
  return isRev(raw.rev) ? raw.rev : null;
}

/**
 * The only writer of stored settings. Writes, resets and reads run one at a time on one promise
 * chain, so the revision check and the write cannot interleave with another write from this worker.
 */
export function settingsWriter(area: chrome.storage.StorageArea, policy: PolicySource): SettingsWriter {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(op: () => Promise<T>, failed: (e: unknown) => T): Promise<T> => {
    const next = queue.then(op).catch(failed);
    queue = next;
    return next;
  };
  const storageFailure = (e: unknown): WriteResult => ({ ok: false, error: 'storage', errors: [describe(e)] });
  const locksOf = async (): Promise<Locks | WriteResult> => {
    try {
      return await policy.getLocks();
    } catch (e) {
      return { ok: false, error: 'policy', errors: [`policy could not be read: ${describe(e)}`] };
    }
  };
  const isResult = (x: Locks | WriteResult): x is WriteResult => 'ok' in x;
  /** Stores `value` only if the loader's own parser accepts it: never store what the loader rejects. */
  const store = async (value: Obj): Promise<WriteResult> => {
    const parsed = parseSettings(value);
    if (!parsed.ok) return { ok: false, error: 'invalid', errors: [parsed.error] };
    try {
      await area.set({ [STORAGE_KEYS.settings]: parsed.settings });
    } catch (e) {
      return storageFailure(e);
    }
    return { ok: true, settings: structuredClone(parsed.settings) };
  };

  return {
    write: (baseRev, patch) =>
      serial(async (): Promise<WriteResult> => {
        let raw: unknown;
        try {
          raw = await readRaw(area);
        } catch (e) {
          return storageFailure(e);
        }
        const locks = await locksOf();
        if (isResult(locks)) return locks;
        const locked = isObj(patch) ? lockedPatchFields(patch, locks) : [];
        if (locked.length > 0) return { ok: false, error: 'locked', errors: locked };
        const valid = validateSettingsPatch(patch);
        if (!valid.ok) return { ok: false, error: 'invalid', errors: valid.errors };
        const rev = revOf(raw);
        if (rev === null) return { ok: false, error: 'invalid', errors: [isObj(raw) ? 'rev: must be a whole number of 0 or more' : 'settings: must be an object'] };
        if (baseRev !== rev) {
          const current = parseSettings(raw);
          return current.ok ? { ok: false, error: 'conflict', current: current.settings } : { ok: false, error: 'conflict' };
        }
        // The patch on top of the stored object as it is (not on top of the defaults): a field the
        // patch replaces no longer has to be valid, every other one does.
        const base: Obj = raw === undefined ? {} : (raw as Obj);
        return store({ ...base, ...structuredClone(valid.value), rev: rev + 1 });
      }, storageFailure),
    reset: () =>
      serial(async (): Promise<WriteResult> => {
        const locks = await locksOf();
        if (isResult(locks)) return locks;
        let raw: unknown;
        try {
          raw = await readRaw(area);
        } catch (e) {
          // Not known what is stored: writing over it could reuse a revision a page still holds.
          return storageFailure(e);
        }
        const rev = revOf(raw) ?? 0;
        // Under locks: what the person owns goes back to the defaults; a locked field keeps its stored
        // value when that passes its check (else its default), so a reset writes no locked field.
        const kept: Obj = {};
        for (const k of lockedFields(locks)) {
          const v = isObj(raw) ? raw[k] : undefined;
          if (v !== undefined && FIELD_CHECKS[k](v) === null) kept[k] = structuredClone(v);
        }
        return store({ ...structuredClone(DEFAULT_SETTINGS), ...kept, rev: rev < Number.MAX_SAFE_INTEGER ? rev + 1 : 1 });
      }, storageFailure),
    read: () =>
      serial(
        async (): Promise<SettingsRead> => {
          let raw: unknown;
          try {
            raw = await readRaw(area);
          } catch (e) {
            return { ok: false, error: 'storage', errors: [`settings could not be read: ${describe(e)}`] };
          }
          const parsed = parseSettings(raw);
          return parsed.ok ? parsed : { ok: false, error: 'invalid', errors: [parsed.error], raw, rev: revOf(raw) };
        },
        (e): SettingsRead => ({ ok: false, error: 'storage', errors: [describe(e)] }),
      ),
  };
}

/**
 * Where the organization's policy comes from: `managedPolicySource` (policy.ts) over
 * `chrome.storage.managed`. `getLocks` and `getManaged` are `locksFrom` and the managed rules of
 * one `getState()`; a consumer that needs more than one of them (a decision, `settings-get`) reads
 * `getState()` once and derives the rest from that one state, so they cannot come from two
 * different policies.
 */
export interface PolicySource {
  getManaged(): Promise<{ rules: Rule[] } | null>;
  getLocks(): Promise<Locks>;
  /** Never rejects (test fakes may, and consumers handle it). */
  getState(): Promise<PolicyState>;
}

export const noManagedPolicy: PolicySource = {
  getManaged: async () => null,
  getLocks: async () => ALL_UNLOCKED,
  getState: async () => UNMANAGED,
};

/** A set of string keys in one storage entry. Store failures reject. */
export interface KeySet {
  has(k: string): Promise<boolean>;
  /** Resolves true when `k` is in the set after the call, false when the set was full and `k` was not added. */
  add(k: string): Promise<boolean>;
  /** The keys, at most `limit` (default: all), in the order they were added. */
  list(limit?: number): Promise<string[]>;
  /** Removes `k` (and its pre-trailing-dot form, see `legacySiteToolKey`); a missing key is no error. */
  remove(k: string): Promise<void>;
}

/** Most keys one set holds; past it `add` keeps the set as it is and answers false. */
export const MAX_STORED_KEYS = 5000;

/**
 * The form a `${site}|${tool}` key had before `siteKey` dropped a trailing dot from the host
 * (`example.test.|t` for `example.test|t`), or null when there was none. Hosts cannot hold `|`, so
 * the site is everything before the first one.
 */
export function legacySiteToolKey(k: string): string | null {
  const bar = k.indexOf('|');
  if (bar <= 0) return null;
  const legacy = legacySiteKey(k.slice(0, bar));
  return legacy === null ? null : `${legacy}${k.slice(bar)}`;
}

/** `k` in today's form: the plain site key for a key stored under a dotted host. */
function currentSiteToolKey(k: string): string {
  const bar = k.indexOf('|');
  if (bar <= 0) return k;
  const plain = plainSiteKey(k.slice(0, bar));
  return plain === null ? k : `${plain}${k.slice(bar)}`;
}

/**
 * A key set stored as one `{ [key]: true }` entry under `storageKey`. Used with
 * `chrome.storage.session` for proven liars (`STORAGE_KEYS.lying`) and session grants
 * (`STORAGE_KEYS.grants`), keyed `${site}|${tool}`: they survive reloads and worker restarts until the
 * browser session ends. A malformed entry reads as empty and is replaced by the next `add`.
 * A key stored for a dotted host before `siteKey` dropped the dot (`example.test.|t`) still counts
 * for the plain one (`has`), is listed in the plain form (`list`) and goes with it (`remove`).
 */
export function storedKeySet(area: chrome.storage.StorageArea, storageKey: string, max = MAX_STORED_KEYS): KeySet {
  const read = async (): Promise<Record<string, true>> => {
    const got = (await area.get(storageKey)) as Record<string, unknown>;
    const v = got[storageKey];
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, true>) : {};
  };
  // Read-modify-write of one entry: one at a time, so no add or remove is lost.
  let writes: Promise<unknown> = Promise.resolve();
  const serial = <T>(op: () => Promise<T>): Promise<T> => {
    const next = writes.then(op);
    writes = next.catch(() => undefined);
    return next;
  };
  return {
    async has(k) {
      const map = await read();
      if (Object.hasOwn(map, k)) return true;
      const legacy = legacySiteToolKey(k);
      return legacy !== null && Object.hasOwn(map, legacy);
    },
    add(k) {
      return serial(async () => {
        const map = await read();
        if (Object.hasOwn(map, k)) return true;
        if (Object.keys(map).length >= max) return false;
        Object.defineProperty(map, k, { value: true, enumerable: true, writable: true, configurable: true });
        await area.set({ [storageKey]: map });
        return true;
      });
    },
    async list(limit = max) {
      const n = Number.isSafeInteger(limit) && limit > 0 ? limit : 0;
      const out = new Set<string>();
      for (const k of Object.keys(await read())) {
        if (out.size >= n) break;
        out.add(currentSiteToolKey(k));
      }
      return [...out];
    },
    remove(k) {
      return serial(async () => {
        const map = await read();
        const legacy = legacySiteToolKey(k);
        const gone = [k, ...(legacy === null ? [] : [legacy])].filter((x) => Object.hasOwn(map, x));
        if (gone.length === 0) return;
        for (const x of gone) delete map[x];
        await area.set({ [storageKey]: map });
      });
    },
  };
}
