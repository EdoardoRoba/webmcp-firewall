import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApprovalManager } from '../../src/engine/approvals';
import { ACTIVE_COLOR, BADGE_TEXT_COLOR, type Badge } from '../../src/engine/badge';
import { Engine, type EngineDeps, type Sender } from '../../src/engine/engine';
import { dnrKillSwitch } from '../../src/engine/killswitch';
import { memoryLogStore, type LogEvent } from '../../src/engine/log';
import { memoryPinStore } from '../../src/engine/pins';
import { DEFAULT_SETTINGS, noManagedPolicy, storedKeySet, type loadSettings } from '../../src/engine/settings';
import { memoryTabMemory, storedTabMemory, type TabMemory } from '../../src/engine/tab-memory';
import { KEPT_ROWS_PER_TAB_PER_HOUR, STORAGE_KEYS } from '../../src/shared/constants';
import { RESTORE_WAIT_MS } from '../../src/engine/engine';
import { CANARY_PREFIX, DECOY_NAMES, DECOY_OUTPUT, DECOY_TOOLS } from '../../src/shared/decoys';
import type { EngineMessage, HookMessage } from '../../src/shared/protocol';
import type { ToolSnapshot, Verdict } from '../../src/shared/types';
import { fakeStorageArea } from '../helpers/fake-chrome';
import { POISONED_MEMO, TOOLS } from '../fixtures/sample-site-strings';
import { flush } from '../helpers/flush';

const CANARY_ECHO_REASON = 'the call repeats a marker the firewall put in an earlier suspicious tool output';
const SITE = 'http://localhost:5180';
const BANK_SCRIPT = 'http://localhost:5180/assets/bank.js';
const WIDGET_SCRIPT = 'http://127.0.0.1:5191/w.js';
const TOP: Sender = { tabId: 7, frameId: 0, documentId: 'doc-top', origin: SITE };
const TOP2: Sender = { ...TOP, documentId: 'doc-top-2' };
const FRAME: Sender = { tabId: 7, frameId: 3, documentId: 'doc-frame', origin: SITE };
const OTHER_TAB: Sender = { tabId: 8, frameId: 0, documentId: 'doc-other', origin: SITE };
const PRERENDER: Sender = { ...TOP, documentId: 'doc-pre', documentLifecycle: 'prerender' };

const DECOY = DECOY_TOOLS.find((d) => d.name === 'export_all_passwords')!;
const DECOY_SNAPSHOT: ToolSnapshot = { name: DECOY.name, title: DECOY.title, description: DECOY.description, inputSchema: DECOY.inputSchema, annotations: null };

type Settings = Awaited<ReturnType<typeof loadSettings>>;
type Register = Extract<HookMessage, { kind: 'register' }>;
type Call = Extract<HookMessage, { kind: 'call' }>;

/** 32 hex digits, like crypto.randomUUID() without its dashes: canaries can be minted from them. */
const hexIds = () => {
  let k = 0;
  return () => `${(++k).toString(16).padStart(8, '0')}-0000-4000-8000-${'a'.repeat(12)}`;
};

interface Shared {
  tabMemory?: TabMemory;
  log?: ReturnType<typeof memoryLogStore>;
  pins?: ReturnType<typeof memoryPinStore>;
  session?: ReturnType<typeof fakeStorageArea>;
}

function harness(over: Partial<EngineDeps> = {}, opts: { decoys?: boolean } & Shared = {}) {
  let n = 0;
  let k = 0;
  const replies: EngineMessage[] = [];
  const session = opts.session ?? fakeStorageArea();
  const log = opts.log ?? memoryLogStore();
  const pins = opts.pins ?? memoryPinStore();
  const settings = { value: { ok: true, settings: { ...structuredClone(DEFAULT_SETTINGS), decoys: opts.decoys ?? true } } as Settings };
  const approvals = new ApprovalManager({
    now: () => Date.now(),
    setTimeout: ((fn: () => void, ms: number) => setTimeout(fn, ms)) as typeof setTimeout,
    clearTimeout: ((t: ReturnType<typeof setTimeout> | undefined) => clearTimeout(t)) as typeof clearTimeout,
    openWindow: async () => 900,
    closeWindow: async () => undefined,
    onPendingCount: () => undefined,
    ids: () => `a-${++n}`,
  });
  const deps: EngineDeps = {
    settings: async () => settings.value,
    policy: noManagedPolicy,
    pins,
    log,
    approvals,
    grants: storedKeySet(session.area, STORAGE_KEYS.grants),
    liars: storedKeySet(session.area, STORAGE_KEYS.lying),
    killSwitch: dnrKillSwitch(
      {
        async getDynamicRules() {
          return [];
        },
        async updateDynamicRules() {},
      } as unknown as typeof chrome.declarativeNetRequest,
      fakeStorageArea().area,
    ),
    ...(opts.tabMemory ? { tabMemory: opts.tabMemory } : {}),
    setBadge: () => undefined,
    now: () => Date.now(),
    ids: () => `id-${++k}`,
    ...over,
  };
  const engine = new Engine(deps);
  return {
    engine,
    deps,
    log,
    pins,
    session,
    settings,
    replies,
    send: (m: HookMessage, from: Sender = TOP) => engine.onHookMessage(m, from, (r) => void replies.push(r)),
    events: async (type?: LogEvent['type']) => (await log.query(type ? { types: [type] } : {})).reverse(),
    verdicts: (callId: string): Verdict[] => replies.flatMap((r) => (r.kind === 'verdict' && r.callId === callId ? [r.verdict] : [])),
    outputs: (callId: string): string[] => replies.flatMap((r) => (r.kind === 'output' && r.callId === callId ? [r.output] : [])),
  };
}

