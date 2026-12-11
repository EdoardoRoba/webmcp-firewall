import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS,
  loadSettings,
  MAX_SITE_ACTIONS,
  noManagedPolicy,
  settingsWriter,
  storedKeySet,
  validateSettingsPatch,
  type PolicySource,
  type Settings,
} from '../../src/engine/settings';
import { STORAGE_KEYS } from '../../src/shared/constants';
import { ALL_UNLOCKED, type Locks } from '../../src/shared/locks';
import { fakeStorageArea } from '../helpers/fake-chrome';

const RULES = { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: 'localhost:5180', tool: 'transfer_funds', action: 'block' }] };

describe('loadSettings', () => {
  it('missing settings default to balanced and stay active', async () => {
    const s = fakeStorageArea();
    const got = await loadSettings(s.area);
    expect(got).toEqual({ ok: true, settings: DEFAULT_SETTINGS });
    expect(DEFAULT_SETTINGS).toEqual({
      preset: 'balanced',
      userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [] },
      siteActions: [],
      decoys: false,
      logRetentionDays: 30,
      advanced: false,
      rev: 0,
    });
  });

  it('reads a stored preset and rule set', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'strict', userRules: RULES });
    expect(await loadSettings(s.area)).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, preset: 'strict', userRules: RULES } });
  });

  it('a stored object missing a field takes that field from the defaults', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'relaxed' });
    expect(await loadSettings(s.area)).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, preset: 'relaxed' } });
  });

  it('invalid rules → ok:false', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'balanced', userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: '', tool: 'x', action: 'maybe' }] } });
    const got = await loadSettings(s.area);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toContain('rules[0]');
  });

  it('unknown preset → ok:false', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid' });
    const got = await loadSettings(s.area);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toContain('preset');
  });

  it('inherited names are not presets', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'toString' });
    expect((await loadSettings(s.area)).ok).toBe(false);
  });

  it('settings that are not an object → ok:false', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, 'balanced');
    expect((await loadSettings(s.area)).ok).toBe(false);
  });

  it('a storage failure → ok:false, never a rejection', async () => {
    const s = fakeStorageArea();
    s.failWith = new Error('quota');
    const got = await loadSettings(s.area);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.transient).toBe(true);
  });

  it('invalid stored settings are not transient (no retry until they change)', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid' });
    const got = await loadSettings(s.area);
    expect(!got.ok && got.transient).toBeFalsy();
  });

  it('returns a copy: changing it does not change the defaults', async () => {
    const s = fakeStorageArea();
    const got = await loadSettings(s.area);
    if (got.ok) got.settings.userRules.rules.push({ site: '*', tool: '*', action: 'allow' });
    expect(DEFAULT_SETTINGS.userRules.rules).toEqual([]);
  });
});

