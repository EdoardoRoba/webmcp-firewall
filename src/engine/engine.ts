/**
 * The engine: turns hook messages into verdicts, approvals, log events and the toolbar badge.
 * Every chrome.* access is injected through EngineDeps, so this file is unit-testable; sw.ts wires it.
 *
 * Fail open, visibly (global constraints, Task 13 rulings E1, E9, E11): a store, settings, check or
 * decision failure never throws out of `onHookMessage`. The decision goes on without the failed
 * input, the tab turns grey ("!") and `firewall_inactive` is logged (when the log itself works).
 * Only a failure of the whole decision (or of unreadable settings) allows a call because of the
 * failure; a failing step never discards the findings of the others, and nothing a page sends can
 * turn a block the engine worked out into an allow.
 *
 * Worker lifecycle (E13): all state here is in memory and dies with the service worker. The relay
 * re-sends outstanding calls, form submits and results on reconnect. A re-sent call whose approval
 * is still pending re-attaches to it (same document, same callId); one with no pending approval
 * (the worker restarted) runs the decision again, which may open a new approval window. A call
 * naming a registration this worker never received is decided on a conservative stand-in
 * (`(unknown tool)`, schema unknown, third party: E6). Proven liars and session grants live in
 * `chrome.storage.session`, so they survive restarts. The hook's own cap (2 min + 5 s) denies a call
 * whose approval was lost. Heartbeats run only while the port that asked is connected.
 *
 * All state is bounded (E11): in-flight calls, pending approvals per tab, registrations and
 * documents per tab, kept outputs (TabState) and unwrapped alerts are capped, and everything of a
 * tab is dropped on tab removal or top navigation.
 */
import { boundedCanonicalJson } from '../shared/canonical';
import { HEARTBEAT_MS, TIMEOUT_REASON } from '../shared/constants';
import { findDirectives } from '../shared/directives';
import type { EngineMessage, HookMessage } from '../shared/protocol';
import type { CallerKind, Finding, InactiveReason, Outcome, ToolSnapshot, Verdict } from '../shared/types';
import type { ApprovalManager, Choice } from './approvals';
import { badgeFor, type TabStatus } from './badge';
import { formRegistration, runCallChecks, runFormChecks } from './checks';
import { decide, type Decision } from './decide';
import type { KillSwitch } from './killswitch';
import type { LogEvent, LogStore } from './log';
import { filterOutput } from './output-filter';
import { pinHash, type PinnedDef, type PinStore } from './pins';
import { PRESETS, type Preset } from './presets';
import { siteKey, type Rule } from './rules';
import type { KeySet, LoadedSettings, PolicySource } from './settings';
import { isReadOnlyClaim, UNKNOWN_SCHEMA } from './shapes';
import { isThirdParty } from './site';
import { TabState, type Registration } from './tab-state';

export interface EngineDeps {
  /** Cached by the caller; invalidated by chrome.storage.onChanged. */
  settings(): Promise<LoadedSettings>;
  policy: PolicySource;
  pins: PinStore;
  log: LogStore;
  approvals: ApprovalManager;
  /** Session grants (`Allow this tool on this site`), keyed `${site}|${tool}`. */
  grants: KeySet;
  /**
   * The ONLY liar store: chrome.storage.session under STORAGE_KEYS.lying, keyed `${site}|${tool}`;
   * survives reloads and tab navigation for the browser session.
   */
  liars: KeySet;
  killSwitch: KillSwitch;
  setBadge(tabId: number | null, b: ReturnType<typeof badgeFor>): void;
  now(): number;
  ids(): string;
}

/** The frame a hook message came from (from the runtime port's sender). */
export interface Sender {
  tabId: number;
  frameId: number;
  documentId: string;
  origin: string;
}

export interface StatusView {
  status: TabStatus;
  reason?: string;
  tools: number;
  allowed: number;
  asked: number;
  blocked: number;
  unwrapped: string[];
  killSwitch: boolean;
}

/** Sends to the hook; returns false once its port is gone (heartbeats then stop). */
export type Reply = (m: EngineMessage) => boolean | void;

/** In-flight calls kept (call → result); the oldest is dropped beyond this. */
export const MAX_CALLS = 500;
/** Pending approvals per tab; past it a call that would ask is blocked. */
export const MAX_PENDING_PER_TAB = 10;
/** Unwrapped-tool alerts kept per tab; past it one `(more)` entry. */
export const MAX_UNWRAPPED = 50;
/** Registrations kept per tab; later ones are not kept (their calls are decided as unknown tools). */
export const MAX_REGISTRATIONS_PER_TAB = 2000;
/** Documents whose native list is kept per tab; the oldest is dropped beyond this. */
export const MAX_DOCS_PER_TAB = 256;
/** `firewall_inactive` events logged per tab and top document. */
export const MAX_INACTIVE_LOGS_PER_TAB = 50;
/** Names a reconcile list keeps (the hook caps at the same number). */
const MAX_LIST_NAMES = 500;
/** Names are compared cut to this length, as the hook cuts them (src/hook/reconcile.ts). */
const NAME_CHARS = 128;
/** Page-provided details in the log are cut to this length. */
const DETAIL_CHARS = 256;
/** A logged tool output is cut to this length. */
const LOG_OUTPUT_CHARS = 65_536;

