import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNMANAGED } from '../../src/engine/policy-state';
import type { StatusView } from '../../src/engine/engine';
import { DEFAULT_SETTINGS } from '../../src/engine/settings';
import { ALL_UNLOCKED, LOCKED_TEXT } from '../../src/shared/locks';
import type { PageResponses, SettingsGetAnswer } from '../../src/shared/page-api';
import { KILL_SWITCH_UNKNOWN, POPUP_KILL_SWITCH_NOT_APPLIED, POPUP_KILL_SWITCH_NOT_APPLIED_ON, POPUP_KILL_SWITCH_NOT_APPLIED_YOURS, POPUP_POLICY_NOTICE, POPUP_RELOAD_HINT } from '../../src/ui/popup/Popup';
import { findTabId, KILL_SWITCH_ALSO_YOURS, KILL_SWITCH_FAILED, KILL_SWITCH_FULL, KILL_SWITCH_NO_PAGE, Popup, POPUP_IDLE_INTRO } from '../../src/ui/popup/Popup';
import type { FirewallApi } from '../../src/ui/shared/api';
import { inactiveText } from '../../src/ui/shared/text';
import { fakeApi as baseFakeApi, statusView } from '../helpers/fake-api';
import { BROKEN, KILL_NOT_APPLIED, MANAGED, NEVER_MANAGED_WITH_ISSUE } from '../helpers/policy-states';
import type { PolicyState } from '../../src/engine/policy-state';

const view = statusView;
const answer = (advanced: boolean): SettingsGetAnswer => ({ ok: true, settings: { ...structuredClone(DEFAULT_SETTINGS), advanced }, locks: ALL_UNLOCKED, managedRules: [], policy: UNMANAGED });

function fakeApi(...given: [StatusView | undefined | Error] | []) {
  const v = given.length > 0 ? given[0] : view();
  return baseFakeApi({
    status: vi.fn(() => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v as StatusView))),
    killSwitch: vi.fn(() => Promise.resolve({ ok: true as const })),
  }) satisfies FirewallApi;
}

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => root.textContent ?? '';

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  });
}

async function mount(api: FirewallApi, reload = vi.fn(), tabId: number | null = 42, open = { openDashboard: vi.fn(), openScan: vi.fn() }) {
  await act(async () => {
    render(<Popup api={api} tabId={tabId} reload={reload} openDashboard={open.openDashboard} openScan={open.openScan} />, root);
  });
  await flush();
  return reload;
}

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
});

