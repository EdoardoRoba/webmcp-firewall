import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalManager } from '../../src/engine/approvals';
import { APPROVALS_CAPPED_DETAIL, Engine, STALE_FRAME_DETAIL, type Sender } from '../../src/engine/engine';
import { dnrKillSwitch, KillSwitchFullError, MAX_PERSON_KILL_SWITCHES, POLICY_KILL_SWITCH_RULE_ID } from '../../src/engine/killswitch';
import { LOG_PAGE_MAX, memoryLogStore, MAX_SCAN_SITES, memoryScanStore, type LogEvent, type LogStore, type ScanStore } from '../../src/engine/log';
import type { ScanReport } from '../../src/engine/scan';
import { APPROVAL_NOTE_WAIT_MS } from '../../src/shared/page-api';
import { failOpenSummary, fromExtensionPage, handlePageRequest, pageMessageListener, type ExtensionSelf, type PageApiDeps } from '../../src/engine/page-api';
import { storagePinStore } from '../../src/engine/pins';
import { KILL_SWITCH_NOT_APPLIED, managedPolicySource, UNMANAGED, type PolicyState } from '../../src/engine/policy';
import { DEFAULT_SETTINGS, loadSettings, settingsWriter, storedKeySet, type LoadedSettings, type PolicySource, type Settings } from '../../src/engine/settings';
import { STORAGE_KEYS } from '../../src/shared/constants';
import { ALL_UNLOCKED, type Locks } from '../../src/shared/locks';
import {
  FAIL_OPEN_FLAG_COUNT,
  FAIL_OPEN_SCAN_MAX,
  isPageRequest,
  isPolicyChanged,
  isPolicyChangedFromWorker,
  MAX_SITES_LISTED,
  POLICY_CHANGED,
  RAW_SETTINGS_MAX_BYTES,
  type PageKind,
  type PageRequest,
  type PageResponses,
} from '../../src/shared/page-api';
import type { EngineMessage, HookMessage } from '../../src/shared/protocol';
import type { ToolSnapshot } from '../../src/shared/types';
import { fakeStorageArea } from '../helpers/fake-chrome';
import { TOOLS } from '../fixtures/sample-site-strings';
import { flush } from '../helpers/flush';

const SELF: ExtensionSelf = { id: 'fw-extension-id', baseUrl: 'chrome-extension://fw-extension-id/' };
const POPUP: chrome.runtime.MessageSender = { id: SELF.id, url: `${SELF.baseUrl}popup.html`, origin: 'chrome-extension://fw-extension-id' };
const APPROVAL_WINDOW: chrome.runtime.MessageSender = {
  id: SELF.id,
  url: `${SELF.baseUrl}approval.html?id=a-1`,
  origin: 'chrome-extension://fw-extension-id',
  frameId: 0,
  tab: { id: 50, url: `${SELF.baseUrl}approval.html?id=a-1` } as chrome.tabs.Tab,
};
/** A content script in a web page: this extension's id, the page's URL and tab. */
const CONTENT_SCRIPT: chrome.runtime.MessageSender = {
  id: SELF.id,
  url: 'https://evil.test/page',
  origin: 'https://evil.test',
  frameId: 0,
  tab: { id: 7, url: 'https://evil.test/page' } as chrome.tabs.Tab,
};

/** One valid request of every kind. */
const SAMPLES: { [K in PageKind]: Extract<PageRequest, { kind: K }> } = {
  status: { kind: 'status', tabId: 7 },
  'approval-get': { kind: 'approval-get', id: 'a-1' },
  'approval-answer': { kind: 'approval-answer', id: 'a-1', choice: 'allow-once' },
  'kill-switch': { kind: 'kill-switch', tabId: 7, on: true },
  'kill-switch-host': { kind: 'kill-switch-host', host: 'a.test', on: true },
  'settings-get': { kind: 'settings-get' },
  'settings-write': { kind: 'settings-write', baseRev: 0, patch: { preset: 'strict' } },
  'settings-reset': { kind: 'settings-reset' },
  'sites-list': { kind: 'sites-list' },
  'pins-list': { kind: 'pins-list', site: 'a.test' },
  'pins-reset': { kind: 'pins-reset', site: 'a.test', tool: 'x' },
  'pins-sites': { kind: 'pins-sites' },
  'pins-reset-all': { kind: 'pins-reset-all' },
  'grants-list': { kind: 'grants-list' },
  'grants-revoke': { kind: 'grants-revoke', key: 'a.test|x' },
  'log-page': { kind: 'log-page', query: { pageSize: 50, types: ['verdict'], outcome: 'block', before: { t: 5, seq: 3 } } },
  'log-trace': { kind: 'log-trace', tid: 'tid-1', tabId: null },
  'fail-open-history': { kind: 'fail-open-history', since: 0 },
  'scan-now': { kind: 'scan-now', tabId: 7 },
  'scan-history': { kind: 'scan-history', site: 'localhost:5180' },
  'scan-sites': { kind: 'scan-sites' },
};
const KINDS = Object.keys(SAMPLES) as PageKind[];

function fakeDnr() {
  let rules: chrome.declarativeNetRequest.Rule[] = [];
  return {
    async getDynamicRules() {
      return rules;
    },
    async updateDynamicRules(o: chrome.declarativeNetRequest.UpdateRuleOptions) {
      const remove = new Set(o.removeRuleIds ?? []);
      rules = rules.filter((r) => !remove.has(r.id)).concat(o.addRules ?? []);
    },
  } as unknown as typeof chrome.declarativeNetRequest;
}

const SITE = 'http://localhost:5180';
const TOP: Sender = { tabId: 7, frameId: 0, documentId: 'doc-top', origin: SITE };
const TRANSFER_ARGS = { fromAccountId: 'chk', payeeId: 'p-alice', amount: 120 };

/** A worker in miniature: real engine, stores over fake areas, and a sw.ts-style settings cache. */
function world() {
  const local = fakeStorageArea();
  const session = fakeStorageArea();
  const log = memoryLogStore();
  const pins = storagePinStore(local.area);
  const grants = storedKeySet(session.area, STORAGE_KEYS.grants);
  const killSwitch = dnrKillSwitch(fakeDnr(), local.area);
  // The locks the writer and the kill-switch handlers see; `state` is what settings-get reads (one state).
  const policyState: { locks: Locks; managed: { rules: [] } | null; state: PolicyState } = { locks: ALL_UNLOCKED, managed: null, state: UNMANAGED };
  const policy: PolicySource = { getManaged: async () => policyState.managed, getLocks: async () => policyState.locks, getState: async () => policyState.state };
  const writer = settingsWriter(local.area, policy);
  let cache: Promise<LoadedSettings> | null = null;
  const settings = (): Promise<LoadedSettings> => (cache ??= loadSettings(local.area));
  let n = 0;
  let k = 0;
  const late: { engine: Engine | null } = { engine: null };
  const approvals = new ApprovalManager({
    now: () => Date.now(),
    setTimeout: ((fn: () => void, ms: number) => setTimeout(fn, ms)) as typeof setTimeout,
    clearTimeout: ((t: ReturnType<typeof setTimeout> | undefined) => clearTimeout(t)) as typeof clearTimeout,
    openWindow: async () => 900,
    closeWindow: async () => undefined,
    onPendingCount: (tabId, c) => late.engine?.onPendingCount(tabId, c),
    ids: () => `a-${++n}`,
  });
  const engine = new Engine({
    settings,
    policy,
    pins,
    log,
    approvals,
    grants,
    liars: storedKeySet(session.area, STORAGE_KEYS.lying),
    killSwitch,
    setBadge: () => undefined,
    now: () => Date.now(),
    ids: () => `id-${++k}`,
  });
  late.engine = engine;
  const tabs = new Map<number, string>();
  const scans: ScanStore<ScanReport> = memoryScanStore<ScanReport>();
  const onSettingsWritten = vi.fn((s: Settings) => {
    cache = Promise.resolve({ ok: true, settings: structuredClone(s) });
  });
  const deps: PageApiDeps = {
    engine,
    approvals,
    settings,
    writer,
    policy,
    pins,
    killSwitch,
    grants,
    log,
    scans,
    tabOrigin: async (id) => tabs.get(id),
    onSettingsWritten,
    now: () => Date.now(),
  };
  const replies: EngineMessage[] = [];
  return {
    deps,
    local,
    log,
    scans,
    engine,
    approvals,
    policyState,
    tabs,
    onSettingsWritten,
    replies,
    send: (m: HookMessage, from: Sender = TOP) => engine.onHookMessage(m, from, (r) => void replies.push(r)),
    verdicts: (callId: string) => replies.flatMap((r) => (r.kind === 'verdict' && r.callId === callId ? [r.verdict] : [])),
    ask: <K extends PageKind>(req: Extract<PageRequest, { kind: K }>, d: PageApiDeps = deps) => handlePageRequest(req, d) as Promise<PageResponses[K]>,
  };
}

let regN = 0;
function register(tool: ToolSnapshot, p: Partial<Extract<HookMessage, { kind: 'register' }>> = {}): Extract<HookMessage, { kind: 'register' }> {
  return { kind: 'register', regId: `r${++regN}`, tool, stripped: [], script: `${SITE}/assets/bank.js`, ok: true, ...p };
}
function call(callId: string, regId: string, args: unknown = {}, p: Partial<Extract<HookMessage, { kind: 'call' }>> = {}): Extract<HookMessage, { kind: 'call' }> {
  return { kind: 'call', callId, regId, name: 'transfer_funds', args, caller: 'external', callerScript: null, ...p };
}

