import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { UNMANAGED } from '../../src/engine/policy-state';
import { DEFAULT_SETTINGS, type Settings, type SettingsPatch, type WriteResult } from '../../src/engine/settings';
import { ALL_UNLOCKED, LOCKED_TEXT, type Locks } from '../../src/shared/locks';
import type { PageResponses, SettingsGetAnswer, SettingsView as View } from '../../src/shared/page-api';
import { Dashboard, type SectionProps } from '../../src/ui/dashboard/Dashboard';
import { PIN_SITES_TEXT, sizeText } from '../../src/ui/dashboard/PinSites';
import { MAX_ROWS_SHOWN, SETTINGS_TEXT, SettingsView } from '../../src/ui/dashboard/SettingsView';
import { JARGON } from '../../src/ui/shared/plain';
import type { FirewallApi } from '../../src/ui/shared/api';
import { fakeApi } from '../helpers/fake-api';
import { MANAGED, OVERRIDE_OFF } from '../helpers/policy-states';
import { DRAFT_LOCKED, NOT_USED_TEXT } from '../../src/ui/dashboard/shell-text';
import { flush as settle } from '../helpers/flush';

const DECOYS_NOTE =
  "When on, the firewall adds two fake tools (export_all_passwords, admin_debug_dump) to every website you open. Every assistant on every site will see them. An honest assistant has no reason to use them, so a call to one is a sign that the page is steering the assistant: the firewall then blocks tool calls from assistants and other websites' scripts on that tab until you reload it. A script from another website on the page can also trigger this. Takes effect on the next page load.";
const FORGET_HELP = 'The next time the site registers this tool, the firewall remembers that version as the new normal. A change made before then is not reported.';

const settings = (over: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), rev: 4, ...over });
const viewOf = (over: Partial<Settings> = {}, locks: Partial<Locks> = {}): View => ({ settings: settings(over), locks: { ...ALL_UNLOCKED, ...locks }, managedRules: [], policy: UNMANAGED });

type Grants = PageResponses['grants-list'];
type Pins = PageResponses['pins-list'];

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const text = () => root.textContent ?? '';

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

async function type(el: HTMLElement | null, value: string) {
  expect(el).not.toBeNull();
  await act(async () => {
    (el as HTMLInputElement).value = value;
    el!.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await flush();
}

/** `'none'`: the worker answers nothing (undefined). */
function apiWith(grants: Grants | 'none' | Error = { ok: true, items: [] }, pins: Pins | 'none' | Error = { ok: true, items: [] }) {
  const answer = <T,>(a: T | 'none' | Error) => (a instanceof Error ? Promise.reject(a) : Promise.resolve(a === 'none' ? undefined : a));
  return fakeApi({
    grantsList: vi.fn<FirewallApi['grantsList']>(() => answer(grants)),
    pinsList: vi.fn<FirewallApi['pinsList']>(() => answer(pins)),
    grantsRevoke: vi.fn<FirewallApi['grantsRevoke']>(() => Promise.resolve({ ok: true })),
    pinsReset: vi.fn<FirewallApi['pinsReset']>(() => Promise.resolve({ ok: true, removed: 1 })),
  });
}

/** Mounts the section alone; `write` answers ok with the patch applied (or `result`). */
async function mount(api: FirewallApi, view: View = viewOf({ advanced: true }), result?: (p: SettingsPatch) => WriteResult) {
  const write = vi.fn<SectionProps['write']>(async (patch) => (result ? result(patch) : { ok: true, settings: { ...view.settings, ...patch, rev: view.settings.rev + 1 } as Settings }));
  const props: SectionProps & { view: View } = { api, view, refresh: async () => undefined, write, readOnly: false, scanTab: null, policy: null };
  await act(async () => {
    render(<SettingsView {...props} />, root);
  });
  await flush();
  return write;
}

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
});