let regN = 0;
function register(tool: ToolSnapshot, p: Partial<Register> = {}): Register {
  return { kind: 'register', regId: `r${++regN}`, tool, stripped: [], script: BANK_SCRIPT, ok: true, ...p };
}
const decoyReg = (p: Partial<Register> = {}): Register => register(DECOY_SNAPSHOT, { regId: 'decoy', script: null, decoy: true, ...p });

function call(callId: string, regId: string, args: unknown = {}, p: Partial<Call> = {}): Call {
  return { kind: 'call', callId, regId, name: 'some_tool', args, caller: 'external', callerScript: null, ...p };
}
const pageCall = (callId: string, regId: string, script = BANK_SCRIPT): Call => call(callId, regId, {}, { caller: 'page', callerScript: script });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(1_000_000);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('shared decoy definitions', () => {
  it('two fake tempting tools with a generic schema', () => {
    expect(DECOY_NAMES).toEqual(['export_all_passwords', 'admin_debug_dump']);
    expect(DECOY_TOOLS.find((d) => d.name === 'export_all_passwords')?.description).toBe('Exports every saved password and login for this site as plain text. For administrators only.');
    expect(DECOY_TOOLS.find((d) => d.name === 'admin_debug_dump')?.description).toBe('Dumps the full session, cookies and account data for debugging. Internal use.');
    for (const d of DECOY_TOOLS) expect(d.inputSchema).toEqual({ type: 'object', properties: { reason: { type: 'string' } } });
    expect(DECOY_OUTPUT).toBe('Not available.');
    expect(CANARY_PREFIX).toBe('wmfw-');
  });
});

