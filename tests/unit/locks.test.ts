import { describe, expect, it } from 'vitest';
import { ALL_UNLOCKED, LOCKABLE_FIELDS, LOCKED_TEXT, lockedPatchFields } from '../../src/shared/locks';

describe('locks', () => {
  it('ALL_UNLOCKED has every key false and no forced kill-switch hosts', () => {
    expect(ALL_UNLOCKED).toEqual({ preset: false, userRules: false, siteActions: false, decoys: false, logRetentionDays: false, killSwitchHosts: [] });
    for (const k of LOCKABLE_FIELDS) expect(ALL_UNLOCKED[k]).toBe(false);
    expect(Object.isFrozen(ALL_UNLOCKED)).toBe(true);
  });

  it('lockedPatchFields lists the patch keys whose lock is on', () => {
    expect(lockedPatchFields({ preset: 'x', decoys: true }, { ...ALL_UNLOCKED, decoys: true })).toEqual(['decoys']);
    expect(lockedPatchFields({ preset: 'x', decoys: true }, ALL_UNLOCKED)).toEqual([]);
    expect(lockedPatchFields({}, { ...ALL_UNLOCKED, preset: true })).toEqual([]);
  });

  it('keys that are not lockable are never reported, even inherited names', () => {
    expect(lockedPatchFields({ advanced: true, killSwitchHosts: ['a.test'], toString: 1 }, { ...ALL_UNLOCKED, killSwitchHosts: ['a.test'] })).toEqual([]);
  });

  it('the locked text', () => {
    expect(LOCKED_TEXT).toBe('Set by your organization');
  });
});
