import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNMANAGED } from '../../src/engine/policy-state';
import type { LogEvent, LogPage, LogPageQuery } from '../../src/engine/log';
import { DEFAULT_SETTINGS, MAX_SITE_ACTIONS, type Settings, type SiteSetting, type WriteResult } from '../../src/engine/settings';
import { ALL_UNLOCKED, type Locks } from '../../src/shared/locks';
import type { PageResponses, SettingsGetAnswer, SettingsView, SiteSummary } from '../../src/shared/page-api';
import { Dashboard, SectionView, type Section, type SectionProps } from '../../src/ui/dashboard/Dashboard';
import { OVERVIEW_TEXT } from '../../src/ui/dashboard/Overview';
import { SITES_TEXT } from '../../src/ui/dashboard/Sites';
import type { FirewallApi } from '../../src/ui/shared/api';
import { LIST_FAILED } from '../../src/ui/shared/plain';
import { fakeApi } from '../helpers/fake-api';
import { KILL_NOT_APPLIED, MANAGED, OVERRIDE_OFF } from '../helpers/policy-states';
import { GREY_DENY_NOTICE, NOT_USED_TEXT, USER_OVERRIDE_OFF } from '../../src/ui/dashboard/shell-text';
import type { PolicyState } from '../../src/engine/policy-state';

