import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_COLOR, BADGE_TEXT_COLOR, badgeFor, badgeSetter, GREY_COLOR, ICON_PATHS, type ActionApi } from '../../src/engine/badge';
import { APP_ICON, REFERENCE_TOOLBARS } from '../../src/ui/shared/app-icon';
import { contrastRatio } from '../../src/ui/shared/contrast';
import { flush } from '../helpers/flush';

describe('badgeFor', () => {
  it('uses the documented colours', () => {
    expect(GREY_COLOR).toBe('#6f767e');
    expect(ACTIVE_COLOR).toBe('#d33a2f');
    expect(BADGE_TEXT_COLOR).toBe('#ffffff');
  });

  it.each([
    ['active', 0, { text: '', color: '#d33a2f', textColor: '#ffffff', grey: false }],
    ['active', 3, { text: '3', color: '#d33a2f', textColor: '#ffffff', grey: false }],
    ['idle', 0, { text: '', color: '#d33a2f', textColor: '#ffffff', grey: false }],
    ['idle', 3, { text: '3', color: '#d33a2f', textColor: '#ffffff', grey: false }],
    ['inactive', 0, { text: '!', color: '#6f767e', textColor: '#ffffff', grey: true }],
    ['inactive', 3, { text: '!', color: '#6f767e', textColor: '#ffffff', grey: true }],
    ['kill-switch', 0, { text: 'off', color: '#6f767e', textColor: '#ffffff', grey: true }],
    ['kill-switch', 3, { text: 'off', color: '#6f767e', textColor: '#ffffff', grey: true }],
  ] as const)('%s with %i pending', (status, pending, expected) => {
    expect(badgeFor(status, pending)).toEqual(expected);
  });

  it('a large count is capped at 99+', () => {
    expect(badgeFor('active', 250).text).toBe('99+');
  });

  it('M2: a trap hit or a bypassed tool shows ! on the active colour, the icon unchanged, over a pending count', () => {
    for (const status of ['active', 'idle'] as const) {
      expect(badgeFor(status, 0, true)).toEqual({ text: '!', color: ACTIVE_COLOR, textColor: BADGE_TEXT_COLOR, grey: false });
      expect(badgeFor(status, 3, true)).toEqual({ text: '!', color: ACTIVE_COLOR, textColor: BADGE_TEXT_COLOR, grey: false });
    }
    // A grey state keeps its own badge: the grey ! or off.
    expect(badgeFor('inactive', 0, true)).toEqual(badgeFor('inactive', 0));
    expect(badgeFor('kill-switch', 2, true)).toEqual(badgeFor('kill-switch', 2));
    expect(badgeFor('active', 3, false).text).toBe('3');
  });

  it('badgeFor sets textColor', () => {
    for (const s of ['active', 'idle', 'inactive', 'kill-switch'] as const) expect(badgeFor(s, 1).textColor).toBe(BADGE_TEXT_COLOR);
  });
});

describe('toolbar colours', () => {
  it('badge text is legible on the badge', () => {
    for (const c of [ACTIVE_COLOR, GREY_COLOR]) expect(contrastRatio(BADGE_TEXT_COLOR, c), c).toBeGreaterThanOrEqual(4.5);
  });

  it('badges and icon fills stand out on light and dark toolbars', () => {
    for (const c of [ACTIVE_COLOR, GREY_COLOR, APP_ICON.fill, APP_ICON.greyFill]) {
      for (const [name, toolbar] of Object.entries(REFERENCE_TOOLBARS)) expect(contrastRatio(c, toolbar), `${c} on the ${name} toolbar`).toBeGreaterThanOrEqual(3);
    }
    for (const fill of [APP_ICON.fill, APP_ICON.greyFill]) expect(contrastRatio(APP_ICON.barFill, fill), `the bar on ${fill}`).toBeGreaterThanOrEqual(3);
  });
});

