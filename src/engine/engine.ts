/**
 * The engine: turns hook messages into verdicts, approvals, log events and the toolbar badge.
 * Every chrome.* access is injected through EngineDeps, so this file is unit-testable; sw.ts wires it.
 *
 * Fail open, visibly (global constraints, Task 13 rulings E1, E9, E11): a store, settings, check or
 * decision failure never throws out of `onHookMessage`. The decision goes on without the failed
 * input, the tab turns grey ("!") and `firewall_inactive` is logged (when the log itself works).
 * Only a failure of the whole decision (or of unreadable settings) allows a call because of the
 * failure; a failing step never discards the findings of the others, and nothing a page sends can
 * turn a block the engine worked out into an allow (an exception after an outcome was computed
 * keeps that outcome; see `onHookMessage`). Every such fail-open greys the tab and logs
 * `firewall_inactive` and the allow verdict, even when it happens before the message reached its
 * tab record. Hook data is size-checked before the engine copies it (`ownCopy`): arguments,
 * schemas or annotations nested deeper than MAX_INPUT_DEPTH or larger than MAX_INPUT_NODES are
 * replaced by null and flagged unserialisable, so such a call asks and such a tool is
 * consequential; they are never a way to make the engine fail open.
 *
 * Worker lifecycle (E13): all state here is in memory and dies with the service worker. On every
 * reconnect (and on a bfcache restore) the relay replays, in order, the frame's inactive reports,
 * a `replay-truncated` report if it lost registrations, its registrations live and failed in
 * arrival order (`replayed: true`), its last reconcile, then its outstanding calls, form submits
 * and results. A replayed registration this worker already holds changes nothing; one it does not
 * is handled as new (logged, pinned if absent). A re-sent call whose decision is still running or
 * whose approval is still pending re-attaches to it (same document, same callId); one with neither
 * runs the decision again, which may open a new approval window. A call naming a registration
 * still unknown is decided on the tab's only registration of that name when the tab's
 * registrations are complete, else on a stand-in (schema unknown, third party: E6) that can never
 * create a session grant.
 * Proven liars and session grants live in `chrome.storage.session`, so they survive restarts. The
 * hook's own cap (2 min + 5 s) denies a call whose approval was lost. Heartbeats run only while the
 * port that asked is connected.
 *
 * Opaque documents (sandboxed or data: frames) get the origin `opaque:<documentId>`: their own site,
 * always third party, never matching a real site; nothing is pinned, granted or stored as a liar
 * for them (their liars are kept in memory, per document).
 *
 * All state is bounded (E11): in-flight calls, pending approvals per tab, registrations and
 * documents per tab, kept outputs (TabState), unwrapped alerts and each tab's log budget are capped,
 * and everything of a tab is dropped on tab removal or top navigation.
 *
 * Audit log (N4): per tab and top navigation, the page, third-party and external budgets, then
 * compact decisions, then counts (`StatusView.logDropped`); approval events, person and timeout
 * verdicts, kill-switch changes, markers and the first `firewall_inactive` per reason are never
 * throttled. A person's own actions (answered approvals, person verdicts, kill-switch changes) are
 * marked `person`, the rest `keep` (a page can cause them: windows nobody answers), so a page
 * cannot push a person's decisions out of a full log store (Task 6). Page-caused rows are kept
 * only within bounds that no navigation or worker restart resets (fix round 1): one kept
 * `firewall_inactive` per reason and one `log-throttled` per category per site and hour, and
 * KEPT_ROWS_PER_TAB_PER_HOUR kept rows per tab; past them they are ordinary page-budget rows.
 * What a page can still make the log lose is listed with LogCategory in log.ts.
 *
 * Stale frames (M9): after an active top document's connect resets the tab, earlier subframe
 * ports and other top documents' ports are stale. Their messages are not applied: the tab is
 * greyed and `firewall_inactive` (engine-error, stale-frame) logged once, and the port is closed
 * (`RECONNECT`). A subframe that is still live reconnects with a fresh epoch and replays; once
 * every stale subframe has done so, the grey clears. A departed top document never comes back,
 * so a grey it caused clears on the current top document's next live message (A3). Any other
 * inactive report keeps the tab grey until the next top navigation.
 */
import { APPROVAL_RATE_WINDOW_MS, APPROVAL_WINDOWS_PER_TAB_PER_MINUTE, HEARTBEAT_MS, KEPT_ROWS_PER_TAB_PER_HOUR, KEPT_WINDOW_MS, MAX_KEPT_SITES, MAX_INPUT_DEPTH, MAX_INPUT_NODES, MAX_APPROVAL_WINDOWS_PER_TAB, MAX_CANCELLED_APPROVALS_PER_TAB, REPLAY_TRUNCATED_DETAIL, TIMEOUT_REASON, TOO_MANY_PENDING, APPROVALS_CANCELLED_REASON, APPROVALS_CAPPED_REASON, APPROVALS_RATE_REASON, APPROVAL_FAILED_REASON, APPROVALS_CANCELLED_DETAIL, APPROVALS_CAPPED_DETAIL, APPROVALS_RATE_DETAIL, LIAR_STORE_FULL_DETAIL, LOG_TRIM_FAILED_DETAIL, NOT_FAIL_OPEN_DETAILS, PARTIAL_CHECK_DETAILS, PINS_DOMAIN_FULL_DETAIL, PINS_FULL_DETAIL, PINS_STORE_FULL_DETAIL, PINS_THIRD_PARTY_FULL_DETAIL, POLICY_NOT_READ_DETAIL, STALE_FRAME_DETAIL, STALE_TOP_DETAIL } from '../shared/constants';
import { canonicalJson } from '../shared/canonical';
import { findDirectives } from '../shared/directives';
import { invisiblePattern } from '../shared/invisible';
import type { EngineMessage, HookMessage } from '../shared/protocol';
import type { CallerKind, DecidedBy, Finding, InactiveReason, Outcome, ToolSnapshot, Verdict } from '../shared/types';
import { approvalArgs, type ApprovalManager, type Choice } from './approvals';
import { badgeFor, type TabStatus } from './badge';
import { formRegistration, runCallChecks, runFormChecks } from './checks';
import { decide, loggedReason, type Decision, type DecisionInput } from './decide';
import { coveringHost, KillSwitchFullError, plainHost, type KillSwitch } from './killswitch';
import { capForLog, LogTrimError, type LogCategory, type LogEvent, type LoggedTool, type LogStore } from './log';
import { canaryFrom, decoyCandidate, DECOY_EARLIER, DECOY_RESTORE_LATE_DETAIL, trapFindings } from './decoys';
import { addCanary, filterOutput, needsSpotlight } from './output-filter';
import { pinHash, type PinnedDef, type PinStore, type PutResult } from './pins';
import { effectiveSettings, POLICY_READ_TEXT, UNMANAGED, type GreyCaseAction, type ManagedPolicy, type PolicyState } from './policy';
import { PRESETS } from './presets';
import { siteKey, type Rule } from './rules';
import type { KeySet, LoadedSettings, PolicySource, Settings, SiteAction } from './settings';
import type { ScanInput } from './scan';
import { isReadOnlyClaim, UNKNOWN_SCHEMA } from './shapes';
import { isThirdParty } from './site';
import { memoryTabMemory, type KeptSites, type StoredDecoy, type TabMemory } from './tab-memory';
import { TabState, type Registration } from './tab-state';

export interface EngineDeps {
  /**
   * The stored settings, cached by the caller; invalidated by chrome.storage.onChanged. The engine
   * applies the policy to them itself (`loadInputs`), from the same policy state as the managed rules.
   */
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
  /**
   * What must survive a worker restart per tab (registrations and first inactive reasons already
   * logged, approval-window times): chrome.storage.session in sw.ts; in memory when not given.
   */
  tabMemory?: TabMemory;
  setBadge(tabId: number | null, b: ReturnType<typeof badgeFor>): void;
  now(): number;
  /** Unique ids (production: `crypto.randomUUID()`); trace ids (`LogEvent.tid`) are minted from it. */
  ids(): string;
}

/** The frame a hook message came from (from the runtime port's sender). */
export interface Sender {
  tabId: number;
  frameId: number;
  documentId: string;
  /** The document's origin, or `opaque:<documentId>` for an opaque one. */
  origin: string;
  /** The tab record's epoch when this frame's port connected (`Engine.onConnect`); unset in direct use. */
  epoch?: number;
  /**
   * Only for an opaque document whose URL has a host (a page served with CSP `sandbox`): that host.
   * The kill switch works on hosts, so it still applies to such a page (final review 4).
   */
  urlHost?: string;
  /**
   * Only for an opaque document whose URL is http(s) (`url.protocol`, so not `blob:` or
   * `filesystem:` URLs, whose origin is the creator's): the site key of that URL's origin. Rules
   * name sites, so a rule for the host applies to its sandboxed page too (Task 4). From Chrome's
   * `sender.url`, never from the page.
   */
  urlSite?: string;
  /**
   * `port.sender.documentLifecycle` when Chrome gives it (`active`, `prerender`, `cached`,
   * `pending_deletion`). A document that is not active never navigates the tab (decision 4).
   */
  documentLifecycle?: string;
  /** `port.sender.frameType` when Chrome gives it (`outermost_frame`, `fenced_frame`, `sub_frame`). */
  frameType?: string;
}

/** The sender's document is known not to be active (prerendering, cached, being unloaded). */
const notActive = (from: Sender): boolean => from.documentLifecycle !== undefined && from.documentLifecycle !== 'active';

export interface StatusView {
  status: TabStatus;
  reason?: string;
  /** The first inactive report's detail (cleaned, cut; may come from the page): text only. */
  detail?: string;
  /**
   * The most recent cause that made the tab fail open (calls run unchecked), or null. Not set by
   * the approval caps (calls still blocked) or the self-healing stale-frame grey; any hook report
   * counts, whatever its detail. The popup shows this first when set.
   */
  failOpen: { reason: InactiveReason; detail?: string } | null;
  tools: number;
  allowed: number;
  asked: number;
  blocked: number;
  /** Approvals dropped because the hook stopped waiting (it failed open: the call ran ungated). */
  cancelled: number;
  unwrapped: string[];
  killSwitch: boolean;
  /**
   * The parent host whose switch turns this tab's host off (the switch covers subdomains), or null:
   * off by its own switch, or on. The popup cannot turn a parent's switch off; the dashboard can.
   */
  killSwitchVia: string | null;
  /**
   * Who has this tab's host switched off (own host or a parent, see killSwitchVia): the person, the
   * organization (its installed kill-switch rule; never the policy alone, so a rule that could not
   * be installed never reads as off), both, or null (on).
   */
  killSwitchBy: KillSwitchBy;
  /**
   * The organization keeps this tab's host switched off (`coveringHost` over its installed hosts
   * and the locks the page API passes): the kill switch cannot be turned off for it. Computed from
   * the same host `setKillSwitch` uses, so the popup's disabled switch and the refusal agree.
   */
  killSwitchLocked: boolean;
  /**
   * The installed kill-switch rules could not be read for this tab's host just now
   * (`getDynamicRules` failed): `killSwitch` is then the last known state, not a fresh one, and the
   * popup says it could not check. Absent when the read worked or the tab has no host.
   */
  killSwitchUnknown?: true;
  /** Decisions on this tab not logged in any form (past every log budget). */
  logDropped: number;
  /** The decoy tool called on this tab's top document (or the tool whose call echoed its canary), or null. Text from the page. */
  decoyHit: string | null;
}

/** Who has a host switched off (StatusView.killSwitchBy). */
export type KillSwitchBy = 'person' | 'organization' | 'both' | null;

interface KillSwitchRead {
  on: boolean;
  via: string | null;
  by: KillSwitchBy;
  /** The organization's installed rule covers the host. */
  policyCovers: boolean;
}

/**
 * What `Engine.setKillSwitch` answers. `locked`: the organization keeps the host switched off (a
 * turn-off refused); `no-page`: the tab has no host to switch; `full`: the person has the most
 * switches allowed (MAX_PERSON_KILL_SWITCHES); `storage`: the switch could not be changed.
 */
export type KillSwitchAnswer = { ok: true } | { ok: false; error: 'locked' | 'no-page' | 'full' | 'storage' };

/**
 * What `Engine.scanInput` answers: the input of a scan report, or why there is none. `no-page`: no
 * record of the tab, no top origin yet, or an opaque top document (no site to scan or store under);
 * `inactive`: the tab is grey, because the firewall failed open on it or could not tell what runs
 * there (a report would look clean); `settings`: the settings cannot be read (calls fail open);
 * `storage`: a pin or liar read failed.
 */
export type ScanInputAnswer =
  | { ok: true; input: ScanInput }
  | { ok: false; error: 'no-page' | 'settings' | 'storage' }
  | { ok: false; error: 'inactive'; reason: InactiveReason };

/** Sends to the hook; returns false once its port is gone (heartbeats then stop). */
export type Reply = (m: EngineMessage) => boolean | void;

/**
 * In-flight calls kept (call → result). Beyond it, or beyond MAX_CALLS_PER_DOCUMENT for one
 * document, one entry is dropped: the oldest first-party page call, else the oldest third-party
 * page call, else the oldest external call (within the document when that is what is over).
 */
export const MAX_CALLS = 500;
/** In-flight calls kept per document: one frame's flood cannot push out another document's calls. */
export const MAX_CALLS_PER_DOCUMENT = 100;
/**
 * Evicted calls are kept as tombstones (their result and side effects still count), at most this
 * many in all and per tab; past either cap the oldest is dropped and its tab greys with
 * CALLS_EVICTED_DETAIL (logged once per navigation).
 */
export const MAX_TOMBSTONES = 5000;
export const MAX_TOMBSTONES_PER_TAB = 1000;
export const CALLS_EVICTED_DETAIL = 'calls-evicted';
/**
 * The longest a call or form submit waits for an earlier worker's approval-window times. Past it
 * the decision goes ahead with what is known (the times are still merged in when they arrive).
 */
export const RESTORE_WAIT_MS = 500;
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
/** Log events per tab and top document for each of the page, third-party and external budgets. */
export const LOG_BUDGET_PER_TAB = 2000;
/** `tool-lied` events per tab and top document; per call at most one per effect and TOOL_LIED_PER_CALL. */
export const LOG_TOOL_LIED_PER_TAB = 500;
export const TOOL_LIED_PER_CALL = 20;
/** `verdict-compact` records per tab and top document (decisions past the external/third-party budget). */
export const LOG_COMPACT_PER_TAB = 5000;
/**
 * Page-caused never-throttled rows past their kept bounds (`claimKept`), logged unmarked per tab and
 * top document without charging any other budget (fix round 2). Sized from what one load can
 * cause: 6 first `firewall_inactive` reasons, 5 `log-throttled` markers and MAX_APPROVAL_WINDOWS_PER_TAB
 * windows of up to 3 rows (101), with room to spare. Past it they are counted (`logDropped`).
 */
export const LOG_DEMOTED_PER_TAB = 128;
/** Compact decision reasons are cut to this length. */
const COMPACT_REASON_CHARS = 200;
/** Tabs remembered as removed (a late connect or message must not bring a record back). */
const MAX_REMOVED_TABS = 256;
/** `stripped` entries logged per registration (each cleaned and cut). */
const MAX_STRIPPED_LOGGED = 50;
/** What `onHookMessage` resolves to when the port should be closed (its relay reconnects and replays). */
export const RECONNECT = 'reconnect';
/** Names a reconcile list keeps (the hook caps at the same number). */
const MAX_LIST_NAMES = 500;
/** Names are compared cut to this length, as the hook cuts them (src/hook/reconcile.ts). */
const NAME_CHARS = 128;
/** Page-provided details in the log are cut to this length. */
const DETAIL_CHARS = 256;
/** Script URLs (page-provided, from stacks) in the log are cut to this length. */
const SCRIPT_CHARS = 2048;
/** Calls cancelled while their decision was still being computed, remembered at most. */
const MAX_CANCELLED = 1000;
/** Inactive reports kept for top documents that are not (yet) the tab's current one. */
const MAX_STASHED_DOCS = 8;

// The block reasons of the approval caps live in shared/constants (the dashboard reads them too).
export { TOO_MANY_PENDING, APPROVALS_CANCELLED_REASON, APPROVALS_CAPPED_REASON, APPROVALS_RATE_REASON, APPROVAL_FAILED_REASON };
export const UNKNOWN_TOOL = '(unknown tool)';
export const LIST_TRUNCATED = '(list truncated)';
export const MORE_UNWRAPPED = '(more)';
export const DENIED_REASON = 'denied by the person using this browser';
/**
 * The person allowed a call, but the organization's policy changed while they were asked and now
 * blocks it: the policy wins (the block's own reason follows this text).
 */
