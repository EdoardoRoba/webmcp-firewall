/**
 * Stored settings (preset and user rules, `chrome.storage.local`), the managed-policy source, and
 * the small key sets the engine keeps in `chrome.storage.session` (proven liars, session grants).
 *
 * Nothing here throws synchronously. `loadSettings` never rejects: unreadable or malformed settings
 * come back as `ok: false`, which the engine turns into a visible fail-open (`firewall_inactive: rules`).
 */
import { STORAGE_KEYS } from '../shared/constants';
import type { PresetName } from '../shared/types';
import { PRESETS } from './presets';
import { validateRuleSet, type Rule, type RuleSet } from './rules';

export interface Settings {
  preset: PresetName;
  userRules: RuleSet;
}

/** Balanced, no user rules: what a fresh install runs with. */
export const DEFAULT_SETTINGS: Settings = Object.freeze({
  preset: 'balanced',
  userRules: Object.freeze({ format: 'webmcp-firewall.rules', version: 1, rules: Object.freeze([]) as unknown as Rule[] }),
}) as Settings;

/** `transient`: the storage read failed (worth retrying); otherwise the stored settings are invalid. */
export type LoadedSettings = { ok: true; settings: Settings } | { ok: false; error: string; transient?: true };

const describe = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error');

/**
 * Missing settings, or a missing field, give the defaults. A preset that is not one of the three,
 * a rule set that fails rules v1 validation, or a storage failure give `ok: false`. The result is
 * an engine-owned copy.
 */
export async function loadSettings(area: chrome.storage.StorageArea): Promise<LoadedSettings> {
  let raw: unknown;
  try {
    const got = (await area.get(STORAGE_KEYS.settings)) as Record<string, unknown>;
    raw = got[STORAGE_KEYS.settings];
  } catch (e) {
    return { ok: false, error: `settings could not be read: ${describe(e)}`, transient: true };
  }
  if (raw === undefined) return { ok: true, settings: structuredClone(DEFAULT_SETTINGS) };
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'settings: must be an object' };
  const s = raw as Record<string, unknown>;
  const preset = s.preset === undefined ? DEFAULT_SETTINGS.preset : s.preset;
  if (typeof preset !== 'string' || !Object.hasOwn(PRESETS, preset)) return { ok: false, error: 'preset: must be relaxed, balanced or strict' };
  let userRules: RuleSet = DEFAULT_SETTINGS.userRules;
  if (s.userRules !== undefined) {
    const v = validateRuleSet(s.userRules);
    if (!v.ok) return { ok: false, error: `user rules: ${v.errors.slice(0, 5).join('; ')}` };
    userRules = v.value;
  }
  return { ok: true, settings: structuredClone({ preset: preset as PresetName, userRules }) };
}

/** Where managed (enterprise) rules come from. Milestone 3 implements it over `chrome.storage.managed`. */
export interface PolicySource {
  getManaged(): Promise<{ rules: Rule[] } | null>;
}

export const noManagedPolicy: PolicySource = {
  getManaged: async () => null,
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