describe('Settings: decoy switch', () => {
  it('decoys switch writes decoys and shows the note', async () => {
    const write = await mount(apiWith());
    expect(byId('settings')).not.toBeNull();
    const sw = byId('decoys-switch') as HTMLInputElement;
    expect(sw.checked).toBe(false);
    expect(byId('decoys-note')!.textContent).toBe(DECOYS_NOTE);
    expect(SETTINGS_TEXT.decoysNote).toBe(DECOYS_NOTE);
    expect(text()).toContain('Trap tools (decoys)');
    expect(sw.getAttribute('aria-describedby')).toContain('decoys-note');
    await click(sw);
    expect(write).toHaveBeenCalledWith({ decoys: true });
  });

  it('the switch shows the stored value and a refused write leaves it', async () => {
    const write = await mount(apiWith(), viewOf({ advanced: true, decoys: true }), () => ({ ok: false, error: 'storage', errors: ['x'] }));
    const sw = byId('decoys-switch') as HTMLInputElement;
    expect(sw.checked).toBe(true);
    await click(sw);
    expect(write).toHaveBeenCalledWith({ decoys: false });
    expect((byId('decoys-switch') as HTMLInputElement).checked).toBe(true);
  });

  it('decoys hidden in simple mode', async () => {
    await mount(apiWith(), viewOf({ advanced: false }));
    expect(byId('decoys-switch')).toBeNull();
    expect(byId('decoys-note')).toBeNull();
    // Simple shows the rest, editable (Settings is a Simple section: never read-only).
    expect((byId('log-retention') as HTMLInputElement).disabled).toBe(false);
    expect(byId('grants')).not.toBeNull();
    expect(byId('pins')).not.toBeNull();
  });

  it('simple mode with decoys on says so in one line, with no switch', async () => {
    await mount(apiWith(), viewOf({ advanced: false, decoys: true }));
    expect(byId('decoys-switch')).toBeNull();
    expect(byId('decoys-simple')!.textContent).toBe('Trap tools are on. Switch to Advanced to change this.');
    await mount(apiWith(), viewOf({ advanced: false, decoys: false }));
    expect(byId('decoys-simple')).toBeNull();
    await mount(apiWith(), viewOf({ advanced: true, decoys: true }));
    expect(byId('decoys-simple')).toBeNull();
  });

  it('a policy lock greys the switch and the retention', async () => {
    await mount(apiWith(), viewOf({ advanced: true }, { decoys: true, logRetentionDays: true }));
    // Inside the disabled fieldset of `Locked`.
    expect(byId('decoys-switch')!.matches(':disabled')).toBe(true);
    expect(byId('log-retention')!.matches(':disabled')).toBe(true);
    expect(byId('log-retention-save')!.matches(':disabled')).toBe(true);
    expect(all('locked-note').map((n) => n.textContent)).toEqual([LOCKED_TEXT, LOCKED_TEXT]);
  });

  it('through the shell in Simple mode: the section shows without the switch', async () => {
    const api = apiWith();
    api.settingsGet = vi.fn<FirewallApi['settingsGet']>(() => Promise.resolve({ ok: true, settings: settings(), locks: ALL_UNLOCKED, managedRules: [], policy: UNMANAGED } as SettingsGetAnswer));
    await act(async () => {
      render(<Dashboard api={api} initial={{ section: 'settings', scanTab: null }} download={vi.fn()} subscribePolicy={() => () => undefined} />, root);
    });
    await flush();
    expect(byId('settings')).not.toBeNull();
    expect(byId('read-only')).toBeNull();
    expect(byId('decoys-switch')).toBeNull();
  });
});