export const POLICY_CHANGED_REASON = "your organization's policy changed while you were asked and now blocks this call";
export const OPAQUE_PREFIX = 'opaque:';
// The engine-error details that do not fail open live in shared/constants (the popup reads them too).
export { APPROVALS_CANCELLED_DETAIL, APPROVALS_CAPPED_DETAIL, APPROVALS_RATE_DETAIL, LIAR_STORE_FULL_DETAIL, LOG_TRIM_FAILED_DETAIL, NOT_FAIL_OPEN_DETAILS, PARTIAL_CHECK_DETAILS, PINS_DOMAIN_FULL_DETAIL, PINS_FULL_DETAIL, PINS_STORE_FULL_DETAIL, PINS_THIRD_PARTY_FULL_DETAIL, POLICY_NOT_READ_DETAIL, STALE_FRAME_DETAIL, STALE_TOP_DETAIL };

/**
 * The never-throttled slot of a `firewall_inactive` row (its first per tab and top document, its
 * kept claim per site, its restart-memory claim): the reason, with an engine-error that does not
 * fail open (NOT_FAIL_OPEN_DETAILS, page-caused) in a slot of its own, so it cannot use up the slot
 * a later real fail-open needs. `detail` is the cleaned detail.
 */
export function inactiveSlot(reason: InactiveReason, detail: string | undefined): string {
  // A partial grey (some checks off) has a slot of its own per detail: an earlier approval-cap or
  // stale-frame row cannot hide it, and it cannot use up theirs.
  if (reason === 'engine-error' && detail !== undefined && PARTIAL_CHECK_DETAILS.has(detail)) return `${reason}|partial:${detail}`;
  return reason === 'engine-error' && detail !== undefined && NOT_FAIL_OPEN_DETAILS.has(detail) ? `${reason}|not-fail-open` : reason;
}

const ARGS_UNREADABLE: Finding = { kind: 'incomplete-input', reason: 'the arguments could not be read, so they were not checked' };
const FORM_TRUNCATED: Finding = { kind: 'incomplete-input', reason: 'the form was too large to read whole, so part of it was not checked' };

type CallMsg = Extract<HookMessage, { kind: 'call' }>;
type FormMsg = Extract<HookMessage, { kind: 'form-submit' }>;
type FinalVerdict = Exclude<Verdict, { outcome: 'ask' }>;
type LogBody = LogEvent extends infer E ? (E extends LogEvent ? Omit<E, 't' | 'tabId' | 'origin' | 'seq'> : never) : never;

type Budget = 'page' | 'third-party' | 'external' | 'tool-lied';
const LIMITS: Record<Budget, number> = { page: LOG_BUDGET_PER_TAB, 'third-party': LOG_BUDGET_PER_TAB, external: LOG_BUDGET_PER_TAB, 'tool-lied': LOG_TOOL_LIED_PER_TAB };
const budgetOf = (caller: CallerKind | undefined): Budget => (caller === 'external' ? 'external' : caller === 'page-third-party' ? 'third-party' : 'page');
type VerdictBody = Extract<LogBody, { type: 'verdict' }>;

interface TabRecord {
  state: TabState;
  topDocumentId: string | null;
  topOrigin: string | null;
  /** For an opaque top document: its URL host (Sender.urlHost), for the kill switch; else null. */
  topHost: string | null;
  /** The latest evaluation's alert names, cleaned for display; capped at MAX_UNWRAPPED (+ MORE_UNWRAPPED). */
  unwrapped: string[];
  /** documentId → guardedFormToolNames of its last reconcile (cut names). */
  guardedByDoc: Map<string, string[]>;
  /** Documents whose last reconcile was incomplete or inconsistent. */
  truncatedDocs: Set<string>;
  /** Documents that reported `inactive: stack-tampered` (their null scripts are not first party). */
  tamperedDocs: Set<string>;
  killSwitch: boolean;
  /** See StatusView.killSwitchVia. */
  killSwitchVia: string | null;
  /** See StatusView.killSwitchBy. */
  killSwitchBy: KillSwitchBy;
  inactiveLogs: number;
  /** Slots (`inactiveSlot`) already logged as `firewall_inactive` (the first of each is never throttled). */
  inactiveLogged: Set<string>;
  registrationsCapped: boolean;
  /**
   * Some registrations of this tab are not known (the engine's cap, or the relay's replay lost some):
   * a call to an unknown regId is never matched to a live registration by name.
   */
  registrationsIncomplete: boolean;
  /** Proven liars of opaque documents, `${documentId}|${tool}`: in memory only (never stored). */
  opaqueLiars: Set<string>;
  cancelled: number;
  logBudget: Record<LogCategory, number>;
  /** Decisions not logged in any form (counted; StatusView.logDropped). */
  logDropped: number;
  /** Page-caused rows logged unmarked past their kept bounds (LOG_DEMOTED_PER_TAB). */
  demoted: number;
  /** A stale frame's message was seen (logged and greyed once). */
  staleSeen: boolean;
  /** `${frameId}|${documentId}` of subframes whose stale port was closed; healed on their next live message. */
  staleFrames: Set<string>;
  /** A proven liar could not be kept because the liar set is full (greyed and logged once, A6). */
  liarStoreFull: boolean;
  /** Partial greys (PARTIAL_CHECK_DETAILS) made on this tab, each greyed and logged once; the scan names them. */
  partials: Set<string>;
  /** Some inactive report other than stale-frame was made (then the grey is never cleared on heal). */
  otherInactive: boolean;
  /** Approval windows opened, and approvals cancelled by the hook, on this tab (fix round 4). */
  approvalsOpened: number;
  approvalsCancelled: number;
  /** The approval-cap inactive report was made. */
  approvalsCapped: boolean;
  /** Changes whenever the record is replaced; a subframe port from an older epoch is stale (M9). */
  epoch: number;
  /**
   * Replaced because a new active top document connected (`onConnect`). Only then are older
   * subframe ports stale: after a reset driven by the top document's first message, a subframe of
   * the new page may have connected before it.
   */
  resetOnConnect: boolean;
  /** `calls-evicted` was logged for this navigation (tombstones dropped: the tab lost track of calls). */
  callsEvictedLogged: boolean;
  /**
   * Decoys (Task 15): the trap tool a non-first-party caller used on this top document (cleaned,
   * cut), and the top document's canary; both null until then. Kept in tab memory (G8).
   */
  decoyHit: string | null;
  canary: string | null;
  /**
   * Task 16: regIds of decoy-flagged registrations waiting for the settings read. An `unregister`
   * that lands meanwhile takes the regId out, and the registration is then dropped: a decoy the
   * hook retired (a site tool took its name) never comes back as a stale registration.
   */
  pendingDecoys: Set<string>;
}

interface CallEntry {
  /** The call's trace id (`LogEvent.tid`): worker-minted, stamped on every row logged for it. */
  tid: string;
  tabId: number;
  /** The document the call came from (the first part of its key), and its origin. */
  documentId: string;
  origin: string;
  startedAt: number;
  reg: Registration;
  caller: CallerKind;
  site: string;
  /** Allowed and not yet answered by a result: side effects may be pinned on it. */
  running: boolean;
  /** Effects already logged as `tool-lied` for this call (at most TOOL_LIED_PER_CALL). */
  lied?: Set<string>;
}

/**
 * What is kept of an in-flight call evicted from the live map: only what its later `result` and
 * `side-effect` messages need (no arguments, no output, no tool definition).
 */
interface Tombstone {
  /** The call's trace id (`LogEvent.tid`): worker-minted, stamped on every row logged for it. */
  tid: string;
  tabId: number;
  documentId: string;
  origin: string;
  startedAt: number;
  caller: CallerKind;
  regId: string;
  regDocumentId: string;
  /** The registering document is opaque: its liars are kept per document, in memory. */
  opaque: boolean;
  site: string;
  toolName: string;
  untrusted: boolean;
  readOnly: boolean;
  running: boolean;
  lied?: Set<string>;
}

interface Waiting {
  approvalId: string;
  tid: string;
  final: Promise<FinalVerdict>;
  /** The hook stopped waiting (`cancel`): the approval was dropped, nothing more is logged. */
  cancelled: boolean;
  /** Set with the final verdict when the window should say what became of the person's allow (`ApprovalNote`). */
  note?: ApprovalNote;
}

/**
 * What the approval window is told about the person's allow once it was decided: the organization's
 * policy, changed while they were asked, blocks the call (`policy-blocked`); or "Allow on this site"
 * was applied once because the policy does not let a choice be remembered (`not-remembered`).
 */
export type ApprovalNote = 'policy-blocked' | 'not-remembered';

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
  caller: CallerKind;
  /** For a third-party page caller: its script's origin, if known (shown in the approval window). */
  callerOrigin: string | null;
  /** No session grant may be read or created for this decision (stand-in tool, opaque site, or `noGrantByPolicy`). */
  noGrant: boolean;
  /** The policy sets `disableUserOverride`: the person's grants are not used (the window says so). */
  noGrantByPolicy?: true;
  standIn: boolean;
  tid: string;
  /** The effective policy the decision was made with (an answer is checked against the one in force then). */
  policy: ManagedPolicy;
  /** The document that called or submitted (its id and URL site): the re-decision builds its input from it, as the first decision did. */
  document: DecidingDocument;
}

/** `policyRecheck`'s answer: the block the policy in force now gives (or null), and whether its lock is on. */
interface Recheck {
  block: Decision | null;
  locked: boolean;
}

/** The deciding document's id and URL site, copied (the Sender stays with its port). */
const deciding = (from: Sender): DecidingDocument => ({ documentId: from.documentId, ...(from.urlSite === undefined ? {} : { urlSite: from.urlSite }) });

/** Filled while a call is decided, so the catch-all keeps an outcome already worked out. */
interface Progress {
  /** The trace id minted for the call or form submit, once it is (for the catch-all's verdict row). */
  tid?: string;
  outcome?: Outcome;
  reason?: string;
  decidedBy?: DecidedBy;
}

const describe = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error');

/** Control, zero-width, line-separator, bidi and tag characters (src/shared/invisible.ts). */
const INVISIBLE = invisiblePattern();

