/**
 * The page API: the one door through which this extension's own pages (popup, approval window,
 * dashboard) talk to the engine in the service worker. One request union, one guard, and the
 * response shape of each kind. src/engine/page-api.ts answers; `sendPage` asks.
 *
 * Bundled into the pages: only type imports from engine modules (the guard is self-contained).
 *
 * The worker handles only requests that come from this extension's own pages and pass
 * `isPageRequest`. A request from anywhere else gets no answer at all (the sender sees
 * `undefined`). From this extension's pages, a refused request of a known kind gets that kind's
 * failed form at once, with no effect; one of no known kind gets no answer. A handler that fails answers its kind's failed form (`null`, `false`, `{ ok: false, ... }`),
 * never an exception. Every string in an answer that names a tool, an origin, a script or a log
 * row can come from a web page: pages render it as text only.
 */
import type { ApprovalRequest, Choice } from '../engine/approvals';
import type { ApprovalNote, KillSwitchAnswer, KillSwitchBy, StatusView } from '../engine/engine';
import type { LogEvent, LogPage, LogPageQuery } from '../engine/log';
import type { PinSiteSummary, PinView } from '../engine/pins';
import type { PolicyState } from '../engine/policy-state';
import type { ScanReport } from '../engine/scan';
import type { Rule } from '../engine/rules';
import type { Settings, SettingsPatch, SiteAction, WriteResult } from '../engine/settings';
import type { Locks } from './locks';
import type { InactiveReason, Outcome } from './types';

export type { PinSiteSummary, PinView };

export type PageRequest =
  | { kind: 'status'; tabId: number }
  | { kind: 'approval-get'; id: string }
  | { kind: 'approval-answer'; id: string; choice: Choice }
  | { kind: 'kill-switch'; tabId: number; on: boolean }
  | { kind: 'kill-switch-host'; host: string; on: boolean }
  | { kind: 'settings-get' }
  | { kind: 'settings-write'; baseRev: number; patch: SettingsPatch }
  | { kind: 'settings-reset' }
  | { kind: 'sites-list' }
  | { kind: 'pins-list'; site?: string }
  | { kind: 'pins-reset'; site: string; tool?: string }
  /** Per site: how many tool versions are remembered and their size (the pin index). */
  | { kind: 'pins-sites'; match?: string }
  /** Forgets every remembered tool version of every site (logged as a person's action). */
  | { kind: 'pins-reset-all' }
  | { kind: 'grants-list' }
  | { kind: 'grants-revoke'; key: string }
  | { kind: 'log-page'; query: LogPageQuery }
  /** `tid`: the engine-minted trace id on every row of one call (`LogEvent.tid`). */
  | { kind: 'log-trace'; tid: string; tabId: number | null }
  | { kind: 'fail-open-history'; since: number }
  /** Builds a scan report of the tab now, stores it under its site and returns it. A read: it changes no protection state. */
  | { kind: 'scan-now'; tabId: number }
  /** The stored scan reports of a site key, newest first (at most MAX_SCANS_PER_SITE). */
  | { kind: 'scan-history'; site: string }
  /** The site keys that have stored scan reports, sorted (at most MAX_SCAN_SITES). */
  | { kind: 'scan-sites' };

export type PageKind = PageRequest['kind'];

export interface SettingsView {
  /**
   * The settings calls are decided with: the stored settings with the policy's protection level,
   * trap tools and log retention where it sets them (their `rev` is the stored one).
   */
  settings: Settings;
  /** `locksFrom(policy.policy)`. */
  locks: Locks;
  /** The policy's rules. */
  managedRules: Rule[];
  /** The organization's policy as the worker holds it (one state for every field of this answer). */
  policy: PolicyState;
}

/**
 * `invalid`: the stored settings fail validation (the engine runs fail-open on them). `raw` is the
 * stored value as plain JSON data, for the person to save before a reset; it is left out
 * (`rawOmitted`) when its JSON is over RAW_SETTINGS_MAX_BYTES or it is not JSON. `rev` is the stored
 * revision when readable: a `settings-write` based on it can repair the settings field by field.
 * `storage`: the settings could not be read; `policy`: the policy source failed (the worker's never does).
 */
