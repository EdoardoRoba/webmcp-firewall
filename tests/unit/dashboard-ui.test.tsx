import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNMANAGED } from '../../src/engine/policy-state';
import { DEFAULT_SETTINGS, type Settings, type WriteResult } from '../../src/engine/settings';
import { ALL_UNLOCKED } from '../../src/shared/locks';
import type { SettingsGetAnswer } from '../../src/shared/page-api';
import { ADVANCED_SECTIONS, BEING_READ_CHECKS, BEING_READ_RECHECK_MS, Dashboard, POLICY_NOTICE, POLICY_NOTICE_SEE, NEEDS_SETTINGS, parseLocation, SECTION_LABELS, SectionView, SIMPLE_SECTIONS, withWritten, type Section, type SectionProps, type State } from '../../src/ui/dashboard/Dashboard';
import type { FirewallApi } from '../../src/ui/shared/api';
import { download } from '../../src/ui/shared/download';
import { fakeApi } from '../helpers/fake-api';
import { BEING_READ, BROKEN, EMPTY_UNCONFIRMED, MANAGED, NEVER_MANAGED_WITH_ISSUE, ONCE_MANAGED, READ_FAILED } from '../helpers/policy-states';
import { POLICY_TEXT } from '../../src/ui/dashboard/PolicyView';

const WORKER_ERROR = 'The firewall is not responding. Tool calls may run without its checks until it answers. Your sites keep working; try again in a moment.';
const CONFLICT = 'Settings changed elsewhere; showing the latest. Try again.';
const INVALID = 'The firewall could not read your settings, so it is not checking tool calls right now.';
const POLICY = 'Some settings could not be read, so changes are paused. Your sites keep working; try again in a moment.';
const READ_ONLY = 'This section is part of Advanced mode. You can look at it here but not change anything. Switch to Advanced to use it.';
const NO_SETTINGS_NAV = ['log', 'import-export'];

const settings = (over: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), rev: 7, ...over });
const ok = (over: Partial<Settings> = {}): SettingsGetAnswer => ({ ok: true, settings: settings(over), locks: ALL_UNLOCKED, managedRules: [], policy: UNMANAGED });
const invalid = (over: Partial<Extract<SettingsGetAnswer, { error: 'invalid' }>> = {}): SettingsGetAnswer => ({
  ok: false,
  error: 'invalid',
  errors: ['preset: unknown preset'],
  rev: 3,
  raw: { preset: 'nope', rev: 3, note: '<img src=x onerror=alert(1)>' },
  locks: ALL_UNLOCKED,
  managedRules: [], policy: UNMANAGED,
  ...over,
});

/** settingsGet answers each of `answers` in turn, then the last one again. */
function getter(...answers: (SettingsGetAnswer | undefined | Error)[]) {
  let i = 0;
  return vi.fn<FirewallApi['settingsGet']>(() => {
    const a = answers[Math.min(i++, answers.length - 1)];
    return a instanceof Error ? Promise.reject(a) : Promise.resolve(a);
  });
}

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => root.textContent ?? '';
const navShown = () => ADVANCED_SECTIONS.filter((s) => byId(`nav-${s}`) !== null);
const heading = () => root.querySelector('section h2')?.textContent;

async function flush() {
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

async function click(el: HTMLElement | null) {
  expect(el).not.toBeNull();
  await act(async () => {
    el!.click();
  });
  await flush();
}

async function mount(api: FirewallApi, initial: { section: Section | null; scanTab: number | null } = { section: null, scanTab: null }, dl = vi.fn()) {
  await act(async () => {
    render(<Dashboard api={api} initial={initial} download={dl} subscribePolicy={() => () => undefined} />, root);
  });
  await flush();
  return dl;
}

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
  vi.useRealTimers();
});

describe('sections', () => {
  it('lists the simple and advanced sections with their labels', () => {
    expect(SIMPLE_SECTIONS).toEqual(['overview', 'sites', 'settings']);
    expect(ADVANCED_SECTIONS).toEqual(['overview', 'sites', 'log', 'rules', 'scan', 'import-export', 'settings', 'policy']);
    expect(SECTION_LABELS).toEqual({ overview: 'Overview', sites: 'Sites', log: 'Log', rules: 'Rules', scan: 'Scan', 'import-export': 'Import and export', settings: 'Settings', policy: 'Policy' });
  });
});

