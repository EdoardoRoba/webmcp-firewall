import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogEvent, LogPage } from '../../src/engine/log';
import { DEFAULT_SETTINGS, type Settings, type WriteResult } from '../../src/engine/settings';
import { ALL_UNLOCKED, type Locks } from '../../src/shared/locks';
import type { PageResponses, SettingsGetAnswer, SettingsView, SiteSummary } from '../../src/shared/page-api';
import { Dashboard, SectionView, type Section, type SectionProps } from '../../src/ui/dashboard/Dashboard';
import { SITES_TEXT } from '../../src/ui/dashboard/Sites';
import type { FirewallApi } from '../../src/ui/shared/api';
import { LIST_FAILED } from '../../src/ui/shared/plain';
import { fakeApi } from '../helpers/fake-api';

const settings = (over: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), rev: 7, ...over });
const ok = (over: Partial<Settings> = {}, locks: Locks = ALL_UNLOCKED): SettingsGetAnswer => ({ ok: true, settings: settings(over), locks, managedRules: [] });
const site = (s: string, over: Partial<SiteSummary> = {}): SiteSummary => ({ site: s, host: s.replace(/:\d+$/, ''), killSwitch: false, killSwitchLocked: false, action: null, pins: 2, lastSeen: 5, ...over });
const sites = (...items: SiteSummary[]): PageResponses['sites-list'] => ({ ok: true, items });
const page = (...events: LogEvent[]): LogPage => ({ events: events.map((e, i) => ({ seq: i + 1, ...e })), next: null, scanned: events.length, scanCapped: false });
const block = (over: Partial<Extract<LogEvent, { type: 'verdict' }>> = {}): LogEvent => ({
  type: 'verdict',
  t: Date.UTC(2026, 11, 12, 10, 30),
  tabId: 3,
  origin: 'https://shop.test',
  callId: 'c1',
  outcome: 'block',
  findings: [{ kind: 'taint', reason: 'page says <i>hi</i>' }],
  decidedBy: 'preset',
  reason: 'page reason',
  tool: 'transfer',
  tid: 't1',
  ...over,
});

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const row = (s: string) => root.querySelector<HTMLElement>(`[data-testid="site-row"][data-site="${s}"]`);
const inRow = <T extends HTMLElement>(s: string, id: string) => row(s)!.querySelector<T>(`[data-testid="${id}"]`)!;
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

async function choose(select: HTMLSelectElement, value: string) {
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
}

/** The dashboard on a section, with a settings write that answers `writeAnswer` (default: ok with the patch applied). */
async function mount(over: Partial<{ [K in keyof FirewallApi]: unknown }> = {}, section: Section = 'overview', answer: SettingsGetAnswer = ok()) {
  const api = fakeApi({
    settingsGet: vi.fn<FirewallApi['settingsGet']>(() => Promise.resolve(answer)),
    settingsWrite: vi.fn<FirewallApi['settingsWrite']>((rev, patch) => Promise.resolve({ ok: true, settings: { ...(answer as { settings: Settings }).settings, ...patch, rev: rev + 1 } } as WriteResult)),
    logPage: vi.fn<FirewallApi['logPage']>(() => Promise.resolve(page())),
    sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites())),
    ...(over as object),
  });
  await act(async () => {
    render(<Dashboard api={api} initial={{ section, scanTab: null }} download={vi.fn()} />, root);
  });
  await flush();
  return api;
}

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
});

