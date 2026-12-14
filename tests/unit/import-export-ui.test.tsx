import { render } from 'preact';
import { useState } from 'preact/hooks';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNMANAGED } from '../../src/engine/policy-state';
import type { LogEvent, LogFilter, LogPage, LogPageQuery } from '../../src/engine/log';
import { RULESET_LIMITS, type Rule, type RuleSet } from '../../src/engine/rules';
import { DEFAULT_SETTINGS, type Settings, type SettingsPatch, type WriteResult } from '../../src/engine/settings';
import { ALL_UNLOCKED, LOCKED_TEXT, type Locks } from '../../src/shared/locks';
import type { SettingsGetAnswer, SettingsView } from '../../src/shared/page-api';
import { Dashboard, DRAFT_LOCKED, READ_ONLY_NOTE, SectionView } from '../../src/ui/dashboard/Dashboard';
import { IMPORT_EXPORT_TEXT } from '../../src/ui/dashboard/ImportExport';
import type { RulesDraft } from '../../src/ui/dashboard/Rules';
import type { FirewallApi } from '../../src/ui/shared/api';
import { CSV_BOM, csvHeader } from '../../src/ui/shared/export';
import { IMPORT_TEXT } from '../../src/ui/shared/import';
import { fakeApi } from '../helpers/fake-api';

const ruleSet = (rules: Rule[]): RuleSet => ({ format: 'webmcp-firewall.rules', version: 1, rules });
const settings = (rules: Rule[] = [], over: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), advanced: true, rev: 7, userRules: ruleSet(rules), ...over });
const viewOf = (rules: Rule[] = [], locks: Locks = ALL_UNLOCKED): SettingsView => ({ settings: settings(rules), locks, managedRules: [], policy: UNMANAGED });