describe('Dashboard', () => {
  it('shows Loading… until the worker answers', async () => {
    const api = fakeApi({ settingsGet: vi.fn<FirewallApi['settingsGet']>(() => new Promise(() => undefined)) });
    await mount(api);
    expect(text()).toContain('Loading…');
    expect(root.querySelector('h1')!.textContent).toBe('WebMCP Firewall');
  });

  it('simple mode shows only simple sections', async () => {
    await mount(fakeApi({ settingsGet: getter(ok()) }));
    expect(root.querySelector('h1')!.textContent).toBe('WebMCP Firewall');
    expect(navShown()).toEqual(['overview', 'sites', 'settings']);
    expect(byId('nav-sites')!.textContent).toBe('Sites');
    expect(root.querySelector('nav')).not.toBeNull();
    expect(root.querySelector('fieldset legend')!.textContent).toBe('Dashboard mode');
    expect((byId('mode-simple') as HTMLInputElement).checked).toBe(true);
    expect((byId('mode-advanced') as HTMLInputElement).checked).toBe(false);
    expect(heading()).toBe('Overview');
    expect(byId('preset')).not.toBeNull();
    expect(byId('footer')!.textContent).toContain('tamper-evident');
  });

  it('the footer links to the welcome page in a new tab, a fixed link (Task 7, preflight P33)', async () => {
    await mount(fakeApi({ settingsGet: getter(ok()) }));
    const link = byId('open-welcome')!;
    expect(link.tagName).toBe('A');
    expect(link.closest('footer')).toBe(byId('footer'));
    expect(link.textContent).toBe('What the firewall does');
    expect([link.getAttribute('href'), link.getAttribute('target'), link.getAttribute('rel')]).toEqual(['welcome.html', '_blank', 'noopener']);
  });

  it('advanced mode shows all seven sections (no Policy in a browser never managed)', async () => {
    await mount(fakeApi({ settingsGet: getter(ok({ advanced: true })) }));
    expect(navShown()).toEqual(ADVANCED_SECTIONS.filter((s) => s !== 'policy'));
    expect(byId('nav-import-export')!.textContent).toBe('Import and export');
    expect((byId('mode-advanced') as HTMLInputElement).checked).toBe(true);
  });

  it('the mode radios have labels', async () => {
    await mount(fakeApi({ settingsGet: getter(ok()) }));
    expect(byId('mode-simple')!.closest('label')!.textContent).toContain('Simple');
    expect(byId('mode-advanced')!.closest('label')!.textContent).toContain('Advanced');
  });

  it('a nav link shows its section and marks it current', async () => {
    await mount(fakeApi({ settingsGet: getter(ok({ advanced: true })) }));
    await click(byId('nav-log'));
    expect(heading()).toBe('Log');
    expect(byId('nav-log')!.getAttribute('aria-current')).toBe('page');
    expect(byId('nav-overview')!.getAttribute('aria-current')).toBeNull();
  });

  it('switching to advanced writes advanced:true with the current rev', async () => {
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: true, settings: settings({ advanced: true, rev: 8 }) } satisfies WriteResult));
    const api = fakeApi({ settingsGet: getter(ok()), settingsWrite });
    await mount(api);
    await click(byId('mode-advanced'));
    expect(settingsWrite).toHaveBeenCalledTimes(1);
    expect(settingsWrite).toHaveBeenCalledWith(7, { advanced: true });
    expect(navShown()).toEqual(ADVANCED_SECTIONS.filter((s) => s !== 'policy'));
    // The next write is based on the revision the first one produced.
    await click(byId('mode-simple'));
    expect(settingsWrite).toHaveBeenLastCalledWith(8, { advanced: false });
  });

  it('switching back to simple from an advanced section shows the overview', async () => {
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: true, settings: settings({ advanced: false, rev: 8 }) } satisfies WriteResult));
    await mount(fakeApi({ settingsGet: getter(ok({ advanced: true })), settingsWrite }));
    await click(byId('nav-rules'));
    await click(byId('mode-simple'));
    expect(navShown()).toEqual(['overview', 'sites', 'settings']);
    expect(heading()).toBe('Overview');
    expect(byId('read-only')).toBeNull();
  });

  it('conflict refreshes and shows the notice', async () => {
    const settingsGet = getter(ok(), ok({ advanced: true, rev: 9 }));
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'conflict' } satisfies WriteResult));
    await mount(fakeApi({ settingsGet, settingsWrite }));
    await click(byId('mode-advanced'));
    expect(settingsGet).toHaveBeenCalledTimes(2);
    expect(byId('conflict-notice')!.textContent).toBe(CONFLICT);
    // The latest settings are shown, and the next write is based on them.
    expect((byId('mode-advanced') as HTMLInputElement).checked).toBe(true);
    await click(byId('mode-simple'));
    expect(settingsWrite).toHaveBeenLastCalledWith(9, { advanced: false });
  });

  it('B-M1: a conflict after the stored revision went down (a reset elsewhere) shows the latest settings, not the stale view', async () => {
    const settingsGet = getter(ok({ rev: 9 }), ok({ advanced: true, rev: 0 }));
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'conflict' } satisfies WriteResult));
    await mount(fakeApi({ settingsGet, settingsWrite }));
    await click(byId('mode-advanced'));
    expect(settingsWrite).toHaveBeenCalledWith(9, { advanced: true });
    expect((byId('mode-advanced') as HTMLInputElement).checked).toBe(true);
    await click(byId('mode-simple'));
    expect(settingsWrite).toHaveBeenLastCalledWith(0, { advanced: false });
  });

  it('a refused write leaves the radios on the stored mode', async () => {
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'storage' } satisfies WriteResult));
    await mount(fakeApi({ settingsGet: getter(ok()), settingsWrite }));
    await click(byId('mode-advanced'));
    expect((byId('mode-simple') as HTMLInputElement).checked).toBe(true);
    expect((byId('mode-advanced') as HTMLInputElement).checked).toBe(false);
    expect(byId('write-error')).not.toBeNull();
    expect(byId('write-invalid')).toBeNull();
    expect(navShown()).toEqual(['overview', 'sites', 'settings']);
  });

  it('a locked write shows the locked note', async () => {
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'locked' } satisfies WriteResult));
    await mount(fakeApi({ settingsGet: getter(ok()), settingsWrite }));
    await click(byId('mode-advanced'));
    expect(byId('write-locked')!.textContent).toBe('Set by your organization');
    expect(byId('locked-note')).toBeNull();
  });

  it('a policy error on a write shows the policy note', async () => {
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'policy' } satisfies WriteResult));
    await mount(fakeApi({ settingsGet: getter(ok()), settingsWrite }));
    await click(byId('mode-advanced'));
    expect(byId('policy-error')!.textContent).toBe(POLICY);
  });

  it('a write the worker does not answer shows the worker error with Try again', async () => {
    const settingsGet = getter(ok());
    await mount(fakeApi({ settingsGet, settingsWrite: vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve(undefined)) }));
    await click(byId('mode-advanced'));
    expect(byId('dashboard-error')!.textContent).toContain(WORKER_ERROR);
    // Final wave B7: the state the popup shows grey (no answer from the worker) is the grey box here too.
    expect(byId('dashboard-error')!.className).toBe('grey-box');
    expect(byId('dashboard-error')!.getAttribute('role')).toBe('alert');
    await click(root.querySelector<HTMLElement>('[data-testid="dashboard-error"] button'));
    expect(settingsGet).toHaveBeenCalledTimes(2);
    expect(byId('dashboard-error')).toBeNull();
  });

  it('M2: Try again after a write keeps the section mounted (its local work stays) while the settings reload', async () => {
    let release!: (a: SettingsGetAnswer) => void;
    let n = 0;
    const settingsGet = vi.fn<FirewallApi['settingsGet']>(() => (n++ === 0 ? Promise.resolve(ok({ advanced: true })) : new Promise((r) => (release = r))));
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve(undefined));
    await mount(fakeApi({ settingsGet, settingsWrite }), { section: 'log', scanTab: null });
    const input = byId('log-filter-site') as HTMLInputElement;
    await act(async () => {
      input.value = 'shop.test';
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await click(byId('mode-simple'));
    expect(byId('dashboard-error')).not.toBeNull();
    await click(root.querySelector<HTMLElement>('[data-testid="dashboard-error"] button'));
    // Reloading: the section is still there, with what the person typed.
    expect(byId('log-filter-site')).toBe(input);
    expect(input.value).toBe('shop.test');
    await act(async () => release(ok({ advanced: true, rev: 8 })));
    await flush();
    expect(byId('dashboard-error')).toBeNull();
    expect((byId('log-filter-site') as HTMLInputElement).value).toBe('shop.test');
  });

  it('M2: a reload that still gets no answer keeps the section and says so again', async () => {
    const settingsGet = getter(ok({ advanced: true }), undefined);
    await mount(fakeApi({ settingsGet, settingsWrite: vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve(undefined)) }), { section: 'log', scanTab: null });
    const input = byId('log-filter-site');
    await click(byId('mode-simple'));
    await click(root.querySelector<HTMLElement>('[data-testid="dashboard-error"] button'));
    expect(settingsGet).toHaveBeenCalledTimes(2);
    expect(byId('dashboard-error')).not.toBeNull();
    expect(byId('log-filter-site')).toBe(input);
    expect(byId('mode-advanced')).not.toBeNull();
  });

  it('M3: a notice is cleared when the person goes to another section', async () => {
    const settingsGet = getter(ok(), ok({ rev: 9 }));
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'conflict' } satisfies WriteResult));
    await mount(fakeApi({ settingsGet, settingsWrite }));
    await click(byId('mode-advanced'));
    expect(byId('conflict-notice')).not.toBeNull();
    await click(byId('nav-sites'));
    expect(byId('conflict-notice')).toBeNull();
  });

  it.each([
    ['no answer', undefined],
    ['a rejection', new Error('gone')],
  ] as const)('worker failure shows the error and Try again reloads (%s)', async (_l, failure) => {
    const settingsGet = getter(failure, ok());
    await mount(fakeApi({ settingsGet }));
    expect(byId('dashboard-error')!.textContent).toContain(WORKER_ERROR);
    expect(byId('nav-overview')).toBeNull();
    const retry = root.querySelector<HTMLElement>('[data-testid="dashboard-error"] button')!;
    expect(retry.textContent).toBe('Try again');
    await click(retry);
    expect(settingsGet).toHaveBeenCalledTimes(2);
    expect(byId('dashboard-error')).toBeNull();
    expect(byId('nav-overview')).not.toBeNull();
  });

  it('a settings read the worker could not do shows the worker error', async () => {
    await mount(fakeApi({ settingsGet: getter({ ok: false, error: 'storage' }) }));
    expect(byId('dashboard-error')!.textContent).toContain(WORKER_ERROR);
  });

  it('a policy read failure shows the policy note with Try again', async () => {
    const settingsGet = getter({ ok: false, error: 'policy' }, ok());
    await mount(fakeApi({ settingsGet }));
    expect(byId('policy-error')!.textContent).toBe(POLICY);
    await click(root.querySelector<HTMLElement>('[data-testid="policy-block"] button'));
    expect(byId('policy-error')).toBeNull();
    expect(byId('nav-overview')).not.toBeNull();
  });

  it('a write the worker finds invalid says so, not "try again"', async () => {
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'invalid', errors: ['advanced: must be a boolean'] } satisfies WriteResult));
    await mount(fakeApi({ settingsGet: getter(ok()), settingsWrite }));
    await click(byId('mode-advanced'));
    expect(byId('write-invalid')!.textContent).toBe('That change was not accepted.');
    expect(byId('write-error')).toBeNull();
  });

  it('a successful write merges into the current state, keeping a newer refresh\'s locks and managed rules', () => {
    const locked = { ...ALL_UNLOCKED, decoys: true };
    const current: State = { kind: 'ready', view: { settings: settings({ rev: 7 }), locks: locked, managedRules: [], policy: UNMANAGED } };
    const written = settings({ advanced: true, rev: 8 });
    expect(withWritten(current, written)).toEqual({ kind: 'ready', view: { settings: written, locks: locked, managedRules: [], policy: UNMANAGED } });
    // Not ready by now (a refresh failed meanwhile): the write does not resurrect an old view.
    expect(withWritten({ kind: 'not-responding' }, written)).toEqual({ kind: 'not-responding' });
  });

  it('a write keeps the values the policy sets in the view (a write answers the stored settings)', () => {
    const locks = { ...ALL_UNLOCKED, preset: true, logRetentionDays: true };
    const policy = { ...UNMANAGED, managed: true, policy: { preset: 'strict' as const, logRetentionDays: 365 } };
    const current: State = { kind: 'ready', view: { settings: settings({ preset: 'strict', logRetentionDays: 365, rev: 7 }), locks, managedRules: [], policy } };
    const written = settings({ preset: 'balanced', logRetentionDays: 30, decoys: true, rev: 8 });
    expect(withWritten(current, written)).toEqual({ kind: 'ready', view: { settings: { ...written, preset: 'strict', logRetentionDays: 365 }, locks, managedRules: [], policy } });
  });

  it('a nav link updates the hash without a navigation or a write', async () => {
    const api = fakeApi({ settingsGet: getter(ok({ advanced: true })) });
    const replace = vi.spyOn(history, 'replaceState');
    await mount(api);
    await click(byId('nav-log'));
    expect(replace).toHaveBeenLastCalledWith(null, '', '#log');
    expect(location.hash).toBe('#log');
    expect(api.settingsWrite).not.toHaveBeenCalled();
    replace.mockRestore();
    history.replaceState(null, '', '#');
  });

  it('read-only says what it means', async () => {
    await mount(fakeApi({ settingsGet: getter(ok()) }), { section: 'log', scanTab: null });
    expect(byId('read-only')!.textContent).toBe(READ_ONLY);
  });

  it('scan deep link in simple mode switches nothing and shows the Scan section read-only', async () => {
    const api = fakeApi({ settingsGet: getter(ok()) });
    await mount(api, { section: 'scan', scanTab: 12 });
    expect(heading()).toBe('Scan');
    expect(byId('read-only')).not.toBeNull();
    expect((byId('mode-simple') as HTMLInputElement).checked).toBe(true);
    expect(navShown()).toEqual(['overview', 'sites', 'settings']);
    expect(api.settingsWrite).not.toHaveBeenCalled();
    expect(api.settingsReset).not.toHaveBeenCalled();
    expect(api.scanNow).not.toHaveBeenCalled();
  });

  it('a deep link in advanced mode shows the section, not read-only, and writes nothing', async () => {
    const api = fakeApi({ settingsGet: getter(ok({ advanced: true })) });
    await mount(api, { section: 'scan', scanTab: 12 });
    expect(heading()).toBe('Scan');
    expect(byId('read-only')).toBeNull();
    expect(byId('nav-scan')!.getAttribute('aria-current')).toBe('page');
    expect(api.settingsWrite).not.toHaveBeenCalled();
    expect(api.scanNow).not.toHaveBeenCalled();
  });
});