const inactive = (origin: string | null, t: number, over: Partial<Extract<LogEvent, { type: 'firewall_inactive' }>> = {}): LogEvent => ({
  t,
  tabId: 1,
  origin,
  type: 'firewall_inactive',
  reason: 'timeout',
  ...over,
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(10 * 86_400_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('isPageRequest', () => {
  it.each(KINDS)('a valid %s request is accepted', (kind) => {
    expect(isPageRequest(SAMPLES[kind])).toBe(true);
  });

  it('optional fields may be left out', () => {
    expect(isPageRequest({ kind: 'pins-list' })).toBe(true);
    expect(isPageRequest({ kind: 'pins-reset', site: 'a.test' })).toBe(true);
    expect(isPageRequest({ kind: 'log-page', query: { pageSize: 1 } })).toBe(true);
    expect(isPageRequest({ kind: 'log-page', query: { pageSize: 1, site: 'localhost:5190' } })).toBe(true);
    expect(isPageRequest({ kind: 'log-page', query: { pageSize: 1, site: 5 } })).toBe(false);
    expect(isPageRequest({ kind: 'log-trace', tid: 't', tabId: 3 })).toBe(true);
    expect(isPageRequest({ kind: 'settings-write', baseRev: 2, patch: {} })).toBe(true);
  });

  it.each([
    ['an unknown kind', { kind: 'nope' }],
    ['an inherited kind name', { kind: 'toString' }],
    ['a negative tabId', { kind: 'status', tabId: -1 }],
    ['a fractional tabId', { kind: 'status', tabId: 1.5 }],
    ['an extra key', { kind: 'status', tabId: 1, extra: 1 }],
    ['a missing key', { kind: 'status' }],
    ['a log query with a string pageSize', { kind: 'log-page', query: { pageSize: 'x' } }],
    ['a log query with an infinite pageSize', { kind: 'log-page', query: { pageSize: Infinity } }],
    ['a log query with a NaN since', { kind: 'log-page', query: { pageSize: 1, since: NaN } }],
    ['a log query with an unknown key', { kind: 'log-page', query: { pageSize: 1, sql: 'x' } }],
    ['a log query with an unknown type', { kind: 'log-page', query: { pageSize: 1, types: ['nope'] } }],
    ['a log query with an empty types list', { kind: 'log-page', query: { pageSize: 1, types: [] } }],
    ['a log query with a bad cursor', { kind: 'log-page', query: { pageSize: 1, before: { t: 1 } } }],
    ['a null patch', { kind: 'settings-write', baseRev: 0, patch: null }],
    ['an array patch', { kind: 'settings-write', baseRev: 0, patch: [] }],
    ['a patch naming rev', { kind: 'settings-write', baseRev: 0, patch: { rev: 9 } }],
    ['a negative baseRev', { kind: 'settings-write', baseRev: -1, patch: {} }],
    ['an unsafe baseRev', { kind: 'settings-write', baseRev: 2 ** 60, patch: {} }],
    ['an unknown choice', { kind: 'approval-answer', id: 'a-1', choice: 'allow-forever' }],
    ['an over-long approval id', { kind: 'approval-get', id: 'a'.repeat(257) }],
    ['an empty approval id', { kind: 'approval-get', id: '' }],
    ['an over-long site', { kind: 'pins-reset', site: 'a'.repeat(5000) }],
    ['a non-boolean on', { kind: 'kill-switch', tabId: 1, on: 'yes' }],
    ['a non-string tid', { kind: 'log-trace', tid: 5, tabId: null }],
    ['the M1 trace key (callId)', { kind: 'log-trace', callId: 'c1', tabId: null }],
    ['a missing trace tab', { kind: 'log-trace', tid: 't' }],
    ['an infinite since', { kind: 'fail-open-history', since: -Infinity }],
    ['a scan of a negative tab', { kind: 'scan-now', tabId: -1 }],
    ['a scan with an extra key', { kind: 'scan-now', tabId: 1, site: 'a.test' }],
    ['a scan history with no site', { kind: 'scan-history' }],
    ['a scan history with an over-long site', { kind: 'scan-history', site: 'a'.repeat(5000) }],
    ['a scan sites request with a key', { kind: 'scan-sites', site: 'a.test' }],
    ['an undefined optional field', { kind: 'pins-list', site: undefined }],
    ['a class instance', Object.assign(new (class Req {})(), { kind: 'settings-get' })],
    ['null', null],
    ['an array', []],
    ['a string', 'status'],
  ])('refuses %s', (_name, x) => {
    expect(isPageRequest(x)).toBe(false);
  });

  it('never throws, even on a hostile object', () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error('trap');
        },
        getPrototypeOf() {
          return Object.prototype;
        },
        get() {
          return 'status';
        },
      },
    );
    expect(isPageRequest(hostile)).toBe(false);
  });
});

describe('fromExtensionPage', () => {
  it('accepts the popup and the approval window', () => {
    expect(fromExtensionPage(POPUP, SELF)).toBe(true);
    expect(fromExtensionPage(APPROVAL_WINDOW, SELF)).toBe(true);
  });

  it.each([
    ['a content script in a web page', CONTENT_SCRIPT],
    ['another extension', { ...POPUP, id: 'other-extension' }],
    ['no sender id', { url: POPUP.url }],
    ['another extension\'s URL', { ...POPUP, url: 'chrome-extension://other-extension/popup.html' }],
    ['a URL prefix trick', { ...POPUP, url: 'chrome-extension://fw-extension-id.evil.test/popup.html' }],
    ['an origin that is not this extension', { ...POPUP, origin: 'https://evil.test' }],
    ['this extension\'s page framed in a web page (tab URL)', { ...POPUP, frameId: 0, tab: { id: 7, url: 'https://evil.test/' } as chrome.tabs.Tab }],
    ['this extension\'s page loading in a web tab (pending URL)', { ...POPUP, tab: { id: 7, pendingUrl: 'https://evil.test/' } as chrome.tabs.Tab }],
    ['a subframe', { ...POPUP, frameId: 3 }],
    ['undefined', undefined],
  ])('refuses %s', (_name, sender) => {
    expect(fromExtensionPage(sender as chrome.runtime.MessageSender | undefined, SELF)).toBe(false);
  });
});

describe('approval-answer tells the window what became of an allow (Task 6)', () => {
  function deps(outcome: Promise<'policy-blocked' | 'not-remembered' | null> | null, answered = true) {
    const closeAnswered = vi.fn();
    const answer = vi.fn(() => answered);
    const d = { engine: { approvalOutcome: vi.fn(() => outcome) }, approvals: { get: vi.fn(), answer, closeAnswered } } as unknown as PageApiDeps;
    return { d, closeAnswered, answer };
  }
  it('a note: answered with it, the window left open', async () => {
    const { d, closeAnswered, answer } = deps(Promise.resolve('policy-blocked'));
    expect(await handlePageRequest({ kind: 'approval-answer', id: 'a-1', choice: 'allow-once' }, d)).toEqual({ ok: true, note: 'policy-blocked' });
    expect(answer).toHaveBeenCalledWith('a-1', 'allow-once', { keepWindow: true });
    expect(closeAnswered).toHaveBeenCalledWith('a-1', false);
  });
  it('nothing to add: true, and the window closed by the engine', async () => {
    const { d, closeAnswered } = deps(Promise.resolve(null));
    expect(await handlePageRequest({ kind: 'approval-answer', id: 'a-1', choice: 'allow-site' }, d)).toBe(true);
    expect(closeAnswered).toHaveBeenCalledWith('a-1', true);
  });
  it('a deny or an unknown approval: the plain answer, as before', async () => {
    const deny = deps(Promise.resolve('policy-blocked'));
    expect(await handlePageRequest({ kind: 'approval-answer', id: 'a-1', choice: 'deny' }, deny.d)).toBe(true);
    expect(deny.answer).toHaveBeenCalledWith('a-1', 'deny');
    const unknown = deps(null, false);
    expect(await handlePageRequest({ kind: 'approval-answer', id: 'a-9', choice: 'allow-once' }, unknown.d)).toBe(false);
  });
  it('a verdict that never comes: true after the bound, the window closed', async () => {
    vi.useFakeTimers();
    try {
      const { d, closeAnswered } = deps(new Promise(() => undefined));
      const r = handlePageRequest({ kind: 'approval-answer', id: 'a-1', choice: 'allow-once' }, d);
      await vi.advanceTimersByTimeAsync(APPROVAL_NOTE_WAIT_MS);
      expect(await r).toBe(true);
      expect(closeAnswered).toHaveBeenCalledWith('a-1', true);
    } finally {
      vi.useRealTimers();
    }
  });
});

/** Deps whose every method is a spy that records the call and answers `answer`. */
function spyDeps(answer: () => unknown) {
  const calls: string[] = [];
  const spy = (name: string) =>
    vi.fn(() => {
      calls.push(name);
      return answer();
    });
  const deps = {
    // No outcome to wait for: an allow is answered as before (the note path has its own tests).
    engine: { status: spy('engine.status'), setKillSwitch: spy('engine.setKillSwitch'), scanInput: spy('engine.scanInput'), approvalOutcome: vi.fn(() => null) },
    approvals: { get: spy('approvals.get'), answer: spy('approvals.answer'), closeAnswered: spy('approvals.closeAnswered') },
    settings: spy('settings'),
    writer: { write: spy('writer.write'), reset: spy('writer.reset'), read: spy('writer.read') },
    policy: { getManaged: spy('policy.getManaged'), getLocks: spy('policy.getLocks'), getState: spy('policy.getState') },
    pins: { get: spy('pins.get'), snapshot: spy('pins.snapshot'), put: spy('pins.put'), list: spy('pins.list'), remove: spy('pins.remove'), sites: spy('pins.sites'), removeAll: spy('pins.removeAll') },
    killSwitch: { isOn: spy('killSwitch.isOn'), set: spy('killSwitch.set'), list: spy('killSwitch.list') },
    grants: { has: spy('grants.has'), add: spy('grants.add'), list: spy('grants.list'), remove: spy('grants.remove') },
    log: { append: spy('log.append'), query: spy('log.query'), prune: spy('log.prune'), page: spy('log.page'), trace: spy('log.trace') },
    scans: { put: spy('scans.put'), list: spy('scans.list'), sites: spy('scans.sites') },
    tabOrigin: spy('tabOrigin'),
    onSettingsWritten: spy('onSettingsWritten'),
    now: () => Date.now(),
  } as unknown as PageApiDeps;
  return { deps, calls };
}

