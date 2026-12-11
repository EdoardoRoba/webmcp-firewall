import { describe, expect, it } from 'vitest';
import { DEFAULT_SETTINGS, loadSettings, noManagedPolicy, storedKeySet } from '../../src/engine/settings';
import { STORAGE_KEYS } from '../../src/shared/constants';
import { fakeStorageArea } from '../helpers/fake-chrome';

const RULES = { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: 'localhost:5180', tool: 'transfer_funds', action: 'block' }] };

describe('loadSettings', () => {
  it('missing settings default to balanced and stay active', async () => {
    const s = fakeStorageArea();
    const got = await loadSettings(s.area);
    expect(got).toEqual({ ok: true, settings: DEFAULT_SETTINGS });
    expect(DEFAULT_SETTINGS).toEqual({ preset: 'balanced', userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [] } });
  });

  it('reads a stored preset and rule set', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'strict', userRules: RULES });
    expect(await loadSettings(s.area)).toEqual({ ok: true, settings: { preset: 'strict', userRules: RULES } });
  });

  it('a stored object missing a field takes that field from the defaults', async () => {
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.settings, { preset: 'relaxed' });
    expect(await loadSettings(s.area)).toEqual({ ok: true, settings: { preset: 'relaxed', userRules: DEFAULT_SETTINGS.userRules } });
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

describe('noManagedPolicy', () => {
  it('has no managed rules', async () => {
    expect(await noManagedPolicy.getManaged()).toBeNull();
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
