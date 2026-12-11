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
import { PRESETS } from './presets';
import { validateRuleSet, type Rule, type RuleSet } from './rules';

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
    if (!SITE_ACTIONS.includes(e.action)) return `${at}.action: must be one of allow, ask, block`;
    if (seen.has(e.site)) return `${at}.site: listed twice`;
    seen.add(e.site);
  }
  return null;
}

/** One check per settings field (`rev` excepted): the loader, the patch validator and the writer share them. */
const FIELD_CHECKS: Record<keyof SettingsPatch, FieldCheck> = {
  preset: (v) => (typeof v === 'string' && Object.hasOwn(PRESETS, v) ? null : 'preset: must be relaxed, balanced or strict'),
  userRules: (v) => {
    const r = validateRuleSet(v);
    return r.ok ? null : `user rules: ${r.errors.slice(0, 5).join('; ')}`;
  },
  siteActions: checkSiteActions,
  decoys: (v) => (typeof v === 'boolean' ? null : 'decoys: must be true or false'),
  logRetentionDays: (v) =>
    Number.isInteger(v) && (v as number) >= LOG_RETENTION_MIN_DAYS && (v as number) <= LOG_RETENTION_MAX_DAYS
      ? null
      : `logRetentionDays: must be a whole number from ${LOG_RETENTION_MIN_DAYS} to ${LOG_RETENTION_MAX_DAYS}`,
  advanced: (v) => (typeof v === 'boolean' ? null : 'advanced: must be true or false'),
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

export type WriteResult =
  | { ok: true; settings: Settings }
  | { ok: false; error: 'conflict' | 'locked' | 'invalid' | 'storage'; errors?: string[]; current?: Settings };

export interface SettingsWriter {
  /**
   * Applies `patch` on top of the stored settings if they are still at `baseRev`; the stored `rev`
   * goes up by one. Refused: `locked` (errors: the locked fields), `invalid` (the patch, the merged
   * result, or the stored value fails validation: only `reset` repairs a stored value), `conflict`
   * (`current`: the stored settings), `storage` (a read, the policy or the write failed). Never rejects.
   */
  write(baseRev: number, patch: SettingsPatch): Promise<WriteResult>;
  /**
   * Writes `DEFAULT_SETTINGS` with `rev` one past the stored one (0 when that cannot be read), also
   * over a stored value that fails validation. Refused with `locked` while any lock is on. Never rejects.
   */
  reset(): Promise<WriteResult>;
}

/**
 * The only writer of stored settings. Writes and resets run one at a time on one promise chain, so
 * the revision check and the write cannot interleave with another write from this worker.
 */
export function settingsWriter(area: chrome.storage.StorageArea, policy: PolicySource): SettingsWriter {
  let queue: Promise<unknown> = Promise.resolve();
  const serial = (op: () => Promise<WriteResult>): Promise<WriteResult> => {
    const next = queue.then(op).catch((e: unknown): WriteResult => ({ ok: false, error: 'storage', errors: [describe(e)] }));
    queue = next;
    return next;
  };
  const locksOf = async (): Promise<Locks | WriteResult> => {
    try {
      return await policy.getLocks();
    } catch (e) {
      return { ok: false, error: 'storage', errors: [`policy could not be read: ${describe(e)}`] };
    }
  };
  const isResult = (x: Locks | WriteResult): x is WriteResult => 'ok' in x;
  const store = async (settings: Settings): Promise<WriteResult> => {
    try {
      await area.set({ [STORAGE_KEYS.settings]: settings });
    } catch (e) {
      return { ok: false, error: 'storage', errors: [describe(e)] };
    }
    return { ok: true, settings: structuredClone(settings) };
  };

  return {
    write: (baseRev, patch) =>
      serial(async () => {
        const loaded = await loadSettings(area);
        if (!loaded.ok) return { ok: false, error: loaded.transient ? 'storage' : 'invalid', errors: [loaded.error] };
        const locks = await locksOf();
        if (isResult(locks)) return locks;
        const locked = isObj(patch) ? lockedPatchFields(patch, locks) : [];
        if (locked.length > 0) return { ok: false, error: 'locked', errors: locked };
        const valid = validateSettingsPatch(patch);
        if (!valid.ok) return { ok: false, error: 'invalid', errors: valid.errors };
        const current = loaded.settings;
        if (baseRev !== current.rev) return { ok: false, error: 'conflict', current };
        // Checked again as a whole, with the loader's own parser: never store what the loader rejects.
        const merged = parseSettings({ ...current, ...structuredClone(valid.value), rev: current.rev + 1 });
        if (!merged.ok) return { ok: false, error: 'invalid', errors: [merged.error] };
        return store(merged.settings);
      }),
    reset: () =>
      serial(async () => {
        const locks = await locksOf();
        if (isResult(locks)) return locks;
        const locked = lockedFields(locks);
        if (locked.length > 0) return { ok: false, error: 'locked', errors: locked };
        let rev = 0;
        try {
          const raw = ((await area.get(STORAGE_KEYS.settings)) as Record<string, unknown>)[STORAGE_KEYS.settings];
          if (isObj(raw) && isRev(raw.rev)) rev = raw.rev;
        } catch {
          // The rev cannot be read: start again from 0 (the write below reports a storage failure).
        }
        return store({ ...structuredClone(DEFAULT_SETTINGS), rev: rev + 1 });
      }),
  };
}

/** Where managed (enterprise) rules and policy locks come from. Milestone 3 implements it over `chrome.storage.managed`. */
export interface PolicySource {
  getManaged(): Promise<{ rules: Rule[] } | null>;
  getLocks(): Promise<Locks>;
}

export const noManagedPolicy: PolicySource = {
  getManaged: async () => null,
  getLocks: async () => ALL_UNLOCKED,
};

/** A set of string keys in one storage entry. Store failures reject. */
export interface KeySet {
  has(k: string): Promise<boolean>;
  add(k: string): Promise<void>;
}

/** Most keys one set holds; past it `add` keeps the set as it is. */
export const MAX_STORED_KEYS = 5000;

/**
 * A key set stored as one `{ [key]: true }` entry under `storageKey`. Used with
 * `chrome.storage.session` for proven liars (`STORAGE_KEYS.lying`) and session grants
 * (`STORAGE_KEYS.grants`), keyed `${site}|${tool}`: they survive reloads and worker restarts until the
 * browser session ends. A malformed entry reads as empty and is replaced by the next `add`.
 */
export function storedKeySet(area: chrome.storage.StorageArea, storageKey: string, max = MAX_STORED_KEYS): KeySet {
  const read = async (): Promise<Record<string, true>> => {
    const got = (await area.get(storageKey)) as Record<string, unknown>;
    const v = got[storageKey];
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, true>) : {};
  };
  // Read-modify-write of one entry: one at a time, so no add is lost.
  let writes: Promise<unknown> = Promise.resolve();
  return {
    async has(k) {
      return Object.hasOwn(await read(), k);
    },
    add(k) {
      const next = writes.then(async () => {
        const map = await read();
        if (Object.hasOwn(map, k) || Object.keys(map).length >= max) return;
        Object.defineProperty(map, k, { value: true, enumerable: true, writable: true, configurable: true });
        await area.set({ [storageKey]: map });
      });
      writes = next.catch(() => undefined);
      return next;
    },
  };
}