const mine: Rule = { site: 'shop.test', tool: 'get_*', action: 'allow' };
const a: Rule = { site: 'bank.test', tool: 'transfer', when: { amount: { gt: 500 } }, action: 'block' };
const b: Rule = { site: '*', tool: 'pay', action: 'allow' };

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => root.textContent ?? '';
const disabled = (id: string) => {
  const el = byId(id) as HTMLButtonElement | HTMLInputElement;
  return el.disabled || el.closest('fieldset:disabled') !== null;
};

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
async function type(id: string, value: string) {
  const el = byId(id) as HTMLInputElement | HTMLSelectElement;
  await act(async () => {
    el.value = value;
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
  await flush();
}

/** A file as the input gives it: `size` in bytes and `text()`; `read` counts reads. */
function fakeFile(content: string, size = new TextEncoder().encode(content).length) {
  const read = vi.fn(() => Promise.resolve(content));
  return { file: { name: 'rules.json', size, type: 'application/json', text: read }, read };
}
async function choose(...files: { name: string; size: number }[]) {
  const input = byId('import-rules-file') as HTMLInputElement;
  Object.defineProperty(input, 'files', { configurable: true, value: files });
  await act(async () => {
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await flush();
}

type Write = (patch: SettingsPatch, opts?: unknown) => Promise<WriteResult>;
const okWrite = (view: SettingsView): Write => (patch) => Promise.resolve({ ok: true, settings: { ...view.settings, ...patch, rev: view.settings.rev + 1 } as Settings });

interface MountOpts {
  write?: Write;
  readOnly?: boolean;
  api?: FirewallApi;
  draft?: RulesDraft | null;
  filter?: LogFilter;
}
/** The section alone, with shell-like slots for the rule drafts and the log filter. */
async function mount(view: SettingsView | null, opts: MountOpts = {}) {
  const write = vi.fn<Write>(opts.write ?? (view === null ? () => Promise.resolve({ ok: false, error: 'storage', errors: [] }) : okWrite(view)));
  const dl = vi.fn();
  const api = opts.api ?? fakeApi({});
  let setDraftOut!: (d: RulesDraft | null) => void;
  let draftNow: RulesDraft | null = null;
  const Host = ({ v }: { v: SettingsView | null }) => {
    const [draft, setDraft] = useState<RulesDraft | null>(opts.draft ?? null);
    setDraftOut = setDraft;
    draftNow = draft;
    return (
      <SectionView
        section="import-export"
        policy={null}
        view={v}
        api={api}
        refresh={() => Promise.resolve()}
        write={write}
        readOnly={opts.readOnly === true}
        scanTab={null}
        download={dl}
        rulesDraft={{ value: draft, set: (n) => setDraft((p) => (typeof n === 'function' ? n(p) : n)) }}
        logFilter={opts.filter ?? {}}
      />
    );
  };
  await act(async () => {
    render(<Host v={view} />, root);
  });
  await flush();
  const rerender = async (v: SettingsView | null) => {
    await act(async () => {
      render(<Host v={v} />, root);
    });
    await flush();
  };
  return { write, dl, api, rerender, setDraft: (d: RulesDraft | null) => act(() => setDraftOut(d)), draft: () => draftNow };
}

const fileOf = (rules: unknown[]) => fakeFile(JSON.stringify(ruleSet(rules as Rule[])));

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});
afterEach(() => {
  render(null, root);
  root.remove();
});

describe('import and export section', () => {
  it('renders its parts; the file input takes one .json file', async () => {
    await mount(viewOf([mine]));
    expect(byId('import-export')).not.toBeNull();
    expect(root.querySelector('h2')!.textContent).toBe('Import and export');
    const input = byId('import-rules-file') as HTMLInputElement;
    expect(input.type).toBe('file');
    expect(input.accept).toBe('application/json,.json');
    expect(input.multiple).toBe(false);
    expect(byId('export-rules')).not.toBeNull();
    expect(byId('export-log-json')).not.toBeNull();
    expect(byId('export-log-csv')).not.toBeNull();
  });

  it('export rules saves the saved rules as webmcp-firewall-rules.json', async () => {
    const { dl } = await mount(viewOf([mine, a]));
    await click(byId('export-rules'));
    expect(dl).toHaveBeenCalledTimes(1);
    const [name, parts, type] = dl.mock.calls[0]!;
    expect(name).toBe('webmcp-firewall-rules.json');
    expect(type).toBe('application/json');
    expect(JSON.parse((parts as string[]).join(''))).toEqual(ruleSet([mine, a]));
  });

  it('with unsaved drafts, export says it writes the saved rules', async () => {
    const draft: RulesDraft = { working: [b], baseKey: '', editing: null, armedFor: null, conflictArm: false, conflicted: false };
    const { dl } = await mount(viewOf([mine]), { draft });
    expect(text()).toContain(IMPORT_EXPORT_TEXT.exportSaved);
    await click(byId('export-rules'));
    expect(JSON.parse((dl.mock.calls[0]![1] as string[]).join(''))).toEqual(ruleSet([mine]));
  });

  it('import preview then confirm writes userRules', async () => {
    const { write } = await mount(viewOf([mine]));
    const { file } = fileOf([a, b]);
    await choose(file);
    const preview = byId('import-preview')!;
    expect(preview.textContent).toContain('2 rules will replace your rules');
    expect(preview.textContent).toContain('Your 1 saved rule will be removed.');
    expect(preview.textContent).toContain(IMPORT_EXPORT_TEXT.allowCount(1));
    expect(preview.textContent).toContain(IMPORT_EXPORT_TEXT.wideCount(1));
    expect(write).not.toHaveBeenCalled();
    await click(byId('import-confirm'));
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![0]).toEqual({ userRules: ruleSet([a, b]) });
    expect(write.mock.calls[0]![1]).toEqual({ handled: ['invalid', 'conflict'] });
    expect(byId('import-status')!.textContent).toBe(IMPORT_EXPORT_TEXT.imported(2));
    expect(byId('import-status')!.className).toBe('notice');
    expect(byId('import-preview')).toBeNull();
  });

  it('append mode concatenates and checks the limit', async () => {
    const { write } = await mount(viewOf([mine]));
    await choose(fileOf([a, b]).file);
    await click(byId('import-append'));
    expect(byId('import-preview')!.textContent).toContain('2 rules will be added');
    expect(byId('import-preview')!.textContent).toContain(IMPORT_EXPORT_TEXT.appendOrder(1));
    await click(byId('import-confirm'));
    expect(write.mock.calls[0]![0]).toEqual({ userRules: ruleSet([mine, a, b]) });

    // Over the limit: refused before writing.
    write.mockClear();
    const many = Array.from({ length: RULESET_LIMITS.maxRules }, (_, i) => ({ site: `s${i}.test`, tool: 't', action: 'ask' }) as Rule);
    render(null, root);
    const second = await mount(viewOf([mine]));
    await choose(fileOf(many).file);
    await click(byId('import-append'));
    expect(text()).toContain(IMPORT_EXPORT_TEXT.overLimit(RULESET_LIMITS.maxRules + 1));
    expect(disabled('import-confirm')).toBe(true);
    await click(byId('import-confirm'));
    expect(second.write).not.toHaveBeenCalled();
    // Replace still fits.
    await click(byId('import-append'));
    expect(disabled('import-confirm')).toBe(false);
  });

  it('import errors shown, nothing written', async () => {
    const { write } = await mount(viewOf([mine]));
    await choose(fakeFile(JSON.stringify({ format: 'webmcp-firewall.rules', version: 2, rules: [{ site: 'x', tool: 'y', action: 'nope' }] })).file);
    const errors = byId('import-errors')!;
    expect(errors.getAttribute('role')).toBe('alert');
    expect(errors.textContent).toContain('version: must be 1');
    expect(errors.textContent).toContain('rules[0].action: must be one of allow, ask, block');
    expect(byId('import-preview')).toBeNull();
    expect(byId('import-confirm')).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it('shows at most 20 errors', async () => {
    await mount(viewOf());
    await choose(fileOf(Array.from({ length: 50 }, () => ({ site: 1 }))).file);
    expect(byId('import-errors')!.querySelectorAll('li').length).toBe(20);
  });

  it('a file over 1 MiB is refused without being read', async () => {
    await mount(viewOf());
    const { file, read } = fakeFile('{}', 1_048_577);
    await choose(file);
    expect(read).not.toHaveBeenCalled();
    expect(byId('import-errors')!.textContent).toContain(IMPORT_TEXT.tooLarge);
  });

  it('more than one file is refused', async () => {
    await mount(viewOf());
    const one = fileOf([a]);
    const two = fileOf([b]);
    await choose(one.file, two.file);
    expect(one.read).not.toHaveBeenCalled();
    expect(byId('import-errors')!.textContent).toContain(IMPORT_EXPORT_TEXT.oneFile);
  });

  it('a file that cannot be read says so', async () => {
    await mount(viewOf());
    await choose({ name: 'x.json', size: 10, text: () => Promise.reject(new Error('gone')) } as never);
    expect(byId('import-errors')!.textContent).toContain(IMPORT_EXPORT_TEXT.readFailed);
  });

  it('the settings backup file is refused as not a rules file', async () => {
    await mount(viewOf());
    await choose(fakeFile(JSON.stringify({ rev: 3, preset: 'nope', userRules: ruleSet([]) }, null, 2)).file);
    expect(byId('import-errors')!.textContent).toContain(IMPORT_TEXT.settingsFile);
  });

  it('flags sites that can never match, with a count', async () => {
    await mount(viewOf());
    await choose(fileOf([{ site: 'https://shop.test', tool: 'x', action: 'block' }, a]).file);
    expect(byId('import-preview')!.textContent).toContain(IMPORT_EXPORT_TEXT.neverCount(1));
  });

  it('page text in the file is shown only as visible text', async () => {
    await mount(viewOf());
    const rlo = String.fromCodePoint(0x202e);
    await choose(fakeFile(JSON.stringify({ format: 'webmcp-firewall.rules', version: 1, rules: [], [`<img src=x onerror=alert(1)>${rlo}`]: 1 })).file);
    expect(root.querySelector('img')).toBeNull();
    expect(text()).not.toContain(rlo);
    expect(text()).toContain('⟨U+202E⟩');
  });

  it('Cancel drops the preview and writes nothing', async () => {
    const { write } = await mount(viewOf([mine]));
    await choose(fileOf([a]).file);
    await click(byId('import-cancel'));
    expect(byId('import-preview')).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it('unsaved rule drafts must be discarded first, and that is said', async () => {
    const draft: RulesDraft = { working: [b], baseKey: '', editing: null, armedFor: null, conflictArm: false, conflicted: false };
    const m = await mount(viewOf([mine]), { draft });
    await choose(fileOf([a]).file);
    expect(byId('import-drafts')!.textContent).toBe(IMPORT_EXPORT_TEXT.draftsFirst);
    expect(byId('import-drafts')!.getAttribute('role')).toBe('alert');
    expect(disabled('import-confirm')).toBe(true);
    await click(byId('import-confirm'));
    expect(m.write).not.toHaveBeenCalled();
    await click(byId('import-discard-drafts'));
    expect(m.draft()).toBeNull();
    expect(disabled('import-confirm')).toBe(false);
    await click(byId('import-confirm'));
    expect(m.write).toHaveBeenCalledTimes(1);
  });

  it('a conflict writes nothing, says so, and the next Import uses the latest rules', async () => {
    const first = viewOf([mine]);
    let calls = 0;
    const write: Write = (patch) => (calls++ === 0 ? Promise.resolve({ ok: false, error: 'conflict' }) : okWrite(first)(patch));
    const m = await mount(first, { write });
    await choose(fileOf([a]).file);
    await click(byId('import-append'));
    await click(byId('import-confirm'));
    expect(byId('import-status')!.textContent).toBe(IMPORT_EXPORT_TEXT.conflict);
    expect(byId('import-status')!.className).toBe('alert');
    expect(byId('import-preview')).not.toBeNull();
    // The shell refreshed: another tab added b.
    await m.rerender({ ...first, settings: { ...first.settings, rev: 8, userRules: ruleSet([mine, b]) } });
    expect(byId('import-preview')!.textContent).toContain(IMPORT_EXPORT_TEXT.appendOrder(2));
    await click(byId('import-confirm'));
    expect(m.write.mock.calls[1]![0]).toEqual({ userRules: ruleSet([mine, b, a]) });
  });

  it('the Replace preview counts the saved rules it removes; its conflict message does not point at counts', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ site: `s${i}.test`, tool: 't', action: 'ask' }) as Rule);
    const first = viewOf(many);
    let calls = 0;
    const write: Write = (patch) => (calls++ === 0 ? Promise.resolve({ ok: false, error: 'conflict' }) : okWrite(first)(patch));
    await mount(first, { write });
    await choose(fileOf([a]).file);
    expect(byId('import-preview')!.textContent).toContain(IMPORT_EXPORT_TEXT.replaceRemoves(12));
    expect(IMPORT_EXPORT_TEXT.replaceRemoves(12)).toBe('Your 12 saved rules will be removed.');
    await click(byId('import-confirm'));
    expect(byId('import-status')!.textContent).toBe(IMPORT_EXPORT_TEXT.conflictReplace);
    expect(byId('import-status')!.className).toBe('alert');
    expect(IMPORT_EXPORT_TEXT.conflictReplace).not.toContain('Check the counts');
    // Append mode says nothing is removed.
    await click(byId('import-append'));
    expect(byId('import-preview')!.textContent).not.toContain('will be removed');
  });

  it('every refused file clears the input, so choosing the same file again is read', async () => {
    await mount(viewOf([mine]));
    const input = byId('import-rules-file') as HTMLInputElement;
    const cleared = vi.fn();
    Object.defineProperty(input, 'value', { configurable: true, get: () => 'C:\\fakepath\\rules.json', set: (v: string) => v === '' && cleared() });
    const cases = [
      [fakeFile('{}', 2_000_000).file],
      [fileOf([a]).file, fileOf([b]).file],
      [fakeFile('not json').file],
      [{ name: 'rules.json', size: 10, type: 'application/json', text: () => Promise.reject(new Error('gone')) }],
    ];
    for (const files of cases) {
      cleared.mockClear();
      await choose(...files);
      expect(byId('import-errors')).not.toBeNull();
      expect(cleared).toHaveBeenCalled();
    }
  });

  it('a write the worker refuses shows its errors and keeps the preview', async () => {
    const { write } = await mount(viewOf(), { write: () => Promise.resolve({ ok: false, error: 'invalid', errors: ['userRules: nope'] }) });
    await choose(fileOf([a]).file);
    await click(byId('import-confirm'));
    expect(write).toHaveBeenCalledTimes(1);
    expect(byId('import-errors')!.textContent).toContain('userRules: nope');
    expect(byId('import-status')!.textContent).toBe(IMPORT_EXPORT_TEXT.notImported);
    expect(byId('import-status')!.className).toBe('alert');
  });

  it('locked rules disable import', async () => {
    const { write } = await mount(viewOf([mine], { ...ALL_UNLOCKED, userRules: true }));
    expect(disabled('import-rules-file')).toBe(true);
    expect(byId('locked-note')!.textContent).toBe(LOCKED_TEXT);
    // Export stays: it changes nothing.
    expect(disabled('export-rules')).toBe(false);
    expect(write).not.toHaveBeenCalled();
  });

  it('B-M8: a lock arriving while an import waits for confirmation drops the preview and says so', async () => {
    const v = viewOf([mine]);
    const { write, rerender } = await mount(v);
    await choose(fileOf([a]).file);
    expect(byId('import-review')).not.toBeNull();
    await rerender(viewOf([mine], { ...ALL_UNLOCKED, userRules: true }));
    expect(byId('import-review')).toBeNull();
    expect(byId('import-status')!.textContent).toBe(DRAFT_LOCKED);
    expect(byId('import-status')!.className).toBe('alert');
    expect(write).not.toHaveBeenCalled();
  });

  it('read-only (Simple mode) disables import, not exports', async () => {
    await mount(viewOf([mine]), { readOnly: true });
    expect(byId('read-only')!.textContent).toBe(READ_ONLY_NOTE);
    expect(disabled('import-rules-file')).toBe(true);
    expect(disabled('export-rules')).toBe(false);
    expect(disabled('export-log-csv')).toBe(false);
  });

  it('without settings, the log exports work and the rules part says it cannot read them', async () => {
    const api = logApi(rows(3));
    const { dl } = await mount(null, { api });
    expect(byId('rules-unavailable')!.textContent).toBe(IMPORT_EXPORT_TEXT.rulesUnavailable);
    expect(byId('export-rules')).toBeNull();
    expect(byId('import-rules-file')).toBeNull();
    await click(byId('export-log-json'));
    expect(dl).toHaveBeenCalledTimes(1);
    expect(dl.mock.calls[0]![0]).toMatch(/^webmcp-firewall-log-[0-9-]+\.json$/);
  });
});

const base = { t: Date.UTC(2026, 11, 12, 10), tabId: 3, origin: 'https://shop.test' };
const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ ...base, seq: n - i, type: 'verdict', callId: `c${i}`, outcome: 'block', findings: [], decidedBy: 'user-rule' }) as LogEvent & { seq: number });
function logApi(all: (LogEvent & { seq: number })[], opts: { failAt?: number; hold?: Promise<void> } = {}) {
  let calls = 0;
  const logPage = vi.fn<FirewallApi['logPage']>(async (q: LogPageQuery) => {
    const n = calls++;
    if (n > 0 && opts.hold !== undefined) await opts.hold;
    if (n === opts.failAt) return null;
    const start = q.before === undefined ? 0 : all.findIndex((r) => r.seq === q.before!.seq) + 1;
    const events = all.slice(start, start + q.pageSize);
    const last = events[events.length - 1];
    const next = start + q.pageSize < all.length && last !== undefined ? { t: last.t, seq: last.seq } : null;
    return { events, next, scanned: events.length, scanCapped: false } satisfies LogPage;
  });
  return fakeApi({ logPage });
}