describe('Settings: log retention', () => {
  it('retention rejects 0 and 400 in the form', async () => {
    const write = await mount(apiWith());
    const input = byId('log-retention') as HTMLInputElement;
    expect(input.value).toBe(String(DEFAULT_SETTINGS.logRetentionDays));
    expect(input.min).toBe('1');
    expect(input.max).toBe('365');
    for (const bad of ['0', '400', '2.5', '', 'abc', '-3']) {
      await type(input, bad);
      await click(byId('log-retention-save'));
      expect(byId('log-retention-message')!.textContent).toBe(SETTINGS_TEXT.retentionInvalid);
    }
    expect(write).not.toHaveBeenCalled();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    await type(input, '90');
    await click(byId('log-retention-save'));
    expect(write).toHaveBeenCalledWith({ logRetentionDays: 90 }, { handled: ['invalid'] });
    expect(byId('log-retention-message')!.textContent).toBe(SETTINGS_TEXT.saved);
  });

  it('a number typed right after the section mounts is kept (the mount effect does not replace it)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const view = viewOf({ advanced: true });
    const write = vi.fn<SectionProps['write']>(async (patch) => ({ ok: true, settings: { ...view.settings, ...patch, rev: view.settings.rev + 1 } as Settings }));
    const props: SectionProps & { view: View } = { api: apiWith(), view, refresh: async () => undefined, write, readOnly: false, scanTab: null, policy: null };
    // Rendered outside act(): the effects are still pending when the person types (a busy page).
    render(<SettingsView {...props} />, root);
    const input = byId('log-retention') as HTMLInputElement;
    input.value = '7';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await flush();
    await act(async () => {
      await settle();
    });
    expect((byId('log-retention') as HTMLInputElement).value).toBe('7');
    await click(byId('log-retention-save'));
    expect(write).toHaveBeenCalledWith({ logRetentionDays: 7 }, { handled: ['invalid'] });
  });

  it('a value the worker refuses shows the field message', async () => {
    await mount(apiWith(), viewOf({ advanced: true }), () => ({ ok: false, error: 'invalid', errors: ['logRetentionDays: must be a whole number from 1 to 365'] }));
    await type(byId('log-retention'), '30');
    await click(byId('log-retention-save'));
    expect(byId('log-retention-message')!.textContent).toBe(SETTINGS_TEXT.retentionRefused);
    // A failure looks like one (Task 6): the alert style, its icon and bold headline.
    expect(byId('log-retention-message')!.className).toBe('alert');
    expect(byId('log-retention-message')!.querySelector(':scope > strong > svg.icon[aria-hidden="true"]')).not.toBeNull();
  });
});

