/**
 * The welcome page (Task 7): the level in force and the organization's part only where it is true,
 * plain words throughout, and the one main action.
 */
import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNMANAGED, type PolicyState } from '../../src/engine/policy-state';
import { DEFAULT_SETTINGS, type Settings } from '../../src/engine/settings';
import { ALL_UNLOCKED, LOCKED_TEXT, type Locks } from '../../src/shared/locks';
import type { SettingsGetAnswer } from '../../src/shared/page-api';
import { SETTINGS_INVALID, SHELL_TEXT } from '../../src/ui/dashboard/Dashboard';
import { JARGON } from '../../src/ui/shared/plain';
import { FOOTER_TEXT } from '../../src/ui/shared/text';
import { Welcome, WELCOME_TEXT } from '../../src/ui/welcome/Welcome';
import { EMPTY_HELP } from '../../src/ui/shared/EmptyState';
import { fakeApi } from '../helpers/fake-api';
import { BEING_READ, MANAGED, ONCE_MANAGED, policyState } from '../helpers/policy-states';
import { GREY_DENY_NOTICE } from '../../src/ui/dashboard/shell-text';
import { openDashboardWith } from '../../src/ui/welcome/open';

const MANAGED_ASK = policyState({ greyCaseAction: 'ask' });

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => root.textContent ?? '';

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});
afterEach(() => {
  render(null, root);
  root.remove();
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

const answer = (over: Partial<Settings> = {}, locks: Locks = ALL_UNLOCKED, policy: PolicyState = UNMANAGED): SettingsGetAnswer => ({
  ok: true,
  settings: { ...structuredClone(DEFAULT_SETTINGS), ...over },
  locks,
  managedRules: [],
  policy,
});

async function mount(get: () => Promise<SettingsGetAnswer | undefined>, openDashboard = vi.fn(), subscribePolicy?: (f: () => void) => () => void) {
  const api = fakeApi({});
  api.settingsGet.mockImplementation(get);
  await act(async () => {
    render(<Welcome api={api} openDashboard={openDashboard} {...(subscribePolicy ? { subscribePolicy } : {})} />, root);
  });
  await flush();
  return { api, openDashboard };
}

/** Every string in WELCOME_TEXT, functions called with a level name. */
function strings(): string[] {
  const out: string[] = [];
  for (const v of Object.values(WELCOME_TEXT)) {
    if (typeof v === 'string') out.push(v);
    else if (typeof v === 'function') out.push((v as (n: string) => string)('Balanced (recommended)'));
    else out.push(...(v as readonly string[]));
  }
  return out;
}
const sentences = (s: string): string[] => s.split(/(?<=[.!?])\s+/).filter((x) => x.trim() !== '');
const words = (s: string): number => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

describe('Welcome', () => {
  it('the welcome text is the agreed copy (brief, preflight P2 and P12)', () => {
    // Fix round 1, I1: "is on" is false while the firewall fails open; the title claims nothing.
    expect(WELCOME_TEXT.title).toBe('Welcome to WebMCP Firewall');
    // I2: no level claimed and no organization named when the level is not known.
    expect(WELCOME_TEXT.levelUnknown).toBe('The level could not be read just now. You can check it in the dashboard.');
    // M3: the reason is shown in the dashboard (its recent blocks), not wherever the block happens.
    expect(WELCOME_TEXT.does[2]).toBe('Blocks requests that look like an attack, and says why in the dashboard.');
    expect(WELCOME_TEXT.doesNotTitle).toBe('Good to know');
    // M7: the dashboard shell's own loading word (not imported: the welcome page must not load the dashboard).
    expect(WELCOME_TEXT.loading).toBe(SHELL_TEXT.loading);
    expect(WELCOME_TEXT.doesTitle).toBe('What it does at the recommended level');
    expect(WELCOME_TEXT.doesNote).toBe('Other levels ask more or less often. Your organization can also set what happens.');
    expect(WELCOME_TEXT.doesNoteUnmanaged).toBe('Other levels ask more or less often.');
    expect(WELCOME_TEXT.pinTitle).toBe('Keep it in reach');
    expect(WELCOME_TEXT.pin).toBe(
      'Keep its icon on the toolbar: open the Extensions menu, the puzzle piece next to the address bar, and click the pushpin beside WebMCP Firewall. The icon shows when a request waits for you or a page could not be checked.',
    );
    expect(WELCOME_TEXT.level('Strict')).toBe('Strict. You can change it at any time in the dashboard.');
    expect(WELCOME_TEXT.open).toBe('Open the dashboard');
  });

  it('the welcome text is plain', () => {
    const all = strings();
    expect(all.length).toBeGreaterThan(15);
    for (const s of all) {
      for (const j of JARGON) expect(j.test(s), `${j} in "${s}"`).toBe(false);
      for (const x of sentences(s)) expect(words(x), x).toBeLessThanOrEqual(25);
      expect(/\bagents?\b/i.test(s), s).toBe(false);
      expect(s.includes(String.fromCodePoint(0x2014)), s).toBe(false);
      // The wording guard's banned words too (a11y "one vocabulary").
      expect(/\bpins?\b|\bpinned\b|\bpreset|\bdecoy|\bgrant/i.test(s), s).toBe(false);
    }
  });

  it('the welcome page shows the level in force and the organization note', async () => {
    // A person's own browser: the level, how to change it, and nothing about an organization.
    await mount(() => Promise.resolve(answer({ preset: 'strict' })));
    expect(byId('welcome-level')!.textContent).toBe('Strict. You can change it at any time in the dashboard.');
    expect(byId('locked-note')).toBeNull();
    expect(byId('welcome-does-note')!.textContent).toBe(WELCOME_TEXT.doesNoteUnmanaged);
    expect(text()).not.toMatch(/organi[sz]ation/i);
    render(null, root);

    // Balanced reads as the recommended level.
    await mount(() => Promise.resolve(answer({ preset: 'balanced' })));
    expect(byId('welcome-level')!.textContent).toBe('Balanced (recommended). You can change it at any time in the dashboard.');
    render(null, root);

    // A policy that sets the level: the level, then "Set by your organization"; no "you can change it".
    await mount(() => Promise.resolve(answer({ preset: 'strict' }, { ...ALL_UNLOCKED, preset: true }, MANAGED)));
    expect(byId('welcome-level')!.textContent).toBe('Strict');
    expect(byId('locked-note')!.textContent).toBe(LOCKED_TEXT);
    expect(byId('locked-note')!.closest('.locked')).not.toBeNull();
    expect(text()).not.toContain('You can change it');
    expect(byId('welcome-does-note')!.textContent).toBe(WELCOME_TEXT.doesNote);
    render(null, root);

    // Managed, the level not set by the policy: changeable, and the organization note after the list.
    await mount(() => Promise.resolve(answer({ preset: 'relaxed' }, ALL_UNLOCKED, policyState({ greyCaseAction: 'deny' }))));
    expect(byId('welcome-level')!.textContent).toBe('Relaxed. You can change it at any time in the dashboard.');
    expect(byId('welcome-does-note')!.textContent).toBe(WELCOME_TEXT.doesNote);
    render(null, root);

    // Once managed, no policy now: the organization note still holds (it could set one again).
    await mount(() => Promise.resolve(answer({}, ALL_UNLOCKED, ONCE_MANAGED)));
    expect(byId('welcome-does-note')!.textContent).toBe(WELCOME_TEXT.doesNote);
    render(null, root);

    // The policy not read yet in a managed browser: the level is not known for sure.
    await mount(() => Promise.resolve(answer({}, ALL_UNLOCKED, BEING_READ)));
    expect(byId('welcome-level')!.textContent).toBe(WELCOME_TEXT.levelUnknown);
    render(null, root);

    // settings-get failing (no answer, a storage error, a policy error, a rejection): the level is not
    // known, and a browser that may never have been managed reads nothing about an organization (I2).
    for (const get of [
      () => Promise.resolve(undefined),
      () => Promise.resolve({ ok: false, error: 'storage' } as const),
      () => Promise.resolve({ ok: false, error: 'policy' } as const),
      () => Promise.reject(new Error('gone')),
    ]) {
      await mount(get as () => Promise<SettingsGetAnswer | undefined>);
      expect(byId('welcome-level')!.textContent).toBe(WELCOME_TEXT.levelUnknown);
      expect(byId('welcome-does-note')!.textContent).toBe(WELCOME_TEXT.doesNoteUnmanaged);
      expect(text()).not.toMatch(/organi[sz]ation/i);
      expect(text()).not.toContain('Balanced');
      render(null, root);
    }

    // Stored settings that cannot be used: the engine lets calls through unchecked (fail open), so the
    // page says so with the dashboard's own sentence, as an alert, and claims no level.
    await mount(() =>
      Promise.resolve({
        ok: false,
        error: 'invalid',
        errors: ['x'],
        rev: 1,
        locks: ALL_UNLOCKED,
        managedRules: [],
        policy: UNMANAGED,
      }),
    );
    expect(byId('welcome-settings-invalid')!.textContent).toBe(SETTINGS_INVALID);
    expect(byId('welcome-settings-invalid')!.classList.contains('alert')).toBe(true);
    // I1: directly under the h1, before the intro and every list.
    expect(root.querySelector('.welcome-head')!.nextElementSibling).toBe(byId('welcome-settings-invalid'));
    expect(byId('welcome-level')!.textContent).toBe(WELCOME_TEXT.levelUnknown);
    expect(text()).not.toMatch(/organi[sz]ation/i);
    render(null, root);

    // M10: the organization blocks what would ask: its notice under the level, as on the dashboard.
    await mount(() => Promise.resolve(answer({ preset: 'balanced' }, ALL_UNLOCKED, policyState({ greyCaseAction: 'deny' }))));
    expect(byId('grey-deny-level')!.textContent).toBe(GREY_DENY_NOTICE);
    expect(byId('welcome-level-section')!.contains(byId('grey-deny-level'))).toBe(true);
    render(null, root);
    // Fix round 2, N1: the notice says calls are blocked, which holds only while a level is in force.
    // Unusable settings (the engine lets calls through unchecked), a managed policy still being read,
    // and no answer at all: no notice, even under greyCaseAction deny.
    const deny = policyState({ greyCaseAction: 'deny' });
    for (const get of [
      () => Promise.resolve({ ok: false, error: 'invalid', errors: ['x'], rev: 1, locks: ALL_UNLOCKED, managedRules: [], policy: deny } as SettingsGetAnswer),
      () => Promise.resolve(answer({}, ALL_UNLOCKED, { ...BEING_READ, policy: { greyCaseAction: 'deny' } })),
      () => Promise.resolve(undefined),
      () => new Promise<SettingsGetAnswer>(() => undefined),
    ]) {
      await mount(get);
      expect(byId('grey-deny-level')).toBeNull();
      render(null, root);
    }
    for (const policy of [UNMANAGED, MANAGED_ASK]) {
      await mount(() => Promise.resolve(answer({}, ALL_UNLOCKED, policy)));
      expect(byId('grey-deny-level')).toBeNull();
      render(null, root);
    }
  });

  it('says it is loading under the level heading until the settings arrive (M7)', async () => {
    await mount(() => new Promise(() => undefined));
    const section = byId('welcome-level-section')!;
    const loading = section.querySelector('p.explain');
    expect(loading).not.toBeNull();
    expect(loading?.textContent).toBe(WELCOME_TEXT.loading);
    expect(byId('welcome-level')).toBeNull();
  });

  it('an older answer never overwrites a newer one (M8)', async () => {
    let fire = (): void => undefined;
    const held: ((a: SettingsGetAnswer) => void)[] = [];
    await mount(
      () => new Promise<SettingsGetAnswer>((r) => held.push(r)),
      vi.fn(),
      (f) => ((fire = f), () => undefined),
    );
    await act(async () => fire());
    await flush();
    expect(held).toHaveLength(2);
    // The newer read answers first, then the older one.
    await act(async () => held[1]!(answer({ preset: 'strict' })));
    await flush();
    await act(async () => held[0]!(answer({ preset: 'relaxed' })));
    await flush();
    expect(byId('welcome-level')!.textContent).toBe('Strict. You can change it at any time in the dashboard.');
  });

  it('the protection level comes right after the intro; no footer line (the tamper sentence is in the list)', async () => {
    await mount(() => Promise.resolve(answer()));
    expect(root.querySelector('.welcome-intro')!.nextElementSibling).toBe(byId('welcome-level-section'));
    expect(byId('footer')).toBeNull();
    expect(root.querySelector('footer')).toBeNull();
    expect(text()).not.toContain(FOOTER_TEXT);
  });

  it('reads the settings again when the policy changes', async () => {
    let fire = (): void => undefined;
    let current = answer({ preset: 'balanced' });
    const { api } = await mount(
      () => Promise.resolve(current),
      vi.fn(),
      (f) => ((fire = f), () => undefined),
    );
    expect(byId('welcome-level')!.textContent).toContain('Balanced');
    current = answer({ preset: 'strict' }, { ...ALL_UNLOCKED, preset: true }, MANAGED);
    await act(async () => fire());
    await flush();
    expect(api.settingsGet).toHaveBeenCalledTimes(2);
    expect(byId('welcome-level')!.textContent).toBe('Strict');
    expect(byId('locked-note')!.textContent).toBe(LOCKED_TEXT);
  });

  it('shows every line of the copy and one h1', async () => {
    await mount(() => Promise.resolve(answer()));
    expect(root.querySelectorAll('h1')).toHaveLength(1);
    expect(root.querySelector('h1')!.textContent).toBe(WELCOME_TEXT.title);
    for (const s of [
      WELCOME_TEXT.intro,
      WELCOME_TEXT.doesTitle,
      ...WELCOME_TEXT.does,
      WELCOME_TEXT.doesNotTitle,
      ...WELCOME_TEXT.doesNot,
      WELCOME_TEXT.levelTitle,
      WELCOME_TEXT.pinTitle,
      WELCOME_TEXT.pin,
    ])
      expect(text()).toContain(s);
    expect(root.querySelector('svg.app-mark')!.getAttribute('width')).toBe('40');
  });

  it('Open the dashboard calls openDashboard', async () => {
    const { openDashboard } = await mount(() => Promise.resolve(answer()));
    const button = byId('welcome-open-dashboard')!;
    expect(button.textContent).toBe(WELCOME_TEXT.open);
    expect(button.classList.contains('primary')).toBe(true);
    await act(async () => button.click());
    expect(openDashboard).toHaveBeenCalledTimes(1);
  });
});

describe('openDashboardWith (M9)', () => {
  it('opens the options page; if that fails, the dashboard in a new tab', async () => {
    const ok = { openOptionsPage: vi.fn(() => Promise.resolve()) };
    const tabs = { create: vi.fn(() => Promise.resolve({})) };
    await openDashboardWith(ok, tabs)();
    expect(ok.openOptionsPage).toHaveBeenCalledTimes(1);
    expect(tabs.create).not.toHaveBeenCalled();

    const failing = { openOptionsPage: vi.fn(() => Promise.reject(new Error('no options page'))) };
    await openDashboardWith(failing, tabs)();
    expect(tabs.create.mock.calls).toEqual([[{ url: 'dashboard.html' }]]);

    // Neither works: nothing is thrown.
    const throwing = {
      openOptionsPage: vi.fn(() => {
        throw new Error('sync');
      }),
    };
    await expect(openDashboardWith(throwing, { create: vi.fn(() => Promise.reject(new Error('no tab'))) })()).resolves.toBeUndefined();
  });
});

describe('EMPTY_HELP (fix round 1, M4 and M5)', () => {
  it('the allowances help says what appears, and Scan has no help that repeats its title', () => {
    expect(EMPTY_HELP.grants).toBe('When you choose "Allow this tool on this site" in an approval window, the tool is listed here.');
    expect(Object.keys(EMPTY_HELP)).not.toContain('scanNoTab');
  });
});