describe('loadSettings: milestone 2 fields', () => {
  it('old stored settings get the new defaults', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'strict', userRules: RULES });
    const got = await loadSettings(s.area);
    expect(got).toEqual({ ok: true, settings: { preset: 'strict', userRules: RULES, siteActions: [], decoys: false, logRetentionDays: 30, advanced: false, rev: 0 } });
  });

  it('reads stored new fields', async () => {
    const s = fakeStorageArea();
    const stored: Settings = { ...DEFAULT_SETTINGS, siteActions: [{ site: 'a.test', action: 'block' }], decoys: true, logRetentionDays: 7, advanced: true, rev: 4 };
    s.data.set(STORAGE_KEYS.settings, stored);
    expect(await loadSettings(s.area)).toEqual({ ok: true, settings: stored });
  });

  it('invalid siteActions fail open', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'balanced', siteActions: [{ site: 'a.test', action: 'maybe' }] });
    const got = await loadSettings(s.area);
    expect(got.ok).toBe(false);
    if (!got.ok) {
      expect(got.error).toContain('siteActions');
      expect(got.transient).toBeUndefined();
    }
  });

  it.each([
    ['duplicate site', { siteActions: [{ site: 'a.test', action: 'block' }, { site: 'a.test', action: 'allow' }] }],
    ['empty site', { siteActions: [{ site: '', action: 'block' }] }],
    ['unknown key in a site action', { siteActions: [{ site: 'a.test', action: 'block', x: 1 }] }],
    ['too many site actions', { siteActions: Array.from({ length: MAX_SITE_ACTIONS + 1 }, (_, i) => ({ site: `s${i}.test`, action: 'ask' })) }],
    ['decoys not a boolean', { decoys: 'yes' }],
    ['retention 0', { logRetentionDays: 0 }],
    ['retention 1.5', { logRetentionDays: 1.5 }],
    ['advanced not a boolean', { advanced: 1 }],
    ['negative rev', { rev: -1 }],
    ['fractional rev', { rev: 0.5 }],
  ])('%s → ok:false', async (_name, extra) => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'balanced', ...extra });
    expect((await loadSettings(s.area)).ok).toBe(false);
  });

  it('a stored rule set over a limit fails validation (inactive, visible), it is not cut', async () => {
    const s = fakeStorageArea();
    const many = { format: 'webmcp-firewall.rules', version: 1, rules: Array.from({ length: 1001 }, () => ({ site: '*', tool: '*', action: 'ask' })) };
    s.data.set(STORAGE_KEYS.settings, { preset: 'balanced', userRules: many });
    const got = await loadSettings(s.area);
    expect(got.ok).toBe(false);
    if (!got.ok) expect(got.error).toContain('rules');
  });
});

describe('validateSettingsPatch', () => {
  it('accepts a partial patch', () => {
    expect(validateSettingsPatch({ preset: 'relaxed' })).toEqual({ ok: true, value: { preset: 'relaxed' } });
    expect(validateSettingsPatch({ siteActions: [{ site: 'a.test', action: 'allow' }], decoys: true, logRetentionDays: 365, advanced: true }).ok).toBe(true);
    expect(validateSettingsPatch({ logRetentionDays: 1 }).ok).toBe(true);
    expect(validateSettingsPatch({ userRules: RULES }).ok).toBe(true);
  });

  it.each([
    ['an unknown key', { colour: 'red' }],
    ['rev (the writer owns it)', { rev: 3 }],
    ['logRetentionDays 0', { logRetentionDays: 0 }],
    ['logRetentionDays 400', { logRetentionDays: 400 }],
    ['501 site actions', { siteActions: Array.from({ length: 501 }, (_, i) => ({ site: `s${i}.test`, action: 'ask' })) }],
    ["decoys 'yes'", { decoys: 'yes' }],
    ['an unknown preset', { preset: 'paranoid' }],
    ['an inherited preset name', { preset: 'toString' }],
    ['invalid user rules', { userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: '', tool: 'x', action: 'block' }] } }],
    ['not an object', 'preset'],
    ['null', null],
    ['an array', []],
  ])('rejects %s', (_name, x) => {
    const r = validateSettingsPatch(x);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.length).toBeGreaterThan(0);
  });
});

function policy(locks: Partial<Locks> = {}): PolicySource {
  return { getManaged: async () => null, getLocks: async () => ({ ...ALL_UNLOCKED, ...locks }) };
}