describe('Overview: protection level', () => {
  it('shows the three levels with the current one checked', async () => {
    await mount();
    expect(root.querySelector('[data-testid="preset"] legend')!.textContent).toBe('Protection level');
    expect(byId('preset-relaxed')!.closest('label')!.textContent).toContain('Relaxed: fewer questions');
    expect(byId('preset-balanced')!.closest('label')!.textContent).toContain('Balanced: recommended');
    expect(byId('preset-strict')!.closest('label')!.textContent).toContain('Strict: asks before any change');
    expect((byId('preset-balanced') as HTMLInputElement).checked).toBe(true);
  });

  it('choosing Strict writes the preset', async () => {
    const api = await mount();
    await click(byId('preset-strict'));
    expect(api.settingsWrite).toHaveBeenCalledTimes(1);
    expect(api.settingsWrite).toHaveBeenCalledWith(7, { preset: 'strict' });
    expect((byId('preset-strict') as HTMLInputElement).checked).toBe(true);
  });

  it('a refused write leaves the previous level on screen', async () => {
    const api = await mount({ settingsWrite: vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'storage' })) });
    await click(byId('preset-strict'));
    expect(api.settingsWrite).toHaveBeenCalledTimes(1);
    expect((byId('preset-balanced') as HTMLInputElement).checked).toBe(true);
    expect((byId('preset-strict') as HTMLInputElement).checked).toBe(false);
    expect(byId('write-error')).not.toBeNull();
    // A second failure (same notice, no other change) still puts the level back.
    await click(byId('preset-relaxed'));
    expect((byId('preset-balanced') as HTMLInputElement).checked).toBe(true);
    expect((byId('preset-relaxed') as HTMLInputElement).checked).toBe(false);
  });

  it('preset locked shows the note and the radios are disabled', async () => {
    const api = await mount({}, 'overview', ok({}, { ...ALL_UNLOCKED, preset: true }));
    const preset = byId('preset')!;
    expect(preset.closest('.locked')!.querySelector('[data-testid="locked-note"]')!.textContent).toBe('Set by your organization');
    for (const p of ['relaxed', 'balanced', 'strict']) expect((byId(`preset-${p}`) as HTMLInputElement).matches(':disabled')).toBe(true);
    await click(byId('preset-strict'));
    expect(api.settingsWrite).not.toHaveBeenCalled();
  });
});

describe('Overview: recent blocks', () => {
  it('recent blocks asks for one page of 20', async () => {
    const api = await mount();
    expect(api.logPage).toHaveBeenCalledTimes(1);
    expect(api.logPage).toHaveBeenCalledWith({ outcome: 'block', pageSize: 20 });
  });

  it('an empty list says so', async () => {
    await mount();
    expect(byId('recent-blocks')).not.toBeNull();
    expect(text()).toContain('Recent blocks');
    expect(text()).toContain('Nothing was blocked recently.');
    expect(all('recent-block')).toHaveLength(0);
  });

  it('recent block shows plain text and the tool name as text', async () => {
    await mount({ logPage: vi.fn<FirewallApi['logPage']>(() => Promise.resolve(page(block({ tool: '<b>x</b>' })))) });
    const [item] = all('recent-block');
    expect(item).toBeDefined();
    expect(item!.textContent).toContain('Blocked because it copied instructions from the page.');
    expect(item!.querySelector('[data-testid="recent-tool"]')!.textContent).toBe('<b>x</b>');
    expect(item!.querySelector('b')).toBeNull();
    expect(item!.querySelector('[data-testid="recent-site"]')!.textContent).toBe('shop.test');
    expect(item!.querySelector('time')!.textContent).not.toBe('');
    // The page's own reasons are never shown.
    expect(item!.textContent).not.toContain('page says');
    expect(item!.textContent).not.toContain('page reason');
    expect(text()).not.toContain('Nothing was blocked recently.');
  });

  it('a row without a tool name, a compact row, and a row with no site', async () => {
    const compact: LogEvent = { type: 'verdict-compact', t: 2, tabId: 1, origin: null, callId: 'c2', tool: 'refund', caller: 'external', outcome: 'block', decidedBy: 'timeout', tid: 't2' };
    await mount({ logPage: vi.fn<FirewallApi['logPage']>(() => Promise.resolve(page(block({ tool: undefined, decidedBy: 'person' }), compact))) });
    const items = all('recent-block');
    expect(items).toHaveLength(2);
    expect(items[0]!.querySelector('[data-testid="recent-tool"]')!.textContent).toBe('a tool');
    expect(items[0]!.textContent).toContain('Blocked because you said no.');
    expect(items[1]!.querySelector('[data-testid="recent-tool"]')!.textContent).toBe('refund');
    expect(items[1]!.querySelector('[data-testid="recent-site"]')!.textContent).toBe('an unknown site');
    expect(items[1]!.textContent).toContain('Blocked because nobody answered within 2 minutes.');
  });

  it('only blocks are listed', async () => {
    await mount({ logPage: vi.fn<FirewallApi['logPage']>(() => Promise.resolve(page(block({ outcome: 'ask' }), { type: 'kill-switch', t: 1, tabId: null, origin: null, site: 'x.test', on: true }))) });
    expect(all('recent-block')).toHaveLength(0);
  });

  it('a hostile tool name renders inert, visible and cut', async () => {
    const hostile = '‮evil​<img src=x onerror=alert(1)>' + 'A'.repeat(10_000);
    await mount({ logPage: vi.fn<FirewallApi['logPage']>(() => Promise.resolve(page(block({ tool: hostile, origin: 'https://‮shop.test' })))) });
    const tool = root.querySelector('[data-testid="recent-tool"]')!;
    expect(tool.textContent).not.toContain('‮');
    expect(tool.textContent).not.toContain('​');
    expect(tool.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(tool.textContent!.length).toBeLessThan(700);
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('[data-testid="recent-site"]')!.textContent).not.toContain('‮');
  });

  it('a failed read shows a failure, not an empty list, and Try again reads again', async () => {
    const logPage = vi.fn<FirewallApi['logPage']>().mockResolvedValueOnce(null).mockResolvedValueOnce(page(block()));
    await mount({ logPage });
    expect(text()).toContain(LIST_FAILED);
    expect(text()).not.toContain('Nothing was blocked recently.');
    expect(byId('recent-error')!.getAttribute('role')).toBe('alert');
    await click(byId('recent-retry'));
    expect(logPage).toHaveBeenCalledTimes(2);
    expect(all('recent-block')).toHaveLength(1);
    expect(text()).not.toContain(LIST_FAILED);
  });

  it('a rejected or missing answer is a failure too', async () => {
    await mount({ logPage: vi.fn<FirewallApi['logPage']>(() => Promise.reject(new Error('gone'))) });
    expect(text()).toContain(LIST_FAILED);
    render(null, root);
    await mount({ logPage: vi.fn<FirewallApi['logPage']>(() => Promise.resolve(undefined)) });
    expect(text()).toContain(LIST_FAILED);
  });
});