describe('invalid stored settings', () => {
  it('says so in plain words, with backup and reset, and no sections', async () => {
    await mount(fakeApi({ settingsGet: getter(invalid()) }));
    expect(byId('settings-invalid')!.textContent).toContain(INVALID);
    expect(byId('settings-backup')!.textContent).toBe('Save a copy of the old settings');
    expect(byId('settings-reset')!.textContent).toBe('Reset settings');
    expect(byId('nav-overview')).toBeNull();
    // The raw value is never rendered.
    expect(text()).not.toContain('onerror');
    expect(root.querySelector('img')).toBeNull();
  });

  it('backup downloads the raw stored value as JSON', async () => {
    const raw = { preset: 'nope', rev: 3, note: '<img src=x onerror=alert(1)>' };
    const dl = await mount(fakeApi({ settingsGet: getter(invalid({ raw })) }));
    await click(byId('settings-backup'));
    expect(dl).toHaveBeenCalledTimes(1);
    const [name, parts, type] = dl.mock.calls[0]!;
    expect(name).toBe('webmcp-firewall-settings-backup.json');
    expect(type).toBe('application/json');
    expect(JSON.parse((parts as string[]).join(''))).toEqual(raw);
  });

  it('a backup that fails says so and changes nothing', async () => {
    const dl = vi.fn(() => {
      throw new Error('blocked');
    });
    const api = fakeApi({ settingsGet: getter(invalid()) });
    await mount(api, { section: null, scanTab: null }, dl);
    await click(byId('settings-backup'));
    expect(byId('backup-error')!.textContent).toBe('The copy could not be saved. Nothing was changed.');
    expect(byId('backup-error')!.getAttribute('role')).toBe('alert');
    expect(byId('reset-error')).toBeNull();
    expect(api.settingsReset).not.toHaveBeenCalled();
  });

  it('only the sentence is an alert; focus goes to Cancel and back to Reset settings', async () => {
    await mount(fakeApi({ settingsGet: getter(invalid()) }));
    expect(byId('settings-invalid')!.getAttribute('role')).toBeNull();
    // In the notice (the Log shown below it has its own alerts when its reads fail).
    expect(byId('settings-invalid')!.querySelectorAll('[role="alert"]')).toHaveLength(1);
    expect(byId('settings-invalid')!.querySelector('[role="alert"]')!.textContent).toBe(INVALID);
    await click(byId('settings-reset'));
    expect(document.activeElement).toBe(byId('settings-reset-cancel'));
    await click(byId('settings-reset-cancel'));
    expect(byId('settings-reset-confirm')).toBeNull();
    expect(document.activeElement).toBe(byId('settings-reset'));
  });

  it('with the raw value left out there is no backup button, and says why', async () => {
    const answer = invalid({ rawOmitted: 'too-large' });
    delete (answer as { raw?: unknown }).raw;
    await mount(fakeApi({ settingsGet: getter(answer) }));
    expect(byId('settings-backup')).toBeNull();
    expect(byId('backup-unavailable')).not.toBeNull();
  });

  it('reset asks in the page first, then resets and reloads the view', async () => {
    const settingsGet = getter(invalid(), ok());
    const settingsReset = vi.fn<FirewallApi['settingsReset']>(() => Promise.resolve({ ok: true, settings: settings({ rev: 4 }) } satisfies WriteResult));
    const confirmSpy = vi.spyOn(window, 'confirm');
    await mount(fakeApi({ settingsGet, settingsReset }));
    expect(byId('settings-reset-confirm')).toBeNull();
    await click(byId('settings-reset'));
    expect(settingsReset).not.toHaveBeenCalled();
    expect(byId('settings-reset-confirm')!.textContent).toBe('Yes, reset');
    await click(byId('settings-reset-confirm'));
    expect(settingsReset).toHaveBeenCalledTimes(1);
    expect(settingsGet).toHaveBeenCalledTimes(2);
    expect(byId('settings-invalid')).toBeNull();
    expect(byId('nav-overview')).not.toBeNull();
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockRestore();
  });

  it('the reset confirmation says the whole truth: everything without locks, what stays under locks', async () => {
    await mount(fakeApi({ settingsGet: getter(invalid()) }));
    await click(byId('settings-reset'));
    expect(byId('reset-confirm-text')!.textContent).toBe('Reset all settings to the defaults? This cannot be undone.');
    render(null, root);
    await mount(fakeApi({ settingsGet: getter(invalid({ locks: { ...ALL_UNLOCKED, preset: true, decoys: true, userRules: true } })) }));
    await click(byId('settings-reset'));
    expect(byId('reset-confirm-text')!.textContent).toBe('Reset your settings to the defaults? Settings your organization sets stay as they are: Protection level, your rules, Trap tools. This cannot be undone.');
  });

  it('a refused reset never claims a lock (a reset under locks keeps the locked fields instead)', async () => {
    const settingsReset = vi.fn<FirewallApi['settingsReset']>(() => Promise.resolve({ ok: false, error: 'locked' } satisfies WriteResult));
    await mount(fakeApi({ settingsGet: getter(invalid()), settingsReset }));
    await click(byId('settings-reset'));
    await click(byId('settings-reset-confirm'));
    expect(byId('write-locked')).toBeNull();
    expect(byId('reset-error')).not.toBeNull();
    expect(byId('settings-invalid')).not.toBeNull();
  });

  it.each([
    ['storage', { ok: false, error: 'storage' } as WriteResult],
    ['no answer', undefined],
  ] as const)('a failed reset shows the error (%s)', async (_l, answer) => {
    const settingsReset = vi.fn<FirewallApi['settingsReset']>(() => Promise.resolve(answer));
    await mount(fakeApi({ settingsGet: getter(invalid()), settingsReset }));
    await click(byId('settings-reset'));
    await click(byId('settings-reset-confirm'));
    expect(byId('reset-error')!.getAttribute('role')).toBe('alert');
    expect(byId('settings-invalid')).not.toBeNull();
  });

  it('a policy failure on reset shows the policy note', async () => {
    const settingsReset = vi.fn<FirewallApi['settingsReset']>(() => Promise.resolve({ ok: false, error: 'policy' } satisfies WriteResult));
    await mount(fakeApi({ settingsGet: getter(invalid()), settingsReset }));
    await click(byId('settings-reset'));
    await click(byId('settings-reset-confirm'));
    expect(byId('policy-error')!.textContent).toBe(POLICY);
  });
});