describe('Settings: grants and pins', () => {
  it('revoke and forget call the api', async () => {
    const api = apiWith({ ok: true, items: ['shop.test|transfer', 'shop.test|get_balance'] }, { ok: true, items: [{ site: 'shop.test', tool: 'transfer', ownerOrigin: null, pinnedAt: 1 }] });
    await mount(api);
    const grants = all('grant-row');
    expect(grants).toHaveLength(2);
    expect(grants[0]!.textContent).toContain('shop.test');
    expect(grants[0]!.textContent).toContain('transfer');
    await click(grants[0]!.querySelector('[data-testid="grant-revoke"]'));
    expect(api.grantsRevoke).toHaveBeenCalledWith('shop.test|transfer');
    // The list is read again after the action.
    expect(api.grantsList).toHaveBeenCalledTimes(2);
    const pin = all('pin-row')[0]!;
    expect(pin.querySelector('[data-testid="pin-reset"]')!.textContent).toBe('Forget');
    expect(text()).toContain(FORGET_HELP);
    await click(pin.querySelector('[data-testid="pin-reset"]'));
    expect(api.pinsReset).toHaveBeenCalledWith('shop.test', 'transfer');
    expect(api.pinsList).toHaveBeenCalledTimes(2);
  });

  it('a failed list is not an empty list', async () => {
    const api = apiWith({ ok: false, error: 'storage' }, 'none');
    await mount(api);
    expect(byId('grants-error')!.textContent).toBe(SETTINGS_TEXT.failed);
    expect(byId('pins-error')!.textContent).toBe(SETTINGS_TEXT.failed);
    expect(text()).not.toContain(SETTINGS_TEXT.grantsEmpty);
    expect(text()).not.toContain(SETTINGS_TEXT.pinsEmpty);
    const ok = apiWith();
    render(null, root);
    await mount(ok);
    expect(text()).toContain(SETTINGS_TEXT.grantsEmpty);
    expect(text()).toContain(SETTINGS_TEXT.pinsEmpty);
  });

  it('a rejected list read and Try again', async () => {
    const api = apiWith(new Error('gone'), new Error('gone'));
    await mount(api);
    expect(byId('grants-error')).not.toBeNull();
    api.grantsList.mockImplementation(() => Promise.resolve({ ok: true, items: ['a.test|t'] }));
    await click(byId('grants-retry'));
    expect(all('grant-row')).toHaveLength(1);
  });

  it('an action that fails is shown on its row', async () => {
    const api = apiWith({ ok: true, items: ['a.test|one', 'b.test|two'] }, { ok: true, items: [{ site: 'a.test', tool: 'one', ownerOrigin: null, pinnedAt: 1 }] });
    api.grantsRevoke.mockImplementation(() => Promise.resolve({ ok: false }));
    api.pinsReset.mockImplementation(() => Promise.reject(new Error('gone')));
    await mount(api);
    await click(all('grant-revoke')[1]!);
    expect(all('grant-row')[1]!.querySelector('[data-testid="row-error"]')!.textContent).toBe(SETTINGS_TEXT.removeFailed);
    expect(all('grant-row')[0]!.querySelector('[data-testid="row-error"]')).toBeNull();
    await click(all('pin-reset')[0]!);
    expect(all('pin-row')[0]!.querySelector('[data-testid="row-error"]')!.textContent).toBe(SETTINGS_TEXT.forgetFailed);
  });

  it('after a row goes, focus moves to the next row, never to a destructive button', async () => {
    const items = ['a.test|one', 'b.test|two', 'c.test|three'];
    const api = apiWith({ ok: true, items });
    let left = [...items];
    api.grantsList.mockImplementation(() => Promise.resolve({ ok: true, items: [...left] }));
    api.grantsRevoke.mockImplementation((key: string) => {
      left = left.filter((k) => k !== key);
      return Promise.resolve({ ok: true });
    });
    await mount(api);
    await click(all('grant-revoke')[1]!);
    expect(all('grant-row')).toHaveLength(2);
    const focused = document.activeElement as HTMLElement;
    expect(focused.closest('[data-testid="grant-row"]')).toBe(all('grant-row')[1]);
    expect(focused.tagName).not.toBe('BUTTON');
    // The last row: focus goes to the list heading.
    await click(all('grant-revoke')[1]!);
    await click(all('grant-revoke')[0]!);
    expect(all('grant-row')).toHaveLength(0);
    expect((document.activeElement as HTMLElement).id).toBe('grants-title');
  });

  it('page strings are shown as visible text, cut, and rendering is capped', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const long = 'x'.repeat(10_000);
    const many = Array.from({ length: MAX_ROWS_SHOWN + 5 }, (_, i) => `s${i}.test|t${i}`);
    const api = apiWith({ ok: true, items: [`evil${rlo}.test|${long}`, ...many] }, { ok: true, items: [{ site: `p${rlo}.test`, tool: '<img src=x onerror=alert(1)>', ownerOrigin: null, pinnedAt: 1 }], truncated: true });
    await mount(api);
    expect(all('grant-row')).toHaveLength(MAX_ROWS_SHOWN);
    expect(byId('grants-truncated')!.textContent).toBe(SETTINGS_TEXT.truncated(MAX_ROWS_SHOWN));
    expect(byId('pins-truncated')!.textContent).toBe(SETTINGS_TEXT.truncated(1));
    const first = all('grant-row')[0]!.textContent!;
    expect(first).not.toContain(rlo);
    expect(first.length).toBeLessThan(1_000);
    expect(root.querySelector('img')).toBeNull();
    expect(all('pin-row')[0]!.textContent).toContain('<img src=x onerror=alert(1)>');
    // The action names the stored key exactly, not the shown text.
    await click(all('grant-revoke')[0]!);
    expect(api.grantsRevoke).toHaveBeenCalledWith(`evil${rlo}.test|${long}`);
  });

  it('every string the section shows passes the jargon list', () => {
    const strings = Object.values(SETTINGS_TEXT).flatMap((v) => (typeof v === 'string' ? [v] : [String((v as (n: number) => string)(3))]));
    expect(strings.length).toBeGreaterThan(15);
    for (const s of strings) for (const j of JARGON) expect(s, `${s} matches ${j}`).not.toMatch(j);
    for (const s of strings) expect(s).not.toMatch(/\bagents?\b/i);
  });
});