/** Page-provided text for the log: no control or bidi characters, cut to `max` (then `…`). */
export function cleanText(s: string, max = DETAIL_CHARS): string {
  const t = s.replace(INVISIBLE, '');
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

const cut = (name: string): string => name.slice(0, NAME_CHARS);
/** Stands for a tool whose definition this worker does not have: schema unknown (consequential, URL-shaped). */
const unknownTool = (name: string): ToolSnapshot => ({ name, title: '', description: '', inputSchema: UNKNOWN_SCHEMA, annotations: null });
/** What output filtering needs of an evicted call's tool: its name and its untrusted-content hint. */
const tombstoneTool = (t: Tombstone): ToolSnapshot => ({ ...unknownTool(t.toolName), annotations: t.untrusted ? { untrustedContentHint: true } : null });
const KEY_SEP = String.fromCharCode(0);
const callKey = (documentId: string, callId: string): string => `${documentId}${KEY_SEP}${callId}`;

export const isOpaque = (origin: string): boolean => origin.startsWith(OPAQUE_PREFIX);
/** The person's setting for a site key (exact match), or null. Opaque documents get none (as with grants). */
const siteActionFor = (settings: Settings, site: string): SiteAction | null => settings.siteActions.find((s) => s.site === site)?.action ?? null;
/** The site key rules, pins, grants and liars use; an opaque document is its own site. */
const siteOf = (origin: string): string => (isOpaque(origin) ? origin : siteKey(origin));

/** A script URL for the log: cleaned and cut like other page strings. */
const loggedScript = (s: string | null): string | null => (s === null ? null : cleanText(s, SCRIPT_CHARS));

/** The grey detail for each cap a pin can be kept out by. */
const PINS_FULL_DETAILS: Record<Exclude<PutResult, 'stored'>, string> = {
  'site-full': PINS_FULL_DETAIL,
  'third-party-full': PINS_THIRD_PARTY_FULL_DETAIL,
  'domain-full': PINS_DOMAIN_FULL_DETAIL,
  'store-full': PINS_STORE_FULL_DETAIL,
};

/** Partial greys, most serious first: each refuses more of the site's own tools than the next. */
const PARTIAL_ORDER: readonly string[] = [PINS_STORE_FULL_DETAIL, PINS_DOMAIN_FULL_DETAIL, PINS_FULL_DETAIL, PINS_THIRD_PARTY_FULL_DETAIL, LIAR_STORE_FULL_DETAIL, POLICY_NOT_READ_DETAIL];
const partialRank = (d: string | undefined): number => {
  const i = d === undefined ? -1 : PARTIAL_ORDER.indexOf(d);
  return i === -1 ? PARTIAL_ORDER.length : i;
};
function mostSeriousPartial(ds: ReadonlySet<string>): string | null {
  let best: string | null = null;
  for (const d of ds) if (best === null || partialRank(d) < partialRank(best)) best = d;
  return best;
}

/**
 * A stored pin's definition for the log: a part the store cut is a TruncatedField of its full size
 * and its stored head (as the log cuts its own copies, so the trace compares them as cut).
 */
function loggedPin(pin: PinnedDef): LoggedTool {
  const t = loggedTool(pin.tool);
  const c = pin.cut;
  if (c === undefined || Object.keys(c).length === 0) return t;
  return {
    ...t,
    // Some part was not stored, so a change can lie where no stored copy shows it.
    storedCut: true as const,
    ...(c.description !== undefined ? { description: { truncated: true as const, bytes: c.description, head: pin.tool.description } } : {}),
    ...(c.inputSchema !== undefined ? { inputSchema: { truncated: true as const, bytes: c.inputSchema, head: '' } } : {}),
  };
}

/** The pinned definition for a verdict row, only when a finding is about a changed pin. */
const pinnedFor = (findings: Finding[], pin: PinnedDef | null): { pinned: LoggedTool } | Record<string, never> =>
  pin !== null && findings.some((f) => f.kind === 'pin-changed-first-party' || f.kind === 'pin-changed-third-party') ? { pinned: loggedPin(pin) } : {};

/** A tool definition for the log: names cleaned, large description and schema cut. */
function loggedTool(t: ToolSnapshot): LoggedTool {
  return { ...t, name: cleanText(t.name, NAME_CHARS), title: cleanText(t.title, NAME_CHARS), description: capForLog(t.description), inputSchema: capForLog(t.inputSchema) };
}

/**
 * The `Sender` for a runtime port, or null if it is not one of this extension's content scripts in
 * a tab, or lacks a frame or document id. `sender.origin`, when present, wins over the URL's origin
 * (a sandboxed https frame is opaque though its URL has a host); an opaque origin becomes
 * `opaque:<documentId>`. Never throws.
 */
export function senderFrom(s: chrome.runtime.MessageSender | undefined, extensionId: string): Sender | null {
  try {
    if (!s || s.id !== extensionId) return null;
    const tabId = s.tab?.id;
    const { frameId, documentId } = s;
    if (typeof tabId !== 'number' || tabId < 0 || typeof frameId !== 'number' || typeof documentId !== 'string' || documentId === '') return null;
    const opaque = `${OPAQUE_PREFIX}${documentId}`;
    let origin: string;
    if (typeof s.origin === 'string') origin = s.origin === 'null' || s.origin === '' ? opaque : s.origin;
    else {
      try {
        const o = new URL(s.url ?? '').origin;
        origin = o === 'null' ? opaque : o;
      } catch {
        origin = opaque;
      }
    }
    const from: Sender = { tabId, frameId, documentId, origin };
    if (origin === opaque) {
      const urlHost = urlHostOf(s.url);
      if (urlHost !== null) from.urlHost = urlHost;
      const urlSite = urlSiteOf(s.url);
      if (urlSite !== null) from.urlSite = urlSite;
    }
    const life = s as { documentLifecycle?: unknown; frameType?: unknown };
    if (typeof life.documentLifecycle === 'string') from.documentLifecycle = life.documentLifecycle;
    if (typeof life.frameType === 'string') from.frameType = life.frameType;
    return from;
  } catch {
    return null;
  }
}

/** firewall_inactive detail for a message the engine could not copy (too deep, too large or unclonable). */
export const UNREADABLE_INPUT_DETAIL = 'input too deep, too large or unreadable; dropped';
/** Verdict reason logged when the engine itself failed before deciding. */
const FAIL_OPEN_REASON = 'the firewall failed before deciding';

/**
 * True if `v` is nested at most MAX_INPUT_DEPTH levels (the outermost object is level 1) and has at
 * most MAX_INPUT_NODES values. Iterative: it cannot overflow the stack, whatever `v` is.
 */
export function withinInputLimits(v: unknown): boolean {
  const stack: [unknown, number][] = [[v, 0]];
  let nodes = 0;
  while (stack.length > 0) {
    const [x, depth] = stack.pop()!;
    if (++nodes > MAX_INPUT_NODES) return false;
    if (typeof x !== 'object' || x === null) continue;
    if (depth >= MAX_INPUT_DEPTH) return false;
    const values: unknown[] = Array.isArray(x) ? x : Object.values(x);
    if (nodes + stack.length + values.length > MAX_INPUT_NODES) return false;
    for (const c of values) stack.push([c, depth + 1]);
  }
  return true;
}

/** The two healable stale greys: a stale subframe's, a departed top document's. */
function isStaleDetail(d: string | undefined): boolean {
  return d === STALE_FRAME_DETAIL || d === STALE_TOP_DETAIL;
}

/**
 * The engine's own copy of a hook message (E2), or null when it must be dropped. Arguments,
 * schemas or annotations past the input limits, or that cannot be cloned, are replaced by null
 * with their unserialisable flag, as the hook does (a call then asks, a tool is consequential); a
 * form submit that cannot be cloned is kept as truncated. Any other message whose payload is past
 * the limits or cannot be cloned gives null.
 */
function ownCopy(m: HookMessage): HookMessage | null {
  let msg: HookMessage = m;
  if (m.kind === 'call' && !withinInputLimits(m.args)) msg = { ...m, args: null, argsUnserializable: true };
  else if (m.kind === 'register') {
    const schemaOk = withinInputLimits(m.tool.inputSchema);
    const annotationsOk = withinInputLimits(m.tool.annotations);
    if (!schemaOk || !annotationsOk) {
      msg = {
        ...m,
        tool: { ...m.tool, inputSchema: schemaOk ? m.tool.inputSchema : null, annotations: annotationsOk ? m.tool.annotations : null },
        ...(schemaOk ? {} : { schemaUnserializable: true }),
      };
    }
  } else if (m.kind === 'result' && !withinInputLimits(m.output)) return null;
  try {
    return structuredClone(msg);
  } catch {
    // Degraded copies below carry strings, booleans and string arrays only.
  }
  switch (m.kind) {
    case 'call':
      return structuredClone({ ...m, args: null, argsUnserializable: true });
    case 'register':
      return structuredClone({ ...m, tool: { ...m.tool, inputSchema: null, annotations: null }, schemaUnserializable: true });
    case 'form-submit':
      return structuredClone({ ...m, fieldNames: [], truncated: true });
    default:
      return null;
  }
}

/** JSON text of `v`, or null if it has none or cannot be serialised. Never throws. */
function jsonText(v: unknown): string | null {
  try {
    const s = JSON.stringify(v) as string | undefined;
    return typeof s === 'string' ? s : null;
  } catch {
    return null;
  }
}

/** The origin of a caller's script URL, or null (none, unparseable or opaque). */
function scriptOrigin(script: string | null): string | null {
  if (script === null) return null;
  try {
    const o = new URL(script).origin;
    return o === 'null' ? null : o;
  } catch {
    return null;
  }
}

/** The host of an http(s) URL, or null. */
function urlHostOf(url: string | undefined): string | null {
  try {
    const u = new URL(url ?? '');
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '' ? u.hostname : null;
  } catch {
    return null;
  }
}

/** The site key of an http(s) URL's origin (the protocol is checked, not the origin), or null. */
function urlSiteOf(url: string | undefined): string | null {
  try {
    const u = new URL(url ?? '');
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '' ? siteKey(u.origin) : null;
  } catch {
    return null;
  }
}

/** What the organization's policy gives a decision: its rules, and the two fields that change decisions. */
export interface PolicyInputs {
  managedRules: Rule[];
  /** `'ask'` when the policy does not set it. */
  greyCaseAction: GreyCaseAction;
  /** False only under `disableUserOverride: true`: the person's choices then never loosen a call. */
  userOverride: boolean;
}

/**
 * The decision inputs from one effective policy. A field the policy leaves unset (or a broken one
 * with no last valid value) gives today's behaviour: no rules, ask, the person may override. Pure.
 */
export function policyFor(policy: ManagedPolicy): PolicyInputs {
  return { managedRules: policy.rules?.rules ?? [], greyCaseAction: policy.greyCaseAction ?? 'ask', userOverride: policy.disableUserOverride !== true };
}

/** The deciding document as a decision needs it: its id and, for a sandboxed http(s) one, its URL's site. */
export type DecidingDocument = Pick<Sender, 'documentId' | 'urlSite'>;

/**
 * What a call or form submit is decided with, apart from its checks' findings and the grant read:
 * the one builder for `onCall`, `onFormSubmit` and `policyRecheck` (`decisionInputFor` completes it).
 */
export interface DecisionScope {
  site: string;
  grantKey: string;
  /** A session grant may be read (not for a stand-in or an opaque document). Under the lock it is read only so the reason can say it was not used. */
  grantReadable: boolean;
  /** No grant is offered or stored: a stand-in, an opaque document, or the policy's lock. */
  noGrant: boolean;
  /** The policy's lock (`disableUserOverride`) is why no grant is offered or used. */
  noGrantByPolicy: boolean;
  input: Omit<DecisionInput, 'findings' | 'args' | 'caller' | 'grants'>;
}

/**
 * Pure. The site and grant key are the registration's document's (`opaque:<id>` for an opaque one).
 * Rules match the document's URL site when the registration's document is opaque and is the deciding
 * document (the call's own document; a form's registration always is). An opaque document gets no
 * site setting and no grant; a stand-in tool no site allow and no grant (its site ask or block stays).
 */
export function decisionScope(o: { reg: Registration; document: DecidingDocument; standIn: boolean; inputs: PolicyInputs; settings: Settings }): DecisionScope {
  const { reg, document, standIn, inputs, settings } = o;
  const opaque = isOpaque(reg.documentOrigin);
  const site = siteOf(reg.documentOrigin);
  const action = opaque ? null : siteActionFor(settings, site);
  const ruleSite = opaque && document.documentId === reg.documentId ? document.urlSite : undefined;
  return {
    site,
    grantKey: `${site}|${reg.tool.name}`,
    grantReadable: !standIn && !opaque,
    noGrant: standIn || opaque || !inputs.userOverride,
    noGrantByPolicy: !inputs.userOverride,
    input: {
      preset: PRESETS[settings.preset],
      reg,
      site,
      ...inputs,
      userRules: settings.userRules.rules,
      siteAction: standIn && action === 'allow' ? null : action,
      ...(ruleSite === undefined ? {} : { ruleSite }),
    },
  };
}

/** The `DecisionInput` for a scope, with the checks' findings, the arguments, the caller and whether a grant was found. Pure. */
export function decisionInputFor(scope: DecisionScope, o: { findings: Finding[]; args: unknown; caller: CallerKind; granted: boolean }): DecisionInput {
  return { ...scope.input, findings: o.findings, args: o.args, caller: o.caller, grants: new Set(o.granted ? [scope.grantKey] : []) };
}

/** The host the tab's kill switch applies to: the top origin's, else (opaque top) its URL host, else `fallback`'s. */
function killSwitchHost(rec: TabRecord | undefined, fallback: string | null = null): string | null {
  const h = hostOf(rec?.topOrigin ?? null) ?? rec?.topHost ?? hostOf(fallback);
  return h === null ? null : plainHost(h);
}


/** Hosts compared as the kill switch compares them: lower-cased, one trailing dot ignored. */
export function sameHost(a: string, b: string): boolean {
  return plainHost(a) === plainHost(b);
}

function hostOf(origin: string | null): string | null {
  if (origin === null || isOpaque(origin)) return null;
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

let epochs = 0;

function newRecord(topDocumentId: string | null = null): TabRecord {
  return {
    state: new TabState(),
    topDocumentId,
    topOrigin: null,
    topHost: null,
    unwrapped: [],
    guardedByDoc: new Map(),
    truncatedDocs: new Set(),
    tamperedDocs: new Set(),
    killSwitch: false,
    killSwitchVia: null,
    killSwitchBy: null,
    inactiveLogs: 0,
    inactiveLogged: new Set(),
    registrationsCapped: false,
    registrationsIncomplete: false,
    opaqueLiars: new Set(),
    liarStoreFull: false,
    partials: new Set(),
    cancelled: 0,
    logBudget: { page: 0, 'third-party': 0, external: 0, 'tool-lied': 0, compact: 0 },
    logDropped: 0,
    demoted: 0,
    staleSeen: false,
    staleFrames: new Set(),
    otherInactive: false,
    approvalsOpened: 0,
    approvalsCancelled: 0,
    approvalsCapped: false,
    epoch: ++epochs,
    resetOnConnect: false,
    callsEvictedLogged: false,
    decoyHit: null,
    canary: null,
    pendingDecoys: new Set(),
  };
}

export class Engine {
  private readonly deps: EngineDeps;
  private readonly tabs = new Map<number, TabRecord>();
  /** `${documentId}\0${callId}` → the call, from `call` until its `result` (or its block). */
  private readonly calls = new Map<string, CallEntry>();
  /** For `mintTid` when `deps.ids` fails. */
  private tidCounter = 0;
  /** Same key → an evicted call's tombstone, from its eviction until its `result`. */
  private readonly tombstones = new Map<string, Tombstone>();
  private readonly tombstonesPerTab = new Map<number, number>();
  /** Same key → the pending approval of a call or form submit. */
  private readonly waiting = new Map<string, Waiting>();
  /** Same key: calls and form submits whose decision is being computed. */
  private readonly deciding = new Set<string>();
  /** Same key: cancelled by the hook while the decision was still being computed. */
  private readonly cancelledEarly = new Set<string>();
  /** tabId → top documents not (yet) current: their `inactive` reports, applied if they become current. */
  private readonly stashed = new Map<number, Map<string, { reason: InactiveReason; detail?: string; replayed?: boolean }[]>>();
  /**
   * Calls being decided or awaiting a person, by callKey: the ports (raw replies) already attached,
   * and the sends of re-sent copies that arrived on another port while the decision was running.
   */
  private readonly attached = new Map<string, { replies: Set<Reply>; joiners: Reply[] }>();
  /**
   * Fix round 5: when each tab's recent approval windows opened (at most
   * APPROVAL_WINDOWS_PER_TAB_PER_MINUTE kept), and when its rate report was last logged. Kept
   * outside the TabRecord, so a top navigation does not reset them; cleared on tab removal.
   */
  private readonly approvalTimes = new Map<number, number[]>();
  private readonly approvalRateLogged = new Map<number, number>();
  /** Recently removed tabs (bounded): a late connect or message must not bring a record back. */
  private readonly removedTabs = new Set<number>();
  /**
   * Trust-on-first-use pin work per site, one at a time within a site (a get then a put), sites never waiting for
   * each other (the first registration wins; a page flooding its own site's pins does not delay another site's). An entry is
   * deleted when its chain settles, so the map holds only sites with pin work in flight.
   */
  private readonly pinQueues = new Map<string, Promise<void>>();

  private readonly memory: TabMemory;
  /**
   * The approval-window times of an earlier worker, merged in before any call is decided (waited
   * for at most RESTORE_WAIT_MS: see `restoredOrLate`).
   */
  private readonly restored: Promise<void>;
  private restoreSettled = false;
  /** The restore missed RESTORE_WAIT_MS once: decisions stop waiting for it. */
  private restoreLate = false;
  private restoreLateDecisions = 0;
  /** Tabs whose approval times changed before the restore settled: written when it does. */
  private readonly timesUnsaved = new Set<number>();
  /**
   * When each tab's recent page-caused kept rows were logged (at most KEPT_ROWS_PER_TAB_PER_HOUR
   * per tab, within KEPT_WINDOW_MS). Not reset by a navigation; cleared on tab removal.
   */
  private readonly keptTimes = new Map<number, number[]>();
  /** Site → kind → when its last kept row was logged; at most MAX_KEPT_SITES, least recently kept first. */
  private readonly keptSites = new Map<string, Record<string, number>>();
  /** Kept-row state changed before the restore settled: written when it does. */
  private readonly keptUnsaved = new Set<number>();
  private keptSitesUnsaved = false;
  /** An earlier worker's decoy state per tab, until the tab's record takes it (`adoptDecoy`). */
  private readonly restoredDecoys = new Map<number, StoredDecoy>();

  constructor(deps: EngineDeps) {
    this.deps = deps;
    this.memory = deps.tabMemory ?? memoryTabMemory();
    const approvalTimes = this.memory
      .allTimes()
      .then((all) => {
        for (const [tabId, times] of all) {
          if (this.removedTabs.has(tabId)) continue;
          this.approvalTimes.set(tabId, [...times, ...(this.approvalTimes.get(tabId) ?? [])]);
        }
      })
      .catch(() => undefined);
    // One read for the kept-row state and the decoy state.
    const kept = this.memory
      .keptState()
      .then(({ tabs, sites, decoys }) => {
        this.mergeKept(tabs, sites);
        for (const [tabId, d] of decoys) if (!this.removedTabs.has(tabId)) this.restoredDecoys.set(tabId, d);
      })
      .catch(() => undefined);
    this.restored = Promise.all([approvalTimes, kept])
      .then(() => undefined)
      .finally(() => {
        this.restoreSettled = true;
        // Times recorded while the restore was late are written only now, merged with the stored
        // ones, so a slow store never loses an earlier worker's windows.
        for (const tabId of this.timesUnsaved) {
          if (!this.removedTabs.has(tabId)) void this.memory.setTimes(tabId, [...(this.approvalTimes.get(tabId) ?? [])]);
        }
        this.timesUnsaved.clear();
        for (const tabId of this.keptUnsaved) if (!this.removedTabs.has(tabId)) this.saveKeptTimes(tabId);
        this.keptUnsaved.clear();
        if (this.keptSitesUnsaved) this.saveKeptSites();
        this.keptSitesUnsaved = false;
        if (this.restoreLate) this.greyLateDecoyHits();
      });
  }

  /**
   * Fix round 1: the restore landed after decisions went ahead without it. A tab whose stored decoy
   * hit names its current top document takes the hit now (later calls are blocked) and greys with
   * DECOY_RESTORE_LATE_DETAIL: calls in that moment were not checked for it. No retroactive block.
   */
  private greyLateDecoyHits(): void {
    for (const [tabId, d] of [...this.restoredDecoys]) {
      try {
        const rec = this.tabs.get(tabId);
        if (d.hit === null || !rec || rec.topDocumentId !== d.top) continue;
        this.adoptDecoy(tabId, rec);
        this.markInactive(tabId, rec, rec.topOrigin, 'engine-error', DECOY_RESTORE_LATE_DETAIL);
      } catch {
        // nothing more to do
      }
    }
  }

  /** An earlier worker's kept-row state, merged with what this one recorded meanwhile; a stored time later than now counts as now. */
  private mergeKept(tabs: Map<number, number[]>, sites: KeptSites): void {
    const now = this.deps.now();
    for (const [tabId, times] of tabs) {
      if (this.removedTabs.has(tabId)) continue;
      const merged = [...times.map((t) => Math.min(t, now)), ...(this.keptTimes.get(tabId) ?? [])].sort((a, b) => a - b).slice(-KEPT_ROWS_PER_TAB_PER_HOUR);
      this.keptTimes.set(tabId, merged);
    }
    const mine = new Map(this.keptSites);
    this.keptSites.clear();
    for (const [site, kinds] of sites) this.keptSites.set(site, Object.fromEntries(Object.entries(kinds).map(([k, t]) => [k, Math.min(t, now)])));
    for (const [site, kinds] of mine) {
      const merged = { ...(this.keptSites.get(site) ?? {}) };
      for (const [k, t] of Object.entries(kinds)) merged[k] = Math.max(merged[k] ?? -Infinity, t);
      this.keptSites.delete(site);
      this.keptSites.set(site, merged);
    }
    while (this.keptSites.size > MAX_KEPT_SITES) this.keptSites.delete(this.keptSites.keys().next().value as string);
  }

  private saveKeptTimes(tabId: number): void {
    if (!this.restoreSettled) return void this.keptUnsaved.add(tabId);
    void this.memory.setKeptTimes(tabId, [...(this.keptTimes.get(tabId) ?? [])]);
  }

  private saveKeptSites(): void {
    if (!this.restoreSettled) return void (this.keptSitesUnsaved = true);
    void this.memory.setKeptSites([...this.keptSites].map(([site, kinds]) => [site, { ...kinds }]));
  }

  /**
   * Whether a page-caused never-throttled row may be kept-class (fix round 1), and if so, records
   * it: the tab has logged fewer than KEPT_ROWS_PER_TAB_PER_HOUR kept rows in the last
   * KEPT_WINDOW_MS, and a `firewall_inactive` (per reason) or `log-throttled` (per category) is
   * the first of its kind for the tab's top site in that window. A removed tab (its approvals
   * settling after removal) gets only the per-site rule: its per-tab state is not recreated.
   */
  private claimKept(tabId: number, rec: TabRecord, origin: string | null, body: LogBody): boolean {
    const now = this.deps.now();
    const kind =
      body.type === 'firewall_inactive'
        ? `inactive|${inactiveSlot(body.reason, body.detail)}`
        : body.type === 'log-throttled'
          ? `throttled|${body.category}`
          : body.type === 'decoy-hit'
            ? 'decoy-hit'
            : null;
    const site = siteKey(rec.topOrigin ?? origin ?? 'null').slice(0, 300);
    if (kind !== null) {
      const last = this.keptSites.get(site)?.[kind];
      if (last !== undefined && now - last < KEPT_WINDOW_MS) return false;
    }
    if (!this.removedTabs.has(tabId)) {
      const times = (this.keptTimes.get(tabId) ?? []).filter((t) => now - t < KEPT_WINDOW_MS);
      this.keptTimes.set(tabId, times);
      if (times.length >= KEPT_ROWS_PER_TAB_PER_HOUR) return false;
      times.push(now);
      this.saveKeptTimes(tabId);
    }
    if (kind !== null) {
      const kinds = { ...(this.keptSites.get(site) ?? {}), [kind]: now };
      this.keptSites.delete(site);
      this.keptSites.set(site, kinds);
      if (this.keptSites.size > MAX_KEPT_SITES) this.keptSites.delete(this.keptSites.keys().next().value as string);
      this.saveKeptSites();
    }
    return true;
  }

  /**
   * `restored`, or RESTORE_WAIT_MS, whichever comes first, waited for once: after a timeout later
   * decisions go ahead at once (the times are merged in when the restore lands). No timer once it
   * settled. Each decision made without the restored times is counted (`restoreLateCount`).
   */
  private async restoredOrLate(): Promise<void> {
    if (this.restoreSettled) return;
    if (!this.restoreLate) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([this.restored, new Promise<void>((resolve) => (timer = setTimeout(resolve, RESTORE_WAIT_MS)))]);
      } finally {
        clearTimeout(timer);
      }
      if (this.restoreSettled) return;
      this.restoreLate = true;
    }
    this.restoreLateDecisions++;
  }

  /** Decisions made before an earlier worker's approval times were restored (test hook only). */
  restoreLateCount(): number {
    return this.restoreLateDecisions;
  }

  // ---- entry points -------------------------------------------------------------------------

  /**
   * Never rejects; a reply that throws counts as a closed port. If handling throws before a call's
   * outcome was computed, the call fails open (allow) and the tab goes inactive; if it throws after,
   * the outcome is kept (block stays block; an ask that could not be asked is blocked).
   */
  async onHookMessage(m: HookMessage, from: Sender, reply: Reply): Promise<void | typeof RECONNECT> {
    let answered = false;
    const send: Reply = (msg) => {
      if (msg.kind === 'verdict') answered = true;
      try {
        return reply(msg);
      } catch {
        return false;
      }
    };
    const progress: Progress = {};
    let rec: TabRecord | null = null;
    try {
      // Engine-owned snapshot (E2): nothing stored or analysed below is shared with anyone else.
      // Values past MAX_INPUT_DEPTH / MAX_INPUT_NODES are never cloned or inspected (final review 1).
      const msg = ownCopy(m);
      const entered = this.enter(msg ?? m, from);
      if (entered === 'stale') return RECONNECT;
      rec = entered;
      if (rec === null) return;
      if (msg === null) return this.markInactive(from.tabId, rec, from.origin, 'engine-error', `${m.kind}: ${UNREADABLE_INPUT_DETAIL}`);
      switch (msg.kind) {
        case 'register':
          return await this.onRegister(msg, from, rec);
        case 'unregister':
          return this.onUnregister(msg.regId, from, rec);
        case 'call':
          return await this.onCall(msg, from, rec, send, progress, reply);
        case 'result':
          return await this.onResult(msg, from, rec, send);
        case 'cancel':
          return this.onCancel(msg.callId, from, rec);
        case 'side-effect':
          return await this.onSideEffect(msg, from, rec);
        case 'form-submit':
          return await this.onFormSubmit(msg, from, rec, send, progress, reply);
        case 'reconcile':
          return this.onReconcile(msg, from, rec);
        case 'inactive':
          return this.onInactive(from, rec, msg.reason, msg.detail, msg.replayed === true);
      }
    } catch (e) {
      try {
        // Final review 1: every fail-open is visible, even one before the tab record was entered.
        rec ??= this.recordOf(from.tabId);
        if (rec) this.markInactive(from.tabId, rec, from.origin, 'engine-error', `${m.kind}: ${describe(e)}`);
        if ((m.kind === 'call' || m.kind === 'form-submit') && !answered) {
          let verdict: FinalVerdict;
          if (progress.outcome === undefined) {
            verdict = { outcome: 'allow', decidedBy: 'fail-open' };
            if (rec) this.logFailOpen(m, from, rec, progress.tid ?? this.mintTid());
          }
          else if (progress.outcome === 'allow') verdict = { outcome: 'allow', decidedBy: progress.decidedBy ?? 'fail-open' };
          else if (progress.outcome === 'block') verdict = { outcome: 'block', reason: progress.reason ?? APPROVAL_FAILED_REASON, decidedBy: progress.decidedBy ?? 'preset' };
          else verdict = { outcome: 'block', reason: APPROVAL_FAILED_REASON, decidedBy: progress.decidedBy ?? 'preset' };
          send({ kind: 'verdict', callId: m.callId, verdict });
          const key = callKey(from.documentId, m.callId);
          for (const j of this.detach(key)) j({ kind: 'verdict', callId: m.callId, verdict });
          this.deciding.delete(key);
        }
      } catch {
        // nothing more to do
      }
    }
  }

  /** The tab's record, created if absent; null for a removed tab. */
  private recordOf(tabId: number): TabRecord | null {
    if (this.removedTabs.has(tabId)) return null;
    let rec = this.tabs.get(tabId);
    if (!rec) {
      rec = newRecord();
      this.tabs.set(tabId, rec);
    }
    return rec;
  }

  /** The verdict row of a call or form submit the catch-all let through (fail-open). Never throws. */
  private logFailOpen(m: CallMsg | FormMsg, from: Sender, rec: TabRecord, tid: string): void {
    try {
      rec.state.counts.allowed++;
      let caller: CallerKind;
      if (m.kind === 'form-submit') caller = m.agentInvoked ? 'external' : 'page-first-party';
      else {
        try {
          caller = this.callerOf(m, from, rec);
        } catch {
          caller = m.caller === 'external' ? 'external' : 'page-third-party';
        }
      }
      const tool = m.kind === 'call' ? m.name : m.toolName;
      this.logDecision(from.tabId, rec, from.origin, { type: 'verdict', callId: m.callId, outcome: 'allow', findings: [], decidedBy: 'fail-open', reason: FAIL_OPEN_REASON, tid }, tool, caller);
      this.badge(from.tabId);
    } catch {
      // nothing more to do
    }
  }

  /**
   * The popup's view of the tab. `opts` (the page API's status handler): `origin`, the tab's origin
   * for a tab that has sent nothing yet (the host `setKillSwitch` would use); `locked`, the hosts
   * the organization keeps switched off as the locks say (null: the locks could not be read; the
   * installed rule still counts). `killSwitchLocked` uses the same host as `setKillSwitch`.
   */
  async status(tabId: number, opts: { origin?: string; locked?: readonly string[] | null } = {}): Promise<StatusView> {
    const before = this.tabs.get(tabId);
    const host = killSwitchHost(before, opts.origin ?? null);
    let ks: KillSwitchRead | null = null;
    let unknown = false;
    if (host !== null) {
      try {
        ks = await this.readKillSwitch(host);
        if (before && this.tabs.get(tabId) === before) {
          before.killSwitchVia = ks.via;
          before.killSwitchBy = ks.by;
          if (before.killSwitch !== ks.on) {
            before.killSwitch = ks.on;
            this.badge(tabId);
          }
        }
      } catch {
        // keep the last known state, and say it was not checked
        unknown = true;
      }
    }
    const rec = this.tabs.get(tabId);
    if (rec) this.adoptDecoy(tabId, rec);
    const pending = this.pendingFor(tabId);
    const status = this.statusOf(rec, pending);
    const view: StatusView = {
      status,
      tools: rec ? [...rec.state.registrations.values()].filter((r) => r.ok && r.decoy !== true).length : 0,
      allowed: rec?.state.counts.allowed ?? 0,
      asked: rec?.state.counts.asked ?? 0,
      blocked: rec?.state.counts.blocked ?? 0,
      cancelled: rec?.cancelled ?? 0,
      unwrapped: rec ? [...rec.unwrapped] : [],
      // A tab with no record yet: what the store says for the host `setKillSwitch` would use.
      killSwitch: rec ? rec.killSwitch : ks?.on === true,
      killSwitchVia: rec ? (rec.killSwitch === true ? rec.killSwitchVia : null) : (ks?.via ?? null),
      killSwitchBy: rec ? (rec.killSwitch === true ? rec.killSwitchBy : null) : (ks?.by ?? null),
      killSwitchLocked: host !== null && (ks?.policyCovers === true || coveringHost(host, opts.locked ?? []) !== null),
      logDropped: rec?.logDropped ?? 0,
      decoyHit: rec?.decoyHit ?? null,
      failOpen: rec?.state.failOpen ? { ...rec.state.failOpen } : null,
      ...(unknown ? { killSwitchUnknown: true as const } : {}),
    };
    if (status === 'inactive' && rec?.state.inactive) {
      view.reason = rec.state.inactive.reason;
      if (rec.state.inactive.detail !== undefined) view.detail = rec.state.inactive.detail;
    }
    return view;
  }

  /**
   * What a scan report of the tab reads: its live (ok) registrations with their pins, current pin
   * hashes and proven-liar marks, its unwrapped alerts and guarded forms. A read: it creates no
   * record, writes no pin, marks nothing, logs nothing, greys nothing and sends nothing to the
   * page (a failed read answers `storage` instead of greying the tab). Never rejects.
   */
  async scanInput(tabId: number): Promise<ScanInputAnswer> {
    try {
      const rec = this.tabs.get(tabId);
      if (rec === undefined || rec.topOrigin === null || isOpaque(rec.topOrigin)) return { ok: false, error: 'no-page' };
      // Inactive wins over the kill switch here: a tab that failed open never gets a report. A tab
      // greyed only because some checks are off is scanned; the report says which.
      const onlyPartial = rec.state.failOpen === null && !rec.otherInactive && rec.staleFrames.size === 0 && rec.partials.size > 0;
      if (rec.state.inactive !== null && !onlyPartial) return { ok: false, error: 'inactive', reason: rec.state.inactive.reason };
      const status = this.statusOf(rec, this.pendingFor(tabId));
      const regs = [...rec.state.registrations.values()].filter((r) => r.ok);
      const settings = await this.loadSettings();
      if (!settings.ok) return { ok: false, error: 'settings' };
      const pins = new Map<string, PinnedDef | null>();
      const hashes = new Map<string, string>();
      const liars = new Set<string>();
      // Two storage reads in all, whatever the number of tools: the pins of the tab's own sites
      // only, then every liar mark (`list` answers the stored keys in today's form, as `has` matches them).
      const pinOf = await this.deps.pins.snapshot([...new Set(regs.filter((r) => !isOpaque(r.documentOrigin)).map((r) => siteOf(r.documentOrigin)))]);
      const liarKeys = new Set(await this.deps.liars.list());
      for (const r of regs) {
        const opaque = isOpaque(r.documentOrigin);
        const site = siteOf(r.documentOrigin);
        pins.set(r.regId, opaque ? null : pinOf(site, r.tool.name));
        if (opaque ? rec.opaqueLiars.has(`${r.documentId}|${r.tool.name}`) : liarKeys.has(`${site}|${r.tool.name}`)) liars.add(r.regId);
        // One at a time: hashing is CPU work; this keeps the worker answering other messages between tools.
        hashes.set(r.regId, await pinHash(r.tool, r.script));
      }
      const guarded = new Set<string>();
      for (const names of rec.guardedByDoc.values()) for (const n of names) guarded.add(n);
      return {
        ok: true,
        input: {
          origin: rec.topOrigin,
          site: siteOf(rec.topOrigin),
          status,
          preset: settings.settings.preset,
          regs,
          tab: rec.state,
          pins,
          hashes,
          liars,
          unwrapped: [...rec.unwrapped],
          guardedForms: [...guarded],
          listsIncomplete: rec.truncatedDocs.size > 0,
          killSwitchVia: rec.killSwitch === true ? rec.killSwitchVia : null,
          checksOff: [...rec.partials],
          topFrameId: 0,
        },
      };
    } catch {
      return { ok: false, error: 'storage' };
    }
  }

  /**
   * Turns the PERSON's kill switch for the tab's top host on or off (`origin` when the tab sent
   * nothing yet). Turning off a host that `locked` covers (the organization keeps it or a parent
   * host switched off: `coveringHost`) is refused with `locked`, and nothing is logged. Never rejects.
   */
  async setKillSwitch(tabId: number, on: boolean, origin?: string, locked: readonly string[] = []): Promise<KillSwitchAnswer> {
    const rec = this.tabs.get(tabId);
    const host = killSwitchHost(rec, origin ?? null);
    if (host === null) return { ok: false, error: 'no-page' };
    if (!on && coveringHost(host, locked) !== null) return { ok: false, error: 'locked' };
    let changed: boolean;
    try {
      changed = await this.deps.killSwitch.set(host, on);
    } catch (e) {
      return { ok: false, error: e instanceof KillSwitchFullError ? 'full' : 'storage' };
    }
    const now = this.tabs.get(tabId);
    // Re-derived from the store, onto the tab's record as it is after the read: turning a subdomain
    // off leaves it off while a parent host's switch covers it. A read that fails changes nothing
    // (no optimistic value); the next status read tries again.
    try {
      const ks = await this.readKillSwitch(host);
      const latest = this.tabs.get(tabId);
      if (latest) {
        latest.killSwitch = ks.on;
        latest.killSwitchVia = ks.via;
        latest.killSwitchBy = ks.by;
      }
    } catch {
      // the tab keeps the state it had
    }
    // Only a change is logged: a turn-off that removed nothing is no "turned off" row.
    if (changed && now) {
      this.log(tabId, now, now.topOrigin, { type: 'kill-switch', site: host, on }, 'person');
    } else if (changed) {
      // A person's change on a tab the engine has no record of yet: logged all the same (spec §7).
      try {
        void this.deps.log.append({ t: this.deps.now(), tabId, origin: origin ?? null, type: 'kill-switch', site: host, on, person: true }).catch(() => undefined);
      } catch {
        // the switch is set; a log that cannot store it does not undo that
      }
    }
    this.badge(tabId);
    return { ok: true };
  }

  /**
   * The `config` message for a frame's hook, sent when its port connects: top frame only (decoys
   * are registered there), `decoys` from the settings as they are now. A later change of the
   * setting takes effect on the next page load (nothing is pushed to live pages). Null for a
   * subframe and on any failure (fail open: no decoys, nothing blocked). Never rejects.
   */
  async configFor(from: Sender): Promise<Extract<EngineMessage, { kind: 'config' }> | null> {
    try {
      if (from.frameId !== 0) return null;
      const loaded = await this.loadSettings();
      if (!loaded.ok || typeof loaded.settings.decoys !== 'boolean') return null;
      return { kind: 'config', decoys: loaded.settings.decoys };
    } catch {
      return null;
    }
  }

  /**
   * A frame's port connected; returns the epoch to keep in its `Sender`. An active top-frame
   * document that is not the tab's current one is a top navigation (its relay connects at
   * document_start, before any of its subframes exist), so subframe ports opened before it are
   * stale from then on (M9). Never throws.
   */
  onConnect(from: Sender, lifecycle: string | undefined = from.documentLifecycle): number | undefined {
    try {
      if (this.removedTabs.has(from.tabId)) return undefined;
      let rec = this.tabs.get(from.tabId);
      if (from.frameId === 0 && lifecycle === 'active' && rec && rec.topDocumentId !== null && rec.topDocumentId !== from.documentId) {
        this.onTopNavigation(from.tabId, from.documentId);
        rec = this.tabs.get(from.tabId);
        if (rec) rec.resetOnConnect = true;
      }
      if (!rec) {
        rec = newRecord();
        this.tabs.set(from.tabId, rec);
      }
      // An active top document's connect makes it the tab's top (before it sends anything).
      if (from.frameId === 0 && lifecycle === 'active' && rec.topDocumentId === null) rec.topDocumentId = from.documentId;
      return rec.epoch;
    } catch {
      // Never make a frame stale because of an engine fault: the current epoch, or no check at all.
      try {
        return this.tabs.get(from.tabId)?.epoch;
      } catch {
        return undefined;
      }
    }
  }

  /** ApprovalDeps.onPendingCount: the tab's badge follows its pending count. */
  onPendingCount(tabId: number, n: number): void {
    if (!this.tabs.has(tabId)) return;
    this.setBadge(tabId, badgeFor(this.statusOf(this.tabs.get(tabId), n), n));
  }

  onTabRemoved(tabId: number): void {
    this.removedTabs.delete(tabId);
    this.removedTabs.add(tabId);
    if (this.removedTabs.size > MAX_REMOVED_TABS) {
      const oldest = this.removedTabs.values().next();
      if (!oldest.done) this.removedTabs.delete(oldest.value);
    }
    this.tabs.delete(tabId);
    this.approvalTimes.delete(tabId);
    this.timesUnsaved.delete(tabId);
    this.keptTimes.delete(tabId);
    this.keptUnsaved.delete(tabId);
    this.restoredDecoys.delete(tabId);
    void this.memory.dropTab(tabId);
    this.approvalRateLogged.delete(tabId);
    this.stashed.delete(tabId);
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

  /**
   * The sender's tab record, or null when the message is ignored. From a top-frame document that
   * is not the tab's current one, only `register` and `reconcile` (replayed or not) count as a top
   * navigation, and so does the relay's own `inactive: channel` (a document without a hook sends
   * nothing else). Its other `inactive` reports are kept and applied if that document becomes
   * current (a stack-tampered report precedes the registration it concerns); anything else from it
   * (a late result, cancel, side effect, call) is ignored.
   */
  private enter(m: HookMessage, from: Sender): TabRecord | 'stale' | null {
    if (this.removedTabs.has(from.tabId)) return null;
    let rec = this.tabs.get(from.tabId);
    if (!rec) {
      rec = newRecord();
      this.tabs.set(from.tabId, rec);
    }
    if (this.isStale(from, rec)) {
      // M9: never silent. The port is closed so a live subframe's relay reconnects (a new epoch)
      // and replays, which clears its part of the grey; a frame of a page that is gone stays gone.
      if (!rec.staleSeen) {
        rec.staleSeen = true;
        this.markInactive(from.tabId, rec, from.origin, 'engine-error', from.frameId === 0 ? STALE_TOP_DETAIL : STALE_FRAME_DETAIL);
      }
      // A3: a departed top document never comes back live, so only subframes wait to heal. The
      // grey from a top document's late message clears on the current top's next live message.
      if (from.frameId !== 0 && rec.staleFrames.size < MAX_DOCS_PER_TAB) rec.staleFrames.add(`${from.frameId}|${from.documentId}`);
      return 'stale';
    }
    const currentTop = from.frameId === 0 && from.documentId === rec.topDocumentId;
    if (rec.staleFrames.delete(`${from.frameId}|${from.documentId}`) || currentTop) this.healStale(from.tabId, rec);
    // Decision 4: a document that is not active (prerendering, cached, being unloaded) never
    // navigates the tab, whatever its frameId. Like a subframe, its registrations are kept under
    // its own documentId and its calls are decided; its activation reconnects (relay) and resets
    // the tab then, in onConnect.
    if (from.frameId !== 0 || notActive(from)) return rec;
    if (rec.topDocumentId !== null && rec.topDocumentId !== from.documentId) {
      const navigates = m.kind === 'register' || m.kind === 'reconcile' || (m.kind === 'inactive' && m.reason === 'channel');
      if (!navigates) {
        if (m.kind === 'inactive') this.stash(from, m.reason, m.detail, m.replayed === true);
        return null;
      }
      this.onTopNavigation(from.tabId, from.documentId);
      rec = this.tabs.get(from.tabId)!;
    }
    const first = rec.topDocumentId === null || rec.topOrigin !== from.origin;
    rec.topDocumentId = from.documentId;
    if (first) {
      rec.topOrigin = from.origin;
      rec.topHost = from.urlHost ?? null;
      this.applyStashed(from, rec);
      void this.refreshKillSwitch(from.tabId, rec);
    }
    return rec;
  }

  /** The tab's approval-window times within the last APPROVAL_RATE_WINDOW_MS (older ones dropped). */
  private recentApprovals(tabId: number): number[] {
    const now = this.deps.now();
    const times = (this.approvalTimes.get(tabId) ?? []).filter((t) => now - t < APPROVAL_RATE_WINDOW_MS);
    if (times.length > 0) this.approvalTimes.set(tabId, times);
    else this.approvalTimes.delete(tabId);
    return times;
  }

  /**
   * Fix round 4: once every subframe whose stale port was closed has come back live, the
   * stale-frame grey is cleared, unless anything else made the tab inactive. Also tried on every
   * live message of the current top document (A3), which clears a grey caused only by a departed
   * top document's late message.
   */
  private healStale(tabId: number, rec: TabRecord): void {
    if (rec.staleFrames.size > 0 || rec.otherInactive) return;
    // A further stale frame greys and logs again, also when a partial grey took the stale one's place.
    rec.staleSeen = false;
    if (rec.state.inactive?.reason === 'engine-error' && isStaleDetail(rec.state.inactive.detail)) {
      const worst = mostSeriousPartial(rec.partials);
      rec.state.inactive = worst === null ? null : { reason: 'engine-error', detail: worst };
      this.badge(tabId);
    }
  }

  /**
   * The organization's policy is now known (confirmed, or a policy is in force): the "not read yet"
   * partial grey is no longer true going forward, so it is dropped from every tab, as the
   * stale-frame grey heals. Where it was the shown grey, the most serious remaining partial takes
   * its place; the tab reads as active again only when nothing else keeps it grey (no fail-open,
   * no other inactive cause, no stale frame). A tab that also fails open shows that cause. Every
   * other partial and every fail-open stays. Writes no log row; `inactiveLogged` and the
   * tab-memory claim stay, so a later not-read greys again under the existing throttle.
   */
  healPolicyNotRead(): void {
    for (const [tabId, rec] of this.tabs) {
      if (!rec.partials.delete(POLICY_NOT_READ_DETAIL)) continue;
      const shown = rec.state.inactive;
      if (shown?.reason === 'engine-error' && shown.detail === POLICY_NOT_READ_DETAIL) {
        const worst = mostSeriousPartial(rec.partials);
        const clear = !rec.otherInactive && rec.staleFrames.size === 0 && rec.state.failOpen === null;
        if (worst !== null) rec.state.inactive = { reason: 'engine-error', detail: worst };
        else if (clear) rec.state.inactive = null;
        else if (rec.state.failOpen !== null) rec.state.inactive = { ...rec.state.failOpen };
        // else: another grey with no stored detail keeps the tab grey; the not-read sentence is past tense and stays true.
      }
      this.badge(tabId);
    }
  }

  /**
   * After a reset by an active top document's connect (so this browser reports lifecycles): a
   * subframe port opened before it, or any top-frame port of another document (the old top must
   * not navigate the tab back; a real new top resets on connect first).
   */
  private isStale(from: Sender, rec: TabRecord): boolean {
    if (!rec.resetOnConnect) return false;
    if (from.frameId === 0 && notActive(from)) return false;
    if (from.frameId !== 0) return from.epoch !== undefined && from.epoch < rec.epoch;
    return rec.topDocumentId !== null && from.documentId !== rec.topDocumentId;
  }

  private stash(from: Sender, reason: InactiveReason, detail: string | undefined, replayed: boolean): void {
    let docs = this.stashed.get(from.tabId);
    if (!docs) {
      docs = new Map();
      this.stashed.set(from.tabId, docs);
    }
    let list = docs.get(from.documentId);
    if (!list) {
      if (docs.size >= MAX_STASHED_DOCS) {
        const oldest = docs.keys().next();
        if (!oldest.done) docs.delete(oldest.value);
      }
      list = [];
      docs.set(from.documentId, list);
    }
    if (list.length < 4) list.push({ reason, ...(detail === undefined ? {} : { detail }), ...(replayed ? { replayed } : {}) });
  }

  private applyStashed(from: Sender, rec: TabRecord): void {
    const docs = this.stashed.get(from.tabId);
    const list = docs?.get(from.documentId);
    if (!docs || !list) return;
    docs.delete(from.documentId);
    for (const r of list) this.onInactive(from, rec, r.reason, r.detail, r.replayed === true);
  }

  /**
   * N2: the relay replays a frame's inactive reports first, so a restarted worker greys the tab and
   * knows a stack-tampered document before its registrations. A replayed report is logged only if
   * its reason was not logged yet on this tab.
   */
  private onInactive(from: Sender, rec: TabRecord, reason: InactiveReason, detail: string | undefined, replayed: boolean): void {
    if (reason === 'stack-tampered' && rec.tamperedDocs.size < MAX_DOCS_PER_TAB) rec.tamperedDocs.add(from.documentId);
    if (detail === REPLAY_TRUNCATED_DETAIL) rec.registrationsIncomplete = true;
    rec.otherInactive = true; // a hook report is never the healable stale-frame grey, whatever its detail
    if (!replayed) return this.markInactive(from.tabId, rec, from.origin, reason, detail, true, true);
    // A replayed report greys at once; it is logged only if no worker logged this reason yet.
    this.markInactive(from.tabId, rec, from.origin, reason, detail, false, true);
    const d = detail === undefined ? undefined : cleanText(detail);
    const slot = inactiveSlot(reason, d);
    if (rec.inactiveLogged.has(slot)) return;
    rec.inactiveLogged.add(slot);
    void this.memory.claim(from.tabId, rec.topDocumentId, `inactive|${slot}`).then((c) => {
      if (c !== 'new' || this.tabs.get(from.tabId) !== rec) return;
      this.log(from.tabId, rec, from.origin, d === undefined ? { type: 'firewall_inactive', reason } : { type: 'firewall_inactive', reason, detail: d }, 'always');
    });
  }

  /**
   * Whether the host's tools are switched off (by the person's switches or the organization's
   * installed rule), the parent host that does it (null: its own host, or on), who, and whether the
   * organization's installed rule covers it.
   */
  private async readKillSwitch(host: string): Promise<KillSwitchRead> {
    const { person, policy } = await this.deps.killSwitch.hosts();
    const covering = coveringHost(host, [...person, ...policy]);
    const byPerson = coveringHost(host, person) !== null;
    const policyCovers = coveringHost(host, policy) !== null;
    return {
      on: covering !== null,
      via: covering !== null && covering !== plainHost(host) ? covering : null,
      by: byPerson && policyCovers ? 'both' : policyCovers ? 'organization' : byPerson ? 'person' : null,
      policyCovers,
    };
  }

  private async refreshKillSwitch(tabId: number, rec: TabRecord): Promise<void> {
    const host = killSwitchHost(rec);
    if (host === null) return;
    try {
      const ks = await this.readKillSwitch(host);
      if (this.tabs.get(tabId) !== rec) return;
      rec.killSwitchVia = ks.via;
      rec.killSwitchBy = ks.by;
      if (rec.killSwitch === ks.on) return;
      rec.killSwitch = ks.on;
      this.badge(tabId);
    } catch {
      // unknown: leave it off
    }
  }

  private forgetCalls(tabId: number): void {
    for (const [key, c] of this.calls) if (c.tabId === tabId) this.calls.delete(key);
    for (const [key, t] of this.tombstones) if (t.tabId === tabId) this.tombstones.delete(key);
    this.tombstonesPerTab.delete(tabId);
  }

  /** The call is over (result, block, cancel): neither its entry nor its tombstone is kept. */
  private forgetCall(key: string): void {
    this.calls.delete(key);
    const t = this.tombstones.get(key);
    if (t) this.unbury(key, t);
  }

  private unbury(key: string, t: Tombstone): void {
    this.tombstones.delete(key);
    const n = (this.tombstonesPerTab.get(t.tabId) ?? 1) - 1;
    if (n > 0) this.tombstonesPerTab.set(t.tabId, n);
    else this.tombstonesPerTab.delete(t.tabId);
  }

  /**
   * Keeps what an evicted call's result and side effects need. Past MAX_TOMBSTONES_PER_TAB or
   * MAX_TOMBSTONES the oldest (of the tab, or overall) is dropped: that tab lost track of a call,
   * so it greys, logged once per navigation.
   */
  private bury(key: string, c: CallEntry): void {
    const t: Tombstone = {
      tid: c.tid,
      tabId: c.tabId,
      documentId: c.documentId,
      origin: c.origin,
      startedAt: c.startedAt,
      caller: c.caller,
      regId: c.reg.regId,
      regDocumentId: c.reg.documentId,
      opaque: isOpaque(c.reg.documentOrigin),
      site: c.site,
      toolName: cut(c.reg.tool.name),
      untrusted: c.reg.tool.annotations?.untrustedContentHint === true,
      readOnly: isReadOnlyClaim(c.reg.tool),
      running: c.running,
      ...(c.lied ? { lied: c.lied } : {}),
    };
    // A8: a page can reuse a callId: a tombstone replaced under its key is not counted again.
    const old = this.tombstones.get(key);
    if (old !== undefined) this.unbury(key, old);
    this.tombstones.set(key, t);
    const n = (this.tombstonesPerTab.get(t.tabId) ?? 0) + 1;
    this.tombstonesPerTab.set(t.tabId, n);
    if (n > MAX_TOMBSTONES_PER_TAB) {
      for (const [k, o] of this.tombstones) {
        if (o.tabId !== t.tabId) continue;
        this.dropTombstone(k, o);
        break;
      }
    }
    if (this.tombstones.size > MAX_TOMBSTONES) {
      const oldest = this.tombstones.entries().next();
      if (!oldest.done) this.dropTombstone(oldest.value[0], oldest.value[1]);
    }
  }

  private dropTombstone(key: string, t: Tombstone): void {
    this.unbury(key, t);
    const rec = this.tabs.get(t.tabId);
    if (!rec) return;
    this.markInactive(t.tabId, rec, t.origin, 'engine-error', CALLS_EVICTED_DETAIL, !rec.callsEvictedLogged);
    rec.callsEvictedLogged = true;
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

  /** E4: another extension's script, a null script from a stack-tampered document, or any script of an opaque document is third party. */
  private thirdPartyOf(script: string | null, foreignExtension: boolean | undefined, from: Sender, rec: TabRecord): boolean {
    if (foreignExtension === true || isOpaque(from.origin)) return true;
    if (script === null) return rec.tamperedDocs.has(from.documentId);
    return isThirdParty(script, from.origin);
  }

  private async onRegister(m: Extract<HookMessage, { kind: 'register' }>, from: Sender, rec: TabRecord): Promise<void> {
    const regs = rec.state.registrations;
    // A replay of a registration this worker already holds changes nothing.
    if (m.replayed === true && regs.has(m.regId)) return;
    // A decoy is trusted only from the top frame, for one of the firewall's own names, while decoys
    // are on; else the flag is ignored and the tool is an ordinary one. The settings are read only
    // for such a candidate, so no other registration waits for them.
    const candidate = decoyCandidate(m.decoy, from.frameId, m.tool.name);
    if (candidate) rec.pendingDecoys.add(m.regId);
    const decoy = candidate && (await this.decoysOn());
    // Unregistered while the settings were read (the hook retired it): never added.
    if (candidate && !rec.pendingDecoys.delete(m.regId)) return;
    if (decoy && this.tabs.get(from.tabId) !== rec) return;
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
      ...(decoy ? { decoy: true } : {}),
    };
    if (regs.has(reg.regId) || regs.size < MAX_REGISTRATIONS_PER_TAB) rec.state.addRegistration(reg);
    else {
      rec.registrationsIncomplete = true;
      if (!rec.registrationsCapped) {
        rec.registrationsCapped = true;
        this.markInactive(from.tabId, rec, from.origin, 'engine-error', `more than ${MAX_REGISTRATIONS_PER_TAB} registrations on this tab`);
      }
    }
    this.evaluateUnwrapped(from.tabId, rec);
    this.badge(from.tabId);
    // One log row and one pin attempt per (document, regId) across worker restarts. A replay is
    // logged only if no earlier worker logged it (M2: its live delivery was lost); when the store
    // cannot tell, it is not logged again (the registration above is in place and checked anyway).
    const key = `reg|${from.documentId}|${m.regId}`;
    if (m.replayed === true) {
      if ((await this.memory.claim(from.tabId, rec.topDocumentId, key)) !== 'new') return;
      if (this.tabs.get(from.tabId) !== rec) return;
    } else void this.memory.claim(from.tabId, rec.topDocumentId, key);
    if (!m.ok) {
      this.log(from.tabId, rec, from.origin, {
        type: 'registration-error',
        name: cleanText(m.tool.name, NAME_CHARS),
        error: cleanText(m.error ?? 'unknown error'),
        handling: 'thrown',
        script: loggedScript(m.script),
        thirdParty,
      });
      return;
    }
    const stripped = m.stripped.slice(0, MAX_STRIPPED_LOGGED).map((x) => cleanText(x));
    this.log(from.tabId, rec, from.origin, { type: 'registration', tool: loggedTool(tool), regId: cleanText(m.regId, NAME_CHARS), script: loggedScript(m.script), thirdParty, stripped });
    // Only a definition the engine could see whole is a trustworthy first sighting.
    // A decoy is no tool of the site: never pinned.
    if (m.schemaUnserializable !== true && !isOpaque(from.origin) && !decoy) await this.pinFirst(reg, from, rec);
  }

  /** Whether decoys are on; false when the settings cannot be read. Never rejects. */
  private async decoysOn(): Promise<boolean> {
    const loaded = await this.loadSettings();
    return loaded.ok && loaded.settings.decoys === true;
  }

  /**
   * Takes an earlier worker's decoy state for the tab, once its top document is known: only when it
   * names that document (a top navigation, also one the worker slept through, drops it). Never throws.
   */
  private adoptDecoy(tabId: number, rec: TabRecord): void {
    try {
      const d = this.restoredDecoys.get(tabId);
      if (d === undefined || rec.topDocumentId === null || this.tabs.get(tabId) !== rec) return;
      this.restoredDecoys.delete(tabId);
      if (d.top !== rec.topDocumentId) return;
      rec.decoyHit ??= d.hit;
      rec.canary ??= d.canary;
    } catch {
      // nothing restored: the tab is decided as if no decoy was used
    }
  }

  /** Writes the tab's decoy state (G8); a failing store keeps it in memory only. Never throws. */
  private saveDecoy(tabId: number, rec: TabRecord): void {
    try {
      if (rec.topDocumentId === null) return;
      this.memory.setDecoy(tabId, { top: rec.topDocumentId, hit: rec.decoyHit, canary: rec.canary }).catch(() => undefined);
    } catch {
      // kept in memory only
    }
  }

  /**
   * The trap findings of a call (Task 15, `trapFindings`); records the tab's first hit. Only the
   * engine's own knowledge counts: a registration it accepted as a decoy, or its canary for the
   * tab's active top document. A hit is recorded only for a real decoy call from the decoy's own,
   * visible top document; a canary echo only asks about that call (fix round 1). Fail open: an
   * error gives no finding, greys the tab, and the call goes on under the other checks.
   */
  private decoyFindings(m: CallMsg, from: Sender, rec: TabRecord, reg: Registration, standIn: boolean, caller: CallerKind, tid: string): Finding[] {
    try {
      if (caller === 'page-first-party') return [];
      this.adoptDecoy(from.tabId, rec);
      const topDoc = !notActive(from) && this.tabs.get(from.tabId) === rec && from.documentId === rec.topDocumentId;
      const { findings, hit } = trapFindings({
        caller,
        // A stand-in is built by registrationFor without a decoy flag, so it is never a decoy.
        decoyTool: reg.decoy === true,
        fromDecoyDocument: topDoc && from.documentId === reg.documentId,
        topTool: topDoc && !standIn && reg.documentId === rec.topDocumentId,
        args: m.args,
        canary: rec.canary,
        hit: rec.decoyHit,
      });
      if (hit && rec.decoyHit === null) {
        rec.decoyHit = cleanText(reg.tool.name, NAME_CHARS);
        this.saveDecoy(from.tabId, rec);
        // Page-caused: kept once per site and hour (claimKept), else an unmarked row, then counted.
        this.log(
          from.tabId,
          rec,
          from.origin,
          { type: 'decoy-hit', callId: m.callId, tool: rec.decoyHit, via: 'call', caller, ...(caller === 'external' ? {} : { callerScript: loggedScript(m.callerScript) }), tid },
          'always',
        );
      }
      return findings;
    } catch (e) {
      this.markInactive(from.tabId, rec, from.origin, 'engine-error', `decoys: ${describe(e)}`);
      return [];
    }
  }

  /**
   * `output` with the tab's canary when decoys are on and it needs the spotlight (Task 15): only
   * for a tool registered by the tab's active top document, answered from that document (fix round
   * 1: a subframe or prerendered document never gets one). The canary is minted once per top
   * document from `ids()` (16 hex digits); none is minted before an earlier worker's state is
   * restored, or when `ids()` gives too few hex digits. Never throws: any failure gives `output`.
   */
  private withCanary(from: Sender, rec: TabRecord, output: string, tool: ToolSnapshot, regDocumentId: string | null): string {
    try {
      if (notActive(from) || this.tabs.get(from.tabId) !== rec || rec.topDocumentId === null) return output;
      if (from.documentId !== rec.topDocumentId || regDocumentId !== rec.topDocumentId || !needsSpotlight(output, tool)) return output;
      this.adoptDecoy(from.tabId, rec);
      if (rec.canary === null) {
        if (!this.restoreSettled) return output;
        const canary = canaryFrom(this.deps.ids());
        if (canary === null) return output;
        rec.canary = canary;
        this.saveDecoy(from.tabId, rec);
      }
      return addCanary(output, tool, rec.canary);
    } catch {
      return output;
    }
  }

  /** Trust on first use per (site, name). A failed pin read never counts as "first use". */
  private pinFirst(reg: Registration, from: Sender, rec: TabRecord): Promise<void> {
    const site = siteOf(from.origin);
    const run = async (): Promise<void> => {
      let existing: PinnedDef | null;
      try {
        existing = await this.deps.pins.get(site, reg.tool.name);
      } catch (e) {
        this.markInactive(from.tabId, rec, from.origin, 'engine-error', `pin store: ${describe(e)}`);
        return;
      }
      if (existing !== null) return;
      let stored: PutResult;
      try {
        const hash = await pinHash(reg.tool, reg.script);
        stored = await this.deps.pins.put(site, reg.tool.name, { hash, tool: reg.tool, ownerOrigin: reg.script, pinnedAt: this.deps.now(), ...(reg.thirdParty ? { thirdParty: true as const } : {}) });
      } catch (e) {
        this.markInactive(from.tabId, rec, from.origin, 'engine-error', `pin store: ${describe(e)}`);
        return;
      }
      // A full share keeps no new pin, so a later change to this tool is not noticed: never silent,
      // greyed (not failing open: every other check runs) and logged once per tab and cap.
      if (stored === 'stored') return;
      const detail = PINS_FULL_DETAILS[stored];
      if (!rec.partials.has(detail)) this.markInactive(from.tabId, rec, from.origin, 'engine-error', detail);
    };
    const next = (this.pinQueues.get(site) ?? Promise.resolve()).then(run);
    const tail = next.catch(() => undefined);
    this.pinQueues.set(site, tail);
    void tail.then(() => {
      if (this.pinQueues.get(site) === tail) this.pinQueues.delete(site);
    });
    return next;
  }

  private onUnregister(regId: string, from: Sender, rec: TabRecord): void {
    rec.pendingDecoys.delete(regId);
    const r = rec.state.registrations.get(regId);
    rec.state.removeRegistration(regId);
    if (r) this.log(from.tabId, rec, from.origin, { type: 'unregistration', name: cleanText(r.tool.name, NAME_CHARS), regId: cleanText(regId, NAME_CHARS) });
    this.evaluateUnwrapped(from.tabId, rec);
    this.badge(from.tabId);
  }

  // ---- calls --------------------------------------------------------------------------------

  /**
   * E6: the called registration; else, when the tab's registrations are complete (no cap hit, no
   * replay lost, no truncated list) and exactly one registration of the tab has the call's name, that
   * one if it is live and of the same document (N3: a dropped squatter's regId must not borrow the
   * site's own tool); else a stand-in (the call's name, schema unknown, third party). A stand-in is
   * known by the `standIn` flag carried with the decision, never by its name, so a page tool of any
   * name cannot pass as one.
   */
  private registrationFor(m: CallMsg, from: Sender, rec: TabRecord): { reg: Registration; standIn: boolean } {
    const r = rec.state.registrations.get(m.regId);
    if (r) return { reg: r, standIn: false };
    const name = cut(m.name);
    if (!rec.registrationsIncomplete && rec.truncatedDocs.size === 0) {
      let only: Registration | null = null;
      let n = 0;
      for (const o of rec.state.registrations.values()) {
        if (cut(o.tool.name) !== name) continue;
        n++;
        only = o;
      }
      if (n === 1 && only !== null && only.ok && only.documentId === from.documentId) return { reg: only, standIn: false };
    }
    const reg: Registration = {
      regId: m.regId,
      tool: unknownTool(name),
      documentOrigin: from.origin,
      documentId: from.documentId,
      frameId: from.frameId,
      script: null,
      thirdParty: true,
      ok: true,
      at: this.deps.now(),
      directive: false,
    };
    return { reg, standIn: true };
  }

  private callerOf(m: CallMsg, from: Sender, rec: TabRecord): CallerKind {
    if (m.caller === 'external') return 'external';
    if (isOpaque(from.origin)) return 'page-third-party';
    const s = m.callerScript;
    if (s === null) return rec.tamperedDocs.has(from.documentId) ? 'page-third-party' : 'page-first-party';
    if (s.startsWith('chrome-extension:')) return 'page-third-party';
    return isThirdParty(s, from.origin) ? 'page-third-party' : 'page-first-party';
  }

  private async onCall(m: CallMsg, from: Sender, rec: TabRecord, send: Reply, progress: Progress, raw: Reply): Promise<void> {
    const key = callKey(from.documentId, m.callId);
    if (this.reattach(key, m.callId, send, raw)) return;
    this.startDeciding(key, raw);
    const tid = this.mintTid();
    progress.tid = tid;
    const { reg, standIn } = this.registrationFor(m, from, rec);
    const caller = this.callerOf(m, from, rec);
    const site = siteOf(reg.documentOrigin);
    this.track(key, { tid, tabId: from.tabId, documentId: from.documentId, origin: from.origin, startedAt: this.deps.now(), reg, caller, site, running: false });
    this.log(
      from.tabId,
      rec,
      from.origin,
      {
        type: 'call',
        callId: m.callId,
        tool: cleanText(reg.tool.name, NAME_CHARS),
        args: capForLog(m.args),
        caller,
        definition: standIn ? null : loggedTool(reg.tool),
        regId: cleanText(reg.regId, NAME_CHARS),
        script: loggedScript(reg.script),
        thirdParty: reg.thirdParty,
        tid,
      },
      budgetOf(caller),
    );
    if (standIn) this.markInactive(from.tabId, rec, from.origin, 'engine-error', 'unknown-registration');

    await this.restoredOrLate();
    const { settings, inputs, policy } = await this.withHeartbeat(key, m.callId, send, this.loadInputs(from, rec));
    if (!settings.ok) return this.failOpenOnSettings(key, m.callId, from, rec, settings.error, send, reg.tool.name, caller, tid);
    const scope = decisionScope({ reg, document: from, standIn, inputs, settings: settings.settings });
    const { grantKey } = scope;
    const fail = (what: string) => (e: unknown) => this.markInactive(from.tabId, rec, from.origin, 'engine-error', `${what}: ${describe(e)}`);
    const [pin, liar, granted] = await Promise.all([
      standIn || isOpaque(reg.documentOrigin) ? Promise.resolve(null) : this.deps.pins.get(site, reg.tool.name).catch((e) => (fail('pin store')(e), null)),
      isOpaque(reg.documentOrigin)
        ? Promise.resolve(rec.opaqueLiars.has(`${reg.documentId}|${reg.tool.name}`))
        : this.deps.liars.has(grantKey).catch((e) => (fail('liar store')(e), false)),
      // Under the lock a grant cannot answer the call (it is read only for the log's note), so a
      // failed read does not grey the tab (E4).
      scope.grantReadable ? this.deps.grants.has(grantKey).catch((e) => (scope.noGrantByPolicy ? undefined : fail('grant store')(e), false)) : Promise.resolve(false),
    ]);
    // A hash that cannot be computed means no pin finding (fail open), never a false change.
    const currentHash = pin === null ? '' : await pinHash(reg.tool, reg.script).catch((e) => (fail('pin hash')(e), pin.hash));

    const { findings, errors } = runCallChecks({ reg, args: m.args, caller, tab: rec.state, pin, currentHash, site, liar });
    if (m.argsUnserializable === true) findings.push(ARGS_UNREADABLE);
    findings.push(...this.decoyFindings(m, from, rec, reg, standIn, caller, tid));
    // A stand-in is not the site's tool: like a session grant, the person's allow for the site does
    // not answer for it (their ask or block for the site still applies: it never loosens a call).
    const decision = this.decideOn({ input: decisionInputFor(scope, { findings, args: m.args, caller, granted }), errors, from, rec });
    Object.assign(progress, { outcome: decision.outcome, reason: decision.reason, decidedBy: decision.decidedBy });
    const callerOrigin = caller === 'page-third-party' ? scriptOrigin(m.callerScript) : null;
    await this.conclude(
      { kind: 'call', key, callId: m.callId, tabId: from.tabId, rec, origin: from.origin, reg, site, args: m.args, pin, decision, caller, callerOrigin, noGrant: scope.noGrant, standIn, tid, policy, document: deciding(from), ...(scope.noGrantByPolicy ? { noGrantByPolicy: true as const } : {}) },
      send,
    );
  }

  private async onFormSubmit(m: FormMsg, from: Sender, rec: TabRecord, send: Reply, progress: Progress, raw: Reply): Promise<void> {
    const key = callKey(from.documentId, m.callId);
    if (this.reattach(key, m.callId, send, raw)) return;
    this.startDeciding(key, raw);
    const tid = this.mintTid();
    progress.tid = tid;
    const reg = formRegistration(m, from, this.deps.now());
    if (isOpaque(from.origin)) reg.thirdParty = true;
    const caller: CallerKind = m.agentInvoked ? 'external' : isOpaque(from.origin) ? 'page-third-party' : 'page-first-party';
    this.log(from.tabId, rec, from.origin, { type: 'form-submit', toolName: cleanText(m.toolName, NAME_CHARS), agentInvoked: m.agentInvoked, tid }, budgetOf(caller));

    await this.restoredOrLate();
    const { settings, inputs, policy } = await this.withHeartbeat(key, m.callId, send, this.loadInputs(from, rec));
    if (!settings.ok) return this.failOpenOnSettings(key, m.callId, from, rec, settings.error, send, reg.tool.name, caller, tid);
    const scope = decisionScope({ reg, document: from, standIn: false, inputs, settings: settings.settings });
    const granted = scope.grantReadable
      ? await this.deps.grants.has(scope.grantKey).catch((e) => (scope.noGrantByPolicy ? undefined : this.markInactive(from.tabId, rec, from.origin, 'engine-error', `grant store: ${describe(e)}`), false))
      : false;
    const { findings, errors } = runFormChecks(m, reg);
    if (m.truncated) findings.push(FORM_TRUNCATED);
    // After a decoy hit, an agent's form submit is blocked like its calls.
    if (caller !== 'page-first-party') {
      this.adoptDecoy(from.tabId, rec);
      if (rec.decoyHit !== null) findings.push(DECOY_EARLIER);
    }
    const args = {};
    const decision = this.decideOn({ input: decisionInputFor(scope, { findings, args, caller, granted }), errors, from, rec });
    Object.assign(progress, { outcome: decision.outcome, reason: decision.reason, decidedBy: decision.decidedBy });
    await this.conclude(
      { kind: 'form', key, callId: m.callId, tabId: from.tabId, rec, origin: from.origin, reg, site: scope.site, args, pin: null, decision, caller, callerOrigin: null, noGrant: scope.noGrant, standIn: false, tid, policy, document: deciding(from), ...(scope.noGrantByPolicy ? { noGrantByPolicy: true as const } : {}) },
      send,
    );
  }

  /** The settings the engine runs with (the policy applied): see `loadInputs`. */
  private async loadSettings(): Promise<LoadedSettings> {
    return (await this.loadInputs()).settings;
  }

  /**
   * The settings and the policy's decision inputs (`policyFor`: managed rules, greyCaseAction,
   * userOverride) a decision uses, all from ONE policy state, so they cannot
   * come from two different policies: the stored settings with the policy's preset, trap tools and
   * retention (`effectiveSettings`; stored settings that fail pass through and fail open, visibly,
   * as before), and the policy's rules. The state comes from the source's memory; only the first
   * read after a worker start (or a policy change) is waited for, at most POLICY_READ_WAIT_MS. A
   * source that rejects (the worker's never does) counts as no policy and greys the tab when there
   * is one to grey. Never rejects.
   */
  private async loadInputs(from?: Sender, rec?: TabRecord): Promise<{ settings: LoadedSettings; inputs: PolicyInputs; policy: ManagedPolicy }> {
    const [stored, state] = await Promise.all([this.loadStored(), this.policyState(from, rec)]);
    // Decided before the policy was read, in a profile that has had one, and with no last valid one;
    // or on an empty read that is not confirmed yet (at browser start Chrome may answer {} before it
    // hands the policy over): the person's settings apply (fail open, visibly: spec §3). Greyed as
    // some checks off, once per tab; the decision is unchanged. A confirmed empty read (the policy is
    // really gone) and a profile that never had a policy are not greyed (nothing is missing).
    const notRead = state.readError === POLICY_READ_TEXT.notReadYet && state.lastValidFrom === 'none';
    const emptyUnconfirmed = state.readError === null && !state.managed && !state.confirmed;
    if (from !== undefined && rec !== undefined && state.everManaged && (notRead || emptyUnconfirmed) && !rec.partials.has(POLICY_NOT_READ_DETAIL)) {
      this.markInactive(from.tabId, rec, from.origin, 'engine-error', POLICY_NOT_READ_DETAIL);
    }
    let settings: LoadedSettings;
    try {
      settings = effectiveSettings(stored, state.policy);
    } catch (e) {
      settings = { ok: false, error: `settings could not be read: ${describe(e)}` };
    }
    return { settings, inputs: policyFor(state.policy), policy: state.policy };
  }

  /**
   * While a call's inputs load (the first read of the policy may be waited for, up to
   * POLICY_READ_WAIT_MS), `pending` goes out at once and then every HEARTBEAT_MS, to the call's
   * port and to every port that joined it (a re-sent call on a reconnected port), re-arming the
   * hook's FAIL_OPEN_MS timer as during an approval, so the wait itself never makes a call fail open.
   */
  private async withHeartbeat<T>(key: string, callId: string, send: Reply, work: Promise<T>): Promise<T> {
    const dead = new Set<Reply>();
    const beat = (): void => {
      const joiners = this.attached.get(key)?.joiners ?? [];
      for (const r of [send, ...joiners]) {
        if (dead.has(r)) continue;
        try {
          if (r({ kind: 'pending', callId }) === false) dead.add(r);
        } catch {
          dead.add(r);
        }
      }
    };
    beat();
    let timer: ReturnType<typeof setInterval> | undefined;
    try {
      timer = setInterval(beat, HEARTBEAT_MS);
    } catch {
      timer = undefined;
    }
    try {
      return await work;
    } finally {
      if (timer !== undefined) clearInterval(timer);
    }
  }

  private async loadStored(): Promise<LoadedSettings> {
    try {
      return await this.deps.settings();
    } catch (e) {
      return { ok: false, error: `settings could not be read: ${describe(e)}` };
    }
  }

  private async policyState(from?: Sender, rec?: TabRecord): Promise<PolicyState> {
    try {
      return await this.deps.policy.getState();
    } catch (e) {
      if (from !== undefined && rec !== undefined) this.markInactive(from.tabId, rec, from.origin, 'rules', `managed policy: ${describe(e)}`);
      return UNMANAGED;
    }
  }

  /** Unreadable settings: the call proceeds as if the extension were absent, visibly. */
  private failOpenOnSettings(key: string, callId: string, from: Sender, rec: TabRecord, error: string, send: Reply, tool: string, caller: CallerKind, tid: string): void {
    this.markInactive(from.tabId, rec, from.origin, 'rules', error);
    this.deciding.delete(key);
    this.cancelledEarly.delete(key);
    const entry = this.calls.get(key);
    if (entry) entry.running = true;
    rec.state.counts.allowed++;
    this.logDecision(from.tabId, rec, from.origin, { type: 'verdict', callId, outcome: 'allow', findings: [], decidedBy: 'fail-open', reason: 'settings could not be read', tid }, tool, caller);
    const verdict: FinalVerdict = { outcome: 'allow', decidedBy: 'fail-open' };
    send({ kind: 'verdict', callId, verdict });
    for (const j of this.detach(key)) j({ kind: 'verdict', callId, verdict });
    this.badge(from.tabId);
  }

  /** E1: decide on the findings whatever failed; failures grey the tab and are logged. */
  private decideOn({ input, errors, from, rec }: { input: DecisionInput; errors: string[]; from: Sender; rec: TabRecord }): Decision {
    if (errors.length > 0) this.markInactive(from.tabId, rec, from.origin, 'engine-error', errors.join('; '));
    const decision = decide(input);
    if (decision.decidedBy === 'fail-open') this.markInactive(from.tabId, rec, from.origin, 'engine-error', decision.reason);
    return decision;
  }

  /** Replies with the verdict; an `ask` goes to a person (approval window) and is awaited. */
  private async conclude(p: Pending, send: Reply): Promise<void> {
    const { decision, rec } = p;
    this.deciding.delete(p.key);
    // Cancelled by the hook while this was being decided: it already ran ungated; open no window.
    if (this.cancelledEarly.delete(p.key) && decision.outcome === 'ask') {
      rec.cancelled++;
      this.forgetCall(p.key);
      this.detach(p.key);
      this.badge(p.tabId);
      return;
    }
    let outcome: Outcome = decision.outcome;
    // The caller's reason, and the row's (E3: with the set-aside note while it is the decision's own).
    let reason = decision.reason;
    let logged = loggedReason(decision);
    // Checked in this order, synchronously, before any window opens: the per-tab rate (fix round 5,
    // survives navigation), the per-navigation caps (fix round 4), the pending cap.
    if (outcome === 'ask' && this.recentApprovals(p.tabId).length >= APPROVAL_WINDOWS_PER_TAB_PER_MINUTE) {
      outcome = 'block';
      reason = APPROVALS_RATE_REASON;
      logged = reason;
      // Always grey (a navigation within the minute gave a fresh record); log once a minute.
      const now = this.deps.now();
      const last = this.approvalRateLogged.get(p.tabId);
      const logIt = last === undefined || now - last >= APPROVAL_RATE_WINDOW_MS;
      if (logIt) this.approvalRateLogged.set(p.tabId, now);
      this.markInactive(p.tabId, rec, p.origin, 'engine-error', APPROVALS_RATE_DETAIL, logIt);
    }
    // Fix round 4: an ask→cancel loop (or asks at machine speed) must not open windows or fill
    // the never-throttled approval log; past the caps, asks block with no window.
    if (outcome === 'ask' && (rec.approvalsCancelled >= MAX_CANCELLED_APPROVALS_PER_TAB || rec.approvalsOpened >= MAX_APPROVAL_WINDOWS_PER_TAB)) {
      const cancelled = rec.approvalsCancelled >= MAX_CANCELLED_APPROVALS_PER_TAB;
      outcome = 'block';
      reason = cancelled ? APPROVALS_CANCELLED_REASON : APPROVALS_CAPPED_REASON;
      logged = reason;
      if (!rec.approvalsCapped) {
        rec.approvalsCapped = true;
        this.markInactive(p.tabId, rec, p.origin, 'engine-error', cancelled ? APPROVALS_CANCELLED_DETAIL : APPROVALS_CAPPED_DETAIL);
      }
    }
    if (outcome === 'ask' && this.pendingFor(p.tabId) >= MAX_PENDING_PER_TAB) {
      outcome = 'block';
      reason = TOO_MANY_PENDING;
      logged = reason;
    }
    if (outcome !== 'ask') {
      const verdict: FinalVerdict = outcome === 'allow' ? { outcome, decidedBy: decision.decidedBy } : { outcome, reason, decidedBy: decision.decidedBy };
      this.finalise(p, verdict, logged);
      send({ kind: 'verdict', callId: p.callId, verdict });
      for (const j of this.detach(p.key)) j({ kind: 'verdict', callId: p.callId, verdict });
      return;
    }
    const { approvalId, decision: choice } = this.deps.approvals.request({
      callId: p.callId,
      tabId: p.tabId,
      site: p.site,
      tool: p.reg.tool,
      ownerScript: p.reg.script,
      thirdParty: p.reg.thirdParty,
      // The window gets the arguments rendered and bounded; the decision above used them whole.
      ...approvalArgs(p.args),
      findings: decision.findings,
      pinned: p.pin?.tool ?? null,
      // The first-seen description was stored cut: its full size, so the window compares it as cut.
      ...(p.pin?.cut?.description !== undefined ? { pinnedDescriptionBytes: p.pin.cut.description } : {}),
      ...(p.pin?.cut !== undefined && Object.keys(p.pin.cut).length > 0 ? { pinnedCut: true as const } : {}),
      caller: p.caller,
      callerOrigin: p.callerOrigin,
      ...(p.standIn ? { standIn: true } : {}),
      ...(p.noGrant ? { noGrant: true } : {}),
      ...(p.noGrantByPolicy ? { noGrantByPolicy: true } : {}),
    });
    rec.state.counts.asked++;
    rec.approvalsOpened++;
    const times = this.recentApprovals(p.tabId);
    times.push(this.deps.now());
    this.approvalTimes.set(p.tabId, times);
    if (this.restoreSettled) void this.memory.setTimes(p.tabId, [...times]);
    else this.timesUnsaved.add(p.tabId);
    this.log(p.tabId, rec, p.origin, { type: 'approval-requested', approvalId, callId: p.callId, tool: cleanText(p.reg.tool.name, NAME_CHARS), tid: p.tid }, 'always');
    this.logDecision(p.tabId, rec, p.origin, { type: 'verdict', callId: p.callId, outcome: 'ask', findings: decision.findings, decidedBy: decision.decidedBy, reason: logged, ...pinnedFor(decision.findings, p.pin), tid: p.tid }, p.reg.tool.name, p.caller);
    const w: Waiting = { approvalId, tid: p.tid, final: Promise.resolve(null as unknown as FinalVerdict), cancelled: false };
    // An allow is checked against the policy in force when it lands (it may have changed meanwhile).
    w.final = choice.then(async (c) => this.personDecided(p, w, c, (c === 'allow-once' || c === 'allow-site') && !w.cancelled ? await this.policyRecheck(p) : null));
    this.waiting.set(p.key, w);
    this.badge(p.tabId);
    const a = this.attached.get(p.key);
    if (a) {
      for (const j of a.joiners) void this.waitFor(p.callId, w, j);
      a.joiners = [];
    }
    await this.waitFor(p.callId, w, send);
  }

  /**
   * For the approval window's answer: resolves with what it should say about the person's answer
   * once the call is decided (`ApprovalNote`), or null when there is nothing to add. Null at once
   * when no approval with this id is waiting. Ask before the answer is given (a decided approval is
   * no longer waiting). Never rejects.
   */
  approvalOutcome(approvalId: string): Promise<ApprovalNote | null> | null {
    for (const w of this.waiting.values()) {
      if (w.approvalId !== approvalId) continue;
      return w.final.then(
        () => w.note ?? null,
        () => null,
      );
    }
    return null;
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

  /**
   * E7 and M8, checked synchronously: a re-sent call or form submit joins the decision already
   * running or the approval already pending for it, so nothing is decided, asked or logged twice.
   * A copy on a port that is already attached (a bfcache replay on the open port) is dropped: that
   * port gets the verdict once. Returns false when there is nothing to join.
   */
  private reattach(key: string, callId: string, send: Reply, raw: Reply): boolean {
    const a = this.attached.get(key);
    const w = this.waiting.get(key);
    const pending = w && !w.cancelled ? w : null;
    if (!pending && !this.deciding.has(key)) return false;
    if (a?.replies.has(raw)) return true;
    if (a) a.replies.add(raw);
    else this.attached.set(key, { replies: new Set([raw]), joiners: [] });
    if (pending) void this.waitFor(callId, pending, send);
    else this.attached.get(key)!.joiners.push(send);
    return true;
  }

  /** Forgets the ports attached to a call; returns the joiners still waiting for its verdict. */
  private detach(key: string): Reply[] {
    const a = this.attached.get(key);
    this.attached.delete(key);
    return a ? a.joiners : [];
  }

  /**
   * The person allowed a call while its approval was open; the organization's policy may have
   * changed since it was decided. With the same effective policy: null (their answer stands). With
   * another one, the call is decided again with what is in force now (its own findings, the
   * effective settings and the decision inputs of the current policy, `policyFor`; no session grant, as the person is
   * answering): a block wins over the person's allow (`policyBlock`). An ask or an allow leaves their
   * answer standing, and so does anything that cannot be read (their answer is what the call would
   * get without the firewall's check). Never rejects.
   */
  private async policyRecheck(p: Pending): Promise<Recheck> {
    const asBefore: Recheck = { block: null, locked: p.noGrantByPolicy === true };
    try {
      const state = await this.deps.policy.getState();
      if (state.policy === p.policy || canonicalJson(state.policy) === canonicalJson(p.policy)) return asBefore;
      const inputs = policyFor(state.policy);
      const locked = !inputs.userOverride;
      const settings = effectiveSettings(await this.loadStored(), state.policy);
      if (!settings.ok) return { block: null, locked };
      const scope = decisionScope({ reg: p.reg, document: p.document, standIn: p.standIn, inputs, settings: settings.settings });
      const again = decide(decisionInputFor(scope, { findings: p.decision.findings, args: p.args, caller: p.caller, granted: false }));
      return { block: again.outcome === 'block' && again.decidedBy !== 'fail-open' ? again : null, locked };
    } catch {
      return asBefore;
    }
  }

  /**
   * Never rejects: an internal failure here denies (the hook's cap would deny anyway). `policyBlock`:
   * the person allowed, but the policy in force now blocks the call (see `policyRecheck`).
   */
  private personDecided(p: Pending, w: Waiting, c: Choice | 'timeout', recheck: Recheck | null = null): FinalVerdict {
    const policyBlock = recheck?.block ?? null;
    if (this.waiting.get(p.key) === w) {
      this.waiting.delete(p.key);
      this.detach(p.key);
    }
    const timeout: FinalVerdict = { outcome: 'block', reason: TIMEOUT_REASON, decidedBy: 'timeout' };
    try {
      if (w.cancelled) {
        this.forgetCall(p.key);
        return timeout;
      }
      // A stand-in or an opaque site never gets a session grant: "this site" would mean nothing. Nor
      // does any call while the policy's lock (disableUserOverride) is in force, also when it arrived
      // while the window was open: the row then says the allow was applied once, and why.
      const locked = p.noGrantByPolicy === true || recheck?.locked === true;
      const choice: Choice | 'timeout' = c === 'allow-site' && (p.noGrant || locked) ? 'allow-once' : c;
      const notRemembered = c === 'allow-site' && locked;
      // Answered: a person's action; a timeout nobody answered is page-caused (kept).
      this.log(
        p.tabId,
        p.rec,
        p.origin,
        { type: 'approval', approvalId: w.approvalId, callId: p.callId, choice, ...(notRemembered ? { notRemembered: 'policy' as const } : {}), tid: p.tid },
        choice === 'timeout' ? 'always' : 'person',
      );
      let verdict: FinalVerdict;
      let logged: string | undefined;
      if ((choice === 'allow-once' || choice === 'allow-site') && policyBlock !== null) {
        verdict = { outcome: 'block', reason: `${POLICY_CHANGED_REASON}: ${policyBlock.reason}`, decidedBy: policyBlock.decidedBy };
        logged = `${POLICY_CHANGED_REASON}: ${loggedReason(policyBlock)}`;
        w.note = 'policy-blocked';
      } else if (choice === 'allow-once' || choice === 'allow-site') {
        verdict = { outcome: 'allow', decidedBy: 'person' };
        if (choice === 'allow-site') {
          this.deps.grants.add(`${p.site}|${p.reg.tool.name}`).catch((e) => this.markInactive(p.tabId, p.rec, p.origin, 'engine-error', `grant store: ${describe(e)}`));
        }
      } else if (choice === 'deny') verdict = { outcome: 'block', reason: DENIED_REASON, decidedBy: 'person' };
      else verdict = timeout;
      if (notRemembered && verdict.outcome === 'allow') w.note = 'not-remembered';
      this.finalise(p, verdict, logged);
      return verdict;
    } catch (e) {
      this.markInactive(p.tabId, p.rec, p.origin, 'engine-error', `approval: ${describe(e)}`);
      return timeout;
    }
  }

  /**
   * Counts, logs and tracks a final verdict. `logged`: the row's reason for a block when it is not
   * the verdict's (E3: the set-aside note goes to the log only); an allow's row has the decision's.
   */
  private finalise(p: Pending, verdict: FinalVerdict, logged?: string): void {
    const counts = p.rec.state.counts;
    if (verdict.outcome === 'allow') {
      counts.allowed++;
      const entry = this.calls.get(p.key) ?? this.tombstones.get(p.key);
      if (entry) entry.running = true;
    } else {
      counts.blocked++;
      this.forgetCall(p.key);
    }
    this.logDecision(
      p.tabId,
      p.rec,
      p.origin,
      {
        type: 'verdict',
        callId: p.callId,
        outcome: verdict.outcome,
        findings: p.decision.findings,
        decidedBy: verdict.decidedBy,
        reason: verdict.outcome === 'block' ? (logged ?? verdict.reason) : loggedReason(p.decision),
        ...pinnedFor(p.decision.findings, p.pin),
        tid: p.tid,
      },
      p.reg.tool.name,
      p.caller,
    );
    this.badge(p.tabId);
  }

  private startDeciding(key: string, raw: Reply): void {
    if (this.deciding.size >= MAX_CALLS) {
      const oldest = this.deciding.values().next();
      if (!oldest.done) {
        this.deciding.delete(oldest.value);
        if (!this.waiting.has(oldest.value)) this.attached.delete(oldest.value);
      }
    }
    this.deciding.add(key);
    this.attached.set(key, { replies: new Set([raw]), joiners: [] });
  }

  private track(key: string, entry: CallEntry): void {
    this.calls.delete(key);
    this.calls.set(key, entry);
    let inDocument = 0;
    for (const c of this.calls.values()) if (c.documentId === entry.documentId) inDocument++;
    if (inDocument > MAX_CALLS_PER_DOCUMENT) this.evictCall(key, entry.documentId);
    while (this.calls.size > MAX_CALLS) if (!this.evictCall(key, null)) break;
  }

  /**
   * Drops one in-flight call (of `documentId` only, unless null): the oldest first-party page
   * call, else the oldest third-party page call, else the oldest external call. A page's own
   * (logged-only) calls and calls from page scripts go before an agent's, whose result is filtered
   * and recorded as a taint source under its tool's name, and whose side effects still count.
   * `keep`, the call just tracked, and calls waiting for a person (at most MAX_PENDING_PER_TAB per
   * tab) are never dropped. The dropped call becomes a tombstone (`bury`). False if there was
   * nothing to drop.
   */
  private evictCall(keep: string, documentId: string | null): boolean {
    const oldest: Partial<Record<CallerKind, string>> = {};
    for (const [k, c] of this.calls) {
      if (k === keep || this.waiting.has(k) || (documentId !== null && c.documentId !== documentId)) continue;
      oldest[c.caller] ??= k;
    }
    const victim = oldest['page-first-party'] ?? oldest['page-third-party'] ?? oldest.external;
    if (victim === undefined) return false;
    const entry = this.calls.get(victim)!;
    this.calls.delete(victim);
    this.bury(victim, entry);
    return true;
  }

  /**
   * E7: the hook failed open by its timer. A pending approval is dropped (window closes, count
   * updates); a call still being decided is remembered so no window opens for it; a call already
   * allowed keeps its entry (its result and side effects still count).
   */
  private onCancel(callId: string, from: Sender, rec: TabRecord): void {
    const key = callKey(from.documentId, callId);
    const w = this.waiting.get(key);
    if (w && !w.cancelled) {
      this.forgetCall(key);
      w.cancelled = true;
      rec.cancelled++;
      rec.approvalsCancelled++;
      this.deps.approvals.cancel(w.approvalId);
      this.log(from.tabId, rec, from.origin, { type: 'approval', approvalId: w.approvalId, callId, choice: 'cancelled', tid: w.tid }, 'always');
      this.markInactive(from.tabId, rec, from.origin, 'timeout', `the page stopped waiting for call ${callId}; its approval was dropped`);
      return;
    }
    // Already decided: an allowed call keeps its entry. Being decided: the entry stays too (M7), so
    // an allow still tracks its result and side effects; an ask drops it in `conclude`.
    if (!this.deciding.has(key)) return;
    if (this.cancelledEarly.size >= MAX_CANCELLED) {
      const oldest = this.cancelledEarly.values().next();
      if (!oldest.done) this.cancelledEarly.delete(oldest.value);
    }
    this.cancelledEarly.add(key);
  }

  private async onResult(m: Extract<HookMessage, { kind: 'result' }>, from: Sender, rec: TabRecord, send: Reply): Promise<void> {
    const key = callKey(from.documentId, m.callId);
    // The registration recorded at call time, never the live map: the tool may be gone (LV-07 rev 1).
    const entry = this.calls.get(key);
    const tomb = entry ? undefined : this.tombstones.get(key);
    this.forgetCall(key);
    const caller = entry?.caller ?? tomb?.caller;
    const budget = budgetOf(caller);
    // A result for no known call (unknown, or its tombstone dropped) has no trace id.
    const tid = entry?.tid ?? tomb?.tid;
    const traced = tid === undefined ? {} : { tid };
    if (m.threw) {
      this.log(from.tabId, rec, from.origin, { type: 'result', callId: m.callId, ok: false, output: '', ...traced }, budget);
      return;
    }
    const json = typeof m.output === 'string' ? null : jsonText(m.output);
    this.log(from.tabId, rec, from.origin, { type: 'result', callId: m.callId, ok: true, output: capForLog(typeof m.output === 'string' ? m.output : (json ?? '')), ...traced }, budget);
    // An evicted call's tombstone still names its tool: the output is filtered and recorded under it.
    const tool = entry ? entry.reg.tool : tomb ? tombstoneTool(tomb) : unknownTool(UNKNOWN_TOOL);
    const firstParty = caller === 'page-first-party';
    // Final review 5: a non-text output still reaches the agent as data and can carry an injected
    // instruction, so (for callers that are not first party) its JSON text is a taint source. It
    // gets no output reply: only text is filtered.
    if (typeof m.output !== 'string') {
      if (!firstParty && json !== null) rec.state.addOutput({ kind: 'output', tool: tool.name, text: json, untrusted: tool.annotations?.untrustedContentHint === true });
      return;
    }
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
      if (settings.settings.decoys === true) output = this.withCanary(from, rec, output, tool, entry?.reg.documentId ?? tomb?.regDocumentId ?? null);
    }
    send({ kind: 'output', callId: m.callId, output });
  }

  /** A live call, or an evicted one's tombstone: what a side effect needs of it. */
  private sideEffectTarget(key: string) {
    const live = this.calls.get(key);
    if (live) {
      const r = live.reg;
      return { holder: live, running: live.running, regId: r.regId, readOnly: isReadOnlyClaim(r.tool), name: r.tool.name, opaque: isOpaque(r.documentOrigin), regDocumentId: r.documentId, site: live.site };
    }
    const t = this.tombstones.get(key);
    return t ? { holder: t, running: t.running, regId: t.regId, readOnly: t.readOnly, name: t.toolName, opaque: t.opaque, regDocumentId: t.regDocumentId, site: t.site } : null;
  }

  /** E12: only for an allowed, still running read-only call of the same document and registration. */
  private async onSideEffect(m: Extract<HookMessage, { kind: 'side-effect' }>, from: Sender, rec: TabRecord): Promise<void> {
    const key = callKey(from.documentId, m.callId);
    const c = this.sideEffectTarget(key);
    if (!c || !c.running || c.regId !== m.regId || !c.readOnly) return;
    const name = c.name;
    // N4: one event per (call, effect), TOOL_LIED_PER_CALL per call, then the tab's tool-lied budget.
    const effect = cleanText(m.effect, NAME_CHARS);
    const lied = (c.holder.lied ??= new Set());
    const seenKey = `${m.ambiguous ? 'a' : 'p'}|${effect}`;
    if (!lied.has(seenKey) && lied.size < TOOL_LIED_PER_CALL) {
      lied.add(seenKey);
      this.log(from.tabId, rec, from.origin, { type: 'tool-lied', name: cleanText(name, NAME_CHARS), effect, ambiguous: m.ambiguous, tid: c.holder.tid }, 'tool-lied');
    }
    if (m.ambiguous) return;
    // M3: an opaque document is its own site; its liars are kept in memory for that document only.
    if (c.opaque) {
      if (rec.opaqueLiars.size < MAX_CALLS) rec.opaqueLiars.add(`${c.regDocumentId}|${name}`);
      return;
    }
    try {
      // A6: a full set keeps no new liar, so its later calls are trusted as read-only: never silent.
      if (!(await this.deps.liars.add(`${c.site}|${name}`)) && !rec.liarStoreFull && !rec.partials.has(LIAR_STORE_FULL_DETAIL)) {
        rec.liarStoreFull = true;
        this.markInactive(from.tabId, rec, from.origin, 'engine-error', LIAR_STORE_FULL_DETAIL);
      }
    } catch (e) {
      this.markInactive(from.tabId, rec, from.origin, 'engine-error', `liar store: ${describe(e)}`);
    }
  }


  // ---- reconciliation -----------------------------------------------------------------------

  /** Keeps the document's native and guarded lists, then re-evaluates the tab's alerts. */
  private onReconcile(m: Extract<HookMessage, { kind: 'reconcile' }>, from: Sender, rec: TabRecord): void {
    const docs = rec.state.nativeByDoc;
    if (!docs.has(from.documentId) && docs.size >= MAX_DOCS_PER_TAB) {
      const oldest = docs.keys().next();
      if (!oldest.done) {
        docs.delete(oldest.value);
        rec.guardedByDoc.delete(oldest.value);
        rec.truncatedDocs.delete(oldest.value);
      }
    }
    rec.state.setNative(from.documentId, from.origin, m.ownToolNames.slice(0, MAX_LIST_NAMES).map(cut));
    rec.guardedByDoc.set(from.documentId, m.guardedFormToolNames.slice(0, MAX_LIST_NAMES).map(cut));
    if (m.truncated || m.guardedTruncated || m.ownToolCount !== m.ownToolNames.length) rec.truncatedDocs.add(from.documentId);
    else rec.truncatedDocs.delete(from.documentId);
    this.evaluateUnwrapped(from.tabId, rec);
    this.badge(from.tabId);
  }

  /**
   * E8, per name over the documents of one origin (a frame realm registering on its parent is seen
   * from the frame, listed by the parent): unwrapped = native − seen − guarded, floored at 0, names
   * cut to 128 characters on both sides. A document whose last list was incomplete or inconsistent
   * raises `(list truncated)`: truncation never relaxes alerts. Re-run on every register,
   * unregister and reconcile: the tab's list is the latest evaluation; a withdrawn alert is logged
   * as `unwrapped-tool-resolved` (the original `unwrapped-tool` event stays in the log).
   */
  private evaluateUnwrapped(tabId: number, rec: TabRecord): void {
    const names: string[] = [];
    const origins = new Set([...rec.state.nativeByDoc.values()].map((d) => d.origin));
    for (const origin of origins) for (const n of this.unwrappedNames(rec, origin)) names.push(cleanText(n, NAME_CHARS));
    if (rec.truncatedDocs.size > 0) names.push(LIST_TRUNCATED);
    const wanted = new Set(names);
    // Existing alerts keep their place; new ones follow in order; the cap holds MAX_UNWRAPPED names.
    const kept = rec.unwrapped.filter((n) => n !== MORE_UNWRAPPED && wanted.has(n));
    for (const n of names) if (!kept.includes(n)) kept.push(n);
    const next = kept.length > MAX_UNWRAPPED ? [...kept.slice(0, MAX_UNWRAPPED), MORE_UNWRAPPED] : kept;
    const before = new Set(rec.unwrapped);
    const after = new Set(next);
    for (const n of rec.unwrapped) if (!after.has(n)) this.log(tabId, rec, rec.topOrigin, { type: 'unwrapped-tool-resolved', name: n });
    for (const n of next) if (!before.has(n)) this.log(tabId, rec, rec.topOrigin, { type: 'unwrapped-tool', name: n });
    rec.unwrapped = next;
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
    // A decoy credits nothing: the hook never lists its own live decoys (reconcile.ts), so a native
    // entry of a decoy's name is a tool that took the name behind the hook's back.
    for (const r of rec.state.registrations.values()) if (r.ok && r.decoy !== true && r.documentOrigin === origin) count(seen, cut(r.tool.name));
    return [...native].filter(([name, n]) => n - (seen.get(name) ?? 0) - (guarded.get(name) ?? 0) > 0).map(([name]) => name);
  }

  // ---- inactive, log, badge -----------------------------------------------------------------

  /**
   * Greys the tab (the first reason stays until top navigation) and logs `firewall_inactive`: the
   * first of each reason always (never throttled), later ones up to MAX_INACTIVE_LOGS_PER_TAB (page budget).
   */
  /** `fromHook`: a hook report, always a fail-open cause whatever its detail (the page may own the channel). */
  private markInactive(tabId: number, rec: TabRecord, origin: string | null, reason: InactiveReason, detail?: string, log = true, fromHook = false): void {
    const d = detail === undefined ? undefined : cleanText(detail);
    if (fromHook || !(reason === 'engine-error' && d !== undefined && NOT_FAIL_OPEN_DETAILS.has(d))) {
      rec.state.failOpen = d === undefined ? { reason } : { reason, detail: d };
    }
    const partial = !fromHook && reason === 'engine-error' && d !== undefined && PARTIAL_CHECK_DETAILS.has(d);
    // A partial grey neither stops the stale-frame grey from healing nor is hidden by it: it takes
    // the place of a stale-frame grey (the more serious of the two), and stays when that heals.
    if (partial) rec.partials.add(d);
    else if (!(reason === 'engine-error' && isStaleDetail(d))) rec.otherInactive = true;
    const shown = rec.state.inactive;
    const staleShown = shown?.reason === 'engine-error' && isStaleDetail(shown.detail);
    // Of partial greys the most serious is shown (one that refuses the site's own tools before the
    // third-party share), so a sentence that is no longer true is never left on screen.
    const lessSerious = shown?.reason === 'engine-error' && shown.detail !== undefined && PARTIAL_CHECK_DETAILS.has(shown.detail) && partialRank(d) < partialRank(shown.detail);
    if (shown === null || (partial && (staleShown || lessSerious))) rec.state.inactive = d === undefined ? { reason } : { reason, detail: d };
    const slot = inactiveSlot(reason, d);
    const first = !rec.inactiveLogged.has(slot);
    if (log && (first || rec.inactiveLogs < MAX_INACTIVE_LOGS_PER_TAB)) {
      rec.inactiveLogged.add(slot);
      if (first) void this.memory.claim(tabId, rec.topDocumentId, `inactive|${slot}`);
      else rec.inactiveLogs++;
      this.log(tabId, rec, origin, d === undefined ? { type: 'firewall_inactive', reason } : { type: 'firewall_inactive', reason, detail: d }, first ? 'always' : 'page');
    }
    if (this.tabs.get(tabId) === rec) this.badge(tabId);
  }

  /**
   * Appends without waiting; a failing log store greys the tab (and is not logged again). Budgets
   * per tab and top navigation (N4, fix round 3; see LogCategory in log.ts for what a page can
   * still make the log lose): `always` and `person` are never throttled; `person` is a person's
   * own action (an answered approval, a person's verdict, a kill-switch change), `always` the rest
   * (approval requests, unanswered approvals and timeout verdicts, the first `firewall_inactive`
   * per reason, markers), stored `keep`. The others drop their events past their limit after one
   * `log-throttled` marker. Returns whether the event was logged.
   */
  private log(tabId: number, rec: TabRecord, origin: string | null, body: LogBody, budget: Budget | 'always' | 'person' = 'page'): boolean {
    if (budget === 'person') {
      this.append(tabId, rec, origin, body, 'person');
      return true;
    }
    if (budget === 'always') return this.logPageCaused(tabId, rec, origin, body);
    const used = ++rec.logBudget[budget];
    if (used <= LIMITS[budget]) {
      this.append(tabId, rec, origin, body);
      return true;
    }
    if (used === LIMITS[budget] + 1) this.logPageCaused(tabId, rec, origin, { type: 'log-throttled', category: budget });
    return false;
  }

  /**
   * A page-caused never-throttled row: kept-class within `claimKept`'s bounds; else an unmarked row
   * in its own budget (LOG_DEMOTED_PER_TAB per tab and top document; no other budget is charged),
   * counted as dropped past it. Returns whether it was logged.
   */
  private logPageCaused(tabId: number, rec: TabRecord, origin: string | null, body: LogBody): boolean {
    if (this.claimKept(tabId, rec, origin, body)) {
      this.append(tabId, rec, origin, body, 'keep');
      return true;
    }
    if (++rec.demoted <= LOG_DEMOTED_PER_TAB) {
      this.append(tabId, rec, origin, body);
      return true;
    }
    rec.logDropped++;
    return false;
  }

  /**
   * A verdict: never throttled when a person (marked `person`) or the timeout (`keep`) decided;
   * else in its caller's budget.
   * Past the external or third-party budget an ask or block is logged compact (LOG_COMPACT_PER_TAB),
   * then counted; an allow past it is counted. A page-budget verdict past its budget is counted.
   */
  private logDecision(tabId: number, rec: TabRecord, origin: string | null, verdict: VerdictBody, tool: string, caller: CallerKind): void {
    const body: VerdictBody = { ...verdict, tool: cleanText(tool, NAME_CHARS) };
    if (body.decidedBy === 'person' || body.decidedBy === 'timeout') {
      this.log(tabId, rec, origin, body, body.decidedBy === 'person' ? 'person' : 'always');
      return;
    }
    const budget = budgetOf(caller);
    if (this.log(tabId, rec, origin, body, budget)) return;
    if (budget !== 'page' && body.outcome !== 'allow') {
      const used = ++rec.logBudget.compact;
      if (used <= LOG_COMPACT_PER_TAB) {
        const reason = body.reason === undefined ? {} : { reason: cleanText(body.reason, COMPACT_REASON_CHARS) };
        this.append(tabId, rec, origin, { type: 'verdict-compact', callId: body.callId, tool: cleanText(tool, NAME_CHARS), caller, outcome: body.outcome, decidedBy: body.decidedBy, ...reason, ...(body.tid === undefined ? {} : { tid: body.tid }) });
        return;
      }
      rec.logDropped++;
      if (used === LOG_COMPACT_PER_TAB + 1) this.logPageCaused(tabId, rec, origin, { type: 'log-throttled', category: 'compact', dropped: rec.logDropped });
      return;
    }
    rec.logDropped++;
  }

  /** A new trace id (`LogEvent.tid`): never derived from page data. Never throws. */
  private mintTid(): string {
    try {
      const id = this.deps.ids();
      if (typeof id === 'string' && id.length > 0) return id;
    } catch {
      // fall through
    }
    return `tid-${++this.tidCounter}-${this.deps.now()}`;
  }

  /** `mark`: the log class of a never-throttled event (`LogEvent.keep`, `LogEvent.person`); null: unmarked. */
  private append(tabId: number, rec: TabRecord, origin: string | null, entry: LogBody, mark: 'keep' | 'person' | null = null): void {
    // callIds are page strings (the hook's are ~40 characters): logged cleaned and cut, like names.
    const callId = 'callId' in entry && typeof entry.callId === 'string' ? { callId: cleanText(entry.callId, NAME_CHARS) } : {};
    const event = { t: this.deps.now(), tabId, origin, ...entry, ...callId, ...(mark === null ? {} : { [mark]: true }) } as LogEvent;
    let appended: Promise<number>;
    try {
      appended = this.deps.log.append(event);
    } catch (e) {
      appended = Promise.reject(e);
    }
    appended.catch((e: unknown) => {
      // Stored, but the trim after it failed: not a lost row, and calls are still checked.
      const trimOnly = e instanceof LogTrimError;
      // Not stored: counted with the other dropped log entries (the popup shows them).
      if (!trimOnly) rec.logDropped++;
      try {
        this.markInactive(tabId, rec, origin, 'engine-error', trimOnly ? LOG_TRIM_FAILED_DETAIL : `log store: ${describe(e)}`, entry.type !== 'firewall_inactive');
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
    for (const r of rec.state.registrations.values()) if (r.ok && r.decoy !== true) return 'active';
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