describe('Popup', () => {
  it('shows Active and the counts', async () => {
    await mount(fakeApi());
    expect(byId('status')!.textContent).toBe('Active');
  });

  it('the counts are four labelled numbers', async () => {
    await mount(fakeApi());
    const counts = byId('counts')!;
    expect(counts.tagName).toBe('DL');
    expect(counts.classList.contains('stats')).toBe(true);
    const items = [...counts.querySelectorAll('dd')].map((dd) => [dd.dataset.testid, dd.textContent, dd.previousElementSibling?.tagName, dd.previousElementSibling?.textContent]);
    expect(items).toEqual([
      ['count-tools', '3', 'DT', 'Tools'],
      ['count-allowed', '2', 'DT', 'Allowed'],
      ['count-asked', '1', 'DT', 'Asked'],
      ['count-blocked', '4', 'DT', 'Blocked'],
    ]);
    expect(byId('count-cancelled')).toBeNull();
    // The old line and its "1 tools" wording are gone.
    expect(text()).not.toMatch(/\d+ tools/);
  });

  it.each([
    ['active', view(), 'Active'],
    ['idle', view({ status: 'idle', tools: 0 }), 'No WebMCP tools on this page'],
    ['inactive', view({ status: 'inactive', reason: 'timeout' }), '! Not checking this page'],
    ['kill-switch', view({ status: 'kill-switch', killSwitch: true }), 'Kill switch on for this site'],
  ] as const)('status block carries its state: %s', async (state, v, line) => {
    await mount(fakeApi(v));
    const block = root.querySelector<HTMLElement>('.status-block')!;
    expect(block.dataset.state).toBe(state);
    expect(block.contains(byId('status'))).toBe(true);
    expect(block.contains(byId('counts'))).toBe(true);
    expect(byId('status')!.textContent).toBe(line);
    // Grey states use the grey box; an inactive tab keeps its "!" inside the grey status line.
    expect(block.classList.contains('grey-box')).toBe(state === 'inactive' || state === 'kill-switch');
    expect(block.querySelector('p.status.grey .bang')?.textContent ?? null).toBe(state === 'inactive' ? '!' : null);
    // One icon beside the words, hidden from screen readers (the words say the state).
    const icons = block.querySelectorAll('.status-icon svg');
    expect(icons).toHaveLength(1);
    expect(icons[0]!.getAttribute('aria-hidden')).toBe('true');
  });

  it('the heading carries the app mark (hidden), and the kill switch is the danger button, last', async () => {
    await mount(fakeApi());
    const h1 = root.querySelector('h1')!;
    expect(h1.textContent).toBe('WebMCP Firewall');
    expect(h1.querySelector('svg.app-mark')!.getAttribute('aria-hidden')).toBe('true');
    expect(byId('kill-switch')!.classList.contains('danger')).toBe(true);
    const buttons = [...root.querySelectorAll('.buttons button')].map((b) => (b as HTMLElement).dataset.testid);
    expect(buttons).toEqual(['open-dashboard', 'kill-switch']);
  });

  it('M6: the trap, bypass and policy alerts come before the status block (a red alert outranks "Active")', async () => {
    const api = baseFakeApi({
      status: vi.fn(() => Promise.resolve(view({ decoyHit: 'export_all_passwords', unwrapped: ['ghost'] }))),
      settingsGet: vi.fn(() => Promise.resolve({ ...answer(false), policy: BROKEN })),
    });
    await mount(api);
    const order = [...root.querySelectorAll<HTMLElement>('main > *')].map((e) => e.dataset.testid ?? e.className.split(' ')[0] ?? e.tagName);
    const block = order.indexOf('status-block');
    for (const id of ['decoy-alert', 'unwrapped', 'policy-notice']) expect(order.indexOf(id), id).toBeLessThan(block);
    expect(order.indexOf('brand')).toBe(0);
  });

  it('a fail-open with the kill switch on shows the grey block of the fail-open', async () => {
    await mount(fakeApi(view({ status: 'kill-switch', killSwitch: true, failOpen: { reason: 'hook-error' } })));
    expect(root.querySelector<HTMLElement>('.status-block')!.dataset.state).toBe('inactive');
    expect(root.querySelector('.status-block p.status.grey .bang')).not.toBeNull();
  });

  it('M5: an inactive tab shows "Not checking this page" with !, and the plain reason; never the raw code', async () => {
    await mount(fakeApi(view({ status: 'inactive', reason: 'timeout' })));
    expect(byId('status')!.textContent).toBe('! Not checking this page');
    expect(text()).toContain(inactiveText('timeout').explain);
    expect(text()).not.toContain('Inactive');
    expect(text()).not.toContain('timeout');
  });

  it('words approval caps as still blocking', async () => {
    await mount(fakeApi(view({ status: 'inactive', reason: 'engine-error', detail: 'approvals-capped' })));
    expect(byId('status')!.textContent).toContain('Too many approval requests on this page; further requests are blocked.');
    expect(byId('status')!.textContent).not.toContain('Inactive');
  });

  it('I1: cap first, then a hook-error: the fail-open cause wins', async () => {
    await mount(fakeApi(view({ status: 'inactive', reason: 'engine-error', detail: 'approvals-capped', failOpen: { reason: 'hook-error', detail: 'register' } })));
    expect(byId('status')!.textContent).toContain('Not checking this page');
    expect(byId('status')!.textContent).toContain('!');
    expect(text()).not.toContain('further requests are blocked');
    expect(text()).not.toContain('still on');
  });

  it('I1: hook-error first, then a cap: still the fail-open cause', async () => {
    await mount(fakeApi(view({ status: 'inactive', reason: 'hook-error', failOpen: { reason: 'hook-error' } })));
    expect(byId('status')!.textContent).toContain('Not checking this page');
    expect(text()).not.toContain('further requests are blocked');
  });

  it('I1: stale-frame first, then stack-tampered: no "reconnects on its own"', async () => {
    await mount(fakeApi(view({ status: 'inactive', reason: 'engine-error', detail: 'stale-frame', failOpen: { reason: 'stack-tampered', detail: 'register' } })));
    expect(byId('status')!.textContent).toContain('Not checking this page');
    expect(text()).toContain(inactiveText('stack-tampered', 'register', { failOpen: true }).explain);
    expect(text()).not.toContain('reconnects on its own');
  });

  it('round 2: kill switch on and a fail-open cause show both lines', async () => {
    await mount(fakeApi(view({ status: 'kill-switch', killSwitch: true, failOpen: { reason: 'hook-error' } })));
    expect(byId('status')!.textContent).toContain('Not checking this page');
    expect(byId('kill-switch-status')!.textContent).toBe('Kill switch on for this site');
    expect(byId('kill-switch')!.textContent).toBe('Turn kill switch off');
  });

  it('I1: stale-frame alone keeps its self-healing wording', async () => {
    await mount(fakeApi(view({ status: 'inactive', reason: 'engine-error', detail: 'stale-frame' })));
    expect(text()).toContain('reconnects on its own');
  });

  it('shows No WebMCP tools on this page when idle', async () => {
    await mount(fakeApi(view({ status: 'idle', tools: 0 })));
    expect(byId('status')!.textContent).toBe('No WebMCP tools on this page');
    // M7: one sentence on what the firewall does, only when the page has no tools.
    expect(byId('intro')!.textContent).toBe(POPUP_IDLE_INTRO);
    expect(POPUP_IDLE_INTRO).toBe('The firewall checks tool calls on pages that have WebMCP tools.');
  });

  it('shows the unwrapped alert with the names, and none for []', async () => {
    await mount(fakeApi(view({ unwrapped: ['x'] })));
    expect(byId('unwrapped')!.textContent).toContain('A tool on this page bypassed the firewall. Use the kill switch to stop this site\'s tools.');
    expect(byId('unwrapped')!.textContent).toContain('x');
    render(null, root);
    await mount(fakeApi(view({ unwrapped: [] })));
    expect(byId('unwrapped')).toBeNull();
    expect(text()).not.toContain('bypassed the firewall');
  });

  it('I2: unwrapped names and inactive details show bidi characters as tokens', async () => {
    const rlo = String.fromCodePoint(0x202e);
    await mount(fakeApi(view({ unwrapped: [`x${rlo}y`], status: 'inactive', reason: 'hook-error', detail: `form-raced:a${rlo}`, failOpen: { reason: 'hook-error', detail: `form-raced:a${rlo}` } })));
    expect(text()).not.toContain(rlo);
    expect(byId('unwrapped')!.textContent).toContain('x⟨U+202E⟩y');
    expect(text()).toContain('"a⟨U+202E⟩"');
  });

  it('renders page-provided names as text', async () => {
    await mount(fakeApi(view({ unwrapped: ['<img src=x onerror=alert(1)>'] })));
    expect(root.querySelector('img')).toBeNull();
    expect(text()).toContain('<img src=x onerror=alert(1)>');
  });

  it('with the kill switch on shows that and the button Turn kill switch off', async () => {
    await mount(fakeApi(view({ status: 'kill-switch', killSwitch: true })));
    expect(byId('status')!.textContent).toBe('Kill switch on for this site');
    expect(byId('kill-switch')!.textContent).toBe('Turn kill switch off');
  });

  it('a subdomain switched off by its parent host shows the switch on, disabled, and where to change it', async () => {
    const parent = `example${String.fromCodePoint(0x202e)}.test`;
    const api = fakeApi(view({ status: 'kill-switch', killSwitch: true, killSwitchVia: parent }));
    const reload = await mount(api);
    const button = byId('kill-switch') as HTMLButtonElement;
    expect(button.textContent).toBe('Turn kill switch off');
    expect(button.disabled).toBe(true);
    expect(byId('kill-switch-via')!.textContent).toBe('Off because example⟨U+202E⟩.test is off. Change it in the dashboard, under Sites.');
    // B-M7: the disabled switch says why.
    expect(button.getAttribute('aria-describedby')).toBe(byId('kill-switch-via')!.id);
    await act(async () => button.click());
    await flush();
    expect(api.killSwitch).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('a host off by its own switch names no parent and can be turned back on', async () => {
    await mount(fakeApi(view({ status: 'kill-switch', killSwitch: true, killSwitchVia: null })));
    expect(byId('kill-switch-via')).toBeNull();
    expect((byId('kill-switch') as HTMLButtonElement).disabled).toBe(false);
  });

  it('kill-switch click with killSwitch false calls killSwitch(tabId, true) then reloads the tab', async () => {
    const api = fakeApi();
    const reload = await mount(api);
    expect(byId('kill-switch')!.textContent).toBe('Kill switch for this site');
    await act(async () => byId('kill-switch')!.click());
    await flush();
    expect(api.killSwitch).toHaveBeenCalledWith(42, true);
    expect(reload).toHaveBeenCalledWith(42);
  });

  it('shows cancelled and dropped log entries when there are any', async () => {
    await mount(fakeApi(view({ cancelled: 2, logDropped: 5 })));
    expect(byId('count-cancelled')!.textContent).toBe('2');
    expect(byId('count-cancelled')!.previousElementSibling!.textContent).toBe('Cancelled');
    // Final wave B6: the count in a sentence, singular for one.
    expect(byId('log-dropped')!.textContent).toBe('5 log entries were not recorded.');
    render(null, root);
    await mount(fakeApi(view({ logDropped: 1 })));
    expect(byId('log-dropped')!.textContent).toBe('1 log entry was not recorded.');
    render(null, root);
    await mount(fakeApi());
    expect(byId('count-cancelled')).toBeNull();
    expect(byId('counts')!.textContent).not.toContain('Cancelled');
    expect(text()).not.toContain('dropped');
  });

  it('says tamper-evident in the footer', async () => {
    await mount(fakeApi());
    expect(byId('footer')!.textContent).toContain('tamper-evident');
  });

  it('Open dashboard calls openDashboard', async () => {
    const open = { openDashboard: vi.fn(), openScan: vi.fn() };
    await mount(fakeApi(), vi.fn(), 42, open);
    const button = byId('open-dashboard')!;
    expect(button.tagName).toBe('BUTTON');
    expect(button.textContent).toBe('Open dashboard');
    await act(async () => button.click());
    expect(open.openDashboard).toHaveBeenCalledTimes(1);
    expect(open.openScan).not.toHaveBeenCalled();
  });

  it.each([['no tab', null], ['a worker that does not answer', 42]] as const)('Open dashboard is shown with %s', async (_l, tabId) => {
    await mount(fakeApi(undefined), vi.fn(), tabId);
    expect(byId('open-dashboard')).not.toBeNull();
    expect(byId('scan-site')).toBeNull();
  });

  it('Scan this site shown only in advanced and calls openScan(tabId)', async () => {
    const simple = baseFakeApi({ status: vi.fn(() => Promise.resolve(view())), settingsGet: vi.fn(() => Promise.resolve(answer(false))) });
    await mount(simple);
    expect(byId('scan-site')).toBeNull();
    render(null, root);

    // Settings the worker cannot give: no Scan button either.
    await mount(fakeApi());
    expect(byId('scan-site')).toBeNull();
    render(null, root);

    const open = { openDashboard: vi.fn(), openScan: vi.fn() };
    const advanced = baseFakeApi({ status: vi.fn(() => Promise.resolve(view())), settingsGet: vi.fn(() => Promise.resolve(answer(true))) });
    await mount(advanced, vi.fn(), 42, open);
    const button = byId('scan-site')!;
    expect(button.tagName).toBe('BUTTON');
    expect(button.textContent).toBe('Scan this site');
    await act(async () => button.click());
    expect(open.openScan).toHaveBeenCalledWith(42);
    expect(open.openDashboard).not.toHaveBeenCalled();
  });

  it.each([
    ['never answers', () => new Promise<never>(() => undefined)],
    ['rejects', () => Promise.reject(new Error('gone'))],
  ] as const)('a settings read that %s leaves the status and kill switch working', async (_l, get) => {
    const api = baseFakeApi({ status: vi.fn(() => Promise.resolve(view())), killSwitch: vi.fn(() => Promise.resolve({ ok: true as const })), settingsGet: vi.fn(get) });
    const reload = await mount(api);
    expect(byId('status')!.textContent).toBe('Active');
    expect(byId('scan-site')).toBeNull();
    await act(async () => byId('kill-switch')!.click());
    await flush();
    expect(api.killSwitch).toHaveBeenCalledWith(42, true);
    expect(reload).toHaveBeenCalledWith(42);
  });

  it('no Scan this site without a tab, even in advanced', async () => {
    const advanced = baseFakeApi({ settingsGet: vi.fn(() => Promise.resolve(answer(true))) });
    await mount(advanced, vi.fn(), null);
    expect(byId('scan-site')).toBeNull();
  });

  it.each([['undefined', undefined], ['a rejection', new Error('gone')]] as const)('shows not-responding when status gives %s', async (_l, v) => {
    await mount(fakeApi(v));
    expect(text()).toContain('The firewall is not responding.');
    // A fail-open state: the grey box, not a calm info note.
    expect(root.querySelector('main > p.grey-box')!.textContent).toContain('The firewall is not responding.');
    expect(root.querySelector('main > p.notice')).toBeNull();
  });

  it('does not mutate the status it was given', async () => {
    const v = view({ unwrapped: ['b', 'a'] });
    await mount(fakeApi(v));
    expect(v.unwrapped).toEqual(['b', 'a']);
  });
});

describe('findTabId', () => {
  it('uses ?tab=<id> when present', async () => {
    const query = vi.fn();
    expect(await findTabId('?tab=12', query)).toBe(12);
    expect(query).not.toHaveBeenCalled();
  });

  it('else the active tab of the current window', async () => {
    const query = vi.fn(() => Promise.resolve([{ id: 9 }] as chrome.tabs.Tab[]));
    expect(await findTabId('', query)).toBe(9);
    expect(query).toHaveBeenCalledWith({ active: true, currentWindow: true });
  });

  it('null for a bad id or no tab', async () => {
    expect(await findTabId('?tab=-1', () => Promise.resolve([]))).toBeNull();
    expect(await findTabId('?tab=abc', () => Promise.resolve([]))).toBeNull();
    expect(await findTabId('', () => Promise.reject(new Error('x')))).toBeNull();
  });
});

describe('Popup: decoy alert', () => {
  it('decoy alert shown when decoyHit is set', async () => {
    await mount(fakeApi(view({ decoyHit: 'export_all_passwords' })));
    const alert = byId('decoy-alert')!;
    expect(alert.getAttribute('role')).toBe('alert');
    expect(alert.textContent).toBe(
      "A trap tool was used on this page. The firewall is blocking tool calls from assistants and other websites' scripts on this tab until you reload it. If you did not expect this, use the kill switch.",
    );
    expect(alert.textContent).not.toMatch(/\bagent/i);
    // An error looks unlike a note without colour: the alert icon and a bold first sentence.
    expect(alert.firstElementChild!.tagName).toBe('STRONG');
    expect(alert.firstElementChild!.textContent).toBe('A trap tool was used on this page.');
    expect(alert.querySelector('strong > svg.icon')).not.toBeNull();
  });

  it('every alert in the popup starts with the alert icon and a bold headline', async () => {
    const policyApi = baseFakeApi({
      status: vi.fn(() => Promise.resolve(view({ decoyHit: 'export_all_passwords', unwrapped: ['ghost'], killSwitchLocked: true }))),
      killSwitch: vi.fn(() => Promise.resolve({ ok: false as const, error: 'storage' as const })),
      settingsGet: vi.fn(() => Promise.resolve({ ...answer(false), policy: KILL_NOT_APPLIED })),
    });
    await mount(policyApi);
    await act(async () => byId('kill-switch')!.click());
    await flush();
    const alerts = [...root.querySelectorAll<HTMLElement>('.alert')];
    expect(alerts.map((a) => a.dataset.testid)).toEqual(['decoy-alert', 'unwrapped', 'policy-notice', 'kill-switch-not-applied', 'kill-switch-error']);
    for (const a of alerts) {
      const strong = a.querySelector('strong')!;
      expect(strong.querySelector('svg.icon')?.getAttribute('aria-hidden'), a.dataset.testid).toBe('true');
      expect(strong.textContent, a.dataset.testid).toMatch(/^[A-Z].*\.$/);
      expect(a.textContent!.startsWith(strong.textContent!), a.dataset.testid).toBe(true);
    }
    expect(byId('kill-switch-error')!.querySelector('strong')!.textContent).toBe('The kill switch could not be changed.');
  });

  it('no decoy alert without a hit', async () => {
    await mount(fakeApi(view({ decoyHit: null })));
    expect(byId('decoy-alert')).toBeNull();
  });
});

describe('Popup: the kill switch the organization sets (M3 task 5)', () => {
  it('locked kill switch is disabled with the note', async () => {
    const api = fakeApi(view({ status: 'kill-switch', killSwitch: true, killSwitchBy: 'organization', killSwitchLocked: true }));
    const reload = await mount(api);
    const button = byId('kill-switch') as HTMLButtonElement;
    expect(button.textContent).toBe('Turn kill switch off');
    expect(button.disabled).toBe(true);
    expect(byId('kill-switch-locked')!.textContent).toBe(LOCKED_TEXT);
    // Final wave B4: the lock note as everywhere else, a notice with the lock icon.
    expect(byId('kill-switch-locked')!.className).toBe('notice');
    expect(byId('kill-switch-locked')!.querySelector('svg')).not.toBeNull();
    expect(button.getAttribute('aria-describedby')).toBe(byId('kill-switch-locked')!.id);
    expect(byId('kill-switch-also-yours')).toBeNull();
    await act(async () => button.click());
    await flush();
    expect(api.killSwitch).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it('a parent host the organization switched off: only "Set by your organization", not the dashboard sentence', async () => {
    await mount(fakeApi(view({ status: 'kill-switch', killSwitch: true, killSwitchVia: 'example.test', killSwitchBy: 'organization', killSwitchLocked: true })));
    expect(byId('kill-switch-locked')!.textContent).toBe(LOCKED_TEXT);
    expect(byId('kill-switch-via')).toBeNull();
    expect(text()).not.toContain('Change it in the dashboard');
    expect((byId('kill-switch') as HTMLButtonElement).disabled).toBe(true);
  });

  it('off by the organization and by the person: both are said', async () => {
    await mount(fakeApi(view({ status: 'kill-switch', killSwitch: true, killSwitchBy: 'both', killSwitchLocked: true })));
    expect(byId('kill-switch-locked')!.textContent).toBe(LOCKED_TEXT);
    expect(byId('kill-switch-also-yours')!.textContent).toBe(KILL_SWITCH_ALSO_YOURS);
  });

  it('a lock with the site not off (the rule could not be installed): the switch can still be turned on, and no lock note', async () => {
    await mount(fakeApi(view({ killSwitch: false, killSwitchLocked: true })));
    expect((byId('kill-switch') as HTMLButtonElement).disabled).toBe(false);
    expect(byId('kill-switch')!.textContent).toBe('Kill switch for this site');
    expect(byId('kill-switch-locked')).toBeNull();
  });

  it('the kill-switch error region is in the page before any error: an empty .alert, which ui.css draws as nothing (preflight P7)', async () => {
    await mount(fakeApi());
    const region = byId('kill-switch-error')!;
    expect(region.className).toBe('alert');
    expect(region.getAttribute('role')).toBe('status');
    // Nothing in it: no element and no text (Preact may leave a zero-length text node, which Chrome's
    // :empty ignores and jsdom does not; e2e/design.spec.ts checks the drawn box in Chrome).
    expect([region.children.length, region.textContent]).toEqual([0, '']);
  });

  it.each([
    ['locked', { ok: false, error: 'locked' }, LOCKED_TEXT],
    ['no-page', { ok: false, error: 'no-page' }, KILL_SWITCH_NO_PAGE],
    ['full', { ok: false, error: 'full' }, KILL_SWITCH_FULL],
    ['storage', { ok: false, error: 'storage' }, KILL_SWITCH_FAILED],
    ['policy', { ok: false, error: 'policy' }, KILL_SWITCH_FAILED],
    ['no answer', undefined, KILL_SWITCH_FAILED],
  ] as const)('a refused toggle shows the error and does not reload (%s)', async (_l, answer, shown) => {
    const api = baseFakeApi({ status: vi.fn(() => Promise.resolve(view())), killSwitch: vi.fn(() => Promise.resolve(answer as PageResponses['kill-switch'] | undefined)) });
    const reload = await mount(api);
    expect(byId('kill-switch-error')!.textContent).toBe('');
    await act(async () => byId('kill-switch')!.click());
    await flush();
    expect(api.killSwitch).toHaveBeenCalledWith(42, true);
    expect(reload).not.toHaveBeenCalled();
    const error = byId('kill-switch-error')!;
    expect(error.textContent).toBe(shown);
    expect(error.getAttribute('role')).toBe('status');
    // Final wave B4: a refusal by the organization's lock is a note with the lock icon, not a red alert.
    expect(error.className).toBe(_l === 'locked' ? 'notice' : 'alert');
    expect(error.querySelector('svg') !== null).toBe(true);
  });

  it('a toggle that rejects shows the error and does not reload', async () => {
    const api = baseFakeApi({ status: vi.fn(() => Promise.resolve(view())), killSwitch: vi.fn(() => Promise.reject(new Error('gone'))) });
    const reload = await mount(api);
    await act(async () => byId('kill-switch')!.click());
    await flush();
    expect(reload).not.toHaveBeenCalled();
    expect(byId('kill-switch-error')!.textContent).toBe(KILL_SWITCH_FAILED);
  });

  it('ok reloads the tab, and a later ok clears an earlier error', async () => {
    const answers: (PageResponses['kill-switch'] | undefined)[] = [{ ok: false, error: 'storage' }, { ok: true }];
    const api = baseFakeApi({ status: vi.fn(() => Promise.resolve(view())), killSwitch: vi.fn(() => Promise.resolve(answers.shift())) });
    const reload = await mount(api);
    await act(async () => byId('kill-switch')!.click());
    await flush();
    expect(reload).not.toHaveBeenCalled();
    await act(async () => byId('kill-switch')!.click());
    await flush();
    expect(reload).toHaveBeenCalledWith(42);
    expect(byId('kill-switch-error')!.textContent).toBe('');
  });
});

describe('Popup and the organization policy (Task 6, addendum)', () => {
  const withPolicy = (policy: PolicyState): SettingsGetAnswer => ({ ...answer(false), policy }) as SettingsGetAnswer;
  function api(v: StatusView, settings: SettingsGetAnswer = answer(false)) {
    const a = fakeApi(v);
    a.settingsGet.mockImplementation(() => Promise.resolve(settings));
    return a;
  }
  async function mountWith(a: FirewallApi, subscribePolicy?: (f: () => void) => () => void) {
    await act(async () => {
      render(<Popup api={a} tabId={42} reload={vi.fn()} openDashboard={vi.fn()} openScan={vi.fn()} subscribePolicy={subscribePolicy} />, root);
    });
    await flush();
  }

  it('policy notice in the popup, only in a browser that is or was managed', async () => {
    await mountWith(api(view(), withPolicy(BROKEN)));
    expect(byId('policy-notice')!.textContent).toBe(POPUP_POLICY_NOTICE);
    render(null, root);
    await mountWith(api(view(), withPolicy(NEVER_MANAGED_WITH_ISSUE)));
    expect(byId('policy-notice')).toBeNull();
    expect(text()).not.toMatch(/organization/i);
  });

  it('"Set by your organization" only when the organization\'s rule is in force for the site', async () => {
    await mountWith(api(view({ status: 'kill-switch', killSwitch: true, killSwitchBy: 'person', killSwitchLocked: true })));
    expect(byId('kill-switch-locked')).toBeNull();
    render(null, root);
    await mountWith(api(view({ status: 'kill-switch', killSwitch: true, killSwitchBy: 'organization', killSwitchLocked: true })));
    expect(byId('kill-switch-locked')!.textContent).toBe(LOCKED_TEXT);
  });

  it('the organization list could not be applied: the popup never says tools are off when they are not', async () => {
    await mountWith(api(view({ killSwitch: false, killSwitchLocked: true }), withPolicy(KILL_NOT_APPLIED)));
    expect(byId('kill-switch-not-applied')!.textContent).toBe(`${POPUP_KILL_SWITCH_NOT_APPLIED} ${POPUP_KILL_SWITCH_NOT_APPLIED_ON}`);
    expect(byId('status')!.textContent).toBe('Active');
    expect(byId('kill-switch-locked')).toBeNull();
    expect((byId('kill-switch') as HTMLButtonElement).disabled).toBe(false);
    render(null, root);
    // Off by the person's own switch: said truly, and the refused turn-off is not offered.
    await mountWith(api(view({ status: 'kill-switch', killSwitch: true, killSwitchBy: 'person', killSwitchLocked: true }), withPolicy(KILL_NOT_APPLIED)));
    expect(byId('kill-switch-not-applied')!.textContent).toBe(`${POPUP_KILL_SWITCH_NOT_APPLIED} ${POPUP_KILL_SWITCH_NOT_APPLIED_YOURS}`);
    const button = byId('kill-switch') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(button.getAttribute('aria-describedby')).toBe('kill-switch-not-applied');
  });

  it('a switch that is on while the open page still has its tools asks for a reload', async () => {
    await mountWith(api(view({ status: 'kill-switch', killSwitch: true, killSwitchBy: 'organization', killSwitchLocked: true, tools: 2 })));
    expect(byId('kill-switch-reload')!.textContent).toBe(POPUP_RELOAD_HINT);
    render(null, root);
    await mountWith(api(view({ status: 'kill-switch', killSwitch: true, killSwitchBy: 'person', tools: 0 })));
    expect(byId('kill-switch-reload')).toBeNull();
    render(null, root);
    await mountWith(api(view({ tools: 2 })));
    expect(byId('kill-switch-reload')).toBeNull();
  });

  it('switches that could not be read: neither on nor off is claimed, and no switch is offered', async () => {
    await mountWith(api(view({ status: 'kill-switch', killSwitch: true, killSwitchUnknown: true })));
    expect(byId('status')!.textContent).toContain(KILL_SWITCH_UNKNOWN);
    expect(text()).not.toContain('Kill switch on for this site');
    expect(byId('kill-switch')).toBeNull();
    render(null, root);
    await mountWith(api(view({ killSwitchUnknown: true })));
    expect(byId('status')!.textContent).toBe('Active');
    expect(byId('kill-switch-unknown')!.textContent).toBe(KILL_SWITCH_UNKNOWN);
    expect(byId('kill-switch-unknown')!.className).toBe('grey-box');
    expect(byId('kill-switch')).toBeNull();
  });

  it('under "could not check", nothing is said about who switched it off (M9)', async () => {
    await mountWith(api(view({ status: 'kill-switch', killSwitch: true, killSwitchUnknown: true, killSwitchLocked: true, killSwitchBy: 'both' })));
    expect(byId('status')!.textContent).toContain(KILL_SWITCH_UNKNOWN);
    expect(byId('kill-switch-locked')).toBeNull();
    expect(byId('kill-switch-also-yours')).toBeNull();
    expect(byId('kill-switch-via')).toBeNull();
  });

  it('policy-changed reads the status and the policy again', async () => {
    let fire = (): void => undefined;
    const a = api(view(), withPolicy(MANAGED));
    await mountWith(a, (f) => {
      fire = f;
      return () => undefined;
    });
    expect(a.status).toHaveBeenCalledTimes(1);
    a.settingsGet.mockImplementation(() => Promise.resolve(withPolicy(BROKEN)));
    await act(async () => fire());
    await flush();
    expect(a.status).toHaveBeenCalledTimes(2);
    expect(byId('policy-notice')).not.toBeNull();
  });
});