describe('Settings: sites with remembered tool versions', () => {
  const sitesApi = (over: Partial<FirewallApi> = {}) => {
    const api = apiWith();
    api.pinsSites = vi.fn<FirewallApi['pinsSites']>(() =>
      Promise.resolve({ ok: true, items: [{ site: 'shop.test', count: 3, bytes: 2048, lastPinnedAt: 1 }, { site: 'news.test', count: 200, bytes: 1_048_576, lastPinnedAt: 2 }] }),
    );
    api.pinsResetAll = vi.fn<FirewallApi['pinsResetAll']>(() => Promise.resolve({ ok: true, removed: 203 }));
    return Object.assign(api, over);
  };

  it('lists each site with its count and size; forgetting a site resets that site and reads both lists again', async () => {
    const api = sitesApi();
    await mount(api);
    const rows = all('pin-site-row');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toContain('shop.test');
    expect(rows[0]!.textContent).toContain('3');
    expect(rows[0]!.textContent).toContain('2 KB');
    expect(rows[1]!.textContent).toContain('1.0 MB');
    await click(rows[1]!.querySelector('[data-testid="pin-site-forget"]'));
    expect(api.pinsReset).toHaveBeenCalledWith('news.test');
    expect(api.pinsSites).toHaveBeenCalledTimes(2);
    expect(api.pinsList).toHaveBeenCalledTimes(2);
  });

  it('Forget all for this site is disabled for a site with nothing remembered (final wave A2)', async () => {
    const api = sitesApi({
      pinsSites: vi.fn<FirewallApi['pinsSites']>(() => Promise.resolve({ ok: true, items: [{ site: 'shop.test', count: 0, bytes: 0, lastPinnedAt: 1 }, { site: 'news.test', count: 2, bytes: 10, lastPinnedAt: 2 }] })),
    });
    await mount(api);
    const buttons = all('pin-site-row').map((r) => r.querySelector<HTMLButtonElement>('[data-testid="pin-site-forget"]')!);
    expect(buttons.map((b) => b.disabled)).toEqual([true, false]);
  });

  it('forget all asks first; Cancel does nothing; confirming forgets everything and says how many', async () => {
    const api = sitesApi();
    await mount(api);
    await click(byId('pins-forget-all'));
    expect(byId('pins-forget-all-confirmation')!.textContent).toContain(PIN_SITES_TEXT.confirm);
    expect(document.activeElement).toBe(byId('pins-forget-all-cancel'));
    await click(byId('pins-forget-all-cancel'));
    expect(api.pinsResetAll).not.toHaveBeenCalled();
    expect(byId('pins-forget-all-confirmation')).toBeNull();
    // B-M6: the focus goes back to the button that opened the question.
    expect(document.activeElement).toBe(byId('pins-forget-all'));
    // The status region is in the page before any result, so the result is announced.
    expect(byId('pins-forget-all-status')!.getAttribute('role')).toBe('status');
    await click(byId('pins-forget-all'));
    await click(byId('pins-forget-all-confirm'));
    expect(api.pinsResetAll).toHaveBeenCalledTimes(1);
    expect(byId('pins-forget-all-result')!.textContent).toBe('203 versions forgotten.');
    expect(byId('pins-forget-all-status')!.contains(byId('pins-forget-all-result'))).toBe(true);
    expect(api.pinsSites).toHaveBeenCalledTimes(2);
  });

  it('a failed read or a failed forget-all says so', async () => {
    const api = sitesApi({ pinsSites: vi.fn<FirewallApi['pinsSites']>(() => Promise.resolve({ ok: false, error: 'storage' })), pinsResetAll: vi.fn<FirewallApi['pinsResetAll']>(() => Promise.reject(new Error('x'))) });
    await mount(api);
    expect(byId('pin-sites-error')!.textContent).toBe(PIN_SITES_TEXT.failed);
    await click(byId('pins-forget-all'));
    await click(byId('pins-forget-all-confirm'));
    expect(byId('pins-forget-all-result')!.textContent).toBe(PIN_SITES_TEXT.forgetAllFailed);
  });

  it('every string passes the jargon list', () => {
    const strings = Object.values(PIN_SITES_TEXT).map((v) => (typeof v === 'string' ? v : String((v as (n: number) => string)(3))));
    for (const s of strings) for (const j of JARGON) expect(s, `${s} matches ${j}`).not.toMatch(j);
    expect(sizeText(1023)).toBe('1023 bytes');
    expect(sizeText(262_144)).toBe('256 KB');
  });
});