describe('settingsWriter', () => {
  it('writer applies a patch and bumps rev', async () => {
    const s = fakeStorageArea();
    const w = settingsWriter(s.area, noManagedPolicy);
    const r = await w.write(0, { preset: 'strict', siteActions: [{ site: 'a.test', action: 'block' }] });
    const want = { ...DEFAULT_SETTINGS, preset: 'strict', siteActions: [{ site: 'a.test', action: 'block' }], rev: 1 };
    expect(r).toEqual({ ok: true, settings: want });
    expect(s.data.get(STORAGE_KEYS.settings)).toEqual(want);
    expect(await loadSettings(s.area)).toEqual({ ok: true, settings: want });
  });

  it('keeps stored fields the patch does not name', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'strict', userRules: RULES, rev: 2 });
    const r = await settingsWriter(s.area, noManagedPolicy).write(2, { decoys: true });
    expect(r).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, preset: 'strict', userRules: RULES, decoys: true, rev: 3 } });
  });

  it('stale baseRev is a conflict', async () => {
    const s = fakeStorageArea();
    const w = settingsWriter(s.area, noManagedPolicy);
    const [first, second] = await Promise.all([w.write(0, { preset: 'strict' }), w.write(0, { preset: 'relaxed' })]);
    expect(first.ok).toBe(true);
    expect(second).toMatchObject({ ok: false, error: 'conflict' });
    if (!second.ok) expect(second.current?.rev).toBe(1);
    expect(s.data.get(STORAGE_KEYS.settings)).toMatchObject({ preset: 'strict', rev: 1 });
  });

  it('locked field is refused', async () => {
    const s = fakeStorageArea();
    const w = settingsWriter(s.area, policy({ preset: true }));
    expect(await w.write(0, { preset: 'relaxed', decoys: true })).toEqual({ ok: false, error: 'locked', errors: ['preset'] });
    expect(s.data.has(STORAGE_KEYS.settings)).toBe(false);
    expect((await w.write(0, { decoys: true })).ok).toBe(true);
  });

  it('a policy that cannot be read refuses the write', async () => {
    const s = fakeStorageArea();
    const w = settingsWriter(s.area, { getManaged: async () => null, getLocks: async () => Promise.reject(new Error('policy gone')) });
    expect(await w.write(0, { decoys: true })).toMatchObject({ ok: false, error: 'storage' });
    expect(s.data.has(STORAGE_KEYS.settings)).toBe(false);
  });

  it('writes are serialised', async () => {
    const s = fakeStorageArea();
    const w = settingsWriter(s.area, noManagedPolicy);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => w.write(i, { logRetentionDays: i + 1 })));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(s.data.get(STORAGE_KEYS.settings)).toMatchObject({ rev: 10, logRetentionDays: 10 });
  });

  it('storage failure answers storage', async () => {
    const s = fakeStorageArea();
    const w = settingsWriter(s.area, noManagedPolicy);
    s.failWith = new Error('quota');
    expect(await w.write(0, { decoys: true })).toMatchObject({ ok: false, error: 'storage' });
    s.failWith = null;
    expect((await w.write(0, { decoys: true })).ok).toBe(true);
  });

  it('a failing set answers storage and leaves storage as it was', async () => {
    const s = fakeStorageArea();
    const w = settingsWriter(s.area, noManagedPolicy);
    const set = s.area.set.bind(s.area);
    (s.area as { set: unknown }).set = async () => Promise.reject(new Error('quota'));
    expect(await w.write(0, { decoys: true })).toMatchObject({ ok: false, error: 'storage' });
    (s.area as { set: unknown }).set = set;
    expect(s.data.has(STORAGE_KEYS.settings)).toBe(false);
  });

  it('an invalid patch answers invalid with the errors', async () => {
    const s = fakeStorageArea();
    const r = await settingsWriter(s.area, noManagedPolicy).write(0, { logRetentionDays: 0 } as never);
    expect(r).toMatchObject({ ok: false, error: 'invalid' });
    if (!r.ok) expect(r.errors?.[0]).toContain('logRetentionDays');
    expect(s.data.has(STORAGE_KEYS.settings)).toBe(false);
  });

  it('a write on top of an invalid stored value answers invalid (only reset repairs)', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', rev: 5 });
    const r = await settingsWriter(s.area, noManagedPolicy).write(5, { preset: 'balanced' });
    expect(r).toMatchObject({ ok: false, error: 'invalid' });
    expect(s.data.get(STORAGE_KEYS.settings)).toEqual({ preset: 'paranoid', rev: 5 });
  });

  it('never writes what loadSettings would reject (duplicate site keys)', async () => {
    const s = fakeStorageArea();
    const patch = { siteActions: [{ site: 'a.test', action: 'block' }, { site: 'a.test', action: 'allow' }] } as const;
    expect(await settingsWriter(s.area, noManagedPolicy).write(0, { siteActions: [...patch.siteActions] })).toMatchObject({ ok: false, error: 'invalid' });
    expect(s.data.has(STORAGE_KEYS.settings)).toBe(false);
  });

  it('reset repairs an invalid stored value', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', rev: 5 });
    expect((await loadSettings(s.area)).ok).toBe(false);
    const r = await settingsWriter(s.area, noManagedPolicy).reset();
    expect(r).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, rev: 6 } });
    expect(await loadSettings(s.area)).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, rev: 6 } });
  });

  it('reset of a value whose rev is unreadable starts at rev 1', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, 'garbage');
    expect(await settingsWriter(s.area, noManagedPolicy).reset()).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, rev: 1 } });
  });

  it('reset is refused under a lock', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', rev: 5 });
    expect(await settingsWriter(s.area, policy({ userRules: true, decoys: true })).reset()).toEqual({ ok: false, error: 'locked', errors: ['userRules', 'decoys'] });
    expect(s.data.get(STORAGE_KEYS.settings)).toEqual({ preset: 'paranoid', rev: 5 });
  });

  it('reset is serialised with writes', async () => {
    const s = fakeStorageArea();
    const w = settingsWriter(s.area, noManagedPolicy);
    const [a, b, c] = await Promise.all([w.write(0, { preset: 'strict' }), w.reset(), w.write(2, { decoys: true })]);
    expect(a).toMatchObject({ ok: true, settings: { rev: 1, preset: 'strict' } });
    expect(b).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, rev: 2 } });
    expect(c).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, decoys: true, rev: 3 } });
  });

  it('a reset whose set fails answers storage', async () => {
    const s = fakeStorageArea();
    s.failWith = new Error('quota');
    expect(await settingsWriter(s.area, noManagedPolicy).reset()).toMatchObject({ ok: false, error: 'storage' });
  });
});

