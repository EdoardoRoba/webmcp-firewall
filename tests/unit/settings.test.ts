import { describe, expect, it } from 'vitest';
import { UNMANAGED } from '../../src/engine/policy-state';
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
    ['a site with a trailing dot (siteKey drops it: it would never match)', { siteActions: [{ site: 'a.test.', action: 'block' }] }],
    ['an upper-case site', { siteActions: [{ site: 'A.test', action: 'block' }] }],
    ['a site with a scheme', { siteActions: [{ site: 'https://a.test', action: 'block' }] }],
    ['a site with a path', { siteActions: [{ site: 'a.test/x', action: 'block' }] }],
    ['a site with a padded port', { siteActions: [{ site: 'a.test:0080', action: 'block' }] }],
    ['an opaque site', { siteActions: [{ site: 'opaque:doc-1', action: 'allow' }] }],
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
  it('accepts site actions in siteKey form only', () => {
    for (const site of ['a.test', 'localhost:5180', '127.0.0.1:8080', '[::1]:5180', 'xn--bcher-kva.test']) {
      expect(validateSettingsPatch({ siteActions: [{ site, action: 'block' }] }).ok, site).toBe(true);
    }
    for (const site of ['a.test.', 'a.test.:8080', 'A.TEST', 'bücher.test', 'a.test:443x', 'user@a.test', 'a.test?x', 'a.test#x', ' a.test']) {
      expect(validateSettingsPatch({ siteActions: [{ site, action: 'block' }] }).ok, site).toBe(false);
    }
  });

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
  return { getManaged: async () => null, getLocks: async () => ({ ...ALL_UNLOCKED, ...locks }), getState: async () => UNMANAGED };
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

  it('a policy that cannot be read refuses the write and the reset, reported as policy', async () => {
    const s = fakeStorageArea();
    const w = settingsWriter(s.area, { getManaged: async () => null, getLocks: async () => Promise.reject(new Error('policy gone')), getState: async () => UNMANAGED });
    expect(await w.write(0, { decoys: true })).toMatchObject({ ok: false, error: 'policy' });
    expect(await w.reset()).toMatchObject({ ok: false, error: 'policy' });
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

  it('a patch that replaces the invalid field repairs the stored value without a reset', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', decoys: true, rev: 5 });
    const r = await settingsWriter(s.area, noManagedPolicy).write(5, { preset: 'balanced' });
    expect(r).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, decoys: true, rev: 6 } });
    expect(await loadSettings(s.area)).toEqual(r);
  });

  it('a patch that leaves the invalid field answers invalid and stores nothing', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', rev: 5 });
    const r = await settingsWriter(s.area, noManagedPolicy).write(5, { decoys: true });
    expect(r).toMatchObject({ ok: false, error: 'invalid' });
    if (!r.ok) expect(r.errors?.[0]).toContain('preset');
    expect(s.data.get(STORAGE_KEYS.settings)).toEqual({ preset: 'paranoid', rev: 5 });
  });

  it('a patch replacing bad user rules repairs them, merged onto the stored object (not the defaults)', async () => {
    const s = fakeStorageArea();
    const bad = { format: 'webmcp-firewall.rules', version: 2, rules: [] };
    s.data.set(STORAGE_KEYS.settings, { preset: 'strict', userRules: bad, logRetentionDays: 9, rev: 3 });
    const r = await settingsWriter(s.area, noManagedPolicy).write(3, { userRules: RULES as Settings['userRules'] });
    expect(r).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, preset: 'strict', userRules: RULES, logRetentionDays: 9, rev: 4 } });
  });

  it('a stale baseRev over an invalid stored value is a conflict with no current settings', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', rev: 5 });
    expect(await settingsWriter(s.area, noManagedPolicy).write(4, { preset: 'balanced' })).toEqual({ ok: false, error: 'conflict' });
  });

  it.each([
    ['not an object', 'garbage'],
    ['an unreadable rev', { preset: 'balanced', rev: -1 }],
  ])('a write over a stored value that is %s answers invalid (only reset repairs)', async (_name, stored) => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, stored);
    expect(await settingsWriter(s.area, noManagedPolicy).write(0, { preset: 'balanced' })).toMatchObject({ ok: false, error: 'invalid' });
    expect(s.data.get(STORAGE_KEYS.settings)).toEqual(stored);
  });

  it('a write at the largest safe rev answers invalid, never storing an unsafe rev', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { rev: Number.MAX_SAFE_INTEGER });
    expect(await settingsWriter(s.area, noManagedPolicy).write(Number.MAX_SAFE_INTEGER, { decoys: true })).toMatchObject({ ok: false, error: 'invalid' });
    expect(s.data.get(STORAGE_KEYS.settings)).toEqual({ rev: Number.MAX_SAFE_INTEGER });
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

  it('reset keeps locked fields', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'strict', decoys: true, logRetentionDays: 90, advanced: true, rev: 5 });
    const r = await settingsWriter(s.area, policy({ preset: true })).reset();
    // The person's own fields go back to the defaults; the locked level keeps its stored value.
    expect(r).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, preset: 'strict', rev: 6 } });
    expect(s.data.get(STORAGE_KEYS.settings)).toEqual({ ...DEFAULT_SETTINGS, preset: 'strict', rev: 6 });
  });

  it('reset under locks keeps every locked field, the person rules and site choices included', async () => {
    const s = fakeStorageArea();
    const sites = [{ site: 'a.test', action: 'allow' as const }];
    s.data.set(STORAGE_KEYS.settings, { preset: 'relaxed', userRules: RULES, siteActions: sites, decoys: true, rev: 1 });
    const r = await settingsWriter(s.area, policy({ userRules: true, siteActions: true, decoys: true })).reset();
    expect(r).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, userRules: RULES, siteActions: sites, decoys: true, rev: 2 } });
  });

  it('reset under locks repairs an invalid unlocked field', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', decoys: true, rev: 5 });
    expect((await loadSettings(s.area)).ok).toBe(false);
    const r = await settingsWriter(s.area, policy({ decoys: true })).reset();
    expect(r).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, decoys: true, rev: 6 } });
    expect(await loadSettings(s.area)).toEqual(r);
  });

  it('reset under locks gives a locked field that fails its check its default (never a stored broken value)', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', logRetentionDays: 9999, rev: 2 });
    const r = await settingsWriter(s.area, policy({ preset: true, logRetentionDays: true })).reset();
    expect(r).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, rev: 3 } });
  });

  it('reset under locks over a stored value that is not an object writes the defaults', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, 'garbage');
    expect(await settingsWriter(s.area, policy({ preset: true })).reset()).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, rev: 1 } });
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

  it('a reset whose read fails answers storage and writes nothing (the rev is not known)', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'strict', rev: 7 });
    const set = s.area.set.bind(s.area);
    let sets = 0;
    (s.area as { get: unknown }).get = async () => Promise.reject(new Error('read failed'));
    (s.area as { set: unknown }).set = async (x: Record<string, unknown>) => {
      sets++;
      return set(x);
    };
    expect(await settingsWriter(s.area, noManagedPolicy).reset()).toMatchObject({ ok: false, error: 'storage' });
    expect(sets).toBe(0);
    expect(s.data.get(STORAGE_KEYS.settings)).toEqual({ preset: 'strict', rev: 7 });
  });

  it('a reset at the largest safe rev starts again at rev 1', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'strict', rev: Number.MAX_SAFE_INTEGER });
    expect(await settingsWriter(s.area, noManagedPolicy).reset()).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, rev: 1 } });
  });

  it('reset stores only what the loader accepts (the same parser as writes)', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', extra: 'x', rev: 2 });
    const r = await settingsWriter(s.area, noManagedPolicy).reset();
    expect(r).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, rev: 3 } });
    expect(s.data.get(STORAGE_KEYS.settings)).toEqual({ ...DEFAULT_SETTINGS, rev: 3 });
    expect(await loadSettings(s.area)).toEqual(r);
  });
});