const settings = (over: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), rev: 7, ...over });
const ok = (over: Partial<Settings> = {}, locks: Locks = ALL_UNLOCKED): SettingsGetAnswer => ({ ok: true, settings: settings(over), locks, managedRules: [], policy: UNMANAGED });
const site = (s: string, over: Partial<SiteSummary> = {}): SiteSummary => ({ site: s, host: s.replace(/:\d+$/, ''), killSwitch: false, killSwitchVia: null, killSwitchLocked: false, killSwitchBy: null, action: null, pins: 2, lastSeen: 5, ...over });
const sites = (...items: SiteSummary[]): PageResponses['sites-list'] => ({ ok: true, items });
const page = (...events: LogEvent[]): LogPage => ({ events: events.map((e, i) => ({ seq: i + 1, ...e })), next: null, scanned: events.length, scanCapped: false });
const compactBlock = (over: Partial<Extract<LogEvent, { type: 'verdict-compact' }>> = {}): LogEvent => ({ type: 'verdict-compact', t: 2, tabId: 1, origin: null, callId: 'c2', tool: 'refund', caller: 'external', outcome: 'block', decidedBy: 'timeout', tid: 't2', ...over });
type Answer = LogPage | null | undefined;
/** logPage answering the full-verdict and the compact query apart: each a list of answers in turn (the last repeats). */
function logPages(verdicts: Answer[], compacts: Answer[] = [page()]) {
  const at = { verdict: 0, compact: 0 };
  return vi.fn<FirewallApi['logPage']>((q: LogPageQuery) => {
    const key = q.types?.[0] === 'verdict-compact' ? 'compact' : 'verdict';
    const list = key === 'compact' ? compacts : verdicts;
    return Promise.resolve(list[Math.min(at[key]++, list.length - 1)]);
  });
}
const logOf = (...events: LogEvent[]) => logPages([page(...events.filter((e) => e.type !== 'verdict-compact'))], [page(...events.filter((e) => e.type === 'verdict-compact'))]);
const block = (over: Partial<Extract<LogEvent, { type: 'verdict' }>> = {}): LogEvent => ({
  type: 'verdict',
  t: Date.UTC(2026, 11, 12, 10, 30),
  tabId: 3,
  origin: 'https://shop.test',
  callId: 'c1',
  outcome: 'block',
  findings: [{ kind: 'taint', reason: 'page says <i>hi</i>' }],
  decidedBy: 'preset',
  reason: 'page says <i>hi</i>; page reason',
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

/** A few act rounds: a read that an effect starts after one render settles in the next round. */
async function flush() {
  for (let round = 0; round < 3; round++) {
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  }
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
    logPage: logPages([page()]),
    sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites())),
    ...(over as object),
  });
  await act(async () => {
    render(<Dashboard api={api} initial={{ section, scanTab: null }} download={vi.fn()} subscribePolicy={() => () => undefined} />, root);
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
    // V4: one level per line, its description under its name, both inside the label.
    const label = (p: string) => byId(`preset-${p}`)!.closest('label')!;
    expect(label('relaxed').querySelector('.name')!.textContent).toBe('Relaxed');
    expect(label('relaxed').querySelector('.sub')!.textContent).toBe('Fewer questions, and asks instead of blocking some risky requests.');
    expect(label('balanced').querySelector('.name')!.textContent).toBe('Balanced');
    expect(label('balanced').querySelector('.sub')!.textContent).toBe('Recommended.');
    expect(label('strict').querySelector('.name')!.textContent).toBe('Strict');
    expect(label('strict').querySelector('.sub')!.textContent).toBe('Asks before tools that may change something.');
    expect(label('strict').classList.contains('choice')).toBe(true);
    // M7: one plain sentence on what the firewall does, above the controls.
    expect(byId('intro')!.textContent).toBe(OVERVIEW_TEXT.intro);
    expect(OVERVIEW_TEXT.intro).toBe(
      "WebMCP Firewall checks what AI assistants and other websites' scripts ask the tools of web pages to do. There is nothing to do until a call is blocked or you are asked.",
    );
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
  it('recent blocks asks for one page of 20 of each kind of block row', async () => {
    const api = await mount();
    expect(api.logPage).toHaveBeenCalledTimes(2);
    expect(api.logPage).toHaveBeenCalledWith({ types: ['verdict'], outcome: 'block', pageSize: 20 });
    expect(api.logPage).toHaveBeenCalledWith({ types: ['verdict-compact'], outcome: 'block', pageSize: 20 });
  });

  it('an empty list says so', async () => {
    await mount();
    expect(byId('recent-blocks')).not.toBeNull();
    expect(text()).toContain('Recent blocks');
    expect(text()).toContain('Nothing was blocked recently.');
    expect(all('recent-block')).toHaveLength(0);
    expect(byId('recent-partial')).toBeNull();
  });

  it('recent block shows plain text and the tool name as text', async () => {
    await mount({ logPage: logOf(block({ tool: '<b>x</b>' })) });
    const [item] = all('recent-block');
    expect(item).toBeDefined();
    expect(item!.textContent).toContain('Blocked because it copied instructions from the page.');
    expect(item!.querySelector('[data-testid="recent-tool"]')!.textContent).toBe('<b>x</b>');
    expect(item!.querySelector('b')).toBeNull();
    expect(item!.querySelector('[data-testid="recent-site"]')!.textContent).toBe('shop.test');
    const time = item!.querySelector('time')!;
    expect(time.textContent).not.toBe('');
    expect(time.getAttribute('datetime')).toBe('2026-12-12T10:30:00.000Z');
    // The page's own reasons are never shown.
    expect(item!.textContent).not.toContain('page says');
    expect(item!.textContent).not.toContain('page reason');
    expect(text()).not.toContain('Nothing was blocked recently.');
  });

  it('a compact block appears; a row without a tool name, and rows with no site or a "null" origin', async () => {
    await mount({ logPage: logOf(block({ tool: undefined, decidedBy: 'person', origin: 'null' }), compactBlock()) });
    const items = all('recent-block');
    expect(items).toHaveLength(2);
    expect(items[0]!.querySelector('[data-testid="recent-tool"]')!.textContent).toBe('a tool');
    expect(items[0]!.querySelector('[data-testid="recent-site"]')!.textContent).toBe(OVERVIEW_TEXT.unknownSite);
    expect(items[0]!.textContent).toContain('Blocked because you said no.');
    expect(items[1]!.querySelector('[data-testid="recent-tool"]')!.textContent).toBe('refund');
    expect(items[1]!.querySelector('[data-testid="recent-site"]')!.textContent).toBe(OVERVIEW_TEXT.unknownSite);
    expect(items[1]!.textContent).toContain('Blocked because nobody answered in 2 minutes.');
  });

  it('the two lists merge newest first by time, then sequence, and keep 20', async () => {
    const full = Array.from({ length: 15 }, (_, i) => block({ t: 100 + 2 * i, tool: `full-${i}` }));
    const compact = Array.from({ length: 15 }, (_, i) => compactBlock({ t: 101 + 2 * i, tool: `compact-${i}` }));
    // Two rows at the same time: the higher seq first.
    const verdictPage: LogPage = { ...page(), events: [...full].reverse().map((e, i) => ({ ...e, seq: 1000 - i })) };
    const compactPage: LogPage = { ...page(), events: [...compact].reverse().map((e, i) => ({ ...e, seq: 2000 - i })) };
    await mount({ logPage: logPages([verdictPage], [compactPage]) });
    const tools = all('recent-tool').map((e) => e.textContent);
    expect(tools).toHaveLength(20);
    expect(tools.slice(0, 4)).toEqual(['compact-14', 'full-14', 'compact-13', 'full-13']);
    expect(tools.at(-1)).toBe('full-5');
    render(null, root);
    const same = { ...page(), events: [{ ...block({ t: 5, tool: 'low' }), seq: 1 }] };
    const sameCompact = { ...page(), events: [{ ...compactBlock({ t: 5, tool: 'high' }), seq: 9 }] };
    await mount({ logPage: logPages([same], [sameCompact]) });
    expect(all('recent-tool').map((e) => e.textContent)).toEqual(['high', 'low']);
  });

  it('only blocks are listed', async () => {
    await mount({ logPage: logOf(block({ outcome: 'ask' }), { type: 'kill-switch', t: 1, tabId: null, origin: null, site: 'x.test', on: true }) });
    expect(all('recent-block')).toHaveLength(0);
  });

  it('a capped scan with no events never says nothing was blocked, and Check further back continues', async () => {
    const capped: LogPage = { events: [], next: { t: 50, seq: 7 }, scanned: 5000, scanCapped: true };
    const logPage = logPages([capped, page(block({ t: 10, tool: 'older' }))], [page()]);
    await mount({ logPage });
    expect(text()).not.toContain('Nothing was blocked recently.');
    expect(byId('recent-partial')!.textContent).toBe('Only the latest part of the log was checked; there may be more blocks.');
    await click(byId('recent-more'));
    expect(logPage).toHaveBeenCalledTimes(3);
    expect(logPage).toHaveBeenLastCalledWith({ types: ['verdict'], outcome: 'block', pageSize: 20, before: { t: 50, seq: 7 } });
    expect(all('recent-tool').map((e) => e.textContent)).toEqual(['older']);
    expect(byId('recent-partial')).toBeNull();
    expect(byId('recent-more')).toBeNull();
  });

  it('a capped scan with some rows keeps them and says there may be more', async () => {
    const capped: LogPage = { events: [{ ...block({ t: 90, tool: 'new' }), seq: 3 }], next: { t: 60, seq: 1 }, scanned: 5000, scanCapped: true };
    await mount({ logPage: logPages([capped], [page(compactBlock({ t: 95, tool: 'c' }))]) });
    expect(all('recent-tool').map((e) => e.textContent)).toEqual(['c', 'new']);
    expect(byId('recent-partial')).not.toBeNull();
    expect(byId('recent-more')).not.toBeNull();
  });

  it('a capped query hides rows of the other one that are older than its frontier, whatever the count', async () => {
    const full = (t: number, tool: string, seq: number) => ({ ...block({ t, tool }), seq });
    const comp = (t: number, tool: string, seq: number) => ({ ...compactBlock({ t, tool }), seq });
    const capped: LogPage = { events: [full(1000, 'full1', 903), full(999, 'full2', 902), full(998, 'full3', 901)], next: { t: 900, seq: 900 }, scanned: 5000, scanCapped: true };
    const compacts: LogPage = { events: Array.from({ length: 20 }, (_, i) => comp(100 - i, `c${i}`, 300 - i)), next: { t: 81, seq: 281 }, scanned: 40, scanCapped: false };
    const gap: LogPage = { events: [full(500, 'gap1', 600), full(90.5, 'gap2', 590)], next: null, scanned: 3000, scanCapped: false };
    const logPage = logPages([capped, gap], [compacts]);
    await mount({ logPage });
    expect(all('recent-tool').map((e) => e.textContent)).toEqual(['full1', 'full2', 'full3']);
    expect(byId('recent-partial')!.textContent).toBe('Only the latest part of the log was checked; there may be more blocks.');
    await click(byId('recent-more'));
    expect(logPage).toHaveBeenLastCalledWith({ types: ['verdict'], outcome: 'block', pageSize: 20, before: { t: 900, seq: 900 } });
    // Only the capped query goes on.
    expect(logPage).toHaveBeenCalledTimes(3);
    const c = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `c${from + i}`);
    expect(all('recent-tool').map((e) => e.textContent)).toEqual(['full1', 'full2', 'full3', 'gap1', ...c(0, 9), 'gap2', ...c(10, 14)]);
    expect(byId('recent-partial')).toBeNull();
    expect(byId('recent-more')).toBeNull();
  });

  it('the same when the compact query is the capped one', async () => {
    const capped: LogPage = { events: [1000, 999, 998].map((t, i) => ({ ...compactBlock({ t, tool: `comp${i}` }), seq: 900 + i })), next: { t: 900, seq: 1 }, scanned: 5000, scanCapped: true };
    const fulls: LogPage = { events: Array.from({ length: 20 }, (_, i) => ({ ...block({ t: 100 - i, tool: `f${i}` }), seq: 300 - i })), next: { t: 81, seq: 281 }, scanned: 40, scanCapped: false };
    await mount({ logPage: logPages([fulls], [capped]) });
    expect(all('recent-tool').map((e) => e.textContent)).toEqual(['comp0', 'comp1', 'comp2']);
    expect(byId('recent-partial')).not.toBeNull();
    expect(byId('recent-more')).not.toBeNull();
  });

  it('with both capped, the newer frontier holds; a row at the frontier itself is kept', async () => {
    const a: LogPage = { events: [{ ...block({ t: 800, tool: 'a800' }), seq: 80 }, { ...block({ t: 700, tool: 'a700' }), seq: 70 }], next: { t: 700, seq: 70 }, scanned: 5000, scanCapped: true };
    const b: LogPage = { events: [{ ...compactBlock({ t: 750, tool: 'b750' }), seq: 75 }, { ...compactBlock({ t: 300, tool: 'b300' }), seq: 30 }], next: { t: 300, seq: 30 }, scanned: 5000, scanCapped: true };
    await mount({ logPage: logPages([a], [b]) });
    expect(all('recent-tool').map((e) => e.textContent)).toEqual(['a800', 'b750', 'a700']);
    expect(byId('recent-partial')).not.toBeNull();
  });

  it('a hostile tool name renders inert, visible and cut', async () => {
    const hostile = '\u202Eevil\u200B<img src=x onerror=alert(1)>' + 'A'.repeat(10_000);
    await mount({ logPage: logOf(block({ tool: hostile, origin: 'https://\u202Eshop.test' })) });
    const tool = root.querySelector('[data-testid="recent-tool"]')!;
    expect(tool.textContent).not.toContain('\u202E');
    expect(tool.textContent).not.toContain('\u200B');
    expect(tool.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(tool.textContent!.length).toBeLessThan(700);
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('[data-testid="recent-site"]')!.textContent).not.toContain('\u202E');
  });

  it('a failed read shows a failure, not an empty list, and Try again reads again', async () => {
    const logPage = logPages([null, page(block())]);
    await mount({ logPage });
    expect(text()).toContain(LIST_FAILED);
    expect(text()).not.toContain('Nothing was blocked recently.');
    expect(byId('recent-error')!.getAttribute('role')).toBe('alert');
    await click(byId('recent-retry'));
    expect(logPage).toHaveBeenCalledTimes(4);
    expect(all('recent-block')).toHaveLength(1);
    expect(text()).not.toContain(LIST_FAILED);
  });

  it('either query failing is a failure; so is a rejected or missing answer', async () => {
    for (const logPage of [logPages([page(block())], [null]), logPages([undefined], [page()]), vi.fn<FirewallApi['logPage']>(() => Promise.reject(new Error('gone')))]) {
      await mount({ logPage });
      expect(text()).toContain(LIST_FAILED);
      expect(all('recent-block')).toHaveLength(0);
      render(null, root);
    }
  });

  it('a failed Check further back keeps the rows and says so', async () => {
    const capped: LogPage = { events: [{ ...block({ t: 90, tool: 'kept' }), seq: 3 }], next: { t: 60, seq: 1 }, scanned: 5000, scanCapped: true };
    await mount({ logPage: logPages([capped, null], [page()]) });
    await click(byId('recent-more'));
    expect(all('recent-tool').map((e) => e.textContent)).toEqual(['kept']);
    expect(byId('recent-error')!.textContent).toBe(LIST_FAILED);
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
    // M4, M7: the kill-switch help is said once, above the table, and names the popup's control.
    expect(byId('kill-help')!.textContent).toBe(SITES_TEXT.killHelp);
    expect(SITES_TEXT.killHelp).toBe(
      "Tools on is the same control as the kill switch in the toolbar popup. Turning it off switches off every tool on that site and its subdomains, on every port, for every assistant and for the site itself. It takes effect when you reload the page.",
    );
    expect(row('b.test:8080')!.textContent).not.toContain(SITES_TEXT.killHelp);
    expect(root.textContent!.split(SITES_TEXT.killHelp)).toHaveLength(2);
    expect(inRow('a.test', 'site-tools-on').getAttribute('aria-describedby')).toBe('kill-help');
    const select = inRow<HTMLSelectElement>('a.test', 'site-action');
    expect([...select.options].map((o) => o.textContent)).toEqual(['Normal', "Don't ask me", 'Always ask', 'Block assistants']);
    expect(select.value).toBe('');
    expect(root.querySelector(`label[for="${select.id}"]`)!.textContent).toBe('For this site');
    const help = document.getElementById(select.getAttribute('aria-describedby')!)!.textContent;
    for (const h of [SITES_TEXT.allowHelp, SITES_TEXT.askHelp, SITES_TEXT.blockHelp]) expect(help).toContain(h);
    expect(SITES_TEXT.allowHelp).toBe(
      "An assistant can use this site's tools without asking you, even tools that look like they move money or change accounts. Anything your protection level blocks stays blocked. You are still asked when the firewall could not read a request in full or does not know the tool.",
    );
    expect(SITES_TEXT.askHelp).toBe(
      'You are usually asked before an assistant uses a tool here. You are not asked when the firewall blocks it, one of your rules allows it, or you allowed it for this browser session. The site\'s own page is not asked about.',
    );
    expect(SITES_TEXT.blockHelp).toBe(
      "Blocks every request to this site's tools from an assistant or from another website's script, unless one of your own rules allows it. The site's own scripts can still use its tools; to switch them off completely, turn off Tools on.",
    );
  });

  it('the controls of each row are labelled with the site', async () => {
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test'), site('b.test')))) }, 'sites');
    const name = (el: HTMLElement) => el.getAttribute('aria-labelledby')!.split(' ').map((id) => document.getElementById(id)!.textContent).join(', ');
    expect(name(inRow('b.test', 'site-tools-on'))).toBe('Tools on, b.test');
    expect(name(inRow('b.test', 'site-action'))).toBe('For this site, b.test');
    expect(name(inRow('a.test', 'site-action'))).toBe('For this site, a.test');
  });

  it('data-site is cut to 300 characters', async () => {
    const long = 'a'.repeat(400) + '.test';
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site(long)))) }, 'sites');
    expect(all('site-row')[0]!.getAttribute('data-site')).toBe(long.slice(0, 300));
  });

  it('data-site never splits a character in two', async () => {
    const astral = 'a'.repeat(299) + String.fromCodePoint(0x1f600) + '.test';
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site(astral)))) }, 'sites');
    expect(all('site-row')[0]!.getAttribute('data-site')).toBe('a'.repeat(299));
  });

  it('a row whose parent host is switched off shows off, disabled, and says why', async () => {
    const killSwitchHost = vi.fn<FirewallApi['killSwitchHost']>(() => Promise.resolve({ ok: true }));
    await mount(
      { sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('example.test', { killSwitch: true }), site('shop.example.test', { killSwitch: true, killSwitchVia: '\u202Eexample.test' })))), killSwitchHost },
      'sites',
    );
    const box = inRow<HTMLInputElement>('shop.example.test', 'site-tools-on');
    expect(box.checked).toBe(false);
    expect(box.matches(':disabled')).toBe(true);
    const why = inRow('shop.example.test', 'site-inherited');
    expect(why.textContent).not.toContain('\u202E');
    expect(why.textContent).toMatch(/^Off because .*example\.test is off\.$/);
    expect(box.getAttribute('aria-describedby')).toBe(`kill-help ${why.id}`);
    await click(box);
    expect(killSwitchHost).not.toHaveBeenCalled();
    expect(inRow<HTMLInputElement>('example.test', 'site-tools-on').matches(':disabled')).toBe(false);
    expect(SITES_TEXT.inherited('example.test')).toBe('Off because example.test is off.');
  });

  it('adding a setting past the limit is refused before writing', async () => {
    const full: SiteSetting[] = Array.from({ length: MAX_SITE_ACTIONS }, (_, i) => ({ site: `s${i}.test`, action: 'ask' }));
    const api = await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('s0.test'), site('new.test')))) }, 'sites', ok({ siteActions: full }));
    await choose(inRow('new.test', 'site-action'), 'block');
    expect(api.settingsWrite).not.toHaveBeenCalled();
    expect(byId('sites-message')!.textContent).toBe('You have chosen a setting for 500 sites, the most allowed. Set one back to Normal to add another.');
    expect(byId('sites-message')!.className).toBe('alert');
    expect(byId('sites-message')!.querySelector('strong > svg')).not.toBeNull();
    expect(SITES_TEXT.full(MAX_SITE_ACTIONS)).toBe('You have chosen a setting for 500 sites, the most allowed. Set one back to Normal to add another.');
    expect(inRow<HTMLSelectElement>('new.test', 'site-action').value).toBe('');
    // Changing or removing an existing one still works at the limit.
    await choose(inRow('s0.test', 'site-action'), 'block');
    expect(api.settingsWrite).toHaveBeenCalledTimes(1);
  });

  it('two quick changes send one write; a change while the list is read again sends nothing', async () => {
    let finish!: (r: WriteResult) => void;
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>(() => new Promise((r) => (finish = r)));
    const killSwitchHost = vi.fn<FirewallApi['killSwitchHost']>(() => new Promise(() => undefined));
    const api = await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test'), site('b.test')))), settingsWrite, killSwitchHost }, 'sites');
    await choose(inRow('a.test', 'site-action'), 'block');
    await choose(inRow('b.test', 'site-action'), 'ask');
    await click(inRow('b.test', 'site-tools-on'));
    expect(settingsWrite).toHaveBeenCalledTimes(1);
    expect(killSwitchHost).not.toHaveBeenCalled();
    await act(async () => finish({ ok: false, error: 'storage' }));
    await flush();
    void api;
    render(null, root);
    let listed!: (r: PageResponses['sites-list']) => void;
    const sitesList = vi.fn<FirewallApi['sitesList']>().mockResolvedValueOnce(sites(site('a.test'))).mockImplementationOnce(() => new Promise((r) => (listed = r)));
    const api2 = await mount({ sitesList, killSwitchHost: vi.fn<FirewallApi['killSwitchHost']>(() => Promise.resolve({ ok: true })) }, 'sites');
    await click(inRow('a.test', 'site-tools-on'));
    expect(sitesList).toHaveBeenCalledTimes(2);
    await choose(inRow('a.test', 'site-action'), 'block');
    await click(inRow('a.test', 'site-tools-on'));
    expect(api2.settingsWrite).not.toHaveBeenCalled();
    expect(api2.killSwitchHost).toHaveBeenCalledTimes(1);
    await act(async () => listed(sites(site('a.test', { killSwitch: true }))));
    await flush();
    expect(inRow<HTMLInputElement>('a.test', 'site-tools-on').checked).toBe(false);
  });

  it('lock hosts compare in their plain form', async () => {
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test', { killSwitch: true })))) }, 'sites', ok({}, { ...ALL_UNLOCKED, killSwitchHosts: ['A.Test.'] }));
    expect(inRow<HTMLInputElement>('a.test', 'site-tools-on').matches(':disabled')).toBe(true);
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
    // Sites tells the shell it handled `invalid`: one message, not two.
    expect(byId('write-invalid')).toBeNull();
    expect(byId('sites-message')!.textContent).toBe('That choice could not be saved.');
    // Task 6: a failure in the status region looks like one.
    expect(byId('sites-message')!.className).toBe('alert');
  });

  it('other refused site writes still get the shell notice', async () => {
    await mount(
      { sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))), settingsWrite: vi.fn<FirewallApi['settingsWrite']>(() => Promise.resolve({ ok: false, error: 'storage' })) },
      'sites',
    );
    await choose(inRow('a.test', 'site-action'), 'block');
    expect(byId('write-error')).not.toBeNull();
    expect(byId('sites-message')!.textContent).toBe('');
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
      [{ ok: false, error: 'full' }, SITES_TEXT.killFull],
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
      // A failure is an alert with its icon in a bold headline; the organization's lock is not a failure (one style for that sentence).
      if (message === SITES_TEXT.killLocked) {
        expect(status.className).toBe('notice');
        expect(status.querySelector('svg')).toBeNull();
      } else {
        expect(status.className).toBe('alert');
        expect(status.querySelector('strong > svg')).not.toBeNull();
      }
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

  it('a site the organization switched off, through a parent host and with the person\'s own switch too, says so and is locked', async () => {
    await mount(
      { sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('shop.org.test', { killSwitch: true, killSwitchVia: 'org.test', killSwitchBy: 'both', killSwitchLocked: true })))) },
      'sites',
    );
    const box = inRow<HTMLInputElement>('shop.org.test', 'site-tools-on');
    expect(box.checked).toBe(false);
    expect(box.matches(':disabled')).toBe(true);
    const cell = box.closest('.locked')!;
    expect(cell.querySelector('[data-testid="locked-note"]')!.textContent).toBe('Set by your organization');
    expect(cell.querySelector('[data-testid="site-inherited"]')!.textContent).toBe(SITES_TEXT.inherited('org.test'));
    expect(cell.querySelector('[data-testid="site-also-yours"]')!.textContent).toBe(SITES_TEXT.alsoYours);
  });

  it('a host locked in view.locks is locked too', async () => {
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test:81', { killSwitch: true })))) }, 'sites', ok({}, { ...ALL_UNLOCKED, killSwitchHosts: ['a.test'] }));
    expect(inRow<HTMLInputElement>('a.test:81', 'site-tools-on').matches(':disabled')).toBe(true);
  });

  it('a hostile site name renders inert and cut; the write names the site as listed', async () => {
    const hostile = '\u202E<img src=x onerror=alert(1)>' + 'a'.repeat(10_000);
    const api = await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites({ ...site('x'), site: hostile, host: hostile }))) }, 'sites');
    const r = all('site-row')[0]!;
    expect(r.querySelector('th')!.textContent).not.toContain('\u202E');
    expect(r.querySelector('th')!.textContent!.length).toBeLessThan(700);
    expect(root.querySelector('img')).toBeNull();
    await choose(r.querySelector('[data-testid="site-action"]')!, 'block');
    expect(api.settingsWrite).toHaveBeenCalledWith(7, { siteActions: [{ site: hostile, action: 'block' }] });
  });
});