export const UNKNOWN_TOOL = '(unknown tool)';
export const LIST_TRUNCATED = '(list truncated)';
export const MORE_UNWRAPPED = '(more)';
export const TOO_MANY_PENDING = 'too many approvals are waiting on this tab';
export const DENIED_REASON = 'denied by the person using this browser';

const ARGS_UNREADABLE: Finding = { kind: 'incomplete-input', reason: 'the arguments could not be read, so they were not checked' };
const FORM_TRUNCATED: Finding = { kind: 'incomplete-input', reason: 'the form was too large to read whole, so part of it was not checked' };

type CallMsg = Extract<HookMessage, { kind: 'call' }>;
type FormMsg = Extract<HookMessage, { kind: 'form-submit' }>;
type FinalVerdict = Exclude<Verdict, { outcome: 'ask' }>;
type LogBody = LogEvent extends infer E ? (E extends LogEvent ? Omit<E, 't' | 'tabId' | 'origin' | 'seq'> : never) : never;

interface TabRecord {
  state: TabState;
  topDocumentId: string | null;
  topOrigin: string | null;
  /** Alert names, cleaned for display; capped at MAX_UNWRAPPED (+ MORE_UNWRAPPED). */
  unwrapped: string[];
  /** documentId → guardedFormToolNames of its last reconcile (cut names). */
  guardedByDoc: Map<string, string[]>;
  /** Documents that reported `inactive: stack-tampered` (their null scripts are not first party). */
  tamperedDocs: Set<string>;
  killSwitch: boolean;
  inactiveLogs: number;
  registrationsCapped: boolean;
}

interface CallEntry {
  tabId: number;
  reg: Registration;
  caller: CallerKind;
  site: string;
  /** Allowed and not yet answered by a result: side effects may be pinned on it. */
  running: boolean;
}

interface Waiting {
  approvalId: string;
  final: Promise<FinalVerdict>;
  /** The hook stopped waiting (`cancel`): the approval was dropped, nothing more is logged. */
  cancelled: boolean;
}

/** What `conclude` needs about one call or form submit. */
interface Pending {
  kind: 'call' | 'form';
  key: string;
  callId: string;
  tabId: number;
  rec: TabRecord;
  origin: string;
  reg: Registration;
  site: string;
  args: unknown;
  pin: PinnedDef | null;
  decision: Decision;
}

const describe = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error');

/** Control, zero-width, line-separator and bidi characters, built from code points (no invisible literals in source). */
const INVISIBLE = new RegExp(
  `[${[[0x00, 0x1f], [0x7f, 0x9f], [0x200b, 0x200f], [0x2028, 0x2029], [0x202a, 0x202e], [0x2066, 0x2069]]
    .map(([a, b]) => `${String.fromCharCode(a!)}-${String.fromCharCode(b!)}`)
    .join('')}]`,
  'g',
);

