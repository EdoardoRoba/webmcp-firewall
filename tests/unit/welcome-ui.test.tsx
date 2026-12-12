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
import { SETTINGS_INVALID } from '../../src/ui/dashboard/Dashboard';
import { JARGON } from '../../src/ui/shared/plain';
import { FOOTER_TEXT } from '../../src/ui/shared/text';
import { Welcome, WELCOME_TEXT } from '../../src/ui/welcome/Welcome';
import { fakeApi } from '../helpers/fake-api';
import { BEING_READ, MANAGED, ONCE_MANAGED, policyState } from '../helpers/policy-states';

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
    expect(WELCOME_TEXT.title).toBe('WebMCP Firewall is on');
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

    // settings-get failing (no answer, an error, a rejection): the level is not known.
    for (const get of [() => Promise.resolve(undefined), () => Promise.resolve({ ok: false, error: 'storage' } as const), () => Promise.reject(new Error('gone'))]) {
      await mount(get as () => Promise<SettingsGetAnswer | undefined>);
      expect(byId('welcome-level')!.textContent).toBe(WELCOME_TEXT.levelUnknown);
      expect(byId('welcome-does-note')!.textContent).toBe(WELCOME_TEXT.doesNoteUnmanaged);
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
    expect(byId('welcome-level')).toBeNull();
    expect(byId('welcome-settings-invalid')!.textContent).toBe(SETTINGS_INVALID);
    expect(byId('welcome-settings-invalid')!.classList.contains('alert')).toBe(true);
    expect(text()).not.toMatch(/organi[sz]ation/i);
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

  it('shows every line of the copy, one h1, and the footer', async () => {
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
    expect(byId('footer')!.textContent).toBe(FOOTER_TEXT);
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