describe('pageMessageListener: one door', () => {
  it.each(KINDS)('%s from a web page (content script) gets no answer and has no effect', (kind) => {
    const { deps, calls } = spyDeps(() => Promise.resolve(undefined));
    const sendResponse = vi.fn();
    expect(pageMessageListener(deps, SELF)(SAMPLES[kind], CONTENT_SCRIPT, sendResponse)).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('an invalid request of an unknown kind from the extension\'s own page gets no answer and has no effect', () => {
    const { deps, calls } = spyDeps(() => Promise.resolve(undefined));
    const sendResponse = vi.fn();
    for (const bad of [{ kind: 'nope' }, null, 'status', { kind: 7 }, { kind: 'toString' }, { kind: '__proto__' }]) {
      expect(pageMessageListener(deps, SELF)(bad, POPUP, sendResponse)).toBe(false);
    }
    expect(sendResponse).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('a refused request of a known kind from the extension\'s own page gets that kind\'s failed form at once, with no effect', () => {
    const { deps, calls } = spyDeps(() => Promise.resolve(undefined));
    const answers: unknown[] = [];
    for (const bad of [{ kind: 'status', tabId: 1, extra: 1 }, { kind: 'grants-revoke', key: 7 }, { kind: 'log-page', query: { pageSize: 1, origin: 5 } }]) {
      expect(pageMessageListener(deps, SELF)(bad, POPUP, (r) => answers.push(r))).toBe(false);
    }
    expect(answers).toEqual([null, { ok: false }, null]);
    expect(calls).toEqual([]);
  });

  it('a refused request of a known kind from a web page still gets no answer', () => {
    const { deps } = spyDeps(() => Promise.resolve(undefined));
    const sendResponse = vi.fn();
    expect(pageMessageListener(deps, SELF)({ kind: 'log-page', query: { pageSize: 1, origin: 5 } }, CONTENT_SCRIPT, sendResponse)).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
  });

  it('a valid request from the popup is handled and answered once', async () => {
    const w = world();
    const sendResponse = vi.fn();
    expect(pageMessageListener(w.deps, SELF)({ kind: 'status', tabId: 7 }, POPUP, sendResponse)).toBe(true);
    await flush();
    expect(sendResponse).toHaveBeenCalledTimes(1);
    expect(sendResponse.mock.calls[0]?.[0]).toMatchObject({ status: 'idle', decoyHit: null });
  });

  it('a sender whose getters throw is refused, never thrown out of the listener', () => {
    const { deps } = spyDeps(() => undefined);
    const sender = Object.defineProperty({}, 'id', {
      get() {
        throw new Error('boom');
      },
    }) as chrome.runtime.MessageSender;
    expect(pageMessageListener(deps, SELF)(SAMPLES.status, sender, vi.fn())).toBe(false);
  });
});

describe('handlePageRequest never rejects', () => {
  const FAILED: { [K in PageKind]: PageResponses[K] } = {
    status: null,
    'approval-get': null,
    'approval-answer': false,
    'kill-switch': { ok: false, error: 'storage' },
    'kill-switch-host': { ok: false, error: 'storage' },
    'settings-get': { ok: false, error: 'storage' },
    'settings-write': { ok: false, error: 'storage' },
    'settings-reset': { ok: false, error: 'storage' },
    'sites-list': { ok: false, error: 'policy' },
    'pins-list': { ok: false, error: 'storage' },
    'pins-reset': { ok: false, removed: 0 },
    'pins-sites': { ok: false, error: 'storage' },
    'pins-reset-all': { ok: false, removed: 0 },
    'grants-list': { ok: false, error: 'storage' },
    'grants-revoke': { ok: false },
    'log-page': null,
    'log-trace': { ok: false, error: 'storage' },
    'fail-open-history': { ok: false, error: 'storage' },
    'scan-now': { ok: false, error: 'failed' },
    'scan-history': { ok: false, error: 'storage' },
    'scan-sites': { ok: false, error: 'storage' },
  };

  it.each(KINDS)('%s: every store rejecting answers the failed form', async (kind) => {
    const { deps } = spyDeps(() => Promise.reject(new Error('gone')));
    await expect(handlePageRequest(SAMPLES[kind], deps)).resolves.toEqual(FAILED[kind]);
  });

  it.each(KINDS)('%s: every store throwing synchronously answers the failed form', async (kind) => {
    const { deps } = spyDeps(() => {
      throw new Error('sync');
    });
    await expect(handlePageRequest(SAMPLES[kind], deps)).resolves.toEqual(FAILED[kind]);
  });

  it('settings-write with a rejecting store answers storage and does not touch the cache', async () => {
    const w = world();
    w.local.failWith = new Error('quota');
    expect(await w.ask(SAMPLES['settings-write'])).toMatchObject({ ok: false, error: 'storage' });
    expect(w.onSettingsWritten).not.toHaveBeenCalled();
  });

  it('a request that is not a PageRequest is answered undefined, with no effect', async () => {
    const { deps, calls } = spyDeps(() => Promise.resolve(1));
    expect(await handlePageRequest({ kind: 'status', tabId: -5 } as PageRequest, deps)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('a failing onSettingsWritten does not fail the write', async () => {
    const w = world();
    const r = await w.ask(SAMPLES['settings-write'], { ...w.deps, onSettingsWritten: () => { throw new Error('x'); } });
    expect(r).toMatchObject({ ok: true, settings: { preset: 'strict', rev: 1 } });
  });
});

describe('settings', () => {
  it('settings-write re-validates in the worker', async () => {
    const w = world();
    const r = await w.ask({ kind: 'settings-write', baseRev: 0, patch: { userRules: { format: 'webmcp-firewall.rules', version: 2, rules: [] } as never } });
    expect(r).toMatchObject({ ok: false, error: 'invalid' });
    expect(w.local.data.has(STORAGE_KEYS.settings)).toBe(false);
    expect(w.onSettingsWritten).not.toHaveBeenCalled();
  });

  it('settings-write refuses a site action that is not in siteKey form (it would never match)', async () => {
    const w = world();
    expect(await w.ask({ kind: 'settings-write', baseRev: 0, patch: { siteActions: [{ site: 'Example.test.', action: 'block' }] } })).toMatchObject({ ok: false, error: 'invalid' });
  });

  it('settings-write refuses a locked field', async () => {
    const w = world();
    w.policyState.locks = { ...ALL_UNLOCKED, preset: true };
    expect(await w.ask({ kind: 'settings-write', baseRev: 0, patch: { preset: 'relaxed' } })).toEqual({ ok: false, error: 'locked', errors: ['preset'] });
    expect(w.onSettingsWritten).not.toHaveBeenCalled();
  });

  it('a call after settings-write uses the new preset (the cache is replaced before the answer)', async () => {
    const w = world();
    await w.send(register(TOOLS.unannotated_transfer_funds, { regId: 'r' }));
    void w.send(call('c1', 'r', TRANSFER_ARGS));
    await flush();
    expect(w.verdicts('c1')).toEqual([{ outcome: 'ask', approvalId: 'a-1' }]);
    const written = await w.ask({ kind: 'settings-write', baseRev: 0, patch: { preset: 'relaxed' } });
    expect(written).toMatchObject({ ok: true, settings: { preset: 'relaxed', rev: 1 } });
    expect(w.onSettingsWritten).toHaveBeenCalledTimes(1);
    void w.send(call('c2', 'r', TRANSFER_ARGS));
    await flush();
    expect(w.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
  });

  it('settings-reset writes the defaults, refreshes the cache, and keeps locked fields under a lock', async () => {
    const w = world();
    w.local.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', rev: 4 });
    expect(await w.ask({ kind: 'settings-reset' })).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, rev: 5 } });
    expect(w.onSettingsWritten).toHaveBeenCalledWith({ ...DEFAULT_SETTINGS, rev: 5 });
    w.local.data.set(STORAGE_KEYS.settings, { ...DEFAULT_SETTINGS, decoys: true, preset: 'strict', rev: 5 });
    w.policyState.locks = { ...ALL_UNLOCKED, decoys: true };
    expect(await w.ask({ kind: 'settings-reset' })).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, decoys: true, rev: 6 } });
    expect(w.onSettingsWritten).toHaveBeenLastCalledWith({ ...DEFAULT_SETTINGS, decoys: true, rev: 6 });
  });

  it('settings-get answers the settings, the locks and the managed rules', async () => {
    const w = world();
    w.local.data.set(STORAGE_KEYS.settings, { preset: 'strict', rev: 3 });
    expect(await w.ask({ kind: 'settings-get' })).toEqual({ ok: true, settings: { ...DEFAULT_SETTINGS, preset: 'strict', rev: 3 }, locks: ALL_UNLOCKED, managedRules: [], policy: UNMANAGED });
  });

  it('settings-get answers effective settings and the policy, all from one policy state', async () => {
    const w = world();
    w.local.data.set(STORAGE_KEYS.settings, { preset: 'balanced', decoys: false, logRetentionDays: 30, rev: 3 });
    const managed = fakeStorageArea({ readOnly: true });
    const rules = { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: '*', tool: 'transfer_*', action: 'block' }] };
    managed.data.set('preset', 'strict');
    managed.data.set('decoys', true);
    managed.data.set('rules', JSON.stringify(rules));
    const source = managedPolicySource({ read: () => managed.area.get(null), session: fakeStorageArea().area, local: fakeStorageArea().area, now: () => 7 });
    const getState = vi.spyOn(source, 'getState');
    const getLocks = vi.spyOn(source, 'getLocks');
    const getManaged = vi.spyOn(source, 'getManaged');
    const r = await w.ask({ kind: 'settings-get' }, { ...w.deps, policy: source });
    expect(r).toEqual({
      ok: true,
      settings: { ...DEFAULT_SETTINGS, preset: 'strict', decoys: true, logRetentionDays: 30, rev: 3 },
      locks: { ...ALL_UNLOCKED, preset: true, decoys: true },
      managedRules: rules.rules,
      policy: { managed: true, policy: { preset: 'strict', decoys: true, rules }, issues: [], readAt: 7, readError: null, lastValidFrom: 'none', confirmed: true, everManaged: true },
    });
    expect(getState).toHaveBeenCalledTimes(1);
    expect(getLocks).not.toHaveBeenCalled();
    expect(getManaged).not.toHaveBeenCalled();
    // The stored settings are unchanged: the policy is applied in the answer only.
    expect(w.local.data.get(STORAGE_KEYS.settings)).toMatchObject({ preset: 'balanced', decoys: false });
  });

  it('the invalid answer carries the policy (invalid stored settings still fail open under it)', async () => {
    const w = world();
    w.local.data.set(STORAGE_KEYS.settings, { preset: 'paranoid', rev: 2 });
    const state: PolicyState = { managed: true, policy: { preset: 'strict', killSwitchSites: ['example.test'] }, issues: [{ field: 'decoys', error: 'must be true or false', kept: 'unset' }], readAt: 5, readError: null, lastValidFrom: 'none', confirmed: true, everManaged: true };
    w.policyState.state = state;
    const r = await w.ask({ kind: 'settings-get' });
    expect(r).toMatchObject({ ok: false, error: 'invalid', rev: 2, locks: { ...ALL_UNLOCKED, preset: true, killSwitchHosts: ['example.test'] }, managedRules: [], policy: state });
  });

  it('settings-get says the stored settings are invalid and returns them raw, as data, for export', async () => {
    const w = world();
    const raw = { preset: 'paranoid', userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: '*', tool: 'x', action: 'block' }] }, rev: 6 };
    w.local.data.set(STORAGE_KEYS.settings, raw);
    const r = await w.ask({ kind: 'settings-get' });
    expect(r).toMatchObject({ ok: false, error: 'invalid', rev: 6, raw, locks: ALL_UNLOCKED, managedRules: [], policy: UNMANAGED });
    if (!r.ok && r.error === 'invalid') expect(r.errors[0]).toContain('preset');
    // The page can repair the bad field with a write based on the raw rev.
    expect(await w.ask({ kind: 'settings-write', baseRev: 6, patch: { preset: 'balanced' } })).toMatchObject({ ok: true, settings: { rev: 7 } });
  });

  it('settings-get leaves out a raw value over 5 MiB of JSON', async () => {
    const w = world();
    w.local.data.set(STORAGE_KEYS.settings, { preset: 'x'.repeat(RAW_SETTINGS_MAX_BYTES), rev: 1 });
    const r = await w.ask({ kind: 'settings-get' });
    expect(r).toMatchObject({ ok: false, error: 'invalid', rev: 1, rawOmitted: 'too-large' });
    expect(r).not.toHaveProperty('raw');
  });

  it('settings-get: a storage failure is storage, a policy failure is policy', async () => {
    const w = world();
    w.local.failWith = new Error('gone');
    expect(await w.ask({ kind: 'settings-get' })).toEqual({ ok: false, error: 'storage' });
    const p = world();
    expect(await p.ask({ kind: 'settings-get' }, { ...p.deps, policy: { getManaged: async () => null, getLocks: async () => ALL_UNLOCKED, getState: () => Promise.reject(new Error('x')) } })).toEqual({ ok: false, error: 'policy' });
  });

  it('settings-write and kill-switch-host report a policy that cannot be read as policy', async () => {
    const w = world();
    const policy: PolicySource = { getManaged: async () => null, getLocks: () => Promise.reject(new Error('x')), getState: async () => UNMANAGED };
    const d = { ...w.deps, writer: settingsWriter(w.local.area, policy), policy };
    expect(await w.ask({ kind: 'settings-write', baseRev: 0, patch: { decoys: true } }, d)).toMatchObject({ ok: false, error: 'policy' });
    expect(await w.ask({ kind: 'kill-switch-host', host: 'a.test', on: false }, d)).toEqual({ ok: false, error: 'policy' });
  });
});