export type SettingsGetAnswer =
  | ({ ok: true } & SettingsView)
  | { ok: false; error: 'invalid'; errors: string[]; rev: number | null; raw?: unknown; rawOmitted?: 'too-large' | 'not-json'; locks: Locks; managedRules: Rule[]; policy: PolicyState }
  | { ok: false; error: 'storage' | 'policy' };

export interface SiteSummary {
  /** The site key (`siteKey`): host and non-default port. */
  site: string;
  /** The site's host (the kill switch works per host). */
  host: string;
  /** The host's tools are switched off: its own switch, or a parent host's (the rule covers subdomains). */
  killSwitch: boolean;
  /** The parent host whose switch turns this one off, or null (off by its own switch, or on). */
  killSwitchVia: string | null;
  /**
   * The organization keeps this host switched off (for the host or a parent host, as its policy
   * sets or its installed rule holds): the kill switch cannot be turned off here.
   */
  killSwitchLocked: boolean;
  /** Who has it switched off: the person, the organization (its installed rule), both, or null (on). */
  killSwitchBy: KillSwitchBy;
  action: SiteAction | null;
  pins: number;
  /** When a tool was last pinned on the site; null with no pins. */
  lastSeen: number | null;
}

export interface FailOpenSite {
  origin: string;
  count: number;
  last: number;
  reasons: InactiveReason[];
  /** FAIL_OPEN_FLAG_COUNT or more in the 24 hours before the request. */
  flagged: boolean;
}

/**
 * A list, or why there is none: an empty list and a failed read are told apart. `truncated`: there
 * were more than the kind's cap (the first ones by the kind's order are listed).
 */
export type ListAnswer<T, E extends string = 'storage'> = { ok: true; items: T[]; truncated?: true } | { ok: false; error: E };

/**
 * A scan, or why there is none (never an empty report standing for a failure). `stored: false`: the
 * report was built but the store refused or failed it. `no-page`: the engine has no record of the
 * tab, no top origin yet, or an opaque top document; `inactive`: the firewall failed open on the
 * tab, so a report would look clean (`reason`: why); `settings`: the settings cannot be read (calls
 * fail open); `storage`: a pin or liar read failed; `failed`: the report could not be built.
 */
export type ScanNowAnswer =
  | { ok: true; report: ScanReport; stored: boolean }
  | { ok: false; error: 'no-page' | 'settings' | 'storage' | 'failed' }
  | { ok: false; error: 'inactive'; reason: InactiveReason };

export interface PageResponses {
  status: StatusView | null;
  'approval-get': ApprovalRequest | null;
  /**
   * True: the answer was taken (false: unknown or already decided). `{ ok: true, note }`: taken, and
   * the window should say what became of it (the engine's `ApprovalNote`); its window is then left
   * open for the person to read and close.
   */
  'approval-answer': boolean | ApprovalAnswered;
  /** `policy`: a turn-off when the locks cannot be read (refused). */
  'kill-switch': KillSwitchAnswer | { ok: false; error: 'policy' };
  /** `full`: the person has the most kill switches allowed (MAX_PERSON_KILL_SWITCHES). */
  'kill-switch-host': { ok: boolean; error?: 'locked' | 'invalid' | 'storage' | 'policy' | 'full' };
  'settings-get': SettingsGetAnswer;
  'settings-write': WriteResult;
  'settings-reset': WriteResult;
  'sites-list': ListAnswer<SiteSummary, 'storage' | 'policy'>;
  'pins-list': ListAnswer<PinView>;
  'pins-reset': { ok: boolean; removed: number };
  'pins-sites': ListAnswer<PinSiteSummary>;
  'pins-reset-all': { ok: boolean; removed: number };
  'grants-list': ListAnswer<string>;
  'grants-revoke': { ok: boolean };
  'log-page': LogPage | null;
  'log-trace': ListAnswer<LogEvent>;
  'fail-open-history': ListAnswer<FailOpenSite>;
  'scan-now': ScanNowAnswer;
  /** `invalid`: the site is not a plain site key (`siteKey` form), so no report can be stored under it. */
  'scan-history': ListAnswer<{ t: number; report: ScanReport }, 'storage' | 'invalid'>;
  'scan-sites': ListAnswer<string>;
}