describe('settings not ready', () => {
  it('declares which sections need settings', () => {
    expect(NEEDS_SETTINGS).toEqual({ overview: true, sites: true, log: false, rules: true, scan: true, 'import-export': false, settings: true, policy: false });
  });

  it('settings invalid: the block stays on top, no mode switch, only the sections that need no settings', async () => {
    await mount(fakeApi({ settingsGet: getter(invalid()) }));
    expect(byId('settings-invalid')).not.toBeNull();
    expect(navShown()).toEqual(NO_SETTINGS_NAV);
    expect(byId('mode-simple')).toBeNull();
    // The alert comes before the nav.
    expect(byId('settings-invalid')!.compareDocumentPosition(root.querySelector('nav')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await click(byId('nav-log'));
    expect(heading()).toBe('Log');
    expect(byId('read-only')).toBeNull();
  });

  it.each([
    ['not responding', undefined, 'dashboard-error'],
    ['policy', { ok: false, error: 'policy' } as SettingsGetAnswer, 'policy-block'],
    ['storage', { ok: false, error: 'storage' } as SettingsGetAnswer, 'dashboard-error'],
  ] as const)('%s: the same nav, plus Try again', async (_l, answer, block) => {
    await mount(fakeApi({ settingsGet: getter(answer) }));
    expect(navShown()).toEqual(NO_SETTINGS_NAV);
    expect(byId('mode-advanced')).toBeNull();
    expect(root.querySelector(`[data-testid="${block}"] button`)!.textContent).toBe('Try again');
  });

  it('a deep link to a section that needs settings shows no section; one that does not, shows it', async () => {
    await mount(fakeApi({ settingsGet: getter(undefined) }), { section: 'scan', scanTab: 3 });
    expect(root.querySelector('section')).toBeNull();
    render(null, root);
    await mount(fakeApi({ settingsGet: getter(undefined) }), { section: 'import-export', scanTab: null });
    expect(heading()).toBe('Import and export');
  });

  it('the Log placeholder renders with view: null', async () => {
    const api = fakeApi({ settingsGet: getter(undefined) });
    let props!: SectionProps;
    const Probe = () => {
      props = { api, view: null, refresh: () => Promise.resolve(), write: () => Promise.resolve({ ok: false, error: 'storage' }), readOnly: false, scanTab: null, policy: null };
      return <SectionView section="log" {...props} />;
    };
    await act(async () => {
      render(<Probe />, root);
    });
    expect(heading()).toBe('Log');
    expect(props.view).toBeNull();
  });

  it('a section that fails to render keeps the organization summary above its notice (Task 6 fix 1, M4)', async () => {
    const api = fakeApi({ settingsGet: getter(undefined) });
    // A view that is not settings-shaped: the Settings section throws while rendering it.
    const broken = { settings: null, locks: null } as unknown as SectionProps['view'];
    const props: SectionProps = { api, view: broken, refresh: () => Promise.resolve(), write: () => Promise.resolve({ ok: false, error: 'storage' }), readOnly: false, scanTab: null, policy: null, lead: <p data-testid="lead-probe">lead</p> };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await act(async () => {
      render(<SectionView section="settings" {...props} />, root);
    });
    errors.mockRestore();
    expect(byId('boundary')).not.toBeNull();
    expect(byId('lead-probe')).not.toBeNull();
    expect(byId('lead-probe')!.compareDocumentPosition(byId('boundary')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('no write is sent while settings are not ready', async () => {
    const api = fakeApi({ settingsGet: getter(invalid()) });
    await mount(api);
    expect(api.settingsWrite).not.toHaveBeenCalled();
  });
});

describe('parseLocation', () => {
  it('reads a known section and a tab id', () => {
    expect(parseLocation('?scan=12', '#scan')).toEqual({ section: 'scan', scanTab: 12 });
    expect(parseLocation('', '#import-export')).toEqual({ section: 'import-export', scanTab: null });
    expect(parseLocation('?scan=0', '')).toEqual({ section: null, scanTab: 0 });
  });

  it('anything else is null', () => {
    expect(parseLocation('?scan=x', '#scan')).toEqual({ section: 'scan', scanTab: null });
    for (const s of ['?scan=-1', '?scan=1.5', '?scan=1e3', '?scan=', '?scan=99999999999999999999', '?scan=0x10', '?scan= 12', '?tab=12']) {
      expect(parseLocation(s, '').scanTab).toBeNull();
    }
    for (const h of ['', '#', '#Scan', '#__proto__', '#constructor', '#toString', '#scan ', '#scan?x', '#javascript:alert(1)', '#' + 'a'.repeat(10_000)]) {
      expect(parseLocation('', h).section).toBeNull();
    }
  });
});

describe('download', () => {
  it.each([
    ['a page-chosen name', 'evil.html', 'application/json'],
    ['an HTML name', 'webmcp-firewall-x.html', 'application/json'],
    ['a path', 'webmcp-firewall-../x.json', 'application/json'],
    ['upper case', 'webmcp-firewall-X.json', 'application/json'],
    ['an HTML type', 'webmcp-firewall-x.json', 'text/html'],
  ])('refuses %s before making a blob', (_l, name, type) => {
    const create = vi.fn(() => 'blob:x');
    const restore = URL.createObjectURL;
    URL.createObjectURL = create;
    try {
      expect(() => download(name, ['x'], type as 'application/json')).toThrow();
      expect(create).not.toHaveBeenCalled();
    } finally {
      URL.createObjectURL = restore;
    }
  });

  it('saves through a temporary <a download> and revokes the URL', () => {
    vi.useFakeTimers();
    const create = vi.fn(() => 'blob:fake-url');
    const revoke = vi.fn();
    const restore = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    URL.createObjectURL = create;
    URL.revokeObjectURL = revoke;
    const clicked: { href: string; download: string; attached: boolean }[] = [];
    const spy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicked.push({ href: this.href, download: this.download, attached: this.isConnected });
    });
    try {
      download('webmcp-firewall-x.json', ['{"a":1}'], 'application/json');
      expect(create).toHaveBeenCalledTimes(1);
      const blob = (create.mock.calls[0] as unknown as [Blob])[0];
      expect(blob.type).toBe('application/json');
      expect(clicked).toEqual([{ href: 'blob:fake-url', download: 'webmcp-firewall-x.json', attached: true }]);
      expect(document.querySelector('a[download]')).toBeNull();
      vi.runAllTimers();
      expect(revoke).toHaveBeenCalledWith('blob:fake-url');
    } finally {
      spy.mockRestore();
      URL.createObjectURL = restore.create;
      URL.revokeObjectURL = restore.revoke;
    }
  });
});

describe('the organization policy in the shell (Task 6)', () => {
  /** A subscribePolicy whose callback the test fires. */
  function bus() {
    const listeners = new Set<() => void>();
    return {
      subscribe: (f: () => void) => {
        listeners.add(f);
        return () => listeners.delete(f);
      },
      fire: async () => {
        await act(async () => {
          for (const f of listeners) f();
        });
        await flush();
      },
      size: () => listeners.size,
    };
  }
  async function mountWith(api: FirewallApi, b: ReturnType<typeof bus>, section: Section | null = null) {
    await act(async () => {
      render(<Dashboard api={api} initial={{ section, scanTab: null }} download={vi.fn()} subscribePolicy={b.subscribe} />, root);
    });
    await flush();
  }
  const managed = (over: Partial<Settings> = {}, policy = MANAGED): SettingsGetAnswer => ({ ...ok(over), locks: { ...ALL_UNLOCKED, preset: true, killSwitchHosts: ['example.test'] }, policy } as SettingsGetAnswer);

  it('Policy is an Advanced section only, and only in a browser that is or was managed', async () => {
    await mount(fakeApi({ settingsGet: getter(managed({ advanced: true })) }));
    expect(navShown()).toEqual([...ADVANCED_SECTIONS]);
    await click(byId('nav-policy'));
    expect(heading()).toBe('Policy');
    render(null, root);
    await mount(fakeApi({ settingsGet: getter(managed()) }));
    expect(navShown()).toEqual(['overview', 'sites', 'settings']);
    render(null, root);
    // Settings unreadable: the mode is unknown, so no Policy (preflight P17a).
    await mount(fakeApi({ settingsGet: getter(invalid({ policy: MANAGED })) }));
    expect(navShown()).toEqual(NO_SETTINGS_NAV);
  });

  it('a deep link to Policy in a browser never managed shows the overview, and no word about an organization', async () => {
    await mount(fakeApi({ settingsGet: getter(ok({ advanced: true })) }), { section: 'policy', scanTab: null });
    expect(heading()).toBe('Overview');
    expect(byId('nav-policy')).toBeNull();
    expect(text()).not.toMatch(/organization/i);
  });

  it('policy-changed refreshes the dashboard: the level locks to the organization\'s value, and unlocks with the personal value back', async () => {
    const b = bus();
    const settingsGet = getter(ok({ preset: 'relaxed' }), managed({ preset: 'strict' }), ok({ preset: 'relaxed' }));
    await mountWith(fakeApi({ settingsGet }), b);
    expect((byId('preset-relaxed') as HTMLInputElement).checked).toBe(true);
    expect(byId('locked-note')).toBeNull();
    expect(b.size()).toBe(1);
    await b.fire();
    expect(settingsGet).toHaveBeenCalledTimes(2);
    expect((byId('preset-strict') as HTMLInputElement).checked).toBe(true);
    expect(byId('preset-strict')!.matches(':disabled')).toBe(true);
    expect(byId('locked-note')!.textContent).toBe('Set by your organization');
    expect(byId('policy-simple')).not.toBeNull();
    await b.fire();
    expect((byId('preset-relaxed') as HTMLInputElement).checked).toBe(true);
    expect(byId('locked-note')).toBeNull();
  });

  it('a live refresh that fails keeps what is shown; changes during a read read once more, in order', async () => {
    const b = bus();
    let release: (a: SettingsGetAnswer | undefined) => void = () => undefined;
    const answers: (SettingsGetAnswer | undefined | 'wait')[] = [ok(), 'wait', managed({ preset: 'strict' })];
    let i = 0;
    const settingsGet = vi.fn<FirewallApi['settingsGet']>(() => {
      const a = answers[Math.min(i++, answers.length - 1)];
      return a === 'wait' ? new Promise((r) => (release = r)) : Promise.resolve(a);
    });
    await mountWith(fakeApi({ settingsGet }), b);
    await b.fire();
    await b.fire();
    await b.fire();
    expect(settingsGet).toHaveBeenCalledTimes(2);
    await act(async () => release(undefined));
    await flush();
    // The failed read kept the view; the changes meanwhile gave exactly one more read.
    expect(settingsGet).toHaveBeenCalledTimes(3);
    expect(byId('dashboard-error')).toBeNull();
    expect((byId('preset-strict') as HTMLInputElement).checked).toBe(true);
  });

  it('policy notice in Simple mode (and Advanced), not in a browser never managed, not twice on the Policy section', async () => {
    await mount(fakeApi({ settingsGet: getter(managed({}, BROKEN)) }));
    expect(byId('policy-notice')!.textContent).toBe(`${POLICY_NOTICE} ${POLICY_NOTICE_SEE}`);
    expect(byId('policy-notice')!.getAttribute('role')).toBe('alert');
    render(null, root);
    await mount(fakeApi({ settingsGet: getter(managed({ advanced: true }, BROKEN)) }), { section: 'policy', scanTab: null });
    expect(byId('policy-notice')).toBeNull();
    expect(byId('policy-issue')).not.toBeNull();
    await click(byId('nav-log'));
    expect(byId('policy-notice')).not.toBeNull();
    // Its first showing alerts; shown again after navigation it is plain text, not a second alert (M11).
    expect(byId('policy-notice')!.getAttribute('role')).toBe('alert');
    await click(byId('nav-policy'));
    expect(byId('policy-notice')).toBeNull();
    await click(byId('nav-log'));
    expect(byId('policy-notice')!.getAttribute('role')).toBeNull();
    await click(byId('nav-overview'));
    expect(byId('policy-notice')!.getAttribute('role')).toBeNull();
    render(null, root);
    await mount(fakeApi({ settingsGet: getter({ ...ok(), policy: NEVER_MANAGED_WITH_ISSUE } as SettingsGetAnswer) }));
    expect(byId('policy-notice')).toBeNull();
    expect(text()).not.toMatch(/organization/i);
  });

  it('A-I2 note: a policy confirmed gone live takes the Policy section with it: the person is moved to the overview, focus is not taken', async () => {
    const b = bus();
    const settingsGet = getter(managed({ advanced: true }, ONCE_MANAGED), ok({ advanced: true }));
    await mountWith(fakeApi({ settingsGet }), b, 'policy');
    expect(heading()).toBe('Policy');
    expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.none);
    const nav = byId('nav-log')!;
    nav.focus();
    await b.fire();
    expect(byId('nav-policy')).toBeNull();
    expect(heading()).toBe('Overview');
    expect(location.hash).toBe('#overview');
    expect(document.activeElement).toBe(nav);
    expect(text()).not.toMatch(/organization/i);
  });

  it('B-T10 (R4): the shell notice alerts again after a problem clears and comes back', async () => {
    const b = bus();
    const settingsGet = getter(managed({}, BROKEN), managed({}, MANAGED), managed({}, BROKEN));
    await mountWith(fakeApi({ settingsGet }), b);
    expect(byId('policy-notice')!.getAttribute('role')).toBe('alert');
    await b.fire();
    expect(byId('policy-notice')).toBeNull();
    await b.fire();
    expect(byId('policy-notice')!.getAttribute('role')).toBe('alert');
  });

  it('B-M9: after the re-reads stop with the policy still being read, the page says a reload checks again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const settingsGet = vi.fn(() => Promise.resolve(managed({ advanced: true }, BEING_READ)));
      await mount(fakeApi({ settingsGet }), { section: 'policy', scanTab: null });
      expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.beingRead);
      for (let i = 0; i < BEING_READ_CHECKS + 1; i++) {
        await act(async () => {
          vi.advanceTimersByTime(BEING_READ_RECHECK_MS);
        });
        await flush();
      }
      expect(byId('policy-summary')!.textContent).toBe(`${POLICY_TEXT.beingRead} ${POLICY_TEXT.reloadToCheck}`);
      expect(POLICY_TEXT.reloadToCheck).toBe('Reload this page to check again.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the notice shows over unreadable settings too, without pointing to a section that cannot be opened (M8)', async () => {
    await mount(fakeApi({ settingsGet: getter(invalid({ policy: READ_FAILED })) }));
    expect(byId('policy-notice')!.textContent).toBe(POLICY_NOTICE);
    expect(byId('nav-policy')).toBeNull();
  });

  it('a policy still being read is no problem: no notice; the page reads again a few times, then stops (I2)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const settingsGet = vi.fn(() => Promise.resolve(managed({ advanced: true }, BEING_READ)));
      await mount(fakeApi({ settingsGet }));
      expect(byId('policy-notice')).toBeNull();
      expect(settingsGet).toHaveBeenCalledTimes(1);
      for (let i = 0; i < BEING_READ_CHECKS + 3; i++) {
        await act(async () => {
          vi.advanceTimersByTime(BEING_READ_RECHECK_MS);
        });
        await flush();
      }
      expect(settingsGet).toHaveBeenCalledTimes(1 + BEING_READ_CHECKS);
    } finally {
      vi.useRealTimers();
    }
  });

  it('P15: an empty unconfirmed read on a once-managed profile: the shell shows the being-read state, not the problem notice; the bounded re-read still applies', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const settingsGet = vi.fn(() => Promise.resolve(managed({}, EMPTY_UNCONFIRMED)));
      await mount(fakeApi({ settingsGet }));
      expect(byId('policy-notice')).toBeNull();
      expect(byId('policy-simple')!.textContent).toBe(POLICY_TEXT.beingRead);
      expect(text()).not.toContain(POLICY_TEXT.none);
      expect(settingsGet).toHaveBeenCalledTimes(1);
      for (let i = 0; i < BEING_READ_CHECKS + 3; i++) {
        await act(async () => {
          vi.advanceTimersByTime(BEING_READ_RECHECK_MS);
        });
        await flush();
      }
      expect(settingsGet).toHaveBeenCalledTimes(1 + BEING_READ_CHECKS);
      expect(byId('policy-simple')!.textContent).toBe(`${POLICY_TEXT.beingRead} ${POLICY_TEXT.reloadToCheck}`);
      expect(byId('policy-notice')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('once the read answers, the re-reads stop and the section shows what was read (I2)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let n = 0;
      const settingsGet = vi.fn(() => Promise.resolve(managed({ advanced: true }, n++ === 0 ? BEING_READ : MANAGED)));
      await mount(fakeApi({ settingsGet }), { section: 'policy', scanTab: null });
      expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.beingRead);
      await act(async () => {
        vi.advanceTimersByTime(BEING_READ_RECHECK_MS);
      });
      await flush();
      expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.managed);
      await act(async () => {
        vi.advanceTimersByTime(BEING_READ_RECHECK_MS * 3);
      });
      await flush();
      expect(settingsGet).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  /** settingsGet answering `answers` in turn; a 'wait' answers when the test releases it, in any order. */
  function scripted(...answers: (SettingsGetAnswer | undefined | 'wait')[]) {
    const waiting: ((a: SettingsGetAnswer | undefined) => void)[] = [];
    let i = 0;
    const settingsGet = vi.fn<FirewallApi['settingsGet']>(() => {
      const a = answers[Math.min(i++, answers.length - 1)];
      return a === 'wait' ? new Promise((r) => waiting.push(r)) : Promise.resolve(a);
    });
    const release = async (n: number, a: SettingsGetAnswer | undefined) => {
      await act(async () => waiting[n]!(a));
      await flush();
    };
    return { settingsGet, release };
  }

  it('an older answer does not replace a newer revision', async () => {
    const b = bus();
    const { settingsGet, release } = scripted(ok({ rev: 2 }), 'wait');
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: true, settings: settings({ advanced: true, rev: 3 }) } satisfies WriteResult));
    await mountWith(fakeApi({ settingsGet, settingsWrite }), b);
    await b.fire(); // a live refresh starts before the write
    await click(byId('mode-advanced'));
    expect(settingsWrite).toHaveBeenCalledWith(2, { advanced: true });
    await release(0, ok({ rev: 2 })); // and answers after it, with the older revision
    expect((byId('mode-advanced') as HTMLInputElement).checked).toBe(true);
    await click(byId('mode-simple'));
    expect(settingsWrite).toHaveBeenLastCalledWith(3, { advanced: false });
  });

  it('an answer of a later request is not replaced by an earlier request\'s; an unreadable revision is still judged by request order', async () => {
    const b = bus();
    const { settingsGet, release } = scripted(ok(), 'wait', ok({ advanced: true, rev: 9 }), 'wait');
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'conflict' } satisfies WriteResult));
    await mountWith(fakeApi({ settingsGet, settingsWrite }), b);
    await b.fire(); // request 2 waits
    await click(byId('mode-advanced')); // conflict: request 3 answers rev 9 at once
    expect((byId('mode-advanced') as HTMLInputElement).checked).toBe(true);
    await release(0, invalid({ rev: null })); // request 2 answers last, with no readable revision
    expect(byId('settings-invalid')).toBeNull();
    expect((byId('mode-advanced') as HTMLInputElement).checked).toBe(true);
    // The newest request's answer is shown, whatever its revision says.
    await b.fire();
    await release(1, invalid({ rev: null }));
    expect(byId('settings-invalid')).not.toBeNull();
  });

  it('an answer with the same revision is shown (a policy change does not change the revision)', async () => {
    const b = bus();
    const { settingsGet, release } = scripted(ok({ preset: 'relaxed' }), 'wait');
    await mountWith(fakeApi({ settingsGet }), b);
    await b.fire();
    await release(0, managed({ preset: 'strict' }));
    expect(byId('locked-note')!.textContent).toBe('Set by your organization');
  });

  it('the subscription ends with the page', async () => {
    const b = bus();
    await mountWith(fakeApi({ settingsGet: getter(ok()) }), b);
    expect(b.size()).toBe(1);
    render(null, root);
    expect(b.size()).toBe(0);
  });
});