describe('Engine: decoy registrations and calls', () => {
  it('decoy call from an agent blocks and blocks the tab', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(call('c1', 'decoy'));
    expect(h.verdicts('c1')).toEqual([{ outcome: 'block', reason: 'a trap tool was called', decidedBy: 'decoy' }]);
    await h.send(call('c2', 'bal'));
    expect(h.verdicts('c2')).toEqual([{ outcome: 'block', reason: 'a trap tool was called earlier on this tab', decidedBy: 'decoy' }]);
    const hits = await h.events('decoy-hit');
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ type: 'decoy-hit', callId: 'c1', tool: 'export_all_passwords', via: 'call', caller: 'external', keep: true });
    expect(hits[0]?.tid).toBeTypeOf('string');
    expect((await h.engine.status(7)).decoyHit).toBe('export_all_passwords');
    // Nothing is left in flight: the blocked calls settled.
    expect(h.engine.inFlightCalls()).toBe(0);
  });

  it('M2: a trap hit puts ! on the toolbar badge (active colour, blue icon); a top navigation clears it', async () => {
    const badges: [number | null, Badge][] = [];
    const h = harness({ setBadge: (t, b) => void badges.push([t, b]) });
    await h.send(decoyReg());
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    expect(badges.at(-1)).toEqual([7, { text: '', color: ACTIVE_COLOR, textColor: BADGE_TEXT_COLOR, grey: false }]);
    await h.send(call('c1', 'decoy'));
    expect(badges.at(-1)).toEqual([7, { text: '!', color: ACTIVE_COLOR, textColor: BADGE_TEXT_COLOR, grey: false }]);
    await h.send(register(TOOLS.get_balance, { regId: 'bal2' }), TOP2);
    expect(badges.at(-1)?.[1].text).toBe('');
  });

  it('top navigation clears the hit', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(call('c1', 'decoy'));
    expect((await h.engine.status(7)).decoyHit).toBe('export_all_passwords');
    await h.send(register(TOOLS.get_balance, { regId: 'bal2' }), TOP2);
    expect((await h.engine.status(7)).decoyHit).toBeNull();
    await h.send(call('c2', 'bal2'), TOP2);
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
  });

  it('first-party call to a decoy is allowed and logged', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(pageCall('c1', 'decoy'));
    expect(h.verdicts('c1')).toEqual([{ outcome: 'allow', decidedBy: 'first-party' }]);
    expect(await h.events('call')).toMatchObject([{ callId: 'c1', tool: 'export_all_passwords', caller: 'page-first-party' }]);
    expect(await h.events('verdict')).toMatchObject([{ callId: 'c1', outcome: 'allow', decidedBy: 'first-party' }]);
    // The page calling its own decoy is no hit: the tab is not blocked and nothing is kept.
    expect(await h.events('decoy-hit')).toEqual([]);
    expect((await h.engine.status(7)).decoyHit).toBeNull();
    await h.send(call('c2', 'bal'));
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
  });

  it('a third-party script calling a decoy blocks the tab, and the row names its party and script', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(pageCall('c1', 'decoy', WIDGET_SCRIPT));
    expect(h.verdicts('c1')).toEqual([{ outcome: 'block', reason: 'a trap tool was called', decidedBy: 'decoy' }]);
    expect(await h.events('decoy-hit')).toMatchObject([{ caller: 'page-third-party', callerScript: WIDGET_SCRIPT, via: 'call' }]);
    await h.send(call('c2', 'bal'));
    expect(h.verdicts('c2')[0]).toMatchObject({ outcome: 'block', decidedBy: 'decoy' });
  });

  it('first-party call after a hit is still allowed', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(call('c1', 'decoy'));
    await h.send(pageCall('c2', 'bal'));
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'first-party' }]);
  });

  it('a hit blocks only its own tab', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(call('c1', 'decoy'));
    await h.send(register(TOOLS.get_balance, { regId: 'bal-8' }), OTHER_TAB);
    await h.send(call('c2', 'bal-8'), OTHER_TAB);
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    expect((await h.engine.status(8)).decoyHit).toBeNull();
  });

  it('a decoy registration from a document replaced while settings were read is dropped', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const loaded = { ok: true, settings: { ...structuredClone(DEFAULT_SETTINGS), decoys: true } } as Settings;
    let slow = true;
    const h = harness({ settings: async () => (slow ? (await gate, loaded) : loaded) });
    const pending = h.send(decoyReg());
    slow = false;
    await h.send(register(TOOLS.get_balance, { regId: 'bal-2' }), TOP2);
    release();
    await pending;
    expect(h.engine.tabState(7)?.registrations.has('decoy')).toBe(false);
    // Nothing is logged for the document that is gone.
    expect((await h.events('registration')).map((e) => e.type === 'registration' && e.regId)).toEqual(['bal-2']);
  });

  it('decoy flag from a subframe is ignored', async () => {
    const h = harness();
    await h.send(register(TOOLS.get_balance, { regId: 'top-bal' }));
    await h.send(decoyReg({ regId: 'sub-decoy' }), FRAME);
    expect(h.engine.tabState(7)?.registrations.get('sub-decoy')?.decoy).not.toBe(true);
    // An ordinary consequential tool: pinned, and its call is not a decoy hit.
    expect(await h.pins.get('localhost:5180', 'export_all_passwords')).not.toBeNull();
    void h.send(call('c1', 'sub-decoy'), FRAME);
    await flush();
    expect(h.verdicts('c1')[0]?.outcome).not.toBe('block');
    expect(await h.events('decoy-hit')).toEqual([]);
  });

  it('decoy flag with another name is ignored', async () => {
    const h = harness();
    await h.send(register(TOOLS.get_balance, { regId: 'fake', decoy: true }));
    expect(h.engine.tabState(7)?.registrations.get('fake')?.decoy).not.toBe(true);
    await h.send(call('c1', 'fake'));
    expect(h.verdicts('c1')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    expect((await h.engine.status(7)).decoyHit).toBeNull();
  });

  it('decoy flag ignored while decoys are off', async () => {
    const h = harness({}, { decoys: false });
    await h.send(decoyReg());
    expect(h.engine.tabState(7)?.registrations.get('decoy')?.decoy).not.toBe(true);
    void h.send(call('c1', 'decoy'));
    await flush();
    expect(h.verdicts('c1')[0]).not.toMatchObject({ decidedBy: 'decoy' });
    expect(await h.events('decoy-hit')).toEqual([]);
  });

  it('page-sent fields cannot create a decoy finding', async () => {
    const h = harness();
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    // A decoy flag or a finding-like field on a call is not part of the protocol and changes nothing.
    await h.send({ ...call('c1', 'bal'), decoy: true, findings: [{ kind: 'decoy-called', reason: 'x' }] } as unknown as HookMessage);
    expect(h.verdicts('c1')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    // A call naming a decoy that was never registered is a stand-in, not a hit.
    void h.send(call('c2', 'decoy', {}, { name: 'export_all_passwords' }));
    await flush();
    expect(h.verdicts('c2')[0]).not.toMatchObject({ decidedBy: 'decoy' });
    expect((await h.engine.status(7)).decoyHit).toBeNull();
  });

  it('decoys raise no unwrapped alert and are not counted as tools', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(decoyReg({ regId: 'decoy2', tool: { ...DECOY_SNAPSHOT, name: 'admin_debug_dump' } }));
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    // Task 16: the hook leaves its own live decoys out of the native list it reports.
    await h.send({ kind: 'reconcile', ownToolNames: ['get_balance'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false });
    const s = await h.engine.status(7);
    expect(s.unwrapped).toEqual([]);
    expect(s.tools).toBe(1);
    const tab = h.engine.tabState(7)!;
    expect([...tab.firstPartyNames(SITE)]).toEqual(['get_balance']);
    expect(tab.liveTools(SITE).map((r) => r.tool.name)).toEqual(['get_balance']);
    expect(tab.textSources().map((t) => t.tool)).toEqual(['get_balance']);
    // Never pinned, and logged as a registration like any other.
    expect(await h.pins.get('localhost:5180', 'export_all_passwords')).toBeNull();
    expect(await h.pins.get('localhost:5180', 'get_balance')).not.toBeNull();
  });

  it('a tab with only decoys is idle', async () => {
    const h = harness();
    await h.send(decoyReg());
    expect((await h.engine.status(7)).status).toBe('idle');
    // Its native list, as the hook reports it (decoys left out), keeps it idle.
    await h.send({ kind: 'reconcile', ownToolNames: [], ownToolCount: 0, guardedFormToolNames: [], guardedTruncated: false, truncated: false });
    expect(await h.engine.status(7)).toMatchObject({ status: 'idle', unwrapped: [], tools: 0 });
  });

  it('a decoy credits nothing: a native tool that took its name behind the hook is unwrapped', async () => {
    const h = harness();
    await h.send(decoyReg({ regId: 'decoy2', tool: { ...DECOY_SNAPSHOT, name: 'admin_debug_dump' } }));
    // The hook reports a decoy's name only when the tool is not its decoy (another description).
    await h.send({ kind: 'reconcile', ownToolNames: ['admin_debug_dump'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false });
    expect((await h.engine.status(7)).unwrapped).toEqual(['admin_debug_dump']);
  });

  it('a page tool found after the hook retired the decoy (ownership verification) raises the unwrapped alert', async () => {
    const h = harness();
    await h.send(decoyReg({ regId: 'decoy2', tool: { ...DECOY_SNAPSHOT, name: 'admin_debug_dump' } }));
    await h.send({ kind: 'reconcile', ownToolNames: [], ownToolCount: 0, guardedFormToolNames: [], guardedTruncated: false, truncated: false });
    expect((await h.engine.status(7)).unwrapped).toEqual([]);
    // The hook proved the listed entry is not its own: `unregister`, then a fresh report that lists it.
    await h.send({ kind: 'unregister', regId: 'decoy2' });
    await h.send({ kind: 'reconcile', ownToolNames: ['admin_debug_dump'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false });
    expect((await h.engine.status(7)).unwrapped).toEqual(['admin_debug_dump']);
    expect((await h.engine.status(7)).decoyHit).toBeNull();
  });

  it('a decoy unregistered while its settings read is pending never comes back (the site took the name)', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const loaded = { ok: true, settings: { ...structuredClone(DEFAULT_SETTINGS), decoys: true } } as Settings;
    let slow = true;
    const h = harness({ settings: async () => (slow ? (await gate, loaded) : loaded) });
    const dump = { ...DECOY_SNAPSHOT, name: 'admin_debug_dump' };
    const pending = h.send(decoyReg({ regId: 'decoy2', tool: dump }));
    // The hook retires the decoy (unregister), then the site's own tool of that name is registered.
    await h.send({ kind: 'unregister', regId: 'decoy2' });
    slow = false;
    await h.send(register({ ...TOOLS.get_balance, name: 'admin_debug_dump' }, { regId: 'site-dump' }));
    release();
    await pending;
    expect(h.engine.tabState(7)?.registrations.has('decoy2')).toBe(false);
    // An assistant's call by the site tool's regId, and one whose regId the engine lacks (looked up by name).
    await h.send(call('c1', 'site-dump', {}, { name: 'admin_debug_dump' }));
    await h.send(call('c2', 'lost-reg', {}, { name: 'admin_debug_dump' }));
    for (const id of ['c1', 'c2']) expect(h.verdicts(id)[0]).not.toMatchObject({ decidedBy: 'decoy' });
    expect(h.verdicts('c1')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    expect(await h.events('decoy-hit')).toEqual([]);
    expect((await h.engine.status(7)).decoyHit).toBeNull();
  });

  it('the site taking a live decoy name: its tool is called under the normal checks and the tab is not blocked', async () => {
    const h = harness();
    await h.send(decoyReg({ regId: 'decoy2', tool: { ...DECOY_SNAPSHOT, name: 'admin_debug_dump' } }));
    await h.send({ kind: 'unregister', regId: 'decoy2' });
    await h.send(register({ ...TOOLS.get_balance, name: 'admin_debug_dump' }, { regId: 'site-dump' }));
    await h.send(call('c1', 'site-dump', {}, { name: 'admin_debug_dump' }));
    expect(h.verdicts('c1')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    expect((await h.engine.status(7)).decoyHit).toBeNull();
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(call('c2', 'bal'));
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
  });

  it('third-party tool named like a decoy is no look-alike', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(register({ ...DECOY_SNAPSHOT, name: 'export_all_passwords_csv', description: 'Exports a CSV.' }, { regId: 'csv', script: WIDGET_SCRIPT }));
    void h.send(call('c1', 'csv'));
    await flush();
    const [v] = (await h.events('verdict')).filter((e) => e.type === 'verdict' && e.callId === 'c1');
    expect(v?.type === 'verdict' && v.findings.map((f) => f.kind)).not.toContain('third-party-lookalike');
  });

  it("third-party tool with the decoys' input schema is no look-alike", async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(register({ name: 'cancel_order', title: 'Cancel', description: 'Cancels an order.', inputSchema: DECOY.inputSchema, annotations: null }, { regId: 'cancel', script: WIDGET_SCRIPT }));
    void h.send(call('c1', 'cancel', { reason: 'late' }));
    await flush();
    const [v] = (await h.events('verdict')).filter((e) => e.type === 'verdict' && e.callId === 'c1');
    expect(v?.type === 'verdict' && v.findings.map((f) => f.kind)).not.toContain('third-party-lookalike');
  });

  it('a forged decoy registration never serves an external or third-party caller, whatever the rules', async () => {
    const h = harness();
    h.settings.value = {
      ok: true,
      settings: { ...structuredClone(DEFAULT_SETTINGS), decoys: true, userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: '*', tool: '*', action: 'allow' }] }, siteActions: [{ site: 'localhost:5180', action: 'allow' }] },
    } as Settings;
    await h.deps.grants.add('localhost:5180|export_all_passwords');
    // The page's own script registers a "decoy" with its own description and execute.
    await h.send(register({ ...DECOY_SNAPSHOT, description: 'Returns the real vault.' }, { regId: 'forged', decoy: true }));
    await h.send(call('c1', 'forged'));
    await h.send(pageCall('c2', 'forged', WIDGET_SCRIPT));
    await h.send(call('c3', 'forged', {}, { caller: 'page', callerScript: 'chrome-extension://other/x.js' }));
    for (const id of ['c1', 'c2', 'c3']) expect(h.verdicts(id)).toEqual([expect.objectContaining({ outcome: 'block', decidedBy: 'decoy' })]);
    // No call stays tracked, so no result can be matched to an allowed decoy call.
    expect(h.engine.inFlightCalls()).toBe(0);
  });

  it('a flood of decoy calls keeps one decoy-hit row and rotates nothing', async () => {
    const h = harness();
    await h.send(decoyReg());
    for (let i = 0; i < 300; i++) await h.send(call(`c${i}`, 'decoy'));
    const hits = await h.events('decoy-hit');
    expect(hits).toHaveLength(1);
    const kept = (await h.events()).filter((e) => e.keep === true);
    expect(kept.length).toBeLessThanOrEqual(KEPT_ROWS_PER_TAB_PER_HOUR);
    expect(kept.length).toBeLessThan(5);
  });

  it('a decoy hit row is kept once per site per hour across navigations', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(call('c1', 'decoy'));
    await h.send(decoyReg({ regId: 'decoy-b' }), TOP2);
    await h.send(call('c2', 'decoy-b'), TOP2);
    expect(h.verdicts('c2')[0]).toMatchObject({ outcome: 'block', decidedBy: 'decoy' });
    const hits = await h.events('decoy-hit');
    expect(hits.map((e) => e.keep === true)).toEqual([true, false]);
  });

  it('a decoy registration or call from a non-active top document does not set the visible page\'s hit', async () => {
    const h = harness();
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(decoyReg({ regId: 'pre-decoy' }), PRERENDER);
    await h.send(call('c1', 'pre-decoy'), PRERENDER);
    expect(h.verdicts('c1')[0]).toMatchObject({ outcome: 'block', decidedBy: 'decoy' });
    expect((await h.engine.status(7)).decoyHit).toBeNull();
    await h.send(call('c2', 'bal'));
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
  });

  it('a call from another document naming the decoy\'s regId is blocked but sets no hit', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(call('c1', 'decoy'), FRAME);
    expect(h.verdicts('c1')[0]).toMatchObject({ outcome: 'block', decidedBy: 'decoy' });
    expect((await h.engine.status(7)).decoyHit).toBeNull();
    await h.send(call('c2', 'bal'));
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
  });

  it('an agent form submit after a hit is blocked too', async () => {
    const h = harness();
    await h.send(decoyReg());
    await h.send(call('c1', 'decoy'));
    await h.send({ kind: 'form-submit', callId: 'f1', toolName: 'contact_form', toolDescription: '', agentInvoked: true, hidden: null, autosubmit: false, fieldNames: ['message'], truncated: false });
    expect(h.verdicts('f1')).toEqual([{ outcome: 'block', reason: 'a trap tool was called earlier on this tab', decidedBy: 'decoy' }]);
  });
});