describe('badgeSetter', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());
  const fakeAction = (over: Partial<Record<keyof ActionApi, (d: never) => Promise<void>>> = {}) => {
    const ok = () => vi.fn(() => Promise.resolve());
    return {
      setBadgeText: over.setBadgeText ? vi.fn(over.setBadgeText) : ok(),
      setBadgeBackgroundColor: over.setBadgeBackgroundColor ? vi.fn(over.setBadgeBackgroundColor) : ok(),
      setBadgeTextColor: over.setBadgeTextColor ? vi.fn(over.setBadgeTextColor) : ok(),
      setIcon: over.setIcon ? vi.fn(over.setIcon) : ok(),
    };
  };
  /** setIcon calls that finish only when the test says so, in any order; `shown` is what the browser shows last per tab. */
  const manualIcons = () => {
    const calls: { d: { tabId?: number; path: Record<number, string> }; resolve(): void; reject(e: Error): void }[] = [];
    const shown = new Map<number | undefined, string>();
    const setIcon = vi.fn(
      (d: { tabId?: number; path: Record<number, string> }) =>
        new Promise<void>((resolve, reject) => {
          calls.push({
            d,
            resolve: () => {
              shown.set(d.tabId, d.path[16]!);
              resolve();
            },
            reject,
          });
        }),
    );
    return { calls, shown, setIcon };
  };

  it('sets text, colours and the icon by path for the tab', async () => {
    const a = fakeAction();
    const seen = vi.fn();
    const badge = badgeSetter(a, seen);
    badge.set(7, badgeFor('inactive', 0));
    await flush();
    expect(a.setBadgeText).toHaveBeenCalledWith({ tabId: 7, text: '!' });
    expect(a.setBadgeBackgroundColor).toHaveBeenCalledWith({ tabId: 7, color: GREY_COLOR });
    expect(a.setBadgeTextColor).toHaveBeenCalledWith({ tabId: 7, color: BADGE_TEXT_COLOR });
    expect(a.setIcon).toHaveBeenCalledWith({ tabId: 7, path: ICON_PATHS.grey });
    expect(seen).toHaveBeenCalledWith(7, true, { ok: true });
    badge.set(null, badgeFor('active', 2));
    await flush();
    expect(a.setIcon).toHaveBeenLastCalledWith({ path: ICON_PATHS.active });
    expect(a.setBadgeText).toHaveBeenLastCalledWith({ text: '2' });
  });

  it('the icon paths are the built icons', () => {
    expect(ICON_PATHS).toEqual({ active: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' }, grey: { 16: 'icons/grey-16.png', 32: 'icons/grey-32.png' } });
  });

  it('a failed setIcon (rejected or thrown) leaves the badge text set and throws nothing', async () => {
    for (const setIcon of [() => Promise.reject(new Error('Could not load icon')), () => { throw new Error('No tab with id: 7.'); }]) {
      const a = fakeAction({ setIcon });
      const seen = vi.fn();
      expect(() => badgeSetter(a, seen).set(7, badgeFor('inactive', 0))).not.toThrow();
      await flush();
      expect(a.setBadgeText).toHaveBeenCalledWith({ tabId: 7, text: '!' });
      expect(a.setBadgeBackgroundColor).toHaveBeenCalled();
      expect(seen).toHaveBeenCalledWith(7, true, { ok: false, error: expect.stringMatching(/icon|tab/) });
    }
  });

  it('a badge call that fails stops none of the others', async () => {
    const boom = () => {
      throw new Error('gone');
    };
    const a = fakeAction({ setBadgeText: boom, setBadgeBackgroundColor: () => Promise.reject(new Error('gone')), setBadgeTextColor: boom });
    expect(() => badgeSetter(a, () => { throw new Error('listener'); }).set(7, badgeFor('kill-switch', 0))).not.toThrow();
    await flush();
    expect(a.setIcon).toHaveBeenCalledWith({ tabId: 7, path: ICON_PATHS.grey });
  });

  it('I1: a blue icon that would finish after the grey one never lands last: the latest wanted icon wins', async () => {
    const m = manualIcons();
    const badge = badgeSetter(fakeAction({ setIcon: m.setIcon as never }));
    badge.set(7, badgeFor('active', 0)); // e.g. onTopNavigation
    badge.set(7, badgeFor('kill-switch', 0)); // e.g. refreshKillSwitch, a few ms later
    await flush();
    // One call at a time per tab: the grey one waits for the blue one.
    expect(m.calls).toHaveLength(1);
    m.calls[0]!.resolve();
    await flush();
    expect(m.calls).toHaveLength(2);
    expect(m.calls[1]!.d.path).toEqual(ICON_PATHS.grey);
    m.calls[1]!.resolve();
    await flush();
    expect(m.shown.get(7)).toBe(ICON_PATHS.grey[16]);
    expect(m.calls).toHaveLength(2);
  });

  it('I1: a flood of alternating updates ends on the last one with far fewer setIcon calls', async () => {
    const m = manualIcons();
    const badge = badgeSetter(fakeAction({ setIcon: m.setIcon as never }));
    const N = 500;
    for (let i = 0; i < N; i++) badge.set(7, badgeFor(i % 2 === 0 ? 'active' : 'inactive', 0));
    for (let round = 0; round < 10; round++) {
      await flush();
      for (const c of m.calls.splice(0)) c.resolve();
    }
    await flush();
    expect(m.setIcon.mock.calls.length).toBeLessThanOrEqual(2);
    expect(m.shown.get(7)).toBe(ICON_PATHS.grey[16]);
  });

  it('I1: the same icon wanted again after a call started is set again (Chrome clears tab icons on navigation)', async () => {
    const m = manualIcons();
    const badge = badgeSetter(fakeAction({ setIcon: m.setIcon as never }));
    badge.set(7, badgeFor('inactive', 0));
    badge.set(7, badgeFor('inactive', 0));
    await flush();
    m.calls[0]!.resolve();
    await flush();
    expect(m.setIcon).toHaveBeenCalledTimes(2);
  });

  it('I1: a rejected call does not stop the next, on the same tab or another, and leaks no rejection', async () => {
    const m = manualIcons();
    const seen = vi.fn();
    const badge = badgeSetter(fakeAction({ setIcon: m.setIcon as never }), seen);
    badge.set(7, badgeFor('active', 0));
    badge.set(8, badgeFor('active', 0));
    badge.set(7, badgeFor('inactive', 0));
    await flush();
    expect(m.calls.map((c) => c.d.tabId)).toEqual([7, 8]);
    m.calls[0]!.reject(new Error('No tab with id: 7.'));
    m.calls[1]!.resolve();
    await flush();
    expect(m.calls).toHaveLength(3);
    expect(m.calls[2]!.d).toEqual({ tabId: 7, path: ICON_PATHS.grey });
    m.calls[2]!.resolve();
    await flush();
    expect(m.shown.get(7)).toBe(ICON_PATHS.grey[16]);
    expect(seen).toHaveBeenCalledWith(7, false, { ok: false, error: 'No tab with id: 7.' });
  });

  it('I1: forget drops a closed tab: no update after it, and its entry is gone', async () => {
    const m = manualIcons();
    const badge = badgeSetter(fakeAction({ setIcon: m.setIcon as never }));
    badge.set(7, badgeFor('active', 0));
    badge.set(7, badgeFor('inactive', 0));
    badge.forget(7);
    expect(badge.size()).toBe(0);
    await flush();
    m.calls[0]!.resolve();
    await flush();
    expect(m.calls).toHaveLength(1);
    expect(badge.size()).toBe(0);
  });

  it('I1: the badge text and colours are not queued behind the icon', async () => {
    const m = manualIcons();
    const a = fakeAction({ setIcon: m.setIcon as never });
    const badge = badgeSetter(a);
    badge.set(7, badgeFor('active', 0));
    badge.set(7, badgeFor('inactive', 0));
    expect(a.setBadgeText).toHaveBeenLastCalledWith({ tabId: 7, text: '!' });
    expect(a.setBadgeBackgroundColor).toHaveBeenLastCalledWith({ tabId: 7, color: GREY_COLOR });
  });
});