describe('settingsWriter.read', () => {
  it('valid settings', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'strict', rev: 2 });
    expect(await settingsWriter(s.area, noManagedPolicy).read()).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, preset: 'strict', rev: 2 } });
  });

  it('invalid settings come back with the raw value and its rev', async () => {
    const s = fakeStorageArea();
    const raw = { preset: 'paranoid', userRules: RULES, rev: 4 };
    s.data.set(STORAGE_KEYS.settings, raw);
    const r = await settingsWriter(s.area, noManagedPolicy).read();
    expect(r).toMatchObject({ ok: false, error: 'invalid', raw, rev: 4 });
    if (!r.ok) expect(r.errors[0]).toContain('preset');
  });

  it('a value that is not an object has no rev', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, [1, 2]);
    expect(await settingsWriter(s.area, noManagedPolicy).read()).toMatchObject({ ok: false, error: 'invalid', raw: [1, 2], rev: null });
  });

  it('a read failure is storage, never a rejection', async () => {
    const s = fakeStorageArea();
    s.failWith = new Error('gone');
    expect(await settingsWriter(s.area, noManagedPolicy).read()).toMatchObject({ ok: false, error: 'storage' });
  });
});

describe('noManagedPolicy', () => {
  it('has no managed rules and no locks', async () => {
    expect(await noManagedPolicy.getManaged()).toBeNull();
    expect(await noManagedPolicy.getLocks()).toEqual(ALL_UNLOCKED);
    expect(await noManagedPolicy.getState()).toBe(UNMANAGED);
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

  it('A6: add answers whether the key is in the set: false only when the set is full', async () => {
    const s = fakeStorageArea();
    const set = storedKeySet(s.area, STORAGE_KEYS.lying, 2);
    expect(await set.add('a')).toBe(true);
    expect(await set.add('a')).toBe(true);
    expect(await set.add('b')).toBe(true);
    expect(await set.add('c')).toBe(false);
    expect(await set.add('a')).toBe(true);
  });

  it('list gives the keys in the order added, at most limit; remove removes one', async () => {
    const s = fakeStorageArea();
    const set = storedKeySet(s.area, STORAGE_KEYS.grants);
    for (const k of ['a.test|x', 'b.test|y', 'c.test|z']) await set.add(k);
    expect(await set.list()).toEqual(['a.test|x', 'b.test|y', 'c.test|z']);
    expect(await set.list(2)).toEqual(['a.test|x', 'b.test|y']);
    await Promise.all([set.remove('b.test|y'), set.remove('missing|k'), set.add('d.test|w')]);
    expect(await set.list()).toEqual(['a.test|x', 'c.test|z', 'd.test|w']);
    expect(await set.has('b.test|y')).toBe(false);
  });

  it('a key stored for a dotted host counts for the plain site: has, list (plain form) and remove', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.lying, { 'a.test.|x': true, 'b.test.:8080|y': true, 'c.test|z': true, 'c.test.|z': true });
    const set = storedKeySet(s.area, STORAGE_KEYS.lying);
    expect(await set.has('a.test|x')).toBe(true);
    expect(await set.has('b.test:8080|y')).toBe(true);
    expect(await set.has('b.test|y')).toBe(false);
    expect(await set.list()).toEqual(['a.test|x', 'b.test:8080|y', 'c.test|z']);
    await set.remove('c.test|z');
    expect(await set.has('c.test|z')).toBe(false);
    expect(Object.keys(s.data.get(STORAGE_KEYS.lying) as object)).toEqual(['a.test.|x', 'b.test.:8080|y']);
  });

  it('list and remove reject on a storage failure', async () => {
    const s = fakeStorageArea();
    s.failWith = new Error('gone');
    const set = storedKeySet(s.area, STORAGE_KEYS.grants);
    await expect(set.list()).rejects.toThrow('gone');
    await expect(set.remove('a')).rejects.toThrow('gone');
  });

  it('a storage failure rejects', async () => {
    const s = fakeStorageArea();
    s.failWith = new Error('gone');
    const set = storedKeySet(s.area, STORAGE_KEYS.lying);
    await expect(set.has('a')).rejects.toThrow('gone');
    await expect(set.add('a')).rejects.toThrow('gone');
  });
});