describe('Sites', () => {
  it('one row per site, with a header row', async () => {
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test'), site('b.test:8080')))) }, 'sites');
    expect(byId('sites')).not.toBeNull();
    expect(all('site-row').map((r) => r.getAttribute('data-site'))).toEqual(['a.test', 'b.test:8080']);
    const headers = [...root.querySelectorAll('thead th')].map((th) => th.textContent);
    expect(headers).toEqual(['Site', 'Tools on', 'For this site']);
    expect(row('b.test:8080')!.querySelector('th[scope="row"]')!.textContent).toBe('b.test:8080');
    expect(inRow<HTMLInputElement>('a.test', 'site-tools-on').checked).toBe(true);
    expect(inRow('a.test', 'site-tools-on').closest('label')!.textContent).toContain('Tools on');
    expect(row('b.test:8080')!.textContent).toContain(SITES_TEXT.killHelp('b.test'));
    expect(SITES_TEXT.killHelp('b.test')).toBe('Turning this off hides every tool on b.test from all agents after a reload; it applies to every port of b.test.');
    const select = inRow<HTMLSelectElement>('a.test', 'site-action');
    expect([...select.options].map((o) => o.textContent)).toEqual(['Normal', "Don't ask me", 'Always ask', 'Block all tools']);
    expect(select.value).toBe('');
    expect(root.querySelector(`label[for="${select.id}"]`)!.textContent).toBe('For this site');
    expect(document.getElementById(select.getAttribute('aria-describedby')!)!.textContent).toContain("never lets through what the firewall blocks");
  });

  it('an empty list says so; a failed list says it failed, and Try again reads again', async () => {
    await mount({}, 'sites');
    expect(text()).toContain('No sites yet.');
    render(null, root);
    const sitesList = vi.fn<FirewallApi['sitesList']>().mockResolvedValueOnce({ ok: false, error: 'storage' }).mockResolvedValueOnce(sites(site('a.test')));
    await mount({ sitesList }, 'sites');
    expect(text()).toContain(LIST_FAILED);
    expect(text()).not.toContain('No sites yet.');
    expect(byId('sites-error')!.getAttribute('role')).toBe('alert');
    await click(byId('sites-retry'));
    expect(all('site-row')).toHaveLength(1);
    expect(text()).not.toContain(LIST_FAILED);
  });

  it('a missing or rejected answer is a failure', async () => {
    for (const answer of [() => Promise.resolve(undefined), () => Promise.reject(new Error('x')), () => Promise.resolve({ ok: false, error: 'policy' } as const)]) {
      await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(answer) }, 'sites');
      expect(text()).toContain(LIST_FAILED);
      render(null, root);
    }
  });

  it('a truncated list says how many are shown', async () => {
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve({ ok: true, items: [site('a.test'), site('b.test')], truncated: true })) }, 'sites');
    expect(byId('sites-truncated')!.textContent).toBe('Showing the first 2 sites.');
  });

  it('the select shows the setting the view holds', async () => {
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test', { action: 'ask' })))) }, 'sites', ok({ siteActions: [{ site: 'a.test', action: 'allow' }] }));
    expect(inRow<HTMLSelectElement>('a.test', 'site-action').value).toBe('allow');
  });

  it('site action Block writes siteActions with that site', async () => {
    const api = await mount(
      { sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test'), site('b.test:8080')))) },
      'sites',
      ok({ siteActions: [{ site: 'a.test', action: 'ask' }] }),
    );
    await choose(inRow('b.test:8080', 'site-action'), 'block');
    expect(api.settingsWrite).toHaveBeenCalledWith(7, {
      siteActions: [
        { site: 'a.test', action: 'ask' },
        { site: 'b.test:8080', action: 'block' },
      ],
    });
    expect(inRow<HTMLSelectElement>('b.test:8080', 'site-action').value).toBe('block');
  });

  it('changing an existing entry replaces it in place', async () => {
    const api = await mount(
      { sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test'), site('b.test')))) },
      'sites',
      ok({ siteActions: [{ site: 'a.test', action: 'ask' }, { site: 'b.test', action: 'block' }] }),
    );
    await choose(inRow('a.test', 'site-action'), 'allow');
    expect(api.settingsWrite).toHaveBeenCalledWith(7, { siteActions: [{ site: 'a.test', action: 'allow' }, { site: 'b.test', action: 'block' }] });
  });

  it('Normal removes the entry', async () => {
    const api = await mount(
      { sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test'), site('b.test')))) },
      'sites',
      ok({ siteActions: [{ site: 'a.test', action: 'ask' }, { site: 'b.test', action: 'block' }] }),
    );
    await choose(inRow('a.test', 'site-action'), '');
    expect(api.settingsWrite).toHaveBeenCalledWith(7, { siteActions: [{ site: 'b.test', action: 'block' }] });
    expect(inRow<HTMLSelectElement>('a.test', 'site-action').value).toBe('');
  });

  it('a refused site write leaves the previous choice on screen', async () => {
    await mount(
      { sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))), settingsWrite: vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'invalid', errors: ['x'] })) },
      'sites',
      ok({ siteActions: [{ site: 'a.test', action: 'ask' }] }),
    );
    await choose(inRow('a.test', 'site-action'), 'block');
    expect(inRow<HTMLSelectElement>('a.test', 'site-action').value).toBe('ask');
    expect(byId('write-invalid')).not.toBeNull();
  });

  it('site actions locked: the note shows, the select is disabled and sends nothing', async () => {
    const api = await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))) }, 'sites', ok({}, { ...ALL_UNLOCKED, siteActions: true }));
    const select = inRow<HTMLSelectElement>('a.test', 'site-action');
    expect(select.matches(':disabled')).toBe(true);
    expect(select.closest('.locked')!.querySelector('[data-testid="locked-note"]')!.textContent).toBe('Set by your organization');
    await choose(select, 'block');
    expect(api.settingsWrite).not.toHaveBeenCalled();
    // The kill switch is not locked by it.
    expect(inRow<HTMLInputElement>('a.test', 'site-tools-on').matches(':disabled')).toBe(false);
  });

  it('Tools on unchecked calls killSwitchHost(host, true)', async () => {
    const sitesList = vi.fn<FirewallApi['sitesList']>().mockResolvedValueOnce(sites(site('b.test:8080'))).mockResolvedValueOnce(sites(site('b.test:8080', { killSwitch: true })));
    const killSwitchHost = vi.fn<FirewallApi['killSwitchHost']>(() => Promise.resolve({ ok: true }));
    const api = await mount({ sitesList, killSwitchHost }, 'sites');
    await click(inRow('b.test:8080', 'site-tools-on'));
    expect(killSwitchHost).toHaveBeenCalledWith('b.test', true);
    expect(sitesList).toHaveBeenCalledTimes(2);
    expect(inRow<HTMLInputElement>('b.test:8080', 'site-tools-on').checked).toBe(false);
    expect(api.settingsWrite).not.toHaveBeenCalled();
  });

  it('Tools on checked turns the kill switch off', async () => {
    const killSwitchHost = vi.fn<FirewallApi['killSwitchHost']>(() => Promise.resolve({ ok: true }));
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test', { killSwitch: true })))), killSwitchHost }, 'sites');
    expect(inRow<HTMLInputElement>('a.test', 'site-tools-on').checked).toBe(false);
    await click(inRow('a.test', 'site-tools-on'));
    expect(killSwitchHost).toHaveBeenCalledWith('a.test', false);
  });

  it('each kill switch failure is told, and the box keeps its state', async () => {
    const cases: [PageResponses['kill-switch-host'] | undefined, string][] = [
      [{ ok: false, error: 'locked' }, SITES_TEXT.killLocked],
      [{ ok: false, error: 'invalid' }, SITES_TEXT.killInvalid],
      [{ ok: false, error: 'storage' }, SITES_TEXT.killStorage],
      [{ ok: false, error: 'policy' }, SITES_TEXT.killPolicy],
      [undefined, SITES_TEXT.killNoAnswer],
    ];
    for (const [answer, message] of cases) {
      await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))), killSwitchHost: vi.fn<FirewallApi['killSwitchHost']>(() => Promise.resolve(answer)) }, 'sites');
      await click(inRow('a.test', 'site-tools-on'));
      expect(inRow<HTMLInputElement>('a.test', 'site-tools-on').checked).toBe(true);
      const status = byId('sites-message')!;
      expect(status.getAttribute('role')).toBe('status');
      expect(status.textContent).toContain(message);
      expect(status.textContent).toContain('a.test');
      render(null, root);
    }
  });

  it('a host whose kill switch policy keeps on is locked', async () => {
    const killSwitchHost = vi.fn<FirewallApi['killSwitchHost']>(() => Promise.resolve({ ok: true }));
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test', { killSwitch: true, killSwitchLocked: true }), site('b.test')))), killSwitchHost }, 'sites');
    const box = inRow<HTMLInputElement>('a.test', 'site-tools-on');
    expect(box.matches(':disabled')).toBe(true);
    expect(box.closest('.locked')!.querySelector('[data-testid="locked-note"]')!.textContent).toBe('Set by your organization');
    await click(box);
    expect(killSwitchHost).not.toHaveBeenCalled();
    expect(inRow<HTMLInputElement>('b.test', 'site-tools-on').matches(':disabled')).toBe(false);
  });

  it('a host locked in view.locks is locked too', async () => {
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test:81', { killSwitch: true })))) }, 'sites', ok({}, { ...ALL_UNLOCKED, killSwitchHosts: ['a.test'] }));
    expect(inRow<HTMLInputElement>('a.test:81', 'site-tools-on').matches(':disabled')).toBe(true);
  });

  it('a hostile site name renders inert and cut; the write names the site as listed', async () => {
    const hostile = '‮<img src=x onerror=alert(1)>' + 'a'.repeat(10_000);
    const api = await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites({ ...site('x'), site: hostile, host: hostile }))) }, 'sites');
    const r = all('site-row')[0]!;
    expect(r.querySelector('th')!.textContent).not.toContain('‮');
    expect(r.querySelector('th')!.textContent!.length).toBeLessThan(700);
    expect(root.querySelector('img')).toBeNull();
    await choose(r.querySelector('[data-testid="site-action"]')!, 'block');
    expect(api.settingsWrite).toHaveBeenCalledWith(7, { siteActions: [{ site: hostile, action: 'block' }] });
  });
});