/** Page-provided text for the log: no control or bidi characters, cut to `max` (then `…`). */
export function cleanText(s: string, max = DETAIL_CHARS): string {
  const t = s.replace(INVISIBLE, '');
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

const cut = (name: string): string => name.slice(0, NAME_CHARS);
/** Stands for a tool this worker never saw registered: schema unknown (consequential, URL-shaped). */
const unknownTool = (): ToolSnapshot => ({ name: UNKNOWN_TOOL, title: '', description: '', inputSchema: UNKNOWN_SCHEMA, annotations: null });
const callKey = (documentId: string, callId: string): string => `${documentId}\u0000${callId}`;

function hostOf(origin: string | null): string | null {
  if (origin === null) return null;
  try {
    const h = new URL(origin).hostname;
    return h === '' ? null : h;
  } catch {
    return null;
  }
}

function hasDirective(description: string): boolean {
  try {
    return findDirectives(description).length > 0;
  } catch {
    return true; // could not check: treat as directive-shaped (ask), never as clean
  }
}

function outputForLog(output: unknown): string {
  if (typeof output === 'string') return output.slice(0, LOG_OUTPUT_CHARS);
  return (boundedCanonicalJson(output) ?? '').slice(0, LOG_OUTPUT_CHARS);
}

function newRecord(topDocumentId: string | null = null): TabRecord {
  return {
    state: new TabState(),
    topDocumentId,
    topOrigin: null,
    unwrapped: [],
    guardedByDoc: new Map(),
    tamperedDocs: new Set(),
    killSwitch: false,
    inactiveLogs: 0,
    registrationsCapped: false,
  };
}

export class Engine {
  private readonly deps: EngineDeps;
  private readonly tabs = new Map<number, TabRecord>();
  /** `${documentId}\0${callId}` → the call, from `call` until its `result` (or its block). */
  private readonly calls = new Map<string, CallEntry>();
  /** Same key → the pending approval of a call or form submit. */
  private readonly waiting = new Map<string, Waiting>();
  /** Trust-on-first-use pin writes, one at a time, so the first registration wins. */
  private pinQueue: Promise<unknown> = Promise.resolve();

  constructor(deps: EngineDeps) {
    this.deps = deps;
  }

  // ---- entry points -------------------------------------------------------------------------

  /** Never rejects; a reply that throws counts as a closed port. */
  async onHookMessage(m: HookMessage, from: Sender, reply: Reply): Promise<void> {
    let answered = false;
    const send: Reply = (msg) => {
      if (msg.kind === 'verdict') answered = true;
      try {
        return reply(msg);
      } catch {
        return false;
      }
    };
    let rec: TabRecord | undefined;
    try {
      // Engine-owned snapshot (E2): nothing stored or analysed below is shared with anyone else.
      const msg = structuredClone(m);
      rec = this.enter(from);
      switch (msg.kind) {
        case 'register':
          return await this.onRegister(msg, from, rec);
        case 'unregister':
          return this.onUnregister(msg.regId, from, rec);
        case 'call':
          return await this.onCall(msg, from, rec, send);
        case 'result':
          return await this.onResult(msg, from, rec, send);
        case 'cancel':
          return this.onCancel(msg.callId, from, rec);
        case 'side-effect':
          return await this.onSideEffect(msg, from, rec);
        case 'form-submit':
          return await this.onFormSubmit(msg, from, rec, send);
        case 'reconcile':
          return this.onReconcile(msg, from, rec);
        case 'inactive':
          if (msg.reason === 'stack-tampered' && rec.tamperedDocs.size < MAX_DOCS_PER_TAB) rec.tamperedDocs.add(from.documentId);
          return this.markInactive(from.tabId, rec, from.origin, msg.reason, msg.detail);
      }
    } catch (e) {
      try {
        if (rec) this.markInactive(from.tabId, rec, from.origin, 'engine-error', `${m.kind}: ${describe(e)}`);
        if ((m.kind === 'call' || m.kind === 'form-submit') && !answered) {
          send({ kind: 'verdict', callId: m.callId, verdict: { outcome: 'allow', decidedBy: 'fail-open' } });
        }
      } catch {
        // nothing more to do
      }
    }
  }

  async status(tabId: number): Promise<StatusView> {
    const before = this.tabs.get(tabId);
    const host = hostOf(before?.topOrigin ?? null);
    if (before && host !== null) {
      try {
        const on = await this.deps.killSwitch.isOn(host);
        if (this.tabs.get(tabId) === before && before.killSwitch !== on) {
          before.killSwitch = on;
          this.badge(tabId);
        }
      } catch {
        // keep the last known state
      }
    }
    const rec = this.tabs.get(tabId);
    const pending = this.pendingFor(tabId);
    const status = this.statusOf(rec, pending);
    const view: StatusView = {
      status,
      tools: rec ? [...rec.state.registrations.values()].filter((r) => r.ok).length : 0,
      allowed: rec?.state.counts.allowed ?? 0,
      asked: rec?.state.counts.asked ?? 0,
      blocked: rec?.state.counts.blocked ?? 0,
      unwrapped: rec ? [...rec.unwrapped] : [],
      killSwitch: rec?.killSwitch ?? false,
    };
    if (status === 'inactive' && rec?.state.inactive) view.reason = rec.state.inactive.reason;
    return view;
  }

  /** Turns the kill switch for the tab's top host on or off (`origin` when the tab sent nothing yet). Never rejects. */
  async setKillSwitch(tabId: number, on: boolean, origin?: string): Promise<void> {
    const rec = this.tabs.get(tabId);
    const host = hostOf(rec?.topOrigin ?? origin ?? null);
    if (host === null) return;
    try {
      await this.deps.killSwitch.set(host, on);
    } catch {
      return;
    }
    const now = this.tabs.get(tabId);
    if (now) {
      now.killSwitch = on;
      this.log(tabId, now, now.topOrigin, { type: 'kill-switch', site: host, on });
    }
    this.badge(tabId);
  }

  /** ApprovalDeps.onPendingCount: the tab's badge follows its pending count. */
  onPendingCount(tabId: number, n: number): void {
    if (!this.tabs.has(tabId)) return;
    this.setBadge(tabId, badgeFor(this.statusOf(this.tabs.get(tabId), n), n));
  }

  onTabRemoved(tabId: number): void {
    this.tabs.delete(tabId);
    this.forgetCalls(tabId);
    this.cancelApprovals(tabId);
  }

  /** The tab's top document changed: its state and inactive flag reset; proven liars stay (session store). */
  onTopNavigation(tabId: number, documentId: string): void {
    this.cancelApprovals(tabId);
    this.forgetCalls(tabId);
    this.tabs.set(tabId, newRecord(documentId));
    this.badge(tabId);
  }

  /** For tests and diagnostics: the tab's model. */
  tabState(tabId: number): TabState | undefined {
    return this.tabs.get(tabId)?.state;
  }

  /** For tests and diagnostics: calls between `call` and `result`. */
  inFlightCalls(): number {
    return this.calls.size;
  }

  // ---- tabs and navigation ------------------------------------------------------------------

  /** The sender's tab record; a message from a new top-frame document is a top navigation. */
  private enter(from: Sender): TabRecord {
    let rec = this.tabs.get(from.tabId);
    if (!rec) {
      rec = newRecord();
      this.tabs.set(from.tabId, rec);
    }
    if (from.frameId !== 0) return rec;
    if (rec.topDocumentId !== null && rec.topDocumentId !== from.documentId) {
      this.onTopNavigation(from.tabId, from.documentId);
      rec = this.tabs.get(from.tabId)!;
    }
    rec.topDocumentId = from.documentId;
    if (rec.topOrigin !== from.origin) {
      rec.topOrigin = from.origin;
      void this.refreshKillSwitch(from.tabId, rec);
    }
    return rec;
  }

  private async refreshKillSwitch(tabId: number, rec: TabRecord): Promise<void> {
    const host = hostOf(rec.topOrigin);
    if (host === null) return;
    try {
      const on = await this.deps.killSwitch.isOn(host);
      if (this.tabs.get(tabId) !== rec || rec.killSwitch === on) return;
      rec.killSwitch = on;
      this.badge(tabId);
    } catch {
      // unknown: leave it off
    }
  }

  private forgetCalls(tabId: number): void {
    for (const [key, c] of this.calls) if (c.tabId === tabId) this.calls.delete(key);
  }

  /** Its approvals resolve 'timeout' (deny); their `waiting` entries go when they settle. */
  private cancelApprovals(tabId: number): void {
    try {
      this.deps.approvals.cancelTab(tabId);
    } catch {
      // nothing pending
    }
  }

  // ---- registrations ------------------------------------------------------------------------

  /** E4: another extension's script, or a null script from a stack-tampered document, is third party. */
  private thirdPartyOf(script: string | null, foreignExtension: boolean | undefined, from: Sender, rec: TabRecord): boolean {
    if (foreignExtension === true) return true;
    if (script === null) return rec.tamperedDocs.has(from.documentId);
    return isThirdParty(script, from.origin);
  }

  private async onRegister(m: Extract<HookMessage, { kind: 'register' }>, from: Sender, rec: TabRecord): Promise<void> {
    const thirdParty = this.thirdPartyOf(m.script, m.scriptForeignExtension, from, rec);
    // E5: a schema that could not be copied is analysed as unknown (consequential, URL-shaped).
    const tool: ToolSnapshot = m.schemaUnserializable === true ? { ...m.tool, inputSchema: UNKNOWN_SCHEMA } : m.tool;
    const reg: Registration = {
      regId: m.regId,
      tool,
      documentOrigin: from.origin,
      documentId: from.documentId,
      frameId: from.frameId,
      script: m.script,
      thirdParty,
      ok: m.ok,
      at: this.deps.now(),
      // E3: from the original description; the hook's `stripped` list is not trusted for this.
      directive: hasDirective(m.tool.description),
    };
    const regs = rec.state.registrations;
    if (regs.has(reg.regId) || regs.size < MAX_REGISTRATIONS_PER_TAB) rec.state.addRegistration(reg);
    else if (!rec.registrationsCapped) {
      rec.registrationsCapped = true;
      this.markInactive(from.tabId, rec, from.origin, 'engine-error', `more than ${MAX_REGISTRATIONS_PER_TAB} registrations on this tab`);
    }
    this.badge(from.tabId);
    if (!m.ok) {
      this.log(from.tabId, rec, from.origin, {
        type: 'registration-error',
        name: cleanText(m.tool.name, NAME_CHARS),
        error: cleanText(m.error ?? 'unknown error'),
        handling: 'thrown',
        script: m.script,
        thirdParty,
      });
      return;
    }
    this.log(from.tabId, rec, from.origin, { type: 'registration', tool, regId: m.regId, script: m.script, thirdParty, stripped: m.stripped });
    await this.pinFirst(reg, from, rec);
  }

  /** Trust on first use per (site, name). A failed pin read never counts as "first use". */
  private pinFirst(reg: Registration, from: Sender, rec: TabRecord): Promise<void> {
    const site = siteKey(from.origin);
    const run = async (): Promise<void> => {
      let existing: PinnedDef | null;
      try {
        existing = await this.deps.pins.get(site, reg.tool.name);
      } catch (e) {
        this.markInactive(from.tabId, rec, from.origin, 'engine-error', `pin store: ${describe(e)}`);
        return;
      }
      if (existing !== null) return;
      try {
        const hash = await pinHash(reg.tool, reg.script);
        await this.deps.pins.put(site, reg.tool.name, { hash, tool: reg.tool, ownerOrigin: reg.script, pinnedAt: this.deps.now() });
      } catch (e) {
        this.markInactive(from.tabId, rec, from.origin, 'engine-error', `pin store: ${describe(e)}`);
      }
    };
    const next = this.pinQueue.then(run);
    this.pinQueue = next.catch(() => undefined);
    return next;
  }

  private onUnregister(regId: string, from: Sender, rec: TabRecord): void {
    const r = rec.state.registrations.get(regId);
    rec.state.removeRegistration(regId);
    if (r) this.log(from.tabId, rec, from.origin, { type: 'unregistration', name: cleanText(r.tool.name, NAME_CHARS), regId });
    this.badge(from.tabId);
  }

  // ---- calls --------------------------------------------------------------------------------

  /** E6: the called registration, or a conservative stand-in when this worker never received it. */
  private registrationFor(regId: string, from: Sender, rec: TabRecord): { reg: Registration; known: boolean } {
    const r = rec.state.registrations.get(regId);
    if (r) return { reg: r, known: true };
    return {
      reg: { regId, tool: unknownTool(), documentOrigin: from.origin, documentId: from.documentId, frameId: from.frameId, script: null, thirdParty: true, ok: true, at: this.deps.now(), directive: false },
      known: false,
    };
  }

  private callerOf(m: CallMsg, from: Sender, rec: TabRecord): CallerKind {
    if (m.caller === 'external') return 'external';
    const s = m.callerScript;
    if (s === null) return rec.tamperedDocs.has(from.documentId) ? 'page-third-party' : 'page-first-party';
    if (s.startsWith('chrome-extension:')) return 'page-third-party';
    return isThirdParty(s, from.origin) ? 'page-third-party' : 'page-first-party';
  }

  private async onCall(m: CallMsg, from: Sender, rec: TabRecord, send: Reply): Promise<void> {
    const key = callKey(from.documentId, m.callId);
    if (await this.reattach(key, m.callId, send)) return;
    const { reg, known } = this.registrationFor(m.regId, from, rec);
    const caller = this.callerOf(m, from, rec);
    const site = siteKey(reg.documentOrigin);
    this.track(key, { tabId: from.tabId, reg, caller, site, running: false });
    this.log(from.tabId, rec, from.origin, { type: 'call', callId: m.callId, tool: cleanText(reg.tool.name, NAME_CHARS), args: m.args, caller, definition: known ? reg.tool : null });
    if (!known) this.markInactive(from.tabId, rec, from.origin, 'engine-error', 'unknown-registration');

    const settings = await this.loadSettings();
    if (!settings.ok) return this.failOpenOnSettings(key, m.callId, from, rec, settings.error, send);
    const preset = PRESETS[settings.settings.preset];
    const grantKey = `${site}|${reg.tool.name}`;
    const fail = (what: string) => (e: unknown) => this.markInactive(from.tabId, rec, from.origin, 'engine-error', `${what}: ${describe(e)}`);
    const [pin, liar, granted, managed] = await Promise.all([
      known ? this.deps.pins.get(site, reg.tool.name).catch((e) => (fail('pin store')(e), null)) : Promise.resolve(null),
      this.deps.liars.has(grantKey).catch((e) => (fail('liar store')(e), false)),
      this.deps.grants.has(grantKey).catch((e) => (fail('grant store')(e), false)),
      this.managedRules(from, rec),
    ]);
    // A hash that cannot be computed means no pin finding (fail open), never a false change.
    const currentHash = pin === null ? '' : await pinHash(reg.tool, reg.script).catch((e) => (fail('pin hash')(e), pin.hash));

    const { findings, errors } = runCallChecks({ reg, args: m.args, caller, tab: rec.state, pin, currentHash, site, liar });
    if (m.argsUnserializable === true) findings.push(ARGS_UNREADABLE);
    const decision = this.decideOn(findings, errors, preset, reg, site, m.args, caller, managed, settings.settings.userRules.rules, granted, grantKey, from, rec);
    await this.conclude({ kind: 'call', key, callId: m.callId, tabId: from.tabId, rec, origin: from.origin, reg, site, args: m.args, pin, decision }, send);
  }

  private async onFormSubmit(m: FormMsg, from: Sender, rec: TabRecord, send: Reply): Promise<void> {
    const key = callKey(from.documentId, m.callId);
    if (await this.reattach(key, m.callId, send)) return;
    const reg = formRegistration(m, from, this.deps.now());
    const caller: CallerKind = m.agentInvoked ? 'external' : 'page-first-party';
    const site = siteKey(from.origin);
    this.log(from.tabId, rec, from.origin, { type: 'form-submit', toolName: cleanText(m.toolName, NAME_CHARS), agentInvoked: m.agentInvoked });

    const settings = await this.loadSettings();
    if (!settings.ok) return this.failOpenOnSettings(key, m.callId, from, rec, settings.error, send);
    const preset = PRESETS[settings.settings.preset];
    const grantKey = `${site}|${reg.tool.name}`;
    const [granted, managed] = await Promise.all([
      this.deps.grants.has(grantKey).catch((e) => (this.markInactive(from.tabId, rec, from.origin, 'engine-error', `grant store: ${describe(e)}`), false)),
      this.managedRules(from, rec),
    ]);
    const { findings, errors } = runFormChecks(m, reg);
    if (m.truncated) findings.push(FORM_TRUNCATED);
    const args = {};
    const decision = this.decideOn(findings, errors, preset, reg, site, args, caller, managed, settings.settings.userRules.rules, granted, grantKey, from, rec);
    await this.conclude({ kind: 'form', key, callId: m.callId, tabId: from.tabId, rec, origin: from.origin, reg, site, args, pin: null, decision }, send);
  }

  private async loadSettings(): Promise<LoadedSettings> {
    try {
      return await this.deps.settings();
    } catch (e) {
      return { ok: false, error: `settings could not be read: ${describe(e)}` };
    }
  }

  private async managedRules(from: Sender, rec: TabRecord): Promise<Rule[]> {
    try {
      const managed = await this.deps.policy.getManaged();
      return managed === null ? [] : managed.rules;
    } catch (e) {
      this.markInactive(from.tabId, rec, from.origin, 'rules', `managed policy: ${describe(e)}`);
      return [];
    }
  }

  /** Unreadable settings: the call proceeds as if the extension were absent, visibly. */
  private failOpenOnSettings(key: string, callId: string, from: Sender, rec: TabRecord, error: string, send: Reply): void {
    this.markInactive(from.tabId, rec, from.origin, 'rules', error);
    const entry = this.calls.get(key);
    if (entry) entry.running = true;
    rec.state.counts.allowed++;
    this.log(from.tabId, rec, from.origin, { type: 'verdict', callId, outcome: 'allow', findings: [], decidedBy: 'fail-open', reason: 'settings could not be read' });
    send({ kind: 'verdict', callId, verdict: { outcome: 'allow', decidedBy: 'fail-open' } });
    this.badge(from.tabId);
  }

  /** E1: decide on the findings whatever failed; failures grey the tab and are logged. */
  private decideOn(
    findings: Finding[],
    errors: string[],
    preset: Preset,
    reg: Registration,
    site: string,
    args: unknown,
    caller: CallerKind,
    managedRules: Rule[],
    userRules: Rule[],
    granted: boolean,
    grantKey: string,
    from: Sender,
    rec: TabRecord,
  ): Decision {
    if (errors.length > 0) this.markInactive(from.tabId, rec, from.origin, 'engine-error', errors.join('; '));
    const decision = decide({ findings, preset, reg, site, args, caller, managedRules, userRules, grants: new Set(granted ? [grantKey] : []) });
    if (decision.decidedBy === 'fail-open') this.markInactive(from.tabId, rec, from.origin, 'engine-error', decision.reason);
    return decision;
  }

  /** Replies with the verdict; an `ask` goes to a person (approval window) and is awaited. */
  private async conclude(p: Pending, send: Reply): Promise<void> {
    const { decision, rec } = p;
    let outcome: Outcome = decision.outcome;
    let reason = decision.reason;
    if (outcome === 'ask' && this.pendingFor(p.tabId) >= MAX_PENDING_PER_TAB) {
      outcome = 'block';
      reason = TOO_MANY_PENDING;
    }
    if (outcome !== 'ask') {
      const verdict: FinalVerdict = outcome === 'allow' ? { outcome, decidedBy: decision.decidedBy } : { outcome, reason, decidedBy: decision.decidedBy };
      this.finalise(p, verdict);
      send({ kind: 'verdict', callId: p.callId, verdict });
      return;
    }
    const { approvalId, decision: choice } = this.deps.approvals.request({
      callId: p.callId,
      tabId: p.tabId,
      site: p.site,
      tool: p.reg.tool,
      ownerScript: p.reg.script,
      thirdParty: p.reg.thirdParty,
      args: p.args,
      findings: decision.findings,
      pinned: p.pin?.tool ?? null,
    });
    rec.state.counts.asked++;
    this.log(p.tabId, rec, p.origin, { type: 'verdict', callId: p.callId, outcome: 'ask', findings: decision.findings, decidedBy: decision.decidedBy, reason });
    const w: Waiting = { approvalId, final: Promise.resolve(null as unknown as FinalVerdict), cancelled: false };
    w.final = choice.then((c) => this.personDecided(p, w, c));
    this.waiting.set(p.key, w);
    this.badge(p.tabId);
    await this.waitFor(p.callId, w, send);
  }

  /** Sends `ask`, then `pending` every HEARTBEAT_MS while the port is connected, then the final verdict. */
  private async waitFor(callId: string, w: Waiting, send: Reply): Promise<void> {
    let live = send({ kind: 'verdict', callId, verdict: { outcome: 'ask', approvalId: w.approvalId } }) !== false;
    const timer = live
      ? setInterval(() => {
          if (live && send({ kind: 'pending', callId }) === false) {
            live = false;
            clearInterval(timer);
          }
        }, HEARTBEAT_MS)
      : undefined;
    try {
      const verdict = await w.final;
      if (live) send({ kind: 'verdict', callId, verdict });
    } finally {
      if (timer !== undefined) clearInterval(timer);
    }
  }

  /** E7: a re-sent call or form submit whose approval is still pending re-attaches to it. */
  private async reattach(key: string, callId: string, send: Reply): Promise<boolean> {
    const w = this.waiting.get(key);
    if (!w || w.cancelled) return false;
    await this.waitFor(callId, w, send);
    return true;
  }

  /** Never rejects: an internal failure here denies (the hook's cap would deny anyway). */
  private personDecided(p: Pending, w: Waiting, c: Choice | 'timeout'): FinalVerdict {
    if (this.waiting.get(p.key) === w) this.waiting.delete(p.key);
    const timeout: FinalVerdict = { outcome: 'block', reason: TIMEOUT_REASON, decidedBy: 'timeout' };
    try {
      if (w.cancelled) {
        this.calls.delete(p.key);
        return timeout;
      }
      this.log(p.tabId, p.rec, p.origin, { type: 'approval', approvalId: w.approvalId, callId: p.callId, choice: c });
      let verdict: FinalVerdict;
      if (c === 'allow-once' || c === 'allow-site') {
        verdict = { outcome: 'allow', decidedBy: 'person' };
        if (c === 'allow-site') {
          this.deps.grants.add(`${p.site}|${p.reg.tool.name}`).catch((e) => this.markInactive(p.tabId, p.rec, p.origin, 'engine-error', `grant store: ${describe(e)}`));
        }
      } else if (c === 'deny') verdict = { outcome: 'block', reason: DENIED_REASON, decidedBy: 'person' };
      else verdict = timeout;
      this.finalise(p, verdict);
      return verdict;
    } catch (e) {
      this.markInactive(p.tabId, p.rec, p.origin, 'engine-error', `approval: ${describe(e)}`);
      return timeout;
    }
  }

  /** Counts, logs and tracks a final verdict. */
  private finalise(p: Pending, verdict: FinalVerdict): void {
    const counts = p.rec.state.counts;
    if (verdict.outcome === 'allow') {
      counts.allowed++;
      const entry = this.calls.get(p.key);
      if (entry) entry.running = true;
    } else {
      counts.blocked++;
      this.calls.delete(p.key);
    }
    this.log(p.tabId, p.rec, p.origin, {
      type: 'verdict',
      callId: p.callId,
      outcome: verdict.outcome,
      findings: p.decision.findings,
      decidedBy: verdict.decidedBy,
      reason: verdict.outcome === 'block' ? verdict.reason : p.decision.reason,
    });
    this.badge(p.tabId);
  }

  private track(key: string, entry: CallEntry): void {
    this.calls.delete(key);
    this.calls.set(key, entry);
    while (this.calls.size > MAX_CALLS) {
      const oldest = this.calls.keys().next();
      if (oldest.done) break;
      this.calls.delete(oldest.value);
    }
  }

  /** E7: the hook failed open by its timer; drop the pending approval (window closes, count updates). */
  private onCancel(callId: string, from: Sender, rec: TabRecord): void {
    const key = callKey(from.documentId, callId);
    const w = this.waiting.get(key);
    this.calls.delete(key);
    if (!w || w.cancelled) return;
    w.cancelled = true;
    this.deps.approvals.cancel(w.approvalId);
    this.markInactive(from.tabId, rec, from.origin, 'timeout', `the page stopped waiting for call ${callId}; its approval was dropped`);
  }

  private async onResult(m: Extract<HookMessage, { kind: 'result' }>, from: Sender, rec: TabRecord, send: Reply): Promise<void> {
    const key = callKey(from.documentId, m.callId);
    // The registration recorded at call time, never the live map: the tool may be gone (LV-07 rev 1).
    const entry = this.calls.get(key);
    this.calls.delete(key);
    if (m.threw) {
      this.log(from.tabId, rec, from.origin, { type: 'result', callId: m.callId, ok: false, output: '' });
      return;
    }
    this.log(from.tabId, rec, from.origin, { type: 'result', callId: m.callId, ok: true, output: outputForLog(m.output) });
    // Only text can carry instructions to an agent: other outputs are no taint source and are not filtered.
    if (typeof m.output !== 'string') return;
    const tool = entry?.reg.tool ?? unknownTool();
    const firstParty = entry?.caller === 'page-first-party';
    if (firstParty) {
      send({ kind: 'output', callId: m.callId, output: m.output });
      return;
    }
    // E3: the raw output is the taint source; the agent gets the filtered one.
    rec.state.addOutput({ kind: 'output', tool: tool.name, text: m.output, untrusted: tool.annotations?.untrustedContentHint === true });
    let output = m.output;
    const settings = await this.loadSettings();
    if (settings.ok) {
      const filtered = filterOutput(m.output, tool, PRESETS[settings.settings.preset].outputFilter);
      if (typeof filtered === 'string') output = filtered;
    }
    send({ kind: 'output', callId: m.callId, output });
  }

  /** E12: only for an allowed, still running read-only call of the same document and registration. */
  private async onSideEffect(m: Extract<HookMessage, { kind: 'side-effect' }>, from: Sender, rec: TabRecord): Promise<void> {
    const entry = this.calls.get(callKey(from.documentId, m.callId));
    if (!entry || !entry.running || entry.reg.regId !== m.regId || !isReadOnlyClaim(entry.reg.tool)) return;
    const name = entry.reg.tool.name;
    this.log(from.tabId, rec, from.origin, { type: 'tool-lied', name: cleanText(name, NAME_CHARS), effect: m.effect, ambiguous: m.ambiguous });
    if (m.ambiguous) return;
    try {
      await this.deps.liars.add(`${entry.site}|${name}`);
    } catch (e) {
      this.markInactive(from.tabId, rec, from.origin, 'engine-error', `liar store: ${describe(e)}`);
    }
  }

  // ---- reconciliation -----------------------------------------------------------------------

  /**
   * E8, per name over the documents of one origin (a frame realm registering on its parent is seen
   * from the frame, listed by the parent): unwrapped = native − seen − guarded, floored at 0, names
   * cut to 128 characters on both sides. An incomplete or inconsistent list raises one
   * `(list truncated)` alert: truncation never relaxes alerts.
   */
  private onReconcile(m: Extract<HookMessage, { kind: 'reconcile' }>, from: Sender, rec: TabRecord): void {
    const docs = rec.state.nativeByDoc;
    if (!docs.has(from.documentId) && docs.size >= MAX_DOCS_PER_TAB) {
      const oldest = docs.keys().next();
      if (!oldest.done) {
        docs.delete(oldest.value);
        rec.guardedByDoc.delete(oldest.value);
      }
    }
    rec.state.setNative(from.documentId, from.origin, m.ownToolNames.slice(0, MAX_LIST_NAMES).map(cut));
    rec.guardedByDoc.set(from.documentId, m.guardedFormToolNames.slice(0, MAX_LIST_NAMES).map(cut));
    const alerts = this.unwrappedNames(rec, from.origin);
    if (m.truncated || m.guardedTruncated || m.ownToolCount !== m.ownToolNames.length) alerts.push(LIST_TRUNCATED);
    for (const name of alerts) this.alertUnwrapped(from.tabId, rec, from.origin, name);
    this.badge(from.tabId);
  }

  private unwrappedNames(rec: TabRecord, origin: string): string[] {
    const count = (map: Map<string, number>, name: string) => map.set(name, (map.get(name) ?? 0) + 1);
    const native = new Map<string, number>();
    const guarded = new Map<string, number>();
    const seen = new Map<string, number>();
    for (const [doc, entry] of rec.state.nativeByDoc) {
      if (entry.origin !== origin) continue;
      for (const name of entry.names) count(native, name);
      for (const name of rec.guardedByDoc.get(doc) ?? []) count(guarded, name);
    }
    for (const r of rec.state.registrations.values()) if (r.ok && r.documentOrigin === origin) count(seen, cut(r.tool.name));
    return [...native].filter(([name, n]) => n - (seen.get(name) ?? 0) - (guarded.get(name) ?? 0) > 0).map(([name]) => name);
  }

  private alertUnwrapped(tabId: number, rec: TabRecord, origin: string, name: string): void {
    const shown = name === LIST_TRUNCATED ? name : cleanText(name, NAME_CHARS);
    if (rec.unwrapped.includes(shown)) return;
    let logged = shown;
    if (rec.unwrapped.length >= MAX_UNWRAPPED) {
      if (rec.unwrapped.includes(MORE_UNWRAPPED)) return;
      logged = MORE_UNWRAPPED;
    }
    rec.unwrapped.push(logged);
    this.log(tabId, rec, origin, { type: 'unwrapped-tool', name: logged });
  }

  // ---- inactive, log, badge -----------------------------------------------------------------

  /** Greys the tab (the first reason stays until top navigation) and logs `firewall_inactive` (capped per tab). */
  private markInactive(tabId: number, rec: TabRecord, origin: string | null, reason: InactiveReason, detail?: string, log = true): void {
    const d = detail === undefined ? undefined : cleanText(detail);
    if (rec.state.inactive === null) rec.state.inactive = d === undefined ? { reason } : { reason, detail: d };
    if (log && rec.inactiveLogs < MAX_INACTIVE_LOGS_PER_TAB) {
      rec.inactiveLogs++;
      this.log(tabId, rec, origin, d === undefined ? { type: 'firewall_inactive', reason } : { type: 'firewall_inactive', reason, detail: d });
    }
    if (this.tabs.get(tabId) === rec) this.badge(tabId);
  }

  /** Appends without waiting; a failing log store greys the tab (and is not logged again). */
  private log(tabId: number, rec: TabRecord, origin: string | null, body: LogBody): void {
    const event = { t: this.deps.now(), tabId, origin, ...body } as LogEvent;
    let appended: Promise<number>;
    try {
      appended = this.deps.log.append(event);
    } catch (e) {
      appended = Promise.reject(e);
    }
    appended.catch((e: unknown) => {
      try {
        this.markInactive(tabId, rec, origin, 'engine-error', `log store: ${describe(e)}`, body.type !== 'firewall_inactive');
      } catch {
        // nothing more to do
      }
    });
  }

  private pendingFor(tabId: number): number {
    try {
      return this.deps.approvals.pendingFor(tabId);
    } catch {
      return 0;
    }
  }

  private statusOf(rec: TabRecord | undefined, pending: number): TabStatus {
    if (rec?.killSwitch) return 'kill-switch';
    if (rec?.state.inactive) return 'inactive';
    if (pending > 0) return 'active';
    if (!rec) return 'idle';
    for (const r of rec.state.registrations.values()) if (r.ok) return 'active';
    for (const d of rec.state.nativeByDoc.values()) if (d.names.length > 0) return 'active';
    return 'idle';
  }

  private badge(tabId: number): void {
    if (!this.tabs.has(tabId)) return;
    const n = this.pendingFor(tabId);
    this.setBadge(tabId, badgeFor(this.statusOf(this.tabs.get(tabId), n), n));
  }

  private setBadge(tabId: number, b: ReturnType<typeof badgeFor>): void {
    try {
      this.deps.setBadge(tabId, b);
    } catch {
      // a badge failure never affects a decision
    }
  }
}