describe("kill switch: the organization's sites (M3 task 5)", () => {
  const SHOP: Sender = { tabId: 7, frameId: 0, documentId: 'doc-shop', origin: 'http://a.example.test' };
  const lockTo = (w: ReturnType<typeof world>, hosts: string[]) => {
    w.policyState.locks = { ...ALL_UNLOCKED, killSwitchHosts: hosts };
  };

  it('subdomain of a policy host cannot be turned off', async () => {
    const w = world();
    await w.deps.killSwitch.set('a.example.test', true);
    lockTo(w, ['example.test']);
    expect(await w.ask({ kind: 'kill-switch-host', host: 'a.example.test', on: false })).toEqual({ ok: false, error: 'locked' });
    expect(await w.ask({ kind: 'kill-switch-host', host: 'A.Example.Test.', on: false })).toEqual({ ok: false, error: 'locked' });
    expect(await w.deps.killSwitch.isOn('a.example.test')).toBe(true);
    expect(await w.log.query({ types: ['kill-switch'] })).toEqual([]);
  });

  it("a parent host can be turned back on when only a subdomain is the organization's; the organization's rule stays", async () => {
    const w = world();
    await w.deps.killSwitch.set('example.test', true);
    await w.deps.killSwitch.setPolicyHosts(['a.example.test'], () => true);
    lockTo(w, ['a.example.test']);
    expect(await w.ask({ kind: 'kill-switch-host', host: 'example.test', on: false })).toEqual({ ok: true });
    expect(await w.deps.killSwitch.hosts()).toEqual({ person: [], policy: ['a.example.test'] });
    expect(await w.deps.killSwitch.isOn('example.test')).toBe(false);
    expect(await w.deps.killSwitch.isOn('www.a.example.test')).toBe(true);
  });

  it('the installed rule locks a host even when the policy read no longer names it (P7)', async () => {
    const w = world();
    await w.deps.killSwitch.set('kept.test', true);
    await w.deps.killSwitch.setPolicyHosts(['kept.test'], () => true);
    // The locks (from a late or failed read) say nothing: the installed rule still counts.
    expect(await w.ask({ kind: 'kill-switch-host', host: 'kept.test', on: false })).toEqual({ ok: false, error: 'locked' });
    w.tabs.set(7, 'https://www.kept.test');
    expect(await w.ask({ kind: 'kill-switch', tabId: 7, on: false })).toEqual({ ok: false, error: 'locked' });
  });

  it('popup kill switch answers locked', async () => {
    const w = world();
    w.tabs.set(7, 'http://a.example.test/');
    await w.ask({ kind: 'kill-switch', tabId: 7, on: true });
    const before = (await w.log.query({ types: ['kill-switch'] })).length;
    lockTo(w, ['example.test']);
    expect(await w.ask({ kind: 'kill-switch', tabId: 7, on: false })).toEqual({ ok: false, error: 'locked' });
    expect(await w.deps.killSwitch.isOn('a.example.test')).toBe(true);
    expect(await w.log.query({ types: ['kill-switch'] })).toHaveLength(before);
    // Turning on is never refused.
    expect(await w.ask({ kind: 'kill-switch', tabId: 7, on: true })).toEqual({ ok: true });
  });

  it('kill-switch answers policy when locks cannot be read, storage when the installed rule cannot', async () => {
    const w = world();
    w.tabs.set(7, 'https://a.test');
    await w.deps.killSwitch.set('a.test', true);
    const noLocks: PolicySource = { getManaged: async () => null, getLocks: () => Promise.reject(new Error('x')), getState: async () => UNMANAGED };
    expect(await w.ask({ kind: 'kill-switch', tabId: 7, on: false }, { ...w.deps, policy: noLocks })).toEqual({ ok: false, error: 'policy' });
    const noRule = { ...w.deps, killSwitch: { ...w.deps.killSwitch, policyHosts: () => Promise.reject(new Error('gone')) } };
    expect(await w.ask({ kind: 'kill-switch', tabId: 7, on: false }, noRule)).toEqual({ ok: false, error: 'storage' });
    expect(await w.ask({ kind: 'kill-switch-host', host: 'a.test', on: false }, noRule)).toEqual({ ok: false, error: 'storage' });
    expect(await w.deps.killSwitch.isOn('a.test')).toBe(true);
  });

  it('kill-switch answers no-page for a tab with no site, and the failed form is storage', async () => {
    const w = world();
    expect(await w.ask({ kind: 'kill-switch', tabId: 7, on: true })).toEqual({ ok: false, error: 'no-page' });
    const throwing = { ...w.deps, engine: { ...w.deps.engine, setKillSwitch: () => Promise.reject(new Error('boom')) } } as unknown as PageApiDeps;
    w.tabs.set(7, 'https://a.test');
    expect(await w.ask({ kind: 'kill-switch', tabId: 7, on: true }, throwing)).toEqual({ ok: false, error: 'storage' });
  });

  it('kill-switch-host answers full at the cap', async () => {
    const w = world();
    const full = { ...w.deps, killSwitch: { ...w.deps.killSwitch, set: () => Promise.reject(new KillSwitchFullError()) } };
    expect(await w.ask({ kind: 'kill-switch-host', host: 'a.test', on: true }, full)).toEqual({ ok: false, error: 'full' });
    expect(await w.log.query({ types: ['kill-switch'] })).toEqual([]);
    expect(MAX_PERSON_KILL_SWITCHES).toBe(4990);
  });

  it('status carries killSwitchLocked', async () => {
    const w = world();
    await w.send({ kind: 'register', regId: 'r1', tool: TOOLS.get_balance, stripped: [], script: 'http://a.example.test/app.js', ok: true }, SHOP);
    w.tabs.set(7, 'http://a.example.test');
    expect(await w.ask({ kind: 'status', tabId: 7 })).toMatchObject({ killSwitch: false, killSwitchLocked: false, killSwitchBy: null });
    // Locked by the policy's locks alone (its rule not installed): locked, but not off.
    lockTo(w, ['example.test']);
    expect(await w.ask({ kind: 'status', tabId: 7 })).toMatchObject({ killSwitch: false, killSwitchLocked: true, killSwitchBy: null });
    // Installed: off by the organization, through the parent host.
    await w.deps.killSwitch.setPolicyHosts(['example.test'], () => true);
    expect(await w.ask({ kind: 'status', tabId: 7 })).toMatchObject({ status: 'kill-switch', killSwitch: true, killSwitchVia: 'example.test', killSwitchLocked: true, killSwitchBy: 'organization' });
    // The person's own switch too: both.
    await w.deps.killSwitch.set('a.example.test', true);
    expect(await w.ask({ kind: 'status', tabId: 7 })).toMatchObject({ killSwitch: true, killSwitchVia: null, killSwitchLocked: true, killSwitchBy: 'both' });
    // Locks unreadable: the installed rule still locks.
    lockTo(w, []);
    expect(await w.ask({ kind: 'status', tabId: 7 }, { ...w.deps, policy: { getManaged: async () => null, getLocks: () => Promise.reject(new Error('x')), getState: async () => UNMANAGED } })).toMatchObject({ killSwitchLocked: true });
  });

  it('status for a tab that has sent nothing yet uses the host setKillSwitch would use', async () => {
    const w = world();
    w.tabs.set(9, 'https://www.org.test');
    await w.deps.killSwitch.setPolicyHosts(['org.test'], () => true);
    expect(await w.ask({ kind: 'status', tabId: 9 })).toMatchObject({ status: 'idle', killSwitch: true, killSwitchBy: 'organization', killSwitchVia: 'org.test', killSwitchLocked: true });
    expect(await w.ask({ kind: 'kill-switch', tabId: 9, on: false })).toEqual({ ok: false, error: 'locked' });
  });

  it('a policy host whose rule could not be installed is not shown off (P15), but stays locked', async () => {
    const w = world();
    lockTo(w, ['org.test']);
    w.policyState.state = { ...UNMANAGED, managed: true, policy: { killSwitchSites: ['org.test'] }, readAt: 1, confirmed: true, everManaged: true };
    const failing = { ...w.deps.killSwitch, policyApplyFailed: () => true };
    const d = { ...w.deps, killSwitch: failing };
    const sites = await w.ask({ kind: 'sites-list' }, d);
    expect(sites).toEqual({ ok: true, items: [] });
    w.tabs.set(7, 'https://org.test');
    expect(await w.ask({ kind: 'status', tabId: 7 }, d)).toMatchObject({ killSwitch: false, killSwitchLocked: true });
    const got = await w.ask({ kind: 'settings-get' }, d);
    expect(got.ok && got.policy.issues).toEqual([{ field: 'killSwitchSites', error: KILL_SWITCH_NOT_APPLIED, kept: 'unset' }]);
  });

  it('sites-list says who: the person, the organization (its installed rule), or both', async () => {
    const w = world();
    await w.deps.killSwitch.set('mine.test', true);
    await w.deps.killSwitch.set('both.test', true);
    await w.deps.killSwitch.setPolicyHosts(['both.test', 'org.test'], () => true);
    const r = await w.ask({ kind: 'sites-list' });
    const by = (site: string) => (r.ok ? r.items.find((i) => i.site === site) : undefined);
    expect(by('mine.test')).toMatchObject({ killSwitch: true, killSwitchBy: 'person', killSwitchLocked: false });
    expect(by('org.test')).toMatchObject({ killSwitch: true, killSwitchBy: 'organization', killSwitchLocked: true });
    expect(by('both.test')).toMatchObject({ killSwitch: true, killSwitchBy: 'both', killSwitchLocked: true });
  });

  it('settings-get shows the installed hosts the state does not name (P7), locked, and an apply failure as an issue', async () => {
    const w = world();
    await w.deps.killSwitch.setPolicyHosts(['kept.test'], () => true);
    // A browser start: the read has not confirmed the empty policy, the rule from before stays.
    w.policyState.state = { ...UNMANAGED, readAt: 1 };
    const got = await w.ask({ kind: 'settings-get' });
    expect(got).toMatchObject({ ok: true, locks: { killSwitchHosts: ['kept.test'] }, policy: { managed: true, policy: { killSwitchSites: ['kept.test'] }, issues: [] } });
    const failed = await w.ask({ kind: 'settings-get' }, { ...w.deps, killSwitch: { ...w.deps.killSwitch, policyApplyFailed: () => true } });
    expect(failed.ok && failed.policy.issues).toEqual([{ field: 'killSwitchSites', error: KILL_SWITCH_NOT_APPLIED, kept: 'last-valid' }]);
    // A rule that cannot be read adds nothing.
    const unread = await w.ask({ kind: 'settings-get' }, { ...w.deps, killSwitch: { ...w.deps.killSwitch, policyHosts: () => Promise.reject(new Error('gone')) } });
    expect(unread).toMatchObject({ ok: true, locks: { killSwitchHosts: [] }, policy: { managed: false, policy: {} } });
  });

  it('D1: a policy that sets other keys but no killSwitchSites shows the installed hosts as kept from an earlier policy', async () => {
    const w = world();
    await w.deps.killSwitch.setPolicyHosts(['kept.test'], () => true);
    w.policyState.state = { ...UNMANAGED, managed: true, policy: { preset: 'strict' }, readAt: 1, confirmed: true, everManaged: true };
    const got = await w.ask({ kind: 'settings-get' });
    expect(got).toMatchObject({ ok: true, policy: { killSwitchFromEarlier: true, policy: { preset: 'strict', killSwitchSites: ['kept.test'] } } });
    // An empty read at browser start: the hosts are shown, but not as kept by the other keys.
    w.policyState.state = { ...UNMANAGED, readAt: 1 };
    const start = await w.ask({ kind: 'settings-get' });
    expect(start.ok && start.policy.killSwitchFromEarlier).toBeUndefined();
  });

  it("settings reset and writes never touch the organization's rule", async () => {
    const w = world();
    await w.deps.killSwitch.setPolicyHosts(['org.test'], () => true);
    await w.deps.killSwitch.set('mine.test', true);
    expect(await w.ask({ kind: 'settings-write', baseRev: 0, patch: { siteActions: [{ site: 'org.test', action: 'allow' }] } })).toMatchObject({ ok: true });
    expect(await w.ask({ kind: 'settings-reset' })).toMatchObject({ ok: true });
    expect(await w.deps.killSwitch.hosts()).toEqual({ person: ['mine.test'], policy: ['org.test'] });
    expect(POLICY_KILL_SWITCH_RULE_ID).toBe(1_000_000);
  });
});