/** An approval answer that was taken, with what the window should say about it. Written by the engine, never by a page. */
export interface ApprovalAnswered {
  ok: true;
  note: ApprovalNote;
}

/** How long the `approval-answer` handler waits for the call's final verdict before answering plain `true`. */
export const APPROVAL_NOTE_WAIT_MS = 3000;

export const MAX_SITES_LISTED = 1000;
export const MAX_PINS_LISTED = 2000;
export const MAX_GRANTS_LISTED = 5000;
export const FAIL_OPEN_FLAG_COUNT = 3;
export const FAIL_OPEN_SCAN_MAX = 5000;
/** The raw stored settings are returned (as data) only when their JSON is at most this many UTF-8 bytes. */
export const RAW_SETTINGS_MAX_BYTES = 5 * 1024 * 1024;

/** Request strings longer than this make the request invalid. */
export const MAX_REQUEST_STRING = 4096;
const MAX_ID_CHARS = 256;

// ---- the guard ----------------------------------------------------------------------------------

type Guard = (v: unknown) => boolean;

const isPlainObject = (x: unknown): x is Record<string, unknown> => {
  if (typeof x !== 'object' || x === null || Array.isArray(x)) return false;
  const proto: unknown = Object.getPrototypeOf(x);
  return proto === Object.prototype || proto === null;
};
const str =
  (max: number): Guard =>
  (v) =>
    typeof v === 'string' && v.length > 0 && v.length <= max;
const tabId: Guard = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const bool: Guard = (v) => typeof v === 'boolean';
const finite: Guard = (v) => typeof v === 'number' && Number.isFinite(v);
const oneOf =
  (values: readonly unknown[]): Guard =>
  (v) =>
    values.includes(v);

const CHOICES = ['deny', 'allow-once', 'allow-site'] as const satisfies readonly Choice[];
const OUTCOMES = ['allow', 'ask', 'block'] as const satisfies readonly Outcome[];
const PATCH_KEYS = ['preset', 'userRules', 'siteActions', 'decoys', 'logRetentionDays', 'advanced'] as const satisfies readonly (keyof SettingsPatch)[];
export const LOG_EVENT_TYPES = [
  'registration',
  'unregistration',
  'registration-error',
  'call',
  'result',
  'verdict',
  'approval-requested',
  'approval',
  'verdict-compact',
  'form-submit',
  'firewall_inactive',
  'kill-switch',
  'unwrapped-tool',
  'unwrapped-tool-resolved',
  'log-throttled',
  'tool-lied',
  'decoy-hit',
  'pins-reset',
  'grants-revoke',
  'settings-write',
  'settings-reset',
  'pins-migrated',
  'policy',
] as const satisfies readonly LogEvent['type'][];
// Compile-time: every event type is listed (a new one must be added here to be filterable).
const ALL_TYPES_LISTED: [Exclude<LogEvent['type'], (typeof LOG_EVENT_TYPES)[number]>] extends [never] ? true : never = true;
void ALL_TYPES_LISTED;
const ALL_PATCH_KEYS: [Exclude<keyof SettingsPatch, (typeof PATCH_KEYS)[number]>] extends [never] ? true : never = true;
void ALL_PATCH_KEYS;

/** Exactly `required` keys, plus any of `optional`, each passing its guard; nothing else. */
function exact(x: Record<string, unknown>, required: Record<string, Guard>, optional: Record<string, Guard> = {}): boolean {
  for (const k of Object.keys(x)) {
    const g = Object.hasOwn(required, k) ? required[k] : Object.hasOwn(optional, k) ? optional[k] : undefined;
    if (g === undefined || !g(x[k])) return false;
  }
  return Object.keys(required).every((k) => Object.hasOwn(x, k));
}

/** A settings patch's outer shape: an object of known settings keys. Its values are the writer's to check. */
const patch: Guard = (v) => isPlainObject(v) && Object.keys(v).every((k) => (PATCH_KEYS as readonly string[]).includes(k));

const cursor: Guard = (v) => isPlainObject(v) && exact(v, { t: finite, seq: finite });
const types: Guard = (v) => Array.isArray(v) && v.length > 0 && v.length <= LOG_EVENT_TYPES.length && v.every(oneOf(LOG_EVENT_TYPES));
const logQuery: Guard = (v) =>
  isPlainObject(v) &&
  exact(v, { pageSize: finite }, { tabId, origin: str(MAX_REQUEST_STRING), site: str(MAX_REQUEST_STRING), types, outcome: oneOf(OUTCOMES), since: finite, until: finite, before: cursor });