describe('read-only', () => {
  it('every control is disabled and nothing is written', async () => {
    const view: SettingsView = { settings: settings(), locks: ALL_UNLOCKED, managedRules: [], policy: UNMANAGED };
    const api = fakeApi({
      sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))),
      logPage: vi.fn<FirewallApi['logPage']>(() => Promise.resolve(page())),
    });
    const write = vi.fn<SectionProps['write']>(() => Promise.resolve({ ok: false, error: 'storage' }));
    const props: SectionProps = { api, view, refresh: () => Promise.resolve(), write, readOnly: true, scanTab: null, policy: null };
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

describe('Sites under the organization policy (Task 6)', () => {
  const withPolicy = (answer: SettingsGetAnswer, policy: PolicyState, locks: Partial<Locks> = {}): SettingsGetAnswer => ({ ...answer, policy, locks: { ...ALL_UNLOCKED, ...locks } }) as SettingsGetAnswer;

  it('B-I4: under greyCaseAction deny, the level and the Sites help say calls that need approval are blocked', async () => {
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))) }, 'sites', withPolicy(ok(), MANAGED));
    expect(byId('grey-deny-sites')!.textContent).toBe(GREY_DENY_NOTICE);
    expect(GREY_DENY_NOTICE).toBe('Your organization blocks calls that need your approval, so you are not asked: those calls are blocked.');
    render(null, root);
    await mount({}, 'overview', withPolicy(ok(), MANAGED));
    const level = byId('preset')!;
    expect(level.querySelector('[data-testid="grey-deny-level"]')!.textContent).toBe(GREY_DENY_NOTICE);
    render(null, root);
    await mount({}, 'overview', withPolicy(ok(), OVERRIDE_OFF));
    expect(byId('grey-deny-level')).toBeNull();
    render(null, root);
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))) }, 'sites', ok());
    expect(byId('grey-deny-sites')).toBeNull();
  });

  it("B-M10: the Block help adds that the organization's rules come first only when it has rules", async () => {
    const managedRules = [{ site: '*', tool: 'x', action: 'block' as const }];
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))) }, 'sites', { ...withPolicy(ok(), MANAGED), managedRules } as SettingsGetAnswer);
    expect(byId('sites')!.querySelector('#site-action-help')!.textContent).toContain(`${SITES_TEXT.blockHelp} ${SITES_TEXT.blockHelpManaged}`);
    render(null, root);
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))) }, 'sites', ok());
    expect(text()).not.toContain(SITES_TEXT.blockHelpManaged);
  });

  it('USER_OVERRIDE_OFF under disableUserOverride, not otherwise; a site allow is listed and marked as not used', async () => {
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test'), site('b.test')))) }, 'sites', withPolicy(ok({ siteActions: [{ site: 'a.test', action: 'allow' }, { site: 'b.test', action: 'block' }] }), OVERRIDE_OFF, { userRules: true, siteActions: true }));
    expect(byId('user-override-off')!.textContent).toBe(USER_OVERRIDE_OFF);
    const marks = [...root.querySelectorAll<HTMLElement>('[data-testid="site-not-used"]')];
    expect(marks.map((m) => m.textContent)).toEqual([NOT_USED_TEXT.site]);
    const select = root.querySelector<HTMLSelectElement>('[data-testid="site-action"]')!;
    expect(select.value).toBe('allow');
    expect(select.getAttribute('aria-describedby')).toContain(marks[0]!.id);
    expect(select.matches(':disabled')).toBe(true);
    render(null, root);
    await mount({ sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('a.test')))) }, 'sites', ok({ siteActions: [{ site: 'a.test', action: 'allow' }] }));
    expect(byId('user-override-off')).toBeNull();
    expect(byId('site-not-used')).toBeNull();
  });

  it('the organization switches tools off but its rule could not be applied: no checked "Tools on" beside "Set by your organization", the person may switch them off', async () => {
    const killSwitchHost = vi.fn<FirewallApi['killSwitchHost']>(() => Promise.resolve({ ok: true }));
    await mount(
      { sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('example.test', { killSwitchLocked: true })))), killSwitchHost },
      'sites',
      withPolicy(ok(), KILL_NOT_APPLIED, { killSwitchHosts: ['example.test'] }),
    );
    const box = root.querySelector<HTMLInputElement>('[data-testid="site-tools-on"]')!;
    expect(box.checked).toBe(true);
    expect(box.matches(':disabled')).toBe(false);
    expect(byId('locked-note')).toBeNull();
    const note = byId('site-org-not-applied')!;
    expect(note.textContent).toBe(SITES_TEXT.orgNotApplied);
    expect(box.getAttribute('aria-describedby')).toContain(note.id);
    await click(box);
    expect(killSwitchHost).toHaveBeenCalledWith('example.test', true);
  });

  it('the same, once the person switched them off: off, locked (the worker refuses turning them on), and said truly', async () => {
    await mount(
      { sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('example.test', { killSwitchLocked: true, killSwitch: true, killSwitchBy: 'person' })))) },
      'sites',
      withPolicy(ok(), KILL_NOT_APPLIED, { killSwitchHosts: ['example.test'] }),
    );
    expect(root.querySelector<HTMLInputElement>('[data-testid="site-tools-on"]')!.checked).toBe(false);
    expect(byId('locked-note')).not.toBeNull();
    expect(byId('site-org-not-applied')!.textContent).toBe(SITES_TEXT.orgNotAppliedOff);
  });

  it('with the organization rule in force: locked as before, no "could not be applied"', async () => {
    await mount(
      { sitesList: vi.fn<FirewallApi['sitesList']>(() => Promise.resolve(sites(site('example.test', { killSwitchLocked: true, killSwitch: true, killSwitchBy: 'organization' })))) },
      'sites',
      withPolicy(ok(), MANAGED, { killSwitchHosts: ['example.test'] }),
    );
    expect(byId('locked-note')).not.toBeNull();
    expect(byId('site-org-not-applied')).toBeNull();
  });
});