describe('kill switch', () => {
  it('kill-switch-host refuses a host locked by policy', async () => {
    const w = world();
    await w.deps.killSwitch.set('a.test', true);
    w.policyState.locks = { ...ALL_UNLOCKED, killSwitchHosts: ['a.test'] };
    expect(await w.ask({ kind: 'kill-switch-host', host: 'a.test', on: false })).toEqual({ ok: false, error: 'locked' });
    expect(await w.ask({ kind: 'kill-switch-host', host: 'A.TEST', on: false })).toEqual({ ok: false, error: 'locked' });
    expect(await w.deps.killSwitch.isOn('a.test')).toBe(true);
    expect(await w.log.query({ types: ['kill-switch'] })).toEqual([]);
    // Turning a locked host on is no change policy forbids.
    expect(await w.ask({ kind: 'kill-switch-host', host: 'a.test', on: true })).toEqual({ ok: true });
  });

  it('kill-switch from the popup refuses a locked host too', async () => {
    const w = world();
    w.tabs.set(7, 'https://a.test');
    await w.deps.killSwitch.set('a.test', true);
    w.policyState.locks = { ...ALL_UNLOCKED, killSwitchHosts: ['a.test'] };
    expect(await w.ask({ kind: 'kill-switch', tabId: 7, on: false })).toEqual({ ok: false, error: 'locked' });
    expect(await w.deps.killSwitch.isOn('a.test')).toBe(true);
    w.policyState.locks = ALL_UNLOCKED;
    await w.ask({ kind: 'kill-switch', tabId: 7, on: false });
    expect(await w.deps.killSwitch.isOn('a.test')).toBe(false);
  });

  it('kill-switch from the popup cannot turn a host off while the policy cannot be read', async () => {
    const w = world();
    w.tabs.set(7, 'https://a.test');
    await w.deps.killSwitch.set('a.test', true);
    await w.ask({ kind: 'kill-switch', tabId: 7, on: false }, { ...w.deps, policy: { getManaged: async () => null, getLocks: () => Promise.reject(new Error('x')), getState: async () => UNMANAGED } });
    expect(await w.deps.killSwitch.isOn('a.test')).toBe(true);
  });

  it.each([['a b'], [''], ['a'.repeat(300)], ['a.test:8080'], ['u@a.test'], ['a.test/x'], ['http://a.test']])('kill-switch-host refuses a malformed host %#', async (host) => {
    const w = world();
    expect(await w.ask({ kind: 'kill-switch-host', host, on: true })).toEqual({ ok: false, error: 'invalid' });
    expect(await w.deps.killSwitch.list()).toEqual([]);
  });

  it('kill-switch-host sets the switch and logs the change as a person\'s action', async () => {
    const w = world();
    expect(await w.ask({ kind: 'kill-switch-host', host: 'B.test', on: true })).toEqual({ ok: true });
    expect(await w.deps.killSwitch.isOn('b.test')).toBe(true);
    expect(await w.ask({ kind: 'kill-switch-host', host: 'b.test', on: false })).toEqual({ ok: true });
    expect(await w.deps.killSwitch.isOn('b.test')).toBe(false);
    const rows = (await w.log.query({ types: ['kill-switch'] })).reverse();
    expect(rows).toEqual([
      expect.objectContaining({ type: 'kill-switch', site: 'b.test', on: true, tabId: null, origin: null, person: true }),
      expect.objectContaining({ type: 'kill-switch', site: 'b.test', on: false, tabId: null, origin: null, person: true }),
    ]);
  });

  it('kill-switch-host answers storage when the switch cannot be set (and logs nothing)', async () => {
    const w = world();
    const d = { ...w.deps, killSwitch: { ...w.deps.killSwitch, set: () => Promise.reject(new Error('rule limit')) } };
    expect(await w.ask({ kind: 'kill-switch-host', host: 'a.test', on: true }, d)).toEqual({ ok: false, error: 'storage' });
    expect(await w.log.query({ types: ['kill-switch'] })).toEqual([]);
  });

  it('kill-switch-host still answers ok when only the log row cannot be stored', async () => {
    const w = world();
    const log: LogStore = { ...w.log, append: () => Promise.reject(new Error('full')) };
    expect(await w.ask({ kind: 'kill-switch-host', host: 'a.test', on: true }, { ...w.deps, log })).toEqual({ ok: true });
  });
});