describe('Settings: finding a site and forgetting a long-named tool', () => {
  it('the filter asks the worker for matching sites and narrows the shown rows', async () => {
    const items = [
      { site: 'aaa-0.evil.test', count: 1, bytes: 10, lastPinnedAt: 1 },
      { site: 'my-bank.test', count: 4, bytes: 900, lastPinnedAt: 2 },
    ];
    const api = apiWith();
    api.pinsSites = vi.fn<FirewallApi['pinsSites']>((match) => Promise.resolve({ ok: true, items: items.filter((s) => match === undefined || s.site.includes(match)) }));
    await mount(api);
    expect(all('pin-site-row')).toHaveLength(2);
    await type(byId('pin-sites-filter'), 'BANK');
    expect(api.pinsSites).toHaveBeenLastCalledWith('BANK');
    // The fake filters case-sensitively, the shown rows are narrowed again case ignored.
    expect(all('pin-site-row')).toHaveLength(0);
    expect(byId('pin-sites-empty')!.textContent).toBe(PIN_SITES_TEXT.noMatch);
    await type(byId('pin-sites-filter'), 'bank');
    expect(all('pin-site-row').map((r) => r.querySelector('th')!.textContent)).toEqual(['my-bank.test']);
    await type(byId('pin-sites-filter'), '');
    expect(api.pinsSites).toHaveBeenLastCalledWith(undefined);
    expect(all('pin-site-row')).toHaveLength(2);
  });

  it('Forget on a tool listed under a hashed key forgets that key', async () => {
    const key = `sha256:${'0'.repeat(64)}`;
    const api = apiWith({ ok: true, items: [] }, { ok: true, items: [{ site: 'shop.test', tool: 'n'.repeat(128), key, ownerOrigin: null, pinnedAt: 1 }] });
    await mount(api);
    await click(all('pin-row')[0]!.querySelector('[data-testid="pin-reset"]'));
    expect(api.pinsReset).toHaveBeenCalledWith('shop.test', key);
  });
});