describe('noManagedPolicy', () => {
  it('has no managed rules and no locks', async () => {
    expect(await noManagedPolicy.getManaged()).toBeNull();
    expect(await noManagedPolicy.getLocks()).toEqual(ALL_UNLOCKED);
  });
});

describe('storedKeySet', () => {
  it('adds and finds keys under one storage entry', async () => {
    const s = fakeStorageArea();
    const set = storedKeySet(s.area, STORAGE_KEYS.lying);
    expect(await set.has('localhost:5180|preview_transfer')).toBe(false);
    await Promise.all([set.add('localhost:5180|preview_transfer'), set.add('localhost:5180|get_balance')]);
    expect(await set.has('localhost:5180|preview_transfer')).toBe(true);
    expect(await set.has('localhost:5180|get_balance')).toBe(true);
    expect(Object.keys(s.data.get(STORAGE_KEYS.lying) as object).sort()).toEqual(['localhost:5180|get_balance', 'localhost:5180|preview_transfer']);
  });

  it('a malformed entry reads as empty for has and is replaced on add', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.grants, ['x']);
    const set = storedKeySet(s.area, STORAGE_KEYS.grants);
    expect(await set.has('x')).toBe(false);
    await set.add('y');
    expect(await set.has('y')).toBe(true);
  });

  it('stops adding past its cap', async () => {
    const s = fakeStorageArea();
    const set = storedKeySet(s.area, STORAGE_KEYS.lying, 2);
    await set.add('a');
    await set.add('b');
    await set.add('c');
    expect(await set.has('c')).toBe(false);
    expect(await set.has('a')).toBe(true);
  });

  it('a storage failure rejects', async () => {
    const s = fakeStorageArea();
    s.failWith = new Error('gone');
    const set = storedKeySet(s.area, STORAGE_KEYS.lying);
    await expect(set.has('a')).rejects.toThrow('gone');
    await expect(set.add('a')).rejects.toThrow('gone');
  });
});