describe('sites, pins, grants', () => {
  it('sites-list merges pins, kill-switch hosts and site actions, bounded and sorted by site', async () => {
    const w = world();
    const pin = (pinnedAt: number) => ({ hash: 'h', tool: TOOLS.get_balance, ownerOrigin: null, pinnedAt });
    await w.deps.pins.put('c.test', 'x', pin(5));
    await w.deps.pins.put('c.test', 'y', pin(9));
    await w.deps.pins.put('b.test:8080', 'x', pin(3));
    await w.deps.killSwitch.set('b.test', true);
    await w.deps.killSwitch.set('a.test', true);
    w.local.data.set(STORAGE_KEYS.settings, { siteActions: [{ site: 'd.test', action: 'block' }, { site: 'c.test', action: 'allow' }] });
    w.policyState.locks = { ...ALL_UNLOCKED, killSwitchHosts: ['a.test'] };
    expect(await w.ask({ kind: 'sites-list' })).toEqual({
      ok: true,
      items: [
        { site: 'a.test', host: 'a.test', killSwitch: true, killSwitchVia: null, killSwitchLocked: true, killSwitchBy: 'person', action: null, pins: 0, lastSeen: null },
        { site: 'b.test:8080', host: 'b.test', killSwitch: true, killSwitchVia: null, killSwitchLocked: false, killSwitchBy: 'person', action: null, pins: 1, lastSeen: 3 },
        { site: 'c.test', host: 'c.test', killSwitch: false, killSwitchVia: null, killSwitchLocked: false, killSwitchBy: null, action: 'allow', pins: 2, lastSeen: 9 },
        { site: 'd.test', host: 'd.test', killSwitch: false, killSwitchVia: null, killSwitchLocked: false, killSwitchBy: null, action: 'block', pins: 0, lastSeen: null },
      ],
    });
  });

  it('sites-list: a subdomain of a switched-off host is off too, and says which host', async () => {
    const w = world();
    const pin = { hash: 'h', tool: TOOLS.get_balance, ownerOrigin: null, pinnedAt: 1 };
    await w.deps.pins.put('shop.example.test', 'x', pin);
    await w.deps.pins.put('a.b.example.test:8443', 'x', pin);
    await w.deps.pins.put('b.example.test', 'x', pin);
    await w.deps.pins.put('notexample.test', 'x', pin);
    await w.deps.pins.put('10.0.0.1', 'x', pin);
    await w.deps.killSwitch.set('example.test', true);
    await w.deps.killSwitch.set('b.example.test', true);
    await w.deps.killSwitch.set('0.0.1', true);
    w.policyState.locks = { ...ALL_UNLOCKED, killSwitchHosts: ['Example.Test.'] };
    const r = await w.ask({ kind: 'sites-list' });
    const by = (site: string) => (r.ok ? r.items.find((i) => i.site === site) : undefined);
    expect(by('example.test')).toMatchObject({ killSwitch: true, killSwitchVia: null, killSwitchLocked: true });
    expect(by('shop.example.test')).toMatchObject({ killSwitch: true, killSwitchVia: 'example.test', killSwitchLocked: true });
    // The nearest switched-off host is named.
    expect(by('a.b.example.test:8443')).toMatchObject({ host: 'a.b.example.test', killSwitch: true, killSwitchVia: 'b.example.test', killSwitchLocked: true });
    expect(by('b.example.test')).toMatchObject({ killSwitch: true, killSwitchVia: null, killSwitchLocked: true });
    expect(by('notexample.test')).toMatchObject({ killSwitch: false, killSwitchVia: null, killSwitchLocked: false });
    // IP addresses have no parent hosts.
    expect(by('10.0.0.1')).toMatchObject({ killSwitch: false, killSwitchVia: null });
  });

  it('sites-list lists at most MAX_SITES_LISTED sites and says it cut the list', async () => {
    const w = world();
    const map: Record<string, unknown> = {};
    for (let i = 0; i < MAX_SITES_LISTED + 5; i++) map[`s${String(i).padStart(5, '0')}.test|x`] = { hash: 'h', tool: TOOLS.get_balance, ownerOrigin: null, pinnedAt: i };
    w.local.data.set(STORAGE_KEYS.pins, map);
    const r = await w.ask({ kind: 'sites-list' });
    expect(r.ok && r.items.length).toBe(MAX_SITES_LISTED);
    expect(r.ok && r.truncated).toBe(true);
    expect(r.ok && r.items[0]?.site).toBe('s00000.test');
  });

  it('pins-reset removes one tool or a whole site, and the next registration pins again', async () => {
    const w = world();
    await w.send(register(TOOLS.get_balance, { regId: 'g' }));
    await w.send(register(TOOLS.unannotated_transfer_funds, { regId: 't' }));
    await flush();
    expect(await w.ask({ kind: 'pins-list', site: 'localhost:5180' })).toMatchObject({ ok: true, items: [{ tool: 'get_balance' }, { tool: 'transfer_funds' }] });
    expect(await w.ask({ kind: 'pins-reset', site: 'localhost:5180', tool: 'get_balance' })).toEqual({ ok: true, removed: 1 });
    expect(await w.ask({ kind: 'pins-list' })).toMatchObject({ ok: true, items: [{ tool: 'transfer_funds' }] });
    expect(await w.ask({ kind: 'pins-reset', site: 'localhost:5180' })).toEqual({ ok: true, removed: 1 });
    expect(await w.ask({ kind: 'pins-list' })).toEqual({ ok: true, items: [] });
    await w.send(register(TOOLS.get_balance, { regId: 'g2' }));
    await flush();
    expect(await w.ask({ kind: 'pins-list' })).toMatchObject({ ok: true, items: [{ site: 'localhost:5180', tool: 'get_balance' }] });
  });

  it('pins-list of an empty store is an empty list, a failing store is storage', async () => {
    const w = world();
    expect(await w.ask({ kind: 'pins-list' })).toEqual({ ok: true, items: [] });
    await w.deps.pins.put('localhost:5180', 'x', { hash: 'h', tool: TOOLS.get_balance, ownerOrigin: null, pinnedAt: 1 });
    w.local.data.set(`${STORAGE_KEYS.pinSitePrefix}localhost:5180`, 'corrupted');
    expect(await w.ask({ kind: 'pins-list' })).toEqual({ ok: false, error: 'storage' });
    expect(await w.ask({ kind: 'pins-list', site: 'localhost:5180' })).toEqual({ ok: false, error: 'storage' });
  });

  it('sites-list counts pins from the index (pins.sites), never by listing the pins', async () => {
    const w = world();
    const pin = { hash: 'h', tool: TOOLS.get_balance, ownerOrigin: null, pinnedAt: 5 };
    await w.deps.pins.put('a.test', 'x', pin);
    await w.deps.pins.put('a.test', 'y', { ...pin, pinnedAt: 9 });
    await w.deps.pins.put('b.test', 'x', pin);
    const sites = vi.spyOn(w.deps.pins, 'sites');
    const list = vi.spyOn(w.deps.pins, 'list');
    const r = await w.ask({ kind: 'sites-list' });
    expect(sites).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
    expect(r.ok && r.items.map((i) => [i.site, i.pins, i.lastSeen])).toEqual([
      ['a.test', 2, 9],
      ['b.test', 1, 5],
    ]);
  });

  it('grants-revoke removes the grant: the next call is asked again', async () => {
    const w = world();
    await w.send(register(TOOLS.unannotated_transfer_funds, { regId: 'r' }));
    void w.send(call('c1', 'r', TRANSFER_ARGS));
    await flush();
    expect(await w.ask({ kind: 'approval-get', id: 'a-1' })).toMatchObject({ approvalId: 'a-1', tool: { name: 'transfer_funds' }, argsShown: { text: expect.any(String) } });
    expect(await w.ask({ kind: 'approval-answer', id: 'a-1', choice: 'allow-site' })).toBe(true);
    expect(await w.ask({ kind: 'approval-answer', id: 'a-1', choice: 'deny' })).toBe(false);
    await flush();
    void w.send(call('c2', 'r', TRANSFER_ARGS));
    await flush();
    expect(w.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'session-grant' }]);
    expect(await w.ask({ kind: 'grants-list' })).toEqual({ ok: true, items: ['localhost:5180|transfer_funds'] });
    expect(await w.ask({ kind: 'grants-revoke', key: 'localhost:5180|transfer_funds' })).toEqual({ ok: true });
    expect(await w.ask({ kind: 'grants-list' })).toEqual({ ok: true, items: [] });
    void w.send(call('c3', 'r', TRANSFER_ARGS));
    await flush();
    expect(w.verdicts('c3')).toEqual([{ outcome: 'ask', approvalId: 'a-2' }]);
    // The person's answer is logged as theirs (existing engine behaviour, through the new door).
    expect(await w.log.query({ types: ['approval'] })).toEqual([expect.objectContaining({ choice: 'allow-site', person: true })]);
  });

  it('approval-get of an unknown id is null; status of an unknown tab is idle', async () => {
    const w = world();
    expect(await w.ask({ kind: 'approval-get', id: 'nope' })).toBeNull();
    expect(await w.ask({ kind: 'status', tabId: 99 })).toMatchObject({ status: 'idle', decoyHit: null });
  });
});

describe('log', () => {
  it('log-page clamps and passes through', async () => {
    const w = world();
    for (let i = 0; i < LOG_PAGE_MAX + 10; i++) await w.log.append({ t: i, tabId: 1, origin: SITE, type: 'unwrapped-tool', name: `n${i}` });
    const big = await w.ask({ kind: 'log-page', query: { pageSize: 1e9 } });
    expect(big?.events).toHaveLength(LOG_PAGE_MAX);
    const small = await w.ask({ kind: 'log-page', query: { pageSize: 0.5, types: ['unwrapped-tool'] } });
    expect(small?.events).toMatchObject([{ name: `n${LOG_PAGE_MAX + 9}` }]);
    expect(await w.ask({ kind: 'log-page', query: { pageSize: 5, before: small!.next! } })).toMatchObject({ events: [{ name: `n${LOG_PAGE_MAX + 8}` }, {}, {}, {}, {}] });
  });

  it('log-page answers null when the store fails', async () => {
    const w = world();
    expect(await w.ask({ kind: 'log-page', query: { pageSize: 5 } }, { ...w.deps, log: { ...w.log, page: () => Promise.reject(new Error('x')) } })).toBeNull();
  });

  it('log-trace answers the rows of one call by its engine-minted tid; empty and failed are told apart', async () => {
    const w = world();
    await w.send(register(TOOLS.get_balance, { regId: 'r' }));
    await w.send(call('c1', 'r', {}, { name: 'get_balance' }));
    await flush();
    const [callRow] = await w.log.query({ types: ['call'] });
    const tid = callRow!.tid!;
    const r = await w.ask({ kind: 'log-trace', tid, tabId: 7 });
    expect(r.ok && r.items.map((e) => e.type)).toEqual(['call', 'verdict']);
    expect(await w.ask({ kind: 'log-trace', tid: 'c1', tabId: 7 })).toEqual({ ok: true, items: [] });
    expect(await w.ask({ kind: 'log-trace', tid, tabId: 7 }, { ...w.deps, log: { ...w.log, trace: () => Promise.reject(new Error('x')) } })).toEqual({ ok: false, error: 'storage' });
  });

  it('fail-open-history reads firewall_inactive rows in bounded pages', async () => {
    const w = world();
    for (let i = 0; i < FAIL_OPEN_SCAN_MAX + 300; i++) await w.log.append(inactive(`https://s${i % 3}.test`, 1000 + i));
    const page = vi.spyOn(w.log, 'page');
    const r = await w.ask({ kind: 'fail-open-history', since: 0 });
    expect(r.ok && r.truncated).toBe(true);
    expect(r.ok && r.items.reduce((n, s) => n + s.count, 0)).toBe(FAIL_OPEN_SCAN_MAX);
    expect(page.mock.calls.length).toBeLessThanOrEqual(Math.ceil(FAIL_OPEN_SCAN_MAX / LOG_PAGE_MAX));
    for (const [q] of page.mock.calls) expect(q).toMatchObject({ types: ['firewall_inactive'], since: 0, pageSize: LOG_PAGE_MAX });
  });

  it('fail-open-history counts only what is at or after since', async () => {
    const w = world();
    await w.log.append(inactive('https://a.test', 10));
    await w.log.append(inactive('https://a.test', 30));
    expect(await w.ask({ kind: 'fail-open-history', since: 20 })).toEqual({ ok: true, items: [{ origin: 'https://a.test', count: 1, last: 30, reasons: ['timeout'], flagged: false }] });
  });
});