describe('read-only', () => {
  it('every control is disabled and nothing is written', async () => {
    const view: SettingsView = { settings: settings(), locks: ALL_UNLOCKED, managedRules: [] };
    const api = fakeApi({
      sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))),
      logPage: vi.fn<FirewallApi['logPage']>(() => Promise.resolve(page())),
    });
    const write = vi.fn<SectionProps['write']>(() => Promise.resolve({ ok: false, error: 'storage' }));
    const props: SectionProps = { api, view, refresh: () => Promise.resolve(), write, readOnly: true, scanTab: null };
    for (const section of ['overview', 'sites'] as const) {
      await act(async () => {
        render(<SectionView section={section} {...props} />, root);
      });
      await flush();
      const controls = [...root.querySelectorAll<HTMLInputElement | HTMLSelectElement>('input, select')];
      expect(controls.length).toBeGreaterThan(0);
      for (const c of controls) expect(c.matches(':disabled')).toBe(true);
      for (const c of controls) {
        if (c instanceof HTMLSelectElement) await choose(c, 'block');
        else await click(c);
      }
      render(null, root);
    }
    expect(write).not.toHaveBeenCalled();
    expect(api.killSwitchHost).not.toHaveBeenCalled();
    expect(api.settingsWrite).not.toHaveBeenCalled();
  });
});