const SHAPES: Record<PageKind, { required: Record<string, Guard>; optional?: Record<string, Guard> }> = {
  status: { required: { tabId } },
  'approval-get': { required: { id: str(MAX_ID_CHARS) } },
  'approval-answer': { required: { id: str(MAX_ID_CHARS), choice: oneOf(CHOICES) } },
  'kill-switch': { required: { tabId, on: bool } },
  // The host's form is checked by the handler, which answers `invalid` for a malformed one.
  'kill-switch-host': { required: { host: (v) => typeof v === 'string' && v.length <= MAX_REQUEST_STRING, on: bool } },
  'settings-get': { required: {} },
  'settings-write': { required: { baseRev: (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0, patch } },
  'settings-reset': { required: {} },
  'sites-list': { required: {} },
  'pins-list': { required: {}, optional: { site: str(MAX_REQUEST_STRING) } },
  'pins-reset': { required: { site: str(MAX_REQUEST_STRING) }, optional: { tool: str(MAX_REQUEST_STRING) } },
  'pins-sites': { required: {}, optional: { match: str(MAX_REQUEST_STRING) } },
  'pins-reset-all': { required: {} },
  'grants-list': { required: {} },
  'grants-revoke': { required: { key: str(MAX_REQUEST_STRING) } },
  'log-page': { required: { query: logQuery } },
  'log-trace': { required: { tid: str(MAX_ID_CHARS), tabId: (v) => v === null || tabId(v) } },
  'fail-open-history': { required: { since: finite } },
  'scan-now': { required: { tabId } },
  'scan-history': { required: { site: str(MAX_REQUEST_STRING) } },
  'scan-sites': { required: {} },
};

/** The exact shape of one kind: unknown kinds, missing or extra keys, wrong types, over-long strings and non-finite numbers are refused. Never throws. */
export function isPageRequest(x: unknown): x is PageRequest {
  try {
    if (!isPlainObject(x) || typeof x.kind !== 'string' || !Object.hasOwn(SHAPES, x.kind)) return false;
    const shape = SHAPES[x.kind as PageKind];
    return exact(x, { kind: () => true, ...shape.required }, shape.optional);
  } catch {
    return false;
  }
}

/** Sends one request to the worker; resolves undefined when it does not answer (restarting, refused, gone). Never rejects. */
export async function sendPage<K extends PageKind>(req: Extract<PageRequest, { kind: K }>): Promise<PageResponses[K] | undefined> {
  try {
    return (await chrome.runtime.sendMessage(req)) as PageResponses[K] | undefined;
  } catch {
    return undefined;
  }
}

// ---- broadcasts from the worker ------------------------------------------------------------------

/**
 * Sent by the worker (`chrome.runtime.sendMessage`, which reaches this extension's own pages and no
 * content script) when the organization's effective policy changed: an open page reads
 * `settings-get` again. It carries no policy content.
 */
export interface PolicyChangedMessage {
  kind: 'policy-changed';
}

export const POLICY_CHANGED: PolicyChangedMessage = Object.freeze({ kind: 'policy-changed' });

/** Exactly `{ kind: 'policy-changed' }`. Never throws. */
export function isPolicyChanged(m: unknown): m is PolicyChangedMessage {
  try {
    return isPlainObject(m) && m.kind === 'policy-changed' && Object.keys(m).length === 1;
  } catch {
    return false;
  }
}

/**
 * A `policy-changed` message an extension page should act on: the shape, sent by this extension
 * (`selfId`) and not from a tab (a content script can also reach extension pages with
 * `chrome.runtime.sendMessage`; the worker has no tab). Acting on it only re-reads `settings-get`,
 * so a forged one costs one read. Never throws.
 */
export function isPolicyChangedFromWorker(m: unknown, sender: chrome.runtime.MessageSender | undefined, selfId: string): boolean {
  try {
    return isPolicyChanged(m) && sender !== undefined && sender !== null && sender.id === selfId && sender.tab === undefined;
  } catch {
    return false;
  }
}