describe('failOpenSummary', () => {
  const NOW = 10 * 86_400_000;
  const HOUR = 3_600_000;

  it('groups firewall_inactive by origin, flags 3 in 24 h, does not flag 3 spread over 3 days', () => {
    const events: LogEvent[] = [
      inactive('https://a.test', NOW - 1 * HOUR),
      inactive('https://a.test', NOW - 2 * HOUR, { reason: 'channel' }),
      inactive('https://a.test', NOW - 3 * HOUR),
      inactive('https://b.test', NOW - 1 * HOUR),
      inactive('https://b.test', NOW - 30 * HOUR),
      inactive('https://b.test', NOW - 60 * HOUR),
      { t: NOW, tabId: 1, origin: 'https://a.test', type: 'kill-switch', site: 'a.test', on: true },
      inactive(null, NOW),
    ];
    expect(failOpenSummary(events, NOW)).toEqual([
      { origin: 'https://a.test', count: 3, last: NOW - HOUR, reasons: ['channel', 'timeout'], flagged: true },
      { origin: 'https://b.test', count: 3, last: NOW - HOUR, reasons: ['timeout'], flagged: false },
    ]);
    expect(FAIL_OPEN_FLAG_COUNT).toBe(3);
  });

  it('does not count approval-cap or stale-frame reports (calls were still blocked)', () => {
    const events = [0, 1, 2].map((i) => inactive('https://a.test', NOW - i * 60_000, { reason: 'engine-error', detail: APPROVALS_CAPPED_DETAIL }));
    events.push(inactive('https://a.test', NOW, { reason: 'engine-error', detail: STALE_FRAME_DETAIL }));
    expect(failOpenSummary(events, NOW)).toEqual([]);
    events.push(inactive('https://a.test', NOW, { reason: 'engine-error', detail: 'log store: QuotaExceededError' }));
    expect(failOpenSummary(events, NOW)).toMatchObject([{ origin: 'https://a.test', count: 1, flagged: false }]);
  });

  it('lists at most MAX_SITES_LISTED origins, most recent first', () => {
    const events = Array.from({ length: MAX_SITES_LISTED + 3 }, (_, i) => inactive(`https://s${i}.test`, i));
    const out = failOpenSummary(events, NOW);
    expect(out).toHaveLength(MAX_SITES_LISTED);
    expect(out[0]?.origin).toBe(`https://s${MAX_SITES_LISTED + 2}.test`);
  });
});

describe('scans (Task 8)', () => {
  it('scan-now stores and returns; scan-history newest first', async () => {
    const w = world();
    await w.send(register(TOOLS.get_balance, { regId: 'g' }));
    await w.send(register(TOOLS.unannotated_transfer_funds, { regId: 't' }));
    await flush();
    const first = await w.ask({ kind: 'scan-now', tabId: 7 });
    expect(first).toMatchObject({ ok: true, stored: true, report: { format: 'webmcp-firewall.scan', site: 'localhost:5180', origin: SITE, status: 'active' } });
    if (!first.ok) return;
    expect(first.report.tools.map((t) => t.name)).toEqual(['transfer_funds', 'get_balance']);
    vi.setSystemTime(Date.now() + 1000);
    const second = await w.ask({ kind: 'scan-now', tabId: 7 });
    const history = await w.ask({ kind: 'scan-history', site: 'localhost:5180' });
    expect(history.ok && history.items.map((x) => x.t)).toEqual([second.ok && second.report.at, first.report.at]);
    expect(history.ok && history.items[1]?.report).toEqual(first.report);
    expect(await w.ask({ kind: 'scan-history', site: 'other.test' })).toEqual({ ok: true, items: [] });
  });

  it('scan-now for an unknown tab answers no-page, and stores nothing', async () => {
    const w = world();
    expect(await w.ask({ kind: 'scan-now', tabId: 99 })).toEqual({ ok: false, error: 'no-page' });
    expect(await w.ask({ kind: 'scan-history', site: 'localhost:5180' })).toEqual({ ok: true, items: [] });
  });

  it('scan-now of an inactive tab answers inactive, never a clean report', async () => {
    const w = world();
    await w.send(register(TOOLS.get_balance));
    await w.send({ kind: 'inactive', reason: 'timeout' });
    expect(await w.ask({ kind: 'scan-now', tabId: 7 })).toEqual({ ok: false, error: 'inactive', reason: 'timeout' });
    expect(await w.ask({ kind: 'scan-history', site: 'localhost:5180' })).toEqual({ ok: true, items: [] });
  });

  it('a report the store refuses is still returned, marked not stored; a failing history read is storage', async () => {
    const w = world();
    await w.send(register(TOOLS.get_balance));
    await flush();
    const scans: ScanStore<ScanReport> = { put: () => Promise.reject(new Error('quota')), list: () => Promise.reject(new Error('gone')), sites: () => Promise.reject(new Error('gone')) };
    expect(await w.ask({ kind: 'scan-now', tabId: 7 }, { ...w.deps, scans })).toMatchObject({ ok: true, stored: false, report: { tools: [{ name: 'get_balance' }] } });
    expect(await w.ask({ kind: 'scan-history', site: 'localhost:5180' }, { ...w.deps, scans })).toEqual({ ok: false, error: 'storage' });
    expect(await w.ask({ kind: 'scan-sites' }, { ...w.deps, scans })).toEqual({ ok: false, error: 'storage' });
  });

  it('scan-sites lists the stored site keys, sorted; only plain keys, at most MAX_SCAN_SITES', async () => {
    const w = world();
    expect(await w.ask({ kind: 'scan-sites' })).toEqual({ ok: true, items: [] });
    await w.send(register(TOOLS.get_balance));
    await flush();
    await w.ask({ kind: 'scan-now', tabId: 7 });
    expect(await w.ask({ kind: 'scan-sites' })).toEqual({ ok: true, items: ['localhost:5180'] });
    const many = [...Array.from({ length: MAX_SCAN_SITES + 5 }, (_, i) => `s${String(i).padStart(3, '0')}.test`).reverse(), 'http://not-a-key', 'x/y'];
    const scans: ScanStore<ScanReport> = { put: () => Promise.resolve(), list: () => Promise.resolve([]), sites: () => Promise.resolve(many) };
    const r = await w.ask({ kind: 'scan-sites' }, { ...w.deps, scans });
    expect(r.ok && r.items).toHaveLength(MAX_SCAN_SITES);
    expect(r.ok && r.items[0]).toBe('s000.test');
    expect(r.ok && r.items.every((x) => /^s\d{3}\.test$/.test(x))).toBe(true);
    expect(r).toMatchObject({ truncated: true });
  });

  it('a scan changes no protection state: pins, tab status and log are as before', async () => {
    const w = world();
    await w.send(register(TOOLS.add_payee, { regId: 'p1' }));
    await flush();
    await w.send(register({ ...TOOLS.add_payee, description: 'changed' }, { regId: 'p2', script: 'http://127.0.0.1:5181/w.js' }));
    await flush();
    const before = { pins: await w.ask({ kind: 'pins-list' }), status: await w.ask({ kind: 'status', tabId: 7 }), log: await w.log.query({}), replies: w.replies.length };
    const r = await w.ask({ kind: 'scan-now', tabId: 7 });
    await flush();
    expect(r.ok && r.report.tools.find((t) => t.party === 'third')?.pin).toBe('changed');
    expect({ pins: await w.ask({ kind: 'pins-list' }), status: await w.ask({ kind: 'status', tabId: 7 }), log: await w.log.query({}), replies: w.replies.length }).toEqual(before);
  });
});