describe('log export', () => {
  it('export log CSV downloads with the current filter', async () => {
    const api = logApi(rows(3));
    const { dl } = await mount(viewOf(), { api, filter: { origin: 'https://shop.test', outcome: 'block', types: ['verdict', 'verdict-compact'] } });
    expect(byId('export-filter')!.textContent).toContain('https://shop.test');
    await click(byId('export-log-csv'));
    expect(api.logPage.mock.calls[0]![0]).toEqual({ origin: 'https://shop.test', outcome: 'block', types: ['verdict', 'verdict-compact'], pageSize: 200 });
    expect(dl).toHaveBeenCalledTimes(1);
    const [name, parts, type] = dl.mock.calls[0]!;
    expect(name).toMatch(/^webmcp-firewall-log-[0-9-]+\.csv$/);
    expect(type).toBe('text/csv');
    expect((parts as string[]).join('').startsWith(CSV_BOM + csvHeader())).toBe(true);
    expect(byId('export-progress')!.textContent).toBe(IMPORT_EXPORT_TEXT.saved(3));
  });

  it('I2: a site-key filter is described and sent as it is', async () => {
    const api = logApi(rows(2));
    await mount(viewOf(), { api, filter: { site: 'localhost:5190' } });
    expect(byId('export-filter')!.textContent).toContain('site localhost:5190');
    await click(byId('export-log-json'));
    expect(api.logPage.mock.calls[0]![0]).toEqual({ site: 'localhost:5190', pageSize: 200 });
  });

  it('with no filter, the whole log is exported and that is said', async () => {
    const api = logApi(rows(2));
    await mount(viewOf(), { api });
    expect(byId('export-filter')!.textContent).toBe(IMPORT_EXPORT_TEXT.wholeLog);
    await click(byId('export-log-json'));
    expect(api.logPage.mock.calls[0]![0]).toEqual({ pageSize: 200 });
  });

  it('the shell passes the filter the Log section shows', async () => {
    const api = logApi(rows(2));
    api.settingsGet.mockImplementation(() => Promise.resolve({ ok: true, settings: settings(), locks: ALL_UNLOCKED, managedRules: [], policy: UNMANAGED } satisfies SettingsGetAnswer));
    const dl = vi.fn();
    await act(async () => {
      render(<Dashboard api={api} initial={{ section: 'log', scanTab: null }} download={dl} subscribePolicy={() => () => undefined} />, root);
    });
    await flush();
    await type('log-filter-site', 'https://shop.test/path');
    await click(byId('log-apply'));
    await click(byId('nav-import-export'));
    await click(byId('export-log-csv'));
    expect(api.logPage.mock.calls.at(-1)![0]).toEqual({ origin: 'https://shop.test', pageSize: 200 });
    expect(dl).toHaveBeenCalledTimes(1);
  });

  it('shows progress in a live region, and Cancel stops and saves nothing', async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    const api = logApi(rows(450), { hold });
    const { dl } = await mount(viewOf(), { api });
    await click(byId('export-log-json'));
    const progress = byId('export-progress')!;
    expect(progress.getAttribute('aria-live')).toBe('polite');
    expect(progress.textContent).toBe(IMPORT_EXPORT_TEXT.exporting);
    expect(byId('export-count')!.textContent).toBe(IMPORT_EXPORT_TEXT.progress(200));
    expect(byId('export-count')!.getAttribute('aria-live')).toBeNull();
    expect(disabled('export-log-csv')).toBe(true);
    await click(byId('export-cancel'));
    release();
    await flush();
    expect(dl).not.toHaveBeenCalled();
    expect(byId('export-progress')!.textContent).toBe(IMPORT_EXPORT_TEXT.cancelled);
    expect(api.logPage).toHaveBeenCalledTimes(2);
    expect(disabled('export-log-csv')).toBe(false);
  });

  it('a page with no entries says the export is still searching; the live region speaks at most every 2,000 entries', async () => {
    // Pages of 200 rows, then (call 1) a page with none, then rows again; `holdAt` stops the walk there.
    const all = rows(2600);
    const gates = new Map<number, () => void>();
    const holds = new Map<number, Promise<void>>();
    for (const at of [2, 12]) holds.set(at, new Promise<void>((r) => gates.set(at, r)));
    let calls = 0;
    let at = 0;
    const logPage = vi.fn<FirewallApi['logPage']>(async () => {
      const n = calls++;
      await holds.get(n);
      if (n === 1) return { events: [], next: { t: all[at - 1]!.t, seq: all[at - 1]!.seq - 0.5 }, scanned: 200, scanCapped: true };
      const events = all.slice(at, at + 200);
      at += events.length;
      return { events, next: at < all.length ? { t: all[at - 1]!.t, seq: all[at - 1]!.seq } : null, scanned: events.length, scanCapped: false };
    });
    await mount(viewOf(), { api: fakeApi({ logPage }) });
    await click(byId('export-log-json'));
    expect(byId('export-count')!.textContent).toBe(IMPORT_EXPORT_TEXT.searching(200));
    expect(byId('export-progress')!.textContent).toBe(IMPORT_EXPORT_TEXT.exporting);
    gates.get(2)!();
    await flush();
    // 2,200 entries read (call 12 held): the live region has said 2,000 once, the count says 2,200.
    expect(byId('export-count')!.textContent).toBe(IMPORT_EXPORT_TEXT.progress(2200));
    expect(byId('export-progress')!.textContent).toBe(IMPORT_EXPORT_TEXT.progress(2000));
    gates.get(12)!();
    await flush();
    expect(byId('export-progress')!.textContent).toBe(IMPORT_EXPORT_TEXT.saved(2600));
    expect(byId('export-count')).toBeNull();
  });

  it('leaving the section drops a failed export: nothing is offered on return', async () => {
    const m = await mount(viewOf(), { api: logApi(rows(450), { failAt: 1 }) });
    await click(byId('export-log-json'));
    expect(byId('export-partial-save')).not.toBeNull();
    render(null, root);
    await m.rerender(viewOf());
    expect(byId('export-partial-save')).toBeNull();
    expect(byId('export-error')).toBeNull();
  });

  it('a failed page mid-export saves nothing on its own and offers the partial file, marked', async () => {
    const api = logApi(rows(450), { failAt: 1 });
    const { dl } = await mount(viewOf(), { api });
    await click(byId('export-log-json'));
    expect(dl).not.toHaveBeenCalled();
    expect(byId('export-error')!.textContent).toBe(IMPORT_EXPORT_TEXT.failed(200));
    await click(byId('export-partial-save'));
    expect(dl).toHaveBeenCalledTimes(1);
    expect(dl.mock.calls[0]![0]).toMatch(/^webmcp-firewall-log-[0-9-]+-incomplete\.json$/);
    expect(JSON.parse((dl.mock.calls[0]![1] as string[]).join(''))).toMatchObject({ complete: false, end: 'read-failed' });
    expect(byId('export-error')).toBeNull();
  });

  it('a failed first page offers nothing', async () => {
    const api = logApi(rows(3), { failAt: 0 });
    const { dl } = await mount(viewOf(), { api });
    await click(byId('export-log-csv'));
    expect(byId('export-error')!.textContent).toBe(IMPORT_EXPORT_TEXT.failed(0));
    expect(byId('export-partial-save')).toBeNull();
    expect(dl).not.toHaveBeenCalled();
  });

  it('the partial file can be discarded', async () => {
    const { dl } = await mount(viewOf(), { api: logApi(rows(450), { failAt: 1 }) });
    await click(byId('export-log-csv'));
    await click(byId('export-partial-discard'));
    expect(byId('export-error')).toBeNull();
    expect(dl).not.toHaveBeenCalled();
  });

  it('a download that throws is said, not swallowed', async () => {
    const api = logApi(rows(1));
    const dl = vi.fn(() => {
      throw new Error('no');
    });
    await act(async () => {
      render(<SectionView section="import-export" view={viewOf()} api={api} refresh={() => Promise.resolve()} write={vi.fn()} readOnly={false} scanTab={null} download={dl} logFilter={{}} policy={null} />, root);
    });
    await flush();
    await click(byId('export-log-csv'));
    expect(byId('export-progress')!.textContent).toBe(IMPORT_EXPORT_TEXT.saveFailed);
    expect(byId('export-progress')!.className).toBe('alert');
    await click(byId('export-rules'));
    expect(byId('export-rules-status')!.textContent).toBe(IMPORT_EXPORT_TEXT.saveFailed);
    // Task 6: a failure in a status region switches it to the alert style.
    expect(byId('export-rules-status')!.className).toBe('alert');
    expect(byId('export-rules-status')!.querySelector(':scope > strong > svg.icon')).not.toBeNull();
  });
});
