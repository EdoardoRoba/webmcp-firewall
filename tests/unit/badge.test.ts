import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ACTIVE_COLOR, applyBadge, BADGE_TEXT_COLOR, badgeFor, GREY_COLOR, ICON_PATHS, type ActionApi } from '../../src/engine/badge';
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

describe('applyBadge', () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }));
  afterEach(() => vi.useRealTimers());
  const fakeAction = (over: Partial<Record<keyof ActionApi, () => Promise<void>>> = {}) => {
    const ok = () => vi.fn(() => Promise.resolve());
    return {
      setBadgeText: over.setBadgeText ? vi.fn(over.setBadgeText) : ok(),
      setBadgeBackgroundColor: over.setBadgeBackgroundColor ? vi.fn(over.setBadgeBackgroundColor) : ok(),
      setBadgeTextColor: over.setBadgeTextColor ? vi.fn(over.setBadgeTextColor) : ok(),
      setIcon: over.setIcon ? vi.fn(over.setIcon) : ok(),
    };
  };

  it('sets text, colours and the icon by path for the tab', async () => {
    const a = fakeAction();
    const seen = vi.fn();
    applyBadge(a, 7, badgeFor('inactive', 0), seen);
    await flush();
    expect(a.setBadgeText).toHaveBeenCalledWith({ tabId: 7, text: '!' });
    expect(a.setBadgeBackgroundColor).toHaveBeenCalledWith({ tabId: 7, color: GREY_COLOR });
    expect(a.setBadgeTextColor).toHaveBeenCalledWith({ tabId: 7, color: BADGE_TEXT_COLOR });
    expect(a.setIcon).toHaveBeenCalledWith({ tabId: 7, path: ICON_PATHS.grey });
    expect(seen).toHaveBeenCalledWith({ ok: true });
    applyBadge(a, null, badgeFor('active', 2));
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
      expect(() => applyBadge(a, 7, badgeFor('inactive', 0), seen)).not.toThrow();
      await flush();
      expect(a.setBadgeText).toHaveBeenCalledWith({ tabId: 7, text: '!' });
      expect(a.setBadgeBackgroundColor).toHaveBeenCalled();
      expect(seen).toHaveBeenCalledWith({ ok: false, error: expect.stringMatching(/icon|tab/) });
    }
  });

  it('a badge call that fails stops none of the others', async () => {
    const boom = () => {
      throw new Error('gone');
    };
    const a = fakeAction({ setBadgeText: boom, setBadgeBackgroundColor: () => Promise.reject(new Error('gone')), setBadgeTextColor: boom });
    expect(() => applyBadge(a, 7, badgeFor('kill-switch', 0), () => { throw new Error('listener'); })).not.toThrow();
    await flush();
    expect(a.setIcon).toHaveBeenCalledWith({ tabId: 7, path: ICON_PATHS.grey });
  });
});