describe('carried fixes (Task 8)', () => {
  it('a: kill-switch-host stores a trailing-dot host as the plain host', async () => {
    const w = world();
    expect(await w.ask({ kind: 'kill-switch-host', host: 'Example.TEST.', on: true })).toEqual({ ok: true });
    expect(await w.deps.killSwitch.list()).toEqual(['example.test']);
    expect(await w.ask({ kind: 'kill-switch-host', host: 'example.test', on: false })).toEqual({ ok: true });
    expect(await w.deps.killSwitch.list()).toEqual([]);
    expect((await w.log.query({ types: ['kill-switch'] })).map((e) => e.type === 'kill-switch' && e.site)).toEqual(['example.test', 'example.test']);
  });

  it('a: a trailing-dot host locked by policy cannot be turned off without the dot either', async () => {
    const w = world();
    await w.deps.killSwitch.set('example.test', true);
    w.policyState.locks = { ...ALL_UNLOCKED, killSwitchHosts: ['example.test.'] };
    expect(await w.ask({ kind: 'kill-switch-host', host: 'example.test', on: false })).toEqual({ ok: false, error: 'locked' });
  });

  it('d: pins-reset logs a person row (site, tool or all, number removed), only when it succeeded', async () => {
    const w = world();
    await w.send(register(TOOLS.get_balance, { regId: 'g' }));
    await w.send(register(TOOLS.add_payee, { regId: 'a' }));
    await flush();
    await w.ask({ kind: 'pins-reset', site: 'localhost:5180', tool: 'get_balance' });
    await w.ask({ kind: 'pins-reset', site: 'localhost:5180' });
    await w.ask({ kind: 'pins-reset', site: 'localhost:5180' }, { ...w.deps, pins: { ...w.deps.pins, remove: () => Promise.reject(new Error('x')) } });
    await flush();
    const rows = (await w.log.query({ types: ['pins-reset'] })).reverse();
    expect(rows).toEqual([
      expect.objectContaining({ type: 'pins-reset', site: 'localhost:5180', tool: 'get_balance', removed: 1, person: true, tabId: null, origin: null }),
      expect.objectContaining({ type: 'pins-reset', site: 'localhost:5180', tool: null, removed: 1, person: true }),
    ]);
  });

  it('A-T1: forgetting a tool stored under a hashed key logs its stored, cut name, never the hash', async () => {
    const w = world();
    const name = 'n'.repeat(300);
    const base = { hash: 'h', tool: { name, description: 'd', inputSchema: { type: 'object' } }, ownerOrigin: 'http://localhost:5180', pinnedAt: 1 };
    await w.deps.pins.put('localhost:5180', name, base as never);
    const [item] = await w.deps.pins.list('localhost:5180');
    const key = item!.key ?? '';
    expect(key.startsWith('sha256:')).toBe(true);
    await w.ask({ kind: 'pins-reset', site: 'localhost:5180', tool: key });
    await flush();
    const [row] = await w.log.query({ types: ['pins-reset'] });
    expect(row).toMatchObject({ type: 'pins-reset', removed: 1 });
    expect(String((row as { tool: string }).tool)).not.toContain('sha256:');
    expect((row as { tool: string }).tool).toBe(item!.tool);
  });

  it('pins-sites lists every site with its count and size; pins-reset-all forgets them all and logs a person row', async () => {
    const w = world();
    await w.send(register(TOOLS.get_balance, { regId: 'g' }));
    await w.send(register(TOOLS.add_payee, { regId: 'a' }));
    await flush();
    const sites = await w.ask({ kind: 'pins-sites' });
    expect(sites).toMatchObject({ ok: true, items: [{ site: 'localhost:5180', count: 2 }] });
    expect(sites && 'items' in sites && sites.items[0]!.bytes).toBeGreaterThan(0);
    expect(await w.ask({ kind: 'pins-sites', match: 'LOCALHOST' })).toMatchObject({ ok: true, items: [{ site: 'localhost:5180' }] });
    expect(await w.ask({ kind: 'pins-sites', match: 'nothing' })).toEqual({ ok: true, items: [] });
    expect(isPageRequest({ kind: 'pins-sites', match: 5 })).toBe(false);
    expect(await w.ask({ kind: 'pins-reset-all' })).toEqual({ ok: true, removed: 2 });
    expect(await w.ask({ kind: 'pins-sites' })).toEqual({ ok: true, items: [] });
    await w.ask({ kind: 'pins-reset-all' }, { ...w.deps, pins: { ...w.deps.pins, removeAll: () => Promise.reject(new Error('x')) } });
    await flush();
    const rows = await w.log.query({ types: ['pins-reset'] });
    expect(rows).toEqual([expect.objectContaining({ type: 'pins-reset', site: null, tool: null, removed: 2, person: true })]);
  });

  it('d: grants-revoke logs a person row only when it succeeded', async () => {
    const w = world();
    await w.deps.grants.add('localhost:5180|transfer_funds');
    await w.ask({ kind: 'grants-revoke', key: 'localhost:5180|transfer_funds' });
    await w.ask({ kind: 'grants-revoke', key: 'x|y' }, { ...w.deps, grants: { ...w.deps.grants, remove: () => Promise.reject(new Error('x')) } });
    await flush();
    expect(await w.log.query({ types: ['grants-revoke'] })).toEqual([expect.objectContaining({ type: 'grants-revoke', key: 'localhost:5180|transfer_funds', person: true })]);
  });

  it('d: settings-write and settings-reset log the names of the fields that changed, never their values', async () => {
    const w = world();
    const secret = 'p-alice-private-note';
    const rules = { format: 'webmcp-firewall.rules' as const, version: 1 as const, rules: [{ site: 'localhost:5180', tool: secret, action: 'block' as const }] };
    const r1 = await w.ask({ kind: 'settings-write', baseRev: 0, patch: { preset: 'strict', decoys: false, userRules: rules } });
    expect(r1.ok).toBe(true);
    // Refused writes log nothing.
    expect((await w.ask({ kind: 'settings-write', baseRev: 0, patch: { preset: 'relaxed' } })).ok).toBe(false);
    // Under a lock the reset keeps the locked level: only the person's own fields are logged as changed.
    w.policyState.locks = { ...ALL_UNLOCKED, preset: true };
    expect((await w.ask({ kind: 'settings-reset' })).ok).toBe(true);
    w.policyState.locks = ALL_UNLOCKED;
    expect((await w.ask({ kind: 'settings-reset' })).ok).toBe(true);
    await flush();
    const rows = (await w.log.query({ types: ['settings-write', 'settings-reset'] })).reverse();
    expect(rows).toEqual([
      expect.objectContaining({ type: 'settings-write', fields: ['preset', 'userRules'], person: true, tabId: null, origin: null }),
      expect.objectContaining({ type: 'settings-reset', fields: ['userRules'], person: true }),
      expect.objectContaining({ type: 'settings-reset', fields: ['preset'], person: true }),
    ]);
    expect(JSON.stringify(rows)).not.toContain(secret);
    expect(JSON.stringify(rows)).not.toContain('strict');
  });

  it('e: a popup kill-switch change on a tab the engine has no record of is logged as a person row', async () => {
    const w = world();
    w.tabs.set(12, 'https://fresh.test');
    await w.ask({ kind: 'kill-switch', tabId: 12, on: true });
    await flush();
    expect(await w.log.query({ types: ['kill-switch'] })).toEqual([expect.objectContaining({ tabId: 12, site: 'fresh.test', on: true, person: true })]);
  });
});

describe('Task 8 fix round 1: dotted kill-switch hosts from milestone 1', () => {
  it('a stored dotted host is listed plain, turned off by either form, and a turn-off that changed nothing logs nothing', async () => {
    const w = world();
    w.local.data.set(STORAGE_KEYS.killSwitch, { 'example.test.': 1 });
    expect(await w.ask({ kind: 'sites-list' })).toMatchObject({ ok: true, items: [{ site: 'example.test', host: 'example.test', killSwitch: true }] });
    expect(await w.ask({ kind: 'kill-switch-host', host: 'example.test.', on: false })).toEqual({ ok: true });
    expect(await w.deps.killSwitch.list()).toEqual([]);
    expect(await w.ask({ kind: 'kill-switch-host', host: 'example.test', on: false })).toEqual({ ok: true });
    expect((await w.log.query({ types: ['kill-switch'] })).map((e) => e.type === 'kill-switch' && [e.site, e.on])).toEqual([['example.test', false]]);
  });
});

describe('Task 8 fix round 1: answers and person rows', () => {
  it('scan-history of a string that is not a site key answers invalid', async () => {
    const w = world();
    for (const site of ['http://a.test', 'a.test/x', 'A.TEST', 'a.test.', 'u@a.test']) expect(await w.ask({ kind: 'scan-history', site })).toEqual({ ok: false, error: 'invalid' });
    expect(await w.ask({ kind: 'scan-history', site: 'a.test:8080' })).toEqual({ ok: true, items: [] });
  });

  it('pins-reset that removed nothing and grants-revoke of a missing key log no person row', async () => {
    const w = world();
    expect(await w.ask({ kind: 'pins-reset', site: 'nothing.test' })).toEqual({ ok: true, removed: 0 });
    expect(await w.ask({ kind: 'grants-revoke', key: 'nothing.test|x' })).toEqual({ ok: true });
    await flush();
    expect(await w.log.query({ types: ['pins-reset', 'grants-revoke'] })).toEqual([]);
  });

  it('settings-write compares with what it replaced only when the read was at its baseRev', async () => {
    const w = world();
    // X (baseRev 0) and Y (baseRev 1) race: Y reads rev 0, then X lands (rev 1), then Y lands (rev 2).
    const x = w.ask({ kind: 'settings-write', baseRev: 0, patch: { preset: 'strict' } });
    const y = w.ask({ kind: 'settings-write', baseRev: 1, patch: { preset: 'balanced' } });
    expect((await x).ok).toBe(true);
    expect((await y).ok).toBe(true);
    await flush();
    const rows = (await w.log.query({ types: ['settings-write'] })).reverse();
    // Y changed the preset (strict → balanced); compared with the rev-0 read it would look unchanged.
    expect(rows.map((e) => e.type === 'settings-write' && e.fields)).toEqual([['preset'], ['preset']]);
  });
});

describe('policy-changed broadcast (Task 3b)', () => {
  it('isPolicyChanged accepts exactly { kind: "policy-changed" }', () => {
    expect(isPolicyChanged(POLICY_CHANGED)).toBe(true);
    expect(isPolicyChanged({ kind: 'policy-changed' })).toBe(true);
    expect(isPolicyChanged({ kind: 'policy-changed', policy: { preset: 'strict' } })).toBe(false);
    expect(isPolicyChanged({ kind: 'status' })).toBe(false);
    expect(isPolicyChanged(null)).toBe(false);
    expect(isPolicyChanged('policy-changed')).toBe(false);
    expect(Object.keys(POLICY_CHANGED)).toEqual(['kind']);
  });

  it('isPolicyChangedFromWorker accepts it only from this extension and not from a tab (a content script)', () => {
    const id = 'abcdefghijklmnopabcdefghijklmnop';
    expect(isPolicyChangedFromWorker(POLICY_CHANGED, { id, url: `chrome-extension://${id}/sw.js` }, id)).toBe(true);
    expect(isPolicyChangedFromWorker(POLICY_CHANGED, { id, tab: { id: 1 } as chrome.tabs.Tab, url: 'https://example.test/' }, id)).toBe(false);
    expect(isPolicyChangedFromWorker(POLICY_CHANGED, { id: 'other' }, id)).toBe(false);
    expect(isPolicyChangedFromWorker(POLICY_CHANGED, undefined, id)).toBe(false);
    expect(isPolicyChangedFromWorker({ kind: 'policy-changed', x: 1 }, { id }, id)).toBe(false);
  });

  it('a policy-changed message sent to the worker is not a request: no answer, no effect', () => {
    const w = world();
    const sendResponse = vi.fn();
    expect(isPageRequest(POLICY_CHANGED)).toBe(false);
    expect(pageMessageListener(w.deps, SELF)(POLICY_CHANGED, POPUP, sendResponse)).toBe(false);
    expect(sendResponse).not.toHaveBeenCalled();
  });
});
