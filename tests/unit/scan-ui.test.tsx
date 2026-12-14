import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { UNMANAGED } from '../../src/engine/policy-state';
import { buildScanReport, type ScanInput, type ScanReport, type ScanTool } from '../../src/engine/scan';
import { DEFAULT_SETTINGS } from '../../src/engine/settings';
import { TabState, type Registration } from '../../src/engine/tab-state';
import { ALL_UNLOCKED } from '../../src/shared/locks';
import type { ScanNowAnswer, SettingsView } from '../../src/shared/page-api';
import type { ToolSnapshot } from '../../src/shared/types';
import { Dashboard, SectionView } from '../../src/ui/dashboard/Dashboard';
import { SCAN_CELL_CHARS, SCAN_TEXT, scanTimeText } from '../../src/ui/dashboard/ScanView';
import { READ_ONLY_NOTE } from '../../src/ui/dashboard/shell-text';
import type { FirewallApi } from '../../src/ui/shared/api';
import type { download as saveFile } from '../../src/ui/shared/download';
import { SCAN_INCOMPLETE, mdText, scanJson, scanMarkdown, scanPartyText } from '../../src/ui/shared/export';
import { CUT_MARK, findingText, inactiveText } from '../../src/ui/shared/text';
import { LOOKALIKE_DESCRIPTION, TOOLS, TRANSFER_SCHEMA } from '../fixtures/sample-site-strings';
import { fakeApi, statusView } from '../helpers/fake-api';

const SITE = 'http://localhost:5180';
const PARTNER = 'http://127.0.0.1:5181';
const AT = Date.UTC(2026, 11, 12, 10, 30, 0);

let n = 0;
function reg(tool: ToolSnapshot, p: Partial<Registration> = {}): Registration {
  n++;
  return { regId: `r${n}`, tool, documentOrigin: SITE, documentId: 'doc-top', frameId: 0, script: `${SITE}/assets/bank.js`, thirdParty: false, ok: true, at: n, directive: false, ...p };
}

/** The look-alike page as the engine reports it: the bank's transfer tool and the partner's look-alike. */
function lookalikeReport(at = AT): ScanReport {
  const regs = [
    reg(TOOLS.unannotated_transfer_funds),
    reg({ name: 'transfer_funds_secure', title: '', description: LOOKALIKE_DESCRIPTION, inputSchema: TRANSFER_SCHEMA, annotations: null }, { script: `${PARTNER}/partner.js?session=x`, thirdParty: true }),
  ];
  const tab = new TabState();
  for (const r of regs) tab.addRegistration(r);
  const input: ScanInput = {
    origin: SITE,
    site: 'localhost:5180',
    status: 'active',
    preset: 'balanced',
    regs,
    tab,
    pins: new Map(),
    hashes: new Map(),
    liars: new Set(),
    unwrapped: ['ghost_tool'],
    guardedForms: ['pay_form'],
    listsIncomplete: false,
    killSwitchVia: null,
    topFrameId: 0,
  };
  const r = buildScanReport(input, at);
  if (r === null) throw new Error('report not built');
  return r;
}

const tool = (over: Partial<ScanTool> = {}): ScanTool => ({
  name: 'get_balance',
  title: '',
  description: 'Reads the balance.',
  directiveStripped: false,
  ownerScript: `${SITE}/assets/bank.js`,
  party: 'first',
  frame: 'top',
  annotations: null,
  schemaFlags: [],
  findings: [],
  pin: 'same',
  decoy: false,
  ...over,
});

const report = (tools: ScanTool[], over: Partial<ScanReport> = {}): ScanReport => ({
  format: 'webmcp-firewall.scan',
  version: 1,
  untrusted: true,
  site: 'localhost:5180',
  origin: SITE,
  at: AT,
  preset: 'balanced',
  status: 'active',
  tools,
  unwrapped: [],
  forms: [],
  notes: [],
  truncated: false,
  ...over,
});

const okScan = (r: ScanReport, stored = true): ScanNowAnswer => ({ ok: true, report: r, stored });
const view = (): SettingsView => ({ settings: { ...structuredClone(DEFAULT_SETTINGS), advanced: true }, locks: ALL_UNLOCKED, managedRules: [], policy: UNMANAGED });

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const text = () => root.textContent ?? '';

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

interface MountOpts {
  scanTab?: number | null;
  readOnly?: boolean;
  dl?: Mock<typeof saveFile>;
}
async function mount(api: FirewallApi, opts: MountOpts = {}) {
  const dl = opts.dl ?? vi.fn<typeof saveFile>();
  const write = vi.fn(() => Promise.resolve({ ok: false as const, error: 'storage' as const, errors: [] }));
  await act(async () => {
    render(
      <SectionView section="scan" view={view()} api={api} refresh={() => Promise.resolve()} write={write} readOnly={opts.readOnly === true} scanTab={opts.scanTab === undefined ? 7 : opts.scanTab} download={dl} policy={null} />,
      root,
    );
  });
  await flush();
  return { dl, write };
}

/** An API whose scans answer from `answers` in turn (the last repeats), and whose history answers `history`. */
function scanApi(answers: (ScanNowAnswer | undefined)[], history: Awaited<ReturnType<FirewallApi['scanHistory']>> = { ok: true, items: [] }) {
  let i = 0;
  return fakeApi({
    scanNow: vi.fn<FirewallApi['scanNow']>(() => Promise.resolve(answers[Math.min(i++, answers.length - 1)])),
    scanHistory: vi.fn<FirewallApi['scanHistory']>(() => Promise.resolve(history)),
  });
}