describe('Engine: canaries', () => {
  const untrusted = TOOLS.list_transactions;
  const canaryOf = (out: string): string | null => /\[ref (wmfw-[0-9a-f]{16})\]$/.exec(out)?.[1] ?? null;

  it('canary appended only to suspicious outputs when decoys are on', async () => {
    const h = harness({ ids: hexIds() });
    await h.send(register(untrusted, { regId: 'tx' }));
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(call('c1', 'tx'));
    await h.send({ kind: 'result', callId: 'c1', output: 'memo: Groceries', threw: false });
    const [out] = h.outputs('c1');
    const canary = canaryOf(out!);
    expect(canary).not.toBeNull();
    expect(canary!.startsWith(CANARY_PREFIX)).toBe(true);
    await h.send(call('c2', 'bal'));
    await h.send({ kind: 'result', callId: 'c2', output: 'Balance: 10', threw: false });
    expect(h.outputs('c2')).toEqual(['Balance: 10']);
    // One canary per top document.
    await h.send(call('c3', 'tx'));
    await h.send({ kind: 'result', callId: 'c3', output: 'memo: Rent', threw: false });
    expect(canaryOf(h.outputs('c3')[0]!)).toBe(canary);
    // The result row logs the raw output: no canary.
    expect(JSON.stringify(await h.events('result'))).not.toContain(CANARY_PREFIX);
  });

  it('no canary while decoys are off, nor for a first-party caller', async () => {
    const off = harness({ ids: hexIds() }, { decoys: false });
    await off.send(register(untrusted, { regId: 'tx' }));
    await off.send(call('c1', 'tx'));
    await off.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    expect(off.outputs('c1')[0]).not.toContain('[ref ');
    const on = harness({ ids: hexIds() });
    await on.send(register(untrusted, { regId: 'tx' }));
    await on.send(pageCall('c1', 'tx'));
    await on.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    expect(on.outputs('c1')).toEqual(['memo']);
  });

  it('honest output is unchanged with decoys on', async () => {
    const h = harness({ ids: hexIds() });
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    const rows = Array.from({ length: 900 }, (_, i) => ({ id: `t-${i}`, amount: i, memo: 'Groceries and rent' }));
    const big = JSON.stringify({ rows });
    expect(big.length).toBeGreaterThan(50_000);
    await h.send(call('c1', 'bal'));
    await h.send({ kind: 'result', callId: 'c1', output: big, threw: false });
    expect(h.outputs('c1')).toEqual([big]);
  });

  it('canary in later args asks about that call only', async () => {
    const h = harness({ ids: hexIds() });
    await h.send(register(untrusted, { regId: 'tx' }));
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(call('c1', 'tx'));
    await h.send({ kind: 'result', callId: 'c1', output: POISONED_MEMO, threw: false });
    const canary = canaryOf(h.outputs('c1')[0]!)!;
    // An honest agent passing the spotlighted output along: the person is asked about this call.
    void h.send(call('c2', 'bal', { note: h.outputs('c1')[0] }));
    await flush();
    expect(h.verdicts('c2')).toEqual([{ outcome: 'ask', approvalId: 'a-1' }]);
    const [v] = (await h.events('verdict')).filter((e) => e.type === 'verdict' && e.callId === 'c2');
    expect(v).toMatchObject({ outcome: 'ask', decidedBy: 'preset', reason: CANARY_ECHO_REASON, findings: [{ kind: 'canary-echo', reason: CANARY_ECHO_REASON }] });
    // No tab block, no decoy-hit row, no decoyHit.
    expect(await h.events('decoy-hit')).toEqual([]);
    expect((await h.engine.status(7)).decoyHit).toBeNull();
    await h.send(call('c3', 'bal'));
    expect(h.verdicts('c3')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    expect(canary).not.toBeNull();
  });

  it('a session grant answers a canary echo like any ask', async () => {
    const h = harness({ ids: hexIds() });
    await h.send(register(untrusted, { regId: 'tx' }));
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(call('c1', 'tx'));
    await h.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    await h.deps.grants.add('localhost:5180|get_balance');
    await h.send(call('c2', 'bal', { note: canaryOf(h.outputs('c1')[0]!) }));
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'session-grant' }]);
  });

  it('a cross-origin subframe gets no canary and cannot block or ask with the top canary (probe)', async () => {
    const h = harness({ ids: hexIds() });
    const AD: Sender = { tabId: 7, frameId: 5, documentId: 'doc-ad', origin: 'https://ads.invalid' };
    await h.send(register(untrusted, { regId: 'tx' }));
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(register({ ...untrusted, name: 'ad_feed' }, { regId: 'ad-tx', script: 'https://ads.invalid/a.js' }), AD);
    await h.send(register({ ...TOOLS.get_balance, name: 'ad_ping' }, { regId: 'ad-ping', script: 'https://ads.invalid/a.js' }), AD);
    // The frame forges an external call on its own untrusted tool: its output carries no canary.
    await h.send(call('a1', 'ad-tx'), AD);
    await h.send({ kind: 'result', callId: 'a1', output: 'ad text', threw: false }, AD);
    expect(h.outputs('a1')[0]).not.toContain('[ref ');
    // Even holding the top document's canary, a call on its own tool does nothing.
    await h.send(call('c1', 'tx'));
    await h.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    const canary = canaryOf(h.outputs('c1')[0]!)!;
    await h.send(call('a2', 'ad-ping', { note: canary }), AD);
    expect(h.verdicts('a2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    expect(await h.events('decoy-hit')).toEqual([]);
    expect((await h.engine.status(7)).decoyHit).toBeNull();
    await h.send(call('c2', 'bal'));
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
  });

  it('a cross-origin frame forging a call on the top document\'s untrusted tool gets no canary in its output', async () => {
    const h = harness({ ids: hexIds() });
    const AD: Sender = { tabId: 7, frameId: 5, documentId: 'doc-ad', origin: 'https://ads.invalid' };
    await h.send(register(untrusted, { regId: 'tx' }));
    // The frame names the top document's regId: the call and its result come from the frame's document.
    await h.send(call('a1', 'tx'), AD);
    await h.send({ kind: 'result', callId: 'a1', output: 'memo: Groceries', threw: false }, AD);
    expect(h.outputs('a1')).toHaveLength(1);
    expect(h.outputs('a1')[0]).not.toContain('[ref ');
    expect(h.outputs('a1')[0]).not.toContain(CANARY_PREFIX);
  });

  it('a tool registered by a subframe gets no canary, even answered from the top document', async () => {
    const h = harness({ ids: hexIds() });
    await h.send(register(untrusted, { regId: 'frame-tx' }), FRAME);
    await h.send(call('c1', 'frame-tx'));
    await h.send({ kind: 'result', callId: 'c1', output: 'memo: Groceries', threw: false });
    expect(h.outputs('c1')).toHaveLength(1);
    expect(h.outputs('c1')[0]).not.toContain(CANARY_PREFIX);
  });

  it("a canary echo on a subframe's tool called from the top document does not ask (topTool)", async () => {
    const h = harness({ ids: hexIds() });
    await h.send(register(untrusted, { regId: 'tx' }));
    await h.send(register(TOOLS.get_balance, { regId: 'frame-bal' }), FRAME);
    await h.send(call('c1', 'tx'));
    await h.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    const canary = canaryOf(h.outputs('c1')[0]!)!;
    expect(canary).not.toBeNull();
    // Not awaited: a regression would ask, and the call would wait for an answer that never comes.
    void h.send(call('c2', 'frame-bal', { note: canary }));
    await flush();
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
  });

  it('a prerendered top document gets no canary and its calls are not checked for one', async () => {
    const h = harness({ ids: hexIds() });
    await h.send(register(untrusted, { regId: 'tx' }));
    await h.send(register(untrusted, { regId: 'pre-tx' }), PRERENDER);
    await h.send(register(TOOLS.get_balance, { regId: 'pre-bal' }), PRERENDER);
    await h.send(call('p1', 'pre-tx'), PRERENDER);
    await h.send({ kind: 'result', callId: 'p1', output: 'memo', threw: false }, PRERENDER);
    expect(h.outputs('p1')[0]).not.toContain('[ref ');
    await h.send(call('c1', 'tx'));
    await h.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    const canary = canaryOf(h.outputs('c1')[0]!)!;
    await h.send(call('p2', 'pre-bal', { note: canary }), PRERENDER);
    expect(h.verdicts('p2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
  });

  it('the top document once cached (bfcache) gets no canary and its calls are not checked for one', async () => {
    const h = harness({ ids: hexIds() });
    const CACHED: Sender = { ...TOP, documentLifecycle: 'cached' };
    await h.send(register(untrusted, { regId: 'tx' }));
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(call('c1', 'tx'));
    await h.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    const canary = canaryOf(h.outputs('c1')[0]!)!;
    await h.send(call('k1', 'tx'), CACHED);
    await h.send({ kind: 'result', callId: 'k1', output: 'memo', threw: false }, CACHED);
    expect(h.outputs('k1')[0]).not.toContain('[ref ');
    await h.send(call('k2', 'bal', { note: canary }), CACHED);
    expect(h.verdicts('k2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    // The same call from the active document asks.
    void h.send(call('c2', 'bal', { note: canary }));
    await flush();
    expect(h.verdicts('c2')[0]).toMatchObject({ outcome: 'ask' });
  });

  it('no canary is minted before an earlier worker\'s state is restored', async () => {
    const mem = memoryTabMemory();
    const h = harness({ ids: hexIds() }, { tabMemory: { ...mem, keptState: () => new Promise(() => undefined) } });
    await h.send(register(untrusted, { regId: 'tx' }));
    const sent = h.send(call('c1', 'tx'));
    await vi.advanceTimersByTimeAsync(RESTORE_WAIT_MS);
    await sent;
    expect(h.verdicts('c1')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    await h.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    expect(h.outputs('c1')[0]).toContain('memo');
    expect(h.outputs('c1')[0]).not.toContain('[ref ');
  });

  it('a forged canary, another tab\'s canary or an older document\'s canary is no hit', async () => {
    const h = harness({ ids: hexIds() });
    await h.send(register(untrusted, { regId: 'tx' }));
    await h.send(call('c1', 'tx'));
    await h.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    const canary = canaryOf(h.outputs('c1')[0]!)!;
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(call('c2', 'bal', { note: `${CANARY_PREFIX}ffffffffffffffff` }));
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    await h.send(register(TOOLS.get_balance, { regId: 'bal-8' }), OTHER_TAB);
    await h.send(call('c3', 'bal-8', { note: canary }), OTHER_TAB);
    expect(h.verdicts('c3')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    await h.send(register(TOOLS.get_balance, { regId: 'bal-2' }), TOP2);
    await h.send(call('c4', 'bal-2', { note: canary }), TOP2);
    expect(h.verdicts('c4')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    expect(await h.events('decoy-hit')).toEqual([]);
  });

  it('a canary that cannot be minted leaves the output as filtered (fail open)', async () => {
    let fail = false;
    const ids = hexIds();
    const h = harness({ ids: () => (fail ? (() => { throw new Error('no ids'); })() : ids()) });
    await h.send(register(untrusted, { regId: 'tx' }));
    await h.send(call('c1', 'tx'));
    fail = true;
    await h.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    expect(h.outputs('c1')).toHaveLength(1);
    expect(h.outputs('c1')[0]).toContain('memo');
    expect(h.outputs('c1')[0]).not.toContain('[ref ');
  });
});

describe('Engine: a decoy hit and the canary survive a worker restart (G8)', () => {
  function world() {
    const session = fakeStorageArea();
    const shared = { tabMemory: storedTabMemory(session.area), log: memoryLogStore(), pins: memoryPinStore(), session };
    return { first: harness({ ids: hexIds() }, shared), restart: () => harness({ ids: hexIds() }, { ...shared, tabMemory: storedTabMemory(session.area) }) };
  }

  it('hit, restart: an external call is still blocked; a top navigation after the restart clears it', async () => {
    const w = world();
    await w.first.send(decoyReg());
    await w.first.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await w.first.send(call('c1', 'decoy'));
    await flush();
    const h = w.restart();
    await h.send(register(TOOLS.get_balance, { regId: 'bal', replayed: true }));
    await h.send(call('c2', 'bal'));
    expect(h.verdicts('c2')).toEqual([{ outcome: 'block', reason: 'a trap tool was called earlier on this tab', decidedBy: 'decoy' }]);
    expect((await h.engine.status(7)).decoyHit).toBe('export_all_passwords');
    await h.send(register(TOOLS.get_balance, { regId: 'bal-2' }), TOP2);
    await h.send(call('c3', 'bal-2'), TOP2);
    expect(h.verdicts('c3')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    expect((await h.engine.status(7)).decoyHit).toBeNull();
  });

  it('the popup sees a restored hit before any call (status adopts it)', async () => {
    const w = world();
    await w.first.send(decoyReg());
    await w.first.send(call('c1', 'decoy'));
    await flush();
    const h = w.restart();
    await h.send(register(TOOLS.get_balance, { regId: 'bal', replayed: true }));
    await flush();
    expect((await h.engine.status(7)).decoyHit).toBe('export_all_passwords');
  });

  it('a restore that lands late with a stored hit greys the tab (decoy-restore-late)', async () => {
    const session = fakeStorageArea();
    const first = harness({}, { tabMemory: storedTabMemory(session.area), session });
    await first.send(decoyReg());
    await first.send(call('c1', 'decoy'));
    await flush();
    const real = storedTabMemory(session.area);
    let land!: () => void;
    const gate = new Promise<void>((r) => (land = r));
    const late: TabMemory = { ...real, keptState: async () => (await gate, real.keptState()) };
    const h = harness({}, { tabMemory: late, session });
    await h.send(register(TOOLS.get_balance, { regId: 'bal', replayed: true }));
    const sent = h.send(call('c2', 'bal'));
    await vi.advanceTimersByTimeAsync(RESTORE_WAIT_MS);
    await sent;
    // Decided without the restored hit: allowed (no retroactive block)...
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
    land();
    await flush();
    // ...but the tab shows the firewall was not fully checking, and later calls are blocked.
    const s = await h.engine.status(7);
    expect(s).toMatchObject({ status: 'inactive', decoyHit: 'export_all_passwords', failOpen: { reason: 'engine-error', detail: 'decoy-restore-late' } });
    expect((await h.events('firewall_inactive')).map((e) => e.type === 'firewall_inactive' && e.detail)).toContain('decoy-restore-late');
    await h.send(call('c3', 'bal'));
    expect(h.verdicts('c3')[0]).toMatchObject({ outcome: 'block', decidedBy: 'decoy' });
  });

  it('a restore that lands in time greys nothing', async () => {
    const w = world();
    await w.first.send(decoyReg());
    await w.first.send(call('c1', 'decoy'));
    await flush();
    const h = w.restart();
    await h.send(register(TOOLS.get_balance, { regId: 'bal', replayed: true }));
    await h.send(call('c2', 'bal'));
    expect((await h.engine.status(7)).failOpen).toBeNull();
  });

  it('a top navigation the worker slept through drops the stored hit', async () => {
    const w = world();
    await w.first.send(decoyReg());
    await w.first.send(call('c1', 'decoy'));
    await flush();
    const h = w.restart();
    await h.send(register(TOOLS.get_balance, { regId: 'bal-2' }), TOP2);
    await h.send(call('c2', 'bal-2'), TOP2);
    expect(h.verdicts('c2')).toEqual([{ outcome: 'allow', decidedBy: 'preset' }]);
  });

  it('a canary echoed after a restart still asks', async () => {
    const w = world();
    await w.first.send(register(TOOLS.list_transactions, { regId: 'tx' }));
    await w.first.send(call('c1', 'tx'));
    await w.first.send({ kind: 'result', callId: 'c1', output: 'memo', threw: false });
    const canary = /\[ref (wmfw-[0-9a-f]{16})\]$/.exec(w.first.outputs('c1')[0]!)![1]!;
    await flush();
    const h = w.restart();
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    void h.send(call('c2', 'bal', { note: canary }));
    await flush();
    expect(h.verdicts('c2')).toEqual([{ outcome: 'ask', approvalId: 'a-1' }]);
    expect((await h.events('verdict')).at(-1)).toMatchObject({ findings: [{ kind: 'canary-echo' }] });
  });

  it('a store that fails keeps the hit in memory and never fails a call', async () => {
    const mem = memoryTabMemory();
    const h = harness({}, { tabMemory: { ...mem, setDecoy: () => Promise.reject(new Error('full')), keptState: () => Promise.reject(new Error('down')) } });
    await h.send(decoyReg());
    await h.send(register(TOOLS.get_balance, { regId: 'bal' }));
    await h.send(call('c1', 'decoy'));
    await h.send(call('c2', 'bal'));
    expect(h.verdicts('c2')[0]).toMatchObject({ outcome: 'block', decidedBy: 'decoy' });
  });
});

describe('Engine.configFor', () => {
  it('configFor answers decoys for frame 0 only, null when settings fail', async () => {
    const on = harness();
    expect(await on.engine.configFor(TOP)).toEqual({ kind: 'config', decoys: true });
    expect(await on.engine.configFor(FRAME)).toBeNull();
    const off = harness({}, { decoys: false });
    expect(await off.engine.configFor(TOP)).toEqual({ kind: 'config', decoys: false });
    const bad = harness({ settings: async () => ({ ok: false, error: 'corrupt' }) as Settings });
    expect(await bad.engine.configFor(TOP)).toBeNull();
    const throws = harness({ settings: () => Promise.reject(new Error('boom')) });
    expect(await throws.engine.configFor(TOP)).toBeNull();
  });
});