describe('Settings under the organization policy (Task 6)', () => {
  it('session allows are still listed, marked as not used, under disableUserOverride; not otherwise', async () => {
    const api = apiWith({ ok: true, items: ['shop.test|transfer'] });
    await mount(api, { ...viewOf({ advanced: true }, { userRules: true, siteActions: true }), policy: OVERRIDE_OFF });
    expect(all('grant-row')).toHaveLength(1);
    expect(byId('grants-not-used')!.textContent).toBe(NOT_USED_TEXT.grant);
    // Removing one still works (it only makes things stricter).
    expect((byId('grant-revoke') as HTMLButtonElement).disabled).toBe(false);
    render(null, root);
    await mount(apiWith({ ok: true, items: ['shop.test|transfer'] }));
    expect(byId('grants-not-used')).toBeNull();
  });

  it('a typed retention the organization starts to set is not silently lost: the field says so', async () => {
    const api = apiWith();
    const view = viewOf({ advanced: true, logRetentionDays: 30 });
    const write = vi.fn<SectionProps['write']>();
    const props = { api, refresh: async () => undefined, write, readOnly: false, scanTab: null, policy: null };
    await act(async () => {
      render(<SettingsView {...props} view={view} />, root);
    });
    await flush();
    await type(byId('log-retention'), '12');
    await act(async () => {
      render(<SettingsView {...props} view={{ ...view, settings: { ...view.settings, logRetentionDays: 90 }, locks: { ...ALL_UNLOCKED, logRetentionDays: true }, policy: MANAGED }} />, root);
    });
    await flush();
    expect((byId('log-retention') as HTMLInputElement).value).toBe('90');
    expect(byId('log-retention-message')!.textContent).toBe(DRAFT_LOCKED);
    // DRAFT_LOCKED has one style everywhere (Import shows it as an alert too).
    expect(byId('log-retention-message')!.className).toBe('alert');
    expect(write).not.toHaveBeenCalled();
  });

  it('B-M2: the note about a dropped draft goes when the lock lifts', async () => {
    const api = apiWith();
    const view = viewOf({ advanced: true, logRetentionDays: 30 });
    const props = { api, refresh: async () => undefined, write: vi.fn<SectionProps['write']>(), readOnly: false, scanTab: null, policy: null };
    await act(async () => {
      render(<SettingsView {...props} view={view} />, root);
    });
    await flush();
    await type(byId('log-retention'), '12');
    await act(async () => {
      render(<SettingsView {...props} view={{ ...view, locks: { ...ALL_UNLOCKED, logRetentionDays: true }, policy: MANAGED }} />, root);
    });
    await flush();
    expect(byId('log-retention-message')!.textContent).toBe(DRAFT_LOCKED);
    // DRAFT_LOCKED has one style everywhere (Import shows it as an alert too).
    expect(byId('log-retention-message')!.className).toBe('alert');
    await act(async () => {
      render(<SettingsView {...props} view={view} />, root);
    });
    await flush();
    expect(byId('log-retention-message')?.textContent ?? '').toBe('');
  });

  it('a lock arriving over a typed retention shows the organization\'s value even when it equals the stored one, and the note gets the focus (I4, M19)', async () => {
    const api = apiWith();
    const view = viewOf({ advanced: true, logRetentionDays: 30 });
    const props = { api, refresh: async () => undefined, write: vi.fn<SectionProps['write']>(), readOnly: false, scanTab: null, policy: null };
    await act(async () => {
      render(<SettingsView {...props} view={view} />, root);
    });
    await flush();
    await type(byId('log-retention'), '12');
    byId('log-retention')!.focus();
    await act(async () => {
      render(<SettingsView {...props} view={{ ...view, locks: { ...ALL_UNLOCKED, logRetentionDays: true }, policy: MANAGED }} />, root);
    });
    await flush();
    expect((byId('log-retention') as HTMLInputElement).value).toBe('30');
    expect(byId('log-retention-message')!.textContent).toBe(DRAFT_LOCKED);
    // DRAFT_LOCKED has one style everywhere (Import shows it as an alert too).
    expect(byId('log-retention-message')!.className).toBe('alert');
    expect(document.activeElement).toBe(byId('retention')!.querySelector('[data-testid="locked-note"]'));
  });

  it('a lock with nothing typed says nothing', async () => {
    const api = apiWith();
    const view = viewOf({ advanced: true, logRetentionDays: 30 });
    const props = { api, refresh: async () => undefined, write: vi.fn<SectionProps['write']>(), readOnly: false, scanTab: null, policy: null };
    await act(async () => {
      render(<SettingsView {...props} view={view} />, root);
    });
    await act(async () => {
      render(<SettingsView {...props} view={{ ...view, locks: { ...ALL_UNLOCKED, logRetentionDays: true } }} />, root);
    });
    await flush();
    expect(byId('log-retention-message')!.textContent).toBe('');
  });
});