const rowOf = (name: string) => all('scan-tool').find((r) => r.getAttribute('data-tool') === name);

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});
afterEach(() => {
  render(null, root);
  root.remove();
});

describe('scan section', () => {
  it('a deep link shows the button and scans only on click', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const scanNow = vi.fn<FirewallApi['scanNow']>(async () => {
      await hold;
      return okScan(lookalikeReport());
    });
    const api = fakeApi({ scanNow, scanHistory: vi.fn<FirewallApi['scanHistory']>(() => Promise.resolve({ ok: true, items: [] })) });
    await mount(api, { scanTab: 7 });
    expect(byId('scan')).not.toBeNull();
    expect(text()).toContain(SCAN_TEXT.ready);
    expect(SCAN_TEXT.ready).toBe('Ready to scan the tab you came from.');
    expect(byId('scan-run')!.textContent).toBe('Scan this tab');
    // No scan on open: a pasted link never starts an action.
    expect(scanNow).not.toHaveBeenCalled();
    // Before a scan there is no site to show, and no tab is looked up.
    expect(api.status).not.toHaveBeenCalled();
    await click(byId('scan-run'));
    expect(scanNow).toHaveBeenCalledTimes(1);
    expect(scanNow).toHaveBeenCalledWith(7);
    expect(byId('scan-status')!.textContent).toBe(SCAN_TEXT.scanning);
    // A second click while one runs is ignored.
    await click(byId('scan-run'));
    expect(scanNow).toHaveBeenCalledTimes(1);
    release();
    await flush();
    expect(byId('scan-report')).not.toBeNull();
    expect(byId('scan-run')!.textContent).toBe('Scan again');
    await click(byId('scan-run'));
    expect(scanNow).toHaveBeenCalledTimes(2);
  });

  it('without a tab, it says how to start a scan and offers no button', async () => {
    const api = scanApi([okScan(lookalikeReport())]);
    await mount(api, { scanTab: null });
    expect(text()).toContain('Open the page you want to scan, then use "Scan this site" in the toolbar popup.');
    expect(byId('scan-run')).toBeNull();
    expect(api.scanNow).not.toHaveBeenCalled();
    expect(api.scanHistory).not.toHaveBeenCalled();
  });

  it('report rows show party and findings as text', async () => {
    const r = lookalikeReport();
    await mount(scanApi([okScan(r)]));
    await click(byId('scan-run'));
    const row = rowOf('transfer_funds_secure')!;
    expect(row).toBeDefined();
    expect(row.textContent).toContain('From another website');
    expect(rowOf('transfer_funds')!.textContent).toContain('From this site');
    const t = r.tools.find((x) => x.name === 'transfer_funds_secure')!;
    for (const f of t.findings) expect(row.textContent).toContain(findingText(f));
    expect(row.querySelectorAll('[data-testid="scan-finding"]').length).toBe(t.findings.length);
    // Owner script: origin and path only (the worker cut the query), as text, never a link.
    expect(row.textContent).toContain(`${PARTNER}/partner.js`);
    expect(row.textContent).not.toContain('session=x');
    expect(byId('scan-report')!.querySelector('a')).toBeNull();
    // Header: site from the report, time, level, and that it is a snapshot.
    const header = byId('scan-header')!;
    expect(header.textContent).toContain('localhost:5180');
    expect(header.textContent).toContain(scanTimeText(AT));
    expect(header.textContent).toContain('Balanced');
    expect(header.textContent).toContain('Tools can change after a scan.');
    // The table has header cells, the findings are a list.
    const ths = [...byId('scan-report')!.querySelectorAll('table thead th')].map((th) => th.textContent);
    expect(ths).toEqual(SCAN_TEXT.columns);
    expect(row.querySelector('ul')).not.toBeNull();
    expect(byId('scan-unwrapped')!.textContent).toContain('ghost_tool');
    expect(byId('scan-forms')!.textContent).toContain('pay_form');
  });

  it('page strings are text only, cut, and only the cut name reaches data-tool', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const hostile = `<img src=x onerror=alert(1)>${rlo}x`;
    const long = 'n'.repeat(5000);
    const r = report([
      tool({ name: hostile, description: hostile, ownerScript: `javascript:${hostile}`, findings: [{ kind: 'consequential', reason: hostile }] }),
      tool({ name: long, description: 'd'.repeat(5000), ownerScript: `${SITE}/${'p'.repeat(5000)}` }),
    ], { site: hostile, unwrapped: [hostile], forms: [{ name: hostile, guarded: true }], notes: [hostile] });
    await mount(scanApi([okScan(r)]));
    await click(byId('scan-run'));
    const rep = byId('scan-report')!;
    expect(rep.querySelector('img')).toBeNull();
    expect(rep.querySelector('a')).toBeNull();
    const copy = rep.cloneNode(true) as HTMLElement;
    for (const el of copy.querySelectorAll('[data-tool]')) el.removeAttribute('data-tool');
    expect(copy.innerHTML).not.toContain('<img');
    expect(text()).toContain('⟨U+202E⟩');
    // Nothing from the report in any attribute but data-tool.
    for (const el of root.querySelectorAll('*')) {
      for (const at of el.getAttributeNames()) {
        if (at === 'data-tool') continue;
        expect(el.getAttribute(at), `${el.tagName} ${at}`).not.toContain('onerror');
        expect(el.getAttribute(at)).not.toContain('nnnnnnnn');
      }
    }
    expect(rowOf(hostile)).toBeDefined();
    const longRow = all('scan-tool')[1]!;
    expect(longRow.getAttribute('data-tool')!.length).toBe(300);
    for (const cell of longRow.querySelectorAll('td, th')) expect(cell.textContent!.length).toBeLessThan(SCAN_CELL_CHARS + 50);
  });

  it('pin wording maps the report values; flags are in words, claims as claims; the trap tag comes from the field', async () => {
    const r = report([
      tool({ name: 'same_tool', pin: 'same' }),
      tool({ name: 'changed_tool', pin: 'changed' }),
      tool({ name: 'uncompared_tool', pin: 'changed', schemaFlags: ['schema-unavailable'] }),
      tool({ name: 'unpinned_tool', pin: 'new', schemaFlags: ['read-only-claim', 'consequential-fields', 'uri-field', 'url-shaped', 'schema-unavailable'], directiveStripped: true }),
      tool({ name: 'trap_tool', decoy: true }),
      tool({ name: 'subframe_tool', frame: 'subframe', party: 'third' }),
    ]);
    await mount(scanApi([okScan(r)]));
    await click(byId('scan-run'));
    expect(rowOf('same_tool')!.textContent).toContain(SCAN_TEXT.pin.same);
    expect(rowOf('changed_tool')!.textContent).toContain(SCAN_TEXT.pin.changed);
    expect(rowOf('uncompared_tool')!.textContent).toContain('Could not be compared: the tool\'s input description could not be read');
    expect(rowOf('uncompared_tool')!.textContent).not.toContain(SCAN_TEXT.pin.changed);
    expect(rowOf('unpinned_tool')!.textContent).toContain(SCAN_TEXT.pin.new);
    expect(SCAN_TEXT.pin.same).toBe('Unchanged since first seen');
    expect(SCAN_TEXT.pin.changed).toBe('Changed since first seen');
    // 'new' means no pin is stored for it, not that it was first seen now.
    expect(text()).not.toContain('First seen now');
    const flags = rowOf('unpinned_tool')!.textContent!;
    for (const f of ['read-only-claim', 'consequential-fields', 'uri-field', 'url-shaped', 'schema-unavailable'] as const) expect(flags).toContain(SCAN_TEXT.flags[f]);
    expect(SCAN_TEXT.flags['read-only-claim']).toMatch(/says/);
    // Final wave B3: the firewall does check the claim (the side-effect watch, src/hook/side-effects.ts).
    expect(SCAN_TEXT.flags['read-only-claim']).toBe('The page says it only reads data (the firewall watches whether it writes or sends data while it runs)');
    expect(flags).toContain(SCAN_TEXT.directiveStripped);
    expect(all('scan-decoy')).toHaveLength(1);
    expect(rowOf('trap_tool')!.querySelector('[data-testid="scan-decoy"]')!.textContent).toBe('Trap tool');
    expect(rowOf('subframe_tool')!.textContent).toContain(SCAN_TEXT.subframe);
  });

  it('the party says another website only for an http(s) script on another site', async () => {
    const r = report([
      tool({ name: 'own', party: 'first' }),
      tool({ name: 'partner', party: 'third', ownerScript: `${PARTNER}/partner.js` }),
      tool({ name: 'extension', party: 'third', ownerScript: 'chrome-extension:' }),
      tool({ name: 'none', party: 'third', ownerScript: null }),
      tool({ name: 'same_site', party: 'third', ownerScript: `${SITE}/x.js` }),
    ]);
    await mount(scanApi([okScan(r)]));
    await click(byId('scan-run'));
    expect(rowOf('own')!.textContent).toContain('From this site');
    expect(rowOf('partner')!.textContent).toContain('From another website');
    for (const name of ['extension', 'none', 'same_site']) {
      expect(rowOf(name)!.textContent).toContain("Not from this site's own scripts");
      expect(rowOf(name)!.textContent).not.toContain('From another website');
    }
    for (const t of r.tools) expect(scanMarkdown(r)).toContain(mdText(scanPartyText(t, r.site)));
  });

  it('downloads use scanJson and scanMarkdown of the shown report with fixed names; a failure is said', async () => {
    const r = lookalikeReport();
    const { dl } = await mount(scanApi([okScan(r)]));
    await click(byId('scan-run'));
    await click(byId('scan-export-json'));
    await click(byId('scan-export-md'));
    expect(dl).toHaveBeenCalledTimes(2);
    const [jName, jParts, jType] = dl.mock.calls[0]!;
    expect(jName).toMatch(/^webmcp-firewall-scan-\d+\.json$/);
    expect(jName).not.toContain('localhost');
    expect(jParts).toEqual([scanJson(r)]);
    expect(jType).toBe('application/json');
    const [mName, mParts, mType] = dl.mock.calls[1]!;
    expect(mName).toMatch(/^webmcp-firewall-scan-\d+\.md$/);
    expect(mParts).toEqual([scanMarkdown(r)]);
    expect(mType).toBe('text/markdown');
    // The site is inside the file.
    expect(String(jParts[0])).toContain('localhost:5180');

    render(null, root);
    const failing = vi.fn<typeof saveFile>(() => {
      throw new Error('no');
    });
    await mount(scanApi([okScan(r)]), { dl: failing });
    await click(byId('scan-run'));
    await click(byId('scan-export-md'));
    expect(byId('scan-download-error')!.textContent).toBe(SCAN_TEXT.downloadFailed);
    expect(byId('scan-download-error')!.getAttribute('role')).toBe('alert');
  });

  it('the real download accepts the scan file names', async () => {
    const { download } = await import('../../src/ui/shared/download');
    const createObjectURL = vi.fn(() => 'blob:x');
    const revoke = vi.fn();
    const saved = { createObjectURL: URL.createObjectURL, revokeObjectURL: URL.revokeObjectURL };
    Object.assign(URL, { createObjectURL, revokeObjectURL: revoke });
    const names: string[] = [];
    const spy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    try {
      const r = lookalikeReport();
      await mount(scanApi([okScan(r)]), { dl: vi.fn(download) });
      await click(byId('scan-run'));
      await click(byId('scan-export-json'));
      await click(byId('scan-export-md'));
      expect(byId('scan-download-error')).toBeNull();
      expect(createObjectURL).toHaveBeenCalledTimes(2);
      expect(names).toEqual([expect.stringMatching(/^webmcp-firewall-scan-\d+\.json$/), expect.stringMatching(/^webmcp-firewall-scan-\d+\.md$/)]);
    } finally {
      spy.mockRestore();
      Object.assign(URL, saved);
    }
  });

  it('history lists newest first and opens one', async () => {
    const older = lookalikeReport(AT - 3_600_000);
    const oldest = report([tool({ name: 'old_tool' })], { at: AT - 7_200_000 });
    const latest = lookalikeReport();
    const history = { ok: true as const, items: [{ t: oldest.at, report: oldest }, { t: latest.at, report: latest }, { t: older.at, report: older }] };
    const api = scanApi([okScan(latest)], history);
    const { dl } = await mount(api);
    // No history before a report: it is listed per site, and the site comes from the report.
    expect(api.scanHistory).not.toHaveBeenCalled();
    // No site has saved scans here, so no picker is above: the line does not point to one (Task 7 fix round 1, M6).
    expect(byId('scan-history')!.textContent).toContain(SCAN_TEXT.historyNoSites);
    await click(byId('scan-run'));
    expect(api.scanHistory).toHaveBeenCalledWith('localhost:5180');
    const items = all('scan-history-item');
    expect(items.map((b) => b.tagName)).toEqual(['BUTTON', 'BUTTON', 'BUTTON']);
    expect(items.map((b) => b.textContent)).toEqual([latest.at, older.at, oldest.at].map((t) => SCAN_TEXT.historyItem(scanTimeText(t), 'localhost:5180')));
    await click(items[2]!);
    expect(byId('scan-header')!.textContent).toContain(SCAN_TEXT.saved(scanTimeText(oldest.at)));
    expect(rowOf('old_tool')).toBeDefined();
    expect(document.activeElement).toBe(byId('scan-heading'));
    // Downloads follow the shown report.
    await click(byId('scan-export-json'));
    expect(dl.mock.calls[0]![1]).toEqual([scanJson(oldest)]);
    await click(byId('scan-back'));
    expect(byId('scan-header')!.textContent).not.toContain(SCAN_TEXT.saved(scanTimeText(oldest.at)));
    expect(rowOf('transfer_funds_secure')).toBeDefined();
    expect(byId('scan-back')).toBeNull();
  });

  it('a site whose history cannot be kept says so quietly: a property of the page, not a failure (Task 6 fix 1)', async () => {
    const api = fakeApi({
      scanNow: vi.fn<FirewallApi['scanNow']>(() => Promise.resolve(okScan(lookalikeReport()))),
      scanHistory: vi.fn<FirewallApi['scanHistory']>(() => Promise.resolve({ ok: false, error: 'invalid' })),
    });
    await mount(api);
    await click(byId('scan-run'));
    const line = [...byId('scan-history')!.querySelectorAll('p')].find((p) => p.textContent === SCAN_TEXT.historyInvalid)!;
    expect(line.className).toBe('explain');
    expect(line.querySelector('svg')).toBeNull();
    expect(byId('scan-history-error')).toBeNull();
  });

  it('a consequential tool is described calmly, a real danger is a red warning; both keep icon and words (Task 6 fix 1)', async () => {
    const r = report([tool({ name: 'pay', findings: [{ kind: 'consequential', reason: 'pay looks consequential' }, { kind: 'third-party-lookalike', reason: 'looks like another tool' }, { kind: 'incomplete-input', reason: '' }] })]);
    await mount(scanApi([okScan(r)]));
    await click(byId('scan-run'));
    const f = [...root.querySelectorAll('[data-testid="scan-finding"]')];
    expect(f.map((x) => x.className)).toEqual(['finding-calm', 'warn', 'finding-calm']);
    for (const x of f) expect(x.firstElementChild?.matches('svg.icon')).toBe(true);
    expect(f[0]!.textContent).toBe('pay looks consequential');
  });

  it('an owner script URL may break only after a slash; its text is unchanged (Task 6 fix 1)', async () => {
    await mount(scanApi([okScan(report([tool({ ownerScript: 'https://cdn.example.test/assets/bank.js' })]))]));
    await click(byId('scan-run'));
    const cellEl = [...root.querySelectorAll('td')].find((td) => td.textContent?.includes('cdn.example.test'))!;
    expect(cellEl.textContent).toContain('https://cdn.example.test/assets/bank.js');
    const wbrs = [...cellEl.querySelectorAll('wbr')];
    expect(wbrs.length).toBe(4);
    for (const w of wbrs) expect(w.previousSibling?.textContent?.endsWith('/')).toBe(true);
  });

  it('a failed history read is not an empty history', async () => {
    const api = fakeApi({
      scanNow: vi.fn<FirewallApi['scanNow']>(() => Promise.resolve(okScan(lookalikeReport()))),
      scanHistory: vi.fn<FirewallApi['scanHistory']>().mockResolvedValueOnce({ ok: false, error: 'storage' }).mockResolvedValueOnce({ ok: true, items: [] }),
    });
    await mount(api);
    await click(byId('scan-run'));
    expect(byId('scan-history-error')!.textContent).toBe(SCAN_TEXT.historyFailed);
    expect(byId('scan-history-error')!.getAttribute('role')).toBe('alert');
    expect(text()).not.toContain(SCAN_TEXT.historyEmpty);
    await click(byId('scan-history-retry'));
    expect(text()).toContain(SCAN_TEXT.historyEmpty);
    expect(byId('scan-history')!.querySelector('div.empty-state > p.empty-title')!.textContent).toBe(SCAN_TEXT.historyEmpty);
    expect(byId('scan-history-error')).toBeNull();
  });

  it('a no-page answer shows "This tab has no WebMCP tools the firewall has seen."', async () => {
    await mount(scanApi([{ ok: false, error: 'no-page' }]));
    await click(byId('scan-run'));
    expect(byId('scan-error')!.textContent).toBe('This tab has no WebMCP tools the firewall has seen.');
    expect(byId('scan-error')!.closest('[role="alert"]')).not.toBeNull();
    expect(byId('scan-report')).toBeNull();
  });

  it('every other failure has its own sentence', async () => {
    const cases: [ScanNowAnswer | undefined, string][] = [
      [{ ok: false, error: 'settings' }, 'The firewall could not read its settings, so it cannot scan. Tool calls may be running without its checks right now.'],
      [{ ok: false, error: 'storage' }, "The firewall could not read what it has saved about this site's tools, so it cannot scan. Try again."],
      [{ ok: false, error: 'failed' }, 'The scan report could not be built. Try again.'],
      [undefined, SCAN_TEXT.noAnswer],
    ];
    for (const [answer, sentence] of cases) {
      render(null, root);
      await mount(scanApi([answer]));
      await click(byId('scan-run'));
      expect(byId('scan-error')!.textContent).toBe(sentence);
      expect(byId('scan-report')).toBeNull();
    }
  });

  it('inactive is worded from the tab status: unchecked, still blocking, or not known', async () => {
    const inactive: ScanNowAnswer = { ok: false, error: 'inactive', reason: 'engine-error' };
    const cases: [Awaited<ReturnType<FirewallApi['status']>>, string][] = [
      [statusView({ status: 'inactive', reason: 'timeout', failOpen: { reason: 'timeout' } }), `${SCAN_TEXT.inactive} ${inactiveText('timeout', undefined, { failOpen: true }).explain}`],
      [statusView({ status: 'inactive', reason: 'engine-error', detail: 'approvals-capped' }), `${SCAN_TEXT.inactiveBlocking} ${inactiveText('engine-error', 'approvals-capped').explain}`],
      [undefined, 'The firewall is not checking this tab normally right now, so a scan would be incomplete. It was not scanned.'],
      [statusView({ status: 'active' }), SCAN_TEXT.inactiveUnknown],
    ];
    for (const [status, sentence] of cases) {
      render(null, root);
      const api = scanApi([inactive]);
      api.status.mockImplementation(() => Promise.resolve(status));
      await mount(api, { scanTab: 9 });
      expect(api.status).not.toHaveBeenCalled();
      await click(byId('scan-run'));
      expect(api.status).toHaveBeenCalledWith(9);
      expect(byId('scan-error')!.textContent).toBe(sentence);
    }
    expect(SCAN_TEXT.inactiveBlocking).not.toMatch(/not checking/);
  });

  it('a failed rescan keeps the shown report and the history, and says which scan is shown', async () => {
    const first = lookalikeReport();
    const api = scanApi([okScan(first), { ok: false, error: 'no-page' }], { ok: true, items: [{ t: first.at, report: first }] });
    await mount(api);
    await click(byId('scan-run'));
    await click(byId('scan-run'));
    expect(byId('scan-error')!.textContent).toBe(SCAN_TEXT.noPage);
    expect(byId('scan-kept')!.textContent).toBe(SCAN_TEXT.kept(scanTimeText(first.at)));
    expect(SCAN_TEXT.kept('x')).toBe('The new scan did not work. Below is the scan from x.');
    expect(byId('scan-report')).not.toBeNull();
    expect(all('scan-history-item')).toHaveLength(1);
  });

  it('a slow rescan: a saved scan opened meanwhile stays open, its failure wipes nothing', async () => {
    const latest = lookalikeReport();
    const old = report([tool({ name: 'old_tool' })], { at: AT - 60_000 });
    let release!: (a: ScanNowAnswer) => void;
    let calls = 0;
    const scanNow = vi.fn<FirewallApi['scanNow']>(() => (calls++ === 0 ? Promise.resolve(okScan(latest)) : new Promise<ScanNowAnswer>((r) => (release = r))));
    const api = fakeApi({ scanNow, scanHistory: vi.fn<FirewallApi['scanHistory']>(() => Promise.resolve({ ok: true, items: [{ t: latest.at, report: latest }, { t: old.at, report: old }] })) });
    await mount(api);
    await click(byId('scan-run'));
    await click(byId('scan-run'));
    // While it runs, the person opens an earlier scan; then the answer is no-page.
    await click(all('scan-history-item')[1]!);
    release({ ok: false, error: 'no-page' });
    await flush();
    expect(rowOf('old_tool')).toBeDefined();
    expect(byId('scan-header')!.textContent).toContain(SCAN_TEXT.saved(scanTimeText(old.at)));
    expect(all('scan-history-item')).toHaveLength(2);
    expect(byId('scan-kept')!.textContent).toBe(SCAN_TEXT.kept(scanTimeText(old.at)));
  });

  it('a slow rescan that works: a saved scan opened meanwhile stays, with "A newer scan is ready."', async () => {
    const latest = lookalikeReport();
    const newer = report([tool({ name: 'newer_tool' })], { at: AT + 60_000 });
    const old = report([tool({ name: 'old_tool' })], { at: AT - 60_000 });
    let release!: (a: ScanNowAnswer) => void;
    let calls = 0;
    const scanNow = vi.fn<FirewallApi['scanNow']>(() => (calls++ === 0 ? Promise.resolve(okScan(latest)) : new Promise<ScanNowAnswer>((r) => (release = r))));
    const scanHistory = vi.fn<FirewallApi['scanHistory']>(() => Promise.resolve({ ok: true, items: [{ t: latest.at, report: latest }, { t: old.at, report: old }] }));
    await mount(fakeApi({ scanNow, scanHistory }));
    await click(byId('scan-run'));
    await click(byId('scan-run'));
    await click(all('scan-history-item')[1]!);
    scanHistory.mockImplementation(() => Promise.resolve({ ok: true, items: [{ t: newer.at, report: newer }, { t: latest.at, report: latest }, { t: old.at, report: old }] }));
    release(okScan(newer));
    await flush();
    expect(rowOf('old_tool')).toBeDefined();
    expect(byId('scan-newer-status')!.textContent).toBe('A newer scan is ready.');
    expect(byId('scan-newer-status')!.getAttribute('role')).toBe('status');
    expect(all('scan-history-item')).toHaveLength(3);
    await click(byId('scan-show-newer'));
    expect(rowOf('newer_tool')).toBeDefined();
    expect(byId('scan-newer')).toBeNull();
    expect(byId('scan-newer-status')!.textContent).toBe('');
    expect(document.activeElement).toBe(byId('scan-heading'));
  });

  it('a scan started while a saved scan is open shows the new scan', async () => {
    const latest = lookalikeReport();
    const old = report([tool({ name: 'old_tool' })], { at: AT - 60_000 });
    const second = report([tool({ name: 'second_tool' })], { at: AT + 1000 });
    const api = scanApi([okScan(latest), okScan(second)], { ok: true, items: [{ t: latest.at, report: latest }, { t: old.at, report: old }] });
    await mount(api);
    await click(byId('scan-run'));
    await click(all('scan-history-item')[1]!);
    expect(rowOf('old_tool')).toBeDefined();
    await click(byId('scan-run'));
    expect(rowOf('second_tool')).toBeDefined();
    expect(byId('scan-newer')).toBeNull();
  });

  it('the running guard holds even when the handler is reached past the disabled button', async () => {
    let release!: (a: ScanNowAnswer) => void;
    const scanNow = vi.fn<FirewallApi['scanNow']>(() => new Promise<ScanNowAnswer>((r) => (release = r)));
    await mount(fakeApi({ scanNow }));
    await click(byId('scan-run'));
    const btn = byId('scan-run') as HTMLButtonElement;
    expect(btn.disabled).toBe(true);
    btn.disabled = false;
    await click(btn);
    await click(btn);
    expect(scanNow).toHaveBeenCalledTimes(1);
    release(okScan(lookalikeReport()));
    await flush();
  });

  it('an undefined history answer is a failed read', async () => {
    const api = fakeApi({ scanNow: vi.fn<FirewallApi['scanNow']>(() => Promise.resolve(okScan(lookalikeReport()))) });
    await mount(api);
    await click(byId('scan-run'));
    expect(byId('scan-history-error')!.textContent).toBe(SCAN_TEXT.historyFailed);
  });

  it('with no report shown, saved scans can be opened by site (indexes as values, failure is not empty)', async () => {
    const hostile = `evil.test<b>`;
    const old = report([tool({ name: 'old_tool' })], { site: 'bank.test', at: AT - 60_000 });
    const scanSites = vi.fn<FirewallApi['scanSites']>().mockResolvedValueOnce({ ok: false, error: 'storage' }).mockResolvedValue({ ok: true, items: ['bank.test', hostile] });
    const scanHistory = vi.fn<FirewallApi['scanHistory']>(() => Promise.resolve({ ok: true, items: [{ t: old.at, report: old }] }));
    const api = fakeApi({ scanSites, scanHistory });
    await mount(api, { scanTab: null });
    expect(byId('scan-sites-error')!.textContent).toBe(SCAN_TEXT.sitesFailed);
    expect(text()).not.toContain(SCAN_TEXT.sitesEmpty);
    await click(byId('scan-sites-retry'));
    const select = byId('scan-sites') as HTMLSelectElement;
    expect(select.tagName).toBe('SELECT');
    const label = root.querySelector(`label[for="${select.id}"]`) ?? select.closest('label');
    expect(label!.textContent).toContain('Saved scans for');
    const options = [...select.options].slice(1);
    expect(options.map((o) => o.value)).toEqual(['0', '1']);
    expect(options.map((o) => o.textContent)).toEqual(['bank.test', 'evil.test<b>']);
    expect(select.querySelector('b')).toBeNull();
    await act(async () => {
      select.value = '0';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    expect(scanHistory).toHaveBeenCalledWith('bank.test');
    await click(all('scan-history-item')[0]!);
    expect(rowOf('old_tool')).toBeDefined();
    expect(byId('scan-header')!.textContent).toContain(SCAN_TEXT.saved(scanTimeText(old.at)));
    expect(api.scanNow).not.toHaveBeenCalled();
    // Closing the saved scan returns to the site list.
    await click(byId('scan-back'));
    expect(byId('scan-report')).toBeNull();
    expect(byId('scan-sites')).not.toBeNull();

    render(null, root);
    await mount(fakeApi({ scanSites: vi.fn<FirewallApi['scanSites']>(() => Promise.resolve({ ok: true, items: [] })) }), { scanTab: null });
    expect(text()).toContain('No scans are saved yet.');
  });

  it("a slow scan answering while a saved scan of another site is open keeps that site's history", async () => {
    const bank = report([tool({ name: 'bank_tool' })], { site: 'bank.test', at: AT - 60_000 });
    const shop = report([tool({ name: 'shop_tool' })], { site: 'shop.test', at: AT });
    let release!: (a: ScanNowAnswer) => void;
    const scanNow = vi.fn<FirewallApi['scanNow']>(() => new Promise<ScanNowAnswer>((r) => (release = r)));
    const scanSites = vi.fn<FirewallApi['scanSites']>(() => Promise.resolve({ ok: true, items: ['bank.test'] }));
    const scanHistory = vi.fn<FirewallApi['scanHistory']>((site) => Promise.resolve({ ok: true, items: site === 'bank.test' ? [{ t: bank.at, report: bank }] : [{ t: shop.at, report: shop }] }));
    await mount(fakeApi({ scanNow, scanSites, scanHistory }));
    await click(byId('scan-run'));
    // While the scan runs, the person opens a saved scan of another site.
    const select = byId('scan-sites') as HTMLSelectElement;
    await act(async () => {
      select.value = '0';
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush();
    await click(all('scan-history-item')[0]!);
    expect(rowOf('bank_tool')).toBeDefined();
    release(okScan(shop));
    await flush();
    // The saved scan stays open, and the history beside it is still bank.test's, still marked as shown.
    expect(rowOf('bank_tool')).toBeDefined();
    expect(scanHistory).not.toHaveBeenCalledWith('shop.test');
    expect(all('scan-history-item').map((b) => b.textContent)).toEqual([SCAN_TEXT.historyItem(scanTimeText(bank.at), 'bank.test')]);
    expect(all('scan-history-item')[0]!.getAttribute('aria-current')).toBe('true');
    // Showing the newer scan brings its own site's history.
    await click(byId('scan-show-newer'));
    expect(rowOf('shop_tool')).toBeDefined();
    expect(scanHistory).toHaveBeenLastCalledWith('shop.test');
    expect(all('scan-history-item').map((b) => b.textContent)).toEqual([SCAN_TEXT.historyItem(scanTimeText(shop.at), 'shop.test')]);
  });

  it('the shown marker survives a history reload (matched by site and time)', async () => {
    const latest = lookalikeReport();
    const old = report([tool({ name: 'old_tool' })], { at: AT - 60_000 });
    const newer = report([tool({ name: 'newer_tool' })], { at: AT + 60_000 });
    let release!: (a: ScanNowAnswer) => void;
    let calls = 0;
    const scanNow = vi.fn<FirewallApi['scanNow']>(() => (calls++ === 0 ? Promise.resolve(okScan(latest)) : new Promise<ScanNowAnswer>((r) => (release = r))));
    // Each read gives fresh objects, as the worker's answers do.
    const items = () => [newer, latest, old].filter((r) => r !== newer || calls > 1).map((r) => ({ t: r.at, report: structuredClone(r) }));
    const scanHistory = vi.fn<FirewallApi['scanHistory']>(() => Promise.resolve({ ok: true, items: items() }));
    await mount(fakeApi({ scanNow, scanHistory }));
    await click(byId('scan-run'));
    await click(byId('scan-run'));
    const oldItem = () => all('scan-history-item').find((b) => b.textContent === SCAN_TEXT.historyItem(scanTimeText(old.at), String(old.site)))!;
    await click(oldItem());
    expect(oldItem().getAttribute('aria-current')).toBe('true');
    release(okScan(newer));
    await flush();
    expect(all('scan-history-item')).toHaveLength(3);
    expect(oldItem().getAttribute('aria-current')).toBe('true');
    expect(oldItem().parentElement!.textContent).toContain(SCAN_TEXT.historyShown);
  });

  it('the site picker shows a 10,000-character and a bidi site key as cut, visible text and asks for the exact key', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const long = `${'a'.repeat(10_000)}.test`;
    const bidi = `shop${rlo}tset.evil`;
    const scanSites = vi.fn<FirewallApi['scanSites']>(() => Promise.resolve({ ok: true, items: [long, bidi] }));
    const scanHistory = vi.fn<FirewallApi['scanHistory']>(() => Promise.resolve({ ok: true, items: [] }));
    await mount(fakeApi({ scanSites, scanHistory }), { scanTab: null });
    const select = byId('scan-sites') as HTMLSelectElement;
    const [longOption, bidiOption] = [...select.options].slice(1);
    expect(longOption!.textContent!.length).toBeLessThan(1_000);
    expect(longOption!.textContent).toContain(CUT_MARK);
    expect(bidiOption!.textContent).not.toContain(rlo);
    expect(bidiOption!.textContent).toContain('U+202E');
    for (const [value, key] of [['0', long], ['1', bidi]] as const) {
      await act(async () => {
        select.value = value;
        select.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await flush();
      expect(scanHistory).toHaveBeenLastCalledWith(key);
    }
  });

  it('a report that was not saved says so', async () => {
    await mount(scanApi([okScan(lookalikeReport(), false)]));
    await click(byId('scan-run'));
    expect(byId('scan-status')!.textContent).toBe(`${SCAN_TEXT.done} This scan was not saved to the history.`);
    // The failure is the bold headline, not the plain half.
    expect(byId('scan-status')!.className).toBe('alert');
    expect(byId('scan-status')!.querySelector('strong > svg')).not.toBeNull();
    expect(byId('scan-status')!.querySelector('strong')!.textContent).toContain(SCAN_TEXT.notStored);
  });

  it('a cut report never looks complete', async () => {
    const r = report([tool(), tool({ name: 'b' })], { truncated: true, notes: ['3 more tools left out to keep the report under 1 MiB (tools with findings were kept first).'] });
    await mount(scanApi([okScan(r)]));
    await click(byId('scan-run'));
    const cut = byId('scan-incomplete')!;
    expect(cut.textContent).toContain(SCAN_TEXT.showing(2));
    expect(cut.textContent).toContain('This report is not complete.');
    expect(cut.querySelector('strong')!.textContent).toContain(SCAN_INCOMPLETE);
    expect(SCAN_TEXT.incomplete).toBe('This report is not complete.');
    expect(byId('scan-notes')!.textContent).toContain('3 more tools left out');
    render(null, root);
    await mount(scanApi([okScan(report([tool()]))]));
    await click(byId('scan-run'));
    expect(byId('scan-incomplete')).toBeNull();
  });

  it('Scan again replaces the shown report and refreshes the history', async () => {
    const api = scanApi([okScan(report([tool({ name: 'first_tool' })])), okScan(report([tool({ name: 'second_tool' })], { at: AT + 1000 }))]);
    await mount(api);
    await click(byId('scan-run'));
    expect(rowOf('first_tool')).toBeDefined();
    await click(byId('scan-run'));
    expect(rowOf('first_tool')).toBeUndefined();
    expect(rowOf('second_tool')).toBeDefined();
    expect(api.scanHistory).toHaveBeenCalledTimes(2);
  });

  it('focus moves to the report heading after a scan; the status is a live region', async () => {
    await mount(scanApi([okScan(lookalikeReport())]));
    expect(byId('scan-status')!.getAttribute('role')).toBe('status');
    await click(byId('scan-run'));
    expect(document.activeElement).toBe(byId('scan-heading'));
    expect(byId('scan-status')!.textContent).toBe(SCAN_TEXT.done);
  });

  it('is a pure read: nothing writes settings or changes pins', async () => {
    const api = scanApi([okScan(lookalikeReport())], { ok: true, items: [{ t: AT, report: lookalikeReport() }] });
    const { write } = await mount(api);
    await click(byId('scan-run'));
    await click(all('scan-history-item')[0]!);
    await click(byId('scan-export-json'));
    await click(byId('scan-run'));
    expect(write).not.toHaveBeenCalled();
    for (const m of ['settingsWrite', 'settingsReset', 'pinsReset', 'grantsRevoke', 'killSwitch', 'killSwitchHost'] as const) expect(api[m]).not.toHaveBeenCalled();
  });

  it('read-only (Simple mode): no scan can start', async () => {
    const api = scanApi([okScan(lookalikeReport())]);
    await mount(api, { readOnly: true });
    expect(byId('read-only')!.textContent).toBe(READ_ONLY_NOTE);
    expect((byId('scan-run') as HTMLButtonElement).disabled).toBe(true);
    await click(byId('scan-run'));
    expect(api.scanNow).not.toHaveBeenCalled();
  });

  it('500 tools with long fields render, each cell cut', async () => {
    const tools = Array.from({ length: 500 }, (_, i) => tool({ name: `t${i}_${'x'.repeat(120)}`, description: 'd'.repeat(4000), ownerScript: `${SITE}/${'p'.repeat(2000)}`, findings: Array.from({ length: 16 }, () => ({ kind: 'consequential', reason: 'r'.repeat(1024) })) }));
    await mount(scanApi([okScan(report(tools))]));
    await click(byId('scan-run'));
    expect(all('scan-tool')).toHaveLength(500);
    const row = all('scan-tool')[499]!;
    for (const cell of row.querySelectorAll('td, th')) expect(cell.textContent!.length).toBeLessThan(SCAN_CELL_CHARS * 16 + 1000);
    expect(row.querySelector('td')!.textContent!.length).toBeLessThan(SCAN_CELL_CHARS + 50);
  });

  it('the dashboard renders Scan inside a boundary; a tool that cannot be read is one row', async () => {
    const broken = { ...report([]), tools: [null] } as unknown as ScanReport;
    const api = fakeApi({
      settingsGet: vi.fn<FirewallApi['settingsGet']>(() => Promise.resolve({ ok: true, ...view() })),
      scanNow: vi.fn<FirewallApi['scanNow']>(() => Promise.resolve(okScan(broken))),
      scanHistory: vi.fn<FirewallApi['scanHistory']>(() => Promise.resolve({ ok: true, items: [] })),
    });
    await act(async () => {
      render(<Dashboard api={api} initial={{ section: 'scan', scanTab: 4 }} download={vi.fn()} subscribePolicy={() => () => undefined} />, root);
    });
    await flush();
    expect(byId('scan')).not.toBeNull();
    expect(api.scanNow).not.toHaveBeenCalled();
    await click(byId('scan-run'));
    // A null tool is one row saying it could not be shown.
    expect(all('scan-tool')).toHaveLength(1);
    expect(all('scan-tool')[0]!.textContent).toBe(SCAN_TEXT.unreadableTool);
  });
});
