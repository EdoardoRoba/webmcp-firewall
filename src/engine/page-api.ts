/**
 * The worker's side of the page API (src/shared/page-api.ts): who may ask (`fromExtensionPage`),
 * the message listener, and one handler per request kind.
 *
 * Every handler is bounded (each list has a cap, the fail-open scan a read budget) and never
 * rejects: a store that fails, or a handler that throws, answers its kind's failed form. Nothing
 * here is on the call path: a failure answers the page and changes no decision. Writes that a
 * lock covers are refused (`locked`), and a policy that cannot be read refuses them too.
 */
import { APPROVAL_NOTE_WAIT_MS, isPageRequest, MAX_GRANTS_LISTED, MAX_PINS_LISTED, MAX_SITES_LISTED, FAIL_OPEN_FLAG_COUNT, FAIL_OPEN_SCAN_MAX, RAW_SETTINGS_MAX_BYTES } from '../shared/page-api';
import type { FailOpenSite, PageKind, PageRequest, PageResponses, SettingsGetAnswer, SiteSummary } from '../shared/page-api';
import type { Locks } from '../shared/locks';
import type { InactiveReason } from '../shared/types';
import type { ApprovalManager } from './approvals';
import { cleanText, NOT_FAIL_OPEN_DETAILS, type Engine } from './engine';
import { coveringHost, isHost, KillSwitchFullError, plainHost, plainHosts, type KillSwitch } from './killswitch';
import { isPlainSiteKey, LOG_PAGE_MAX, MAX_SCAN_SITES, type LogCursor, type LogEvent, type LogStore, type ScanStore } from './log';
import { PIN_HASHED_KEY_PREFIX, type PinSiteSummary, type PinStore } from './pins';
import { applyPolicy, locksFrom, withKillSwitchInstalled, type PolicyState } from './policy';
import { buildScanReport, type ScanReport } from './scan';
import type { KeySet, LoadedSettings, PolicySource, Settings, SettingsWriter } from './settings';

export interface PageApiDeps {
  engine: Pick<Engine, 'status' | 'setKillSwitch' | 'scanInput' | 'approvalOutcome'>;
  approvals: Pick<ApprovalManager, 'get' | 'answer' | 'closeAnswered'>;
  /** The worker's cached settings (what calls are decided with). */
  settings(): Promise<LoadedSettings>;
  writer: SettingsWriter;
  policy: PolicySource;
  pins: PinStore;
  killSwitch: KillSwitch;
  grants: KeySet;
  log: LogStore;
  /** Scan reports, kept per site (`scan-now` stores, `scan-history` lists). */
  scans: ScanStore<ScanReport>;
  tabOrigin(tabId: number): Promise<string | undefined>;
  /** Called with the stored settings after every successful write or reset, before the answer is sent. */
  onSettingsWritten(s: Settings): void;
  now(): number;
}

/** This extension, as `fromExtensionPage` checks a sender against it. */
export interface ExtensionSelf {
  id: string;
  /** `chrome.runtime.getURL('')`: `chrome-extension://<id>/`. */
  baseUrl: string;
}

/**
 * Only this extension's own pages (popup, approval window, dashboard) may ask: the sender is this
 * extension, its document is a page of this extension, and it is not a content script or a frame
 * in a web page (a tab or frame whose URL is not one of this extension's pages is refused). A
 * renderer can forge a message, not its sender.
 */
export function fromExtensionPage(sender: chrome.runtime.MessageSender | undefined, self: ExtensionSelf): boolean {
  try {
    if (sender === undefined || sender === null || sender.id !== self.id) return false;
    const own = (u: unknown): boolean => typeof u === 'string' && u.startsWith(self.baseUrl);
    if (!own(sender.url)) return false;
    if (sender.origin !== undefined && `${sender.origin}/` !== self.baseUrl) return false;
    if (typeof sender.frameId === 'number' && sender.frameId !== 0) return false;
    const tab = sender.tab;
    if (tab !== undefined) {
      if (tab.url !== undefined && !own(tab.url)) return false;
      if (tab.pendingUrl !== undefined && !own(tab.pendingUrl)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** The known kind a refused request names, or null (not an object, or no known kind). Never throws. */
function knownKind(request: unknown): PageKind | null {
  try {
    if (typeof request !== 'object' || request === null) return null;
    const kind = (request as { kind?: unknown }).kind;
    return typeof kind === 'string' && Object.hasOwn(FAILED, kind) ? (kind as PageKind) : null;
  } catch {
    return null;
  }
}

/**
 * The `chrome.runtime.onMessage` listener. A request from anything but this extension's pages gets
 * no answer and has no effect. From this extension's pages, a request that fails `isPageRequest`
 * has no effect: if it names a known kind it gets that kind's failed form at once (so the page
 * sees a failure, not a wait for a timeout), otherwise no answer. Never throws.
 */
export function pageMessageListener(deps: PageApiDeps, self: ExtensionSelf) {
  return (request: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r?: unknown) => void): boolean => {
    try {
      if (!fromExtensionPage(sender, self)) return false;
      if (!isPageRequest(request)) {
        const kind = knownKind(request);
        if (kind !== null) sendResponse(FAILED[kind]());
        return false;
      }
      handlePageRequest(request, deps).then(
        (r) => sendResponse(r),
        () => sendResponse(undefined),
      );
      return true;
    } catch {
      return false;
    }
  };
}

// ---- answers ------------------------------------------------------------------------------------

const STORAGE = { ok: false, error: 'storage' } as const;

/** What each kind answers when its handler fails. */
const FAILED: { [K in PageKind]: () => PageResponses[K] } = {
  status: () => null,
  'approval-get': () => null,
  'approval-answer': () => false,
  'kill-switch': () => ({ ok: false, error: 'storage' }),
  'kill-switch-host': () => ({ ok: false, error: 'storage' }),
  'settings-get': () => ({ ...STORAGE }),
  'settings-write': () => ({ ...STORAGE }),
  'settings-reset': () => ({ ...STORAGE }),
  'sites-list': () => ({ ...STORAGE }),
  'pins-list': () => ({ ...STORAGE }),
  'pins-reset': () => ({ ok: false, removed: 0 }),
  'pins-sites': () => ({ ...STORAGE }),
  'pins-reset-all': () => ({ ok: false, removed: 0 }),
  'grants-list': () => ({ ...STORAGE }),
  'grants-revoke': () => ({ ok: false }),
  'log-page': () => null,
  'log-trace': () => ({ ...STORAGE }),
  'fail-open-history': () => ({ ...STORAGE }),
  'scan-now': () => ({ ok: false, error: 'failed' }),
  'scan-history': () => ({ ...STORAGE }),
  'scan-sites': () => ({ ...STORAGE }),
};

type Handlers = { [K in PageKind]: (req: Extract<PageRequest, { kind: K }>, deps: PageApiDeps) => Promise<PageResponses[K]> };

type PersonBody = Extract<LogEvent, { type: 'kill-switch' | 'pins-reset' | 'grants-revoke' | 'settings-write' | 'settings-reset' }> extends infer E
  ? E extends LogEvent
    ? Omit<E, 't' | 'tabId' | 'origin' | 'seq' | 'person' | 'keep' | 'tid'>
    : never
  : never;

/** A person's own action, logged in the person class (never throttled). A log that cannot store it undoes nothing. */
async function personRow(d: PageApiDeps, body: PersonBody): Promise<void> {
  try {
    await d.log.append({ t: d.now(), tabId: null, origin: null, ...body, person: true } as LogEvent);
  } catch {
    // the action is done; a log that cannot store it does not undo that
  }
}

/** The text a pin-reset row names for a hashed key: the pin's stored (cut) name, else a plain stand-in (never the hash). */
export const PIN_LONG_NAME_TEXT = 'a tool with a long or unusual name';
async function storedNameOf(d: PageApiDeps, site: string, key: string): Promise<string> {
  try {
    const found = (await d.pins.list(site, MAX_PINS_LISTED)).find((p) => p.key === key);
    return found !== undefined && found.tool !== '' ? found.tool : PIN_LONG_NAME_TEXT;
  } catch {
    return PIN_LONG_NAME_TEXT;
  }
}

/** The settings fields a page can write, in a fixed order (the order changed fields are logged in). */
const SETTINGS_FIELDS = ['preset', 'userRules', 'siteActions', 'decoys', 'logRetentionDays', 'advanced'] as const satisfies readonly (keyof Settings)[];

/** The stored settings when readable and valid, else null (then every field written counts as changed). */
async function storedSettings(d: PageApiDeps): Promise<Settings | null> {
  try {
    const read = await d.writer.read();
    return read.ok ? read.settings : null;
  } catch {
    return null;
  }
}

/** Names of the fields among `among` whose value differs between `before` and `after` (all of them when `before` is unknown). */
function changedFields(before: Settings | null, after: Settings, among: readonly string[]): string[] {
  return SETTINGS_FIELDS.filter((k) => among.includes(k) && (before === null || JSON.stringify(before[k]) !== JSON.stringify(after[k])));
}

/** The locks, or null when the policy cannot be read. */
async function locksOf(deps: PageApiDeps): Promise<Locks | null> {
  try {
    return await deps.policy.getLocks();
  } catch {
    return null;
  }
}

/**
 * The hosts the organization keeps switched off: as the locks say (the policy in force, its last
 * valid value included) together with what its installed rule holds (a rule that a late, failed or
 * broken read has not been allowed to shrink still counts). A host they cover
 * (`coveringHost`: the host or a parent host) cannot be turned off by the person, through any
 * request. `policy`: the locks cannot be read; `storage`: the installed rule cannot be read.
 */
async function organizationHosts(d: PageApiDeps): Promise<{ ok: true; hosts: string[] } | { ok: false; error: 'policy' | 'storage' }> {
  const locks = await locksOf(d);
  if (locks === null) return { ok: false, error: 'policy' };
  let installed: string[];
  try {
    installed = await d.killSwitch.policyHosts();
  } catch {
    return { ok: false, error: 'storage' };
  }
  return { ok: true, hosts: plainHosts([...locks.killSwitchHosts, ...installed]) };
}

/** The JSON text's UTF-8 size, without encoding a text that is short enough. */
function jsonBytes(text: string): number {
  return text.length * 3 <= RAW_SETTINGS_MAX_BYTES ? text.length : new TextEncoder().encode(text).length;
}

/** The stored value as plain JSON data (a fresh copy), or why it is left out. */
function rawData(raw: unknown): { raw: unknown } | { rawOmitted: 'too-large' | 'not-json' } {
  let text: string | undefined;
  try {
    text = JSON.stringify(raw);
  } catch {
    return { rawOmitted: 'not-json' };
  }
  if (text === undefined) return { rawOmitted: 'not-json' };
  if (jsonBytes(text) > RAW_SETTINGS_MAX_BYTES) return { rawOmitted: 'too-large' };
  return { raw: JSON.parse(text) as unknown };
}

/** The host part of a site key (its port dropped). */
function hostOfSite(site: string): string {
  const m = /^(.*?)(:\d+)?$/.exec(site);
  return m?.[1] ?? site;
}

/** Page strings in person rows (sites and tool names a person picked from page-made lists) are cleaned and cut to these. */
const SITE_LOG_CHARS = 300;
const NAME_LOG_CHARS = 256;

const HANDLERS: Handlers = {
  status: async (r, d) => {
    // killSwitchLocked: the engine uses the host setKillSwitch would use, with these locks (null:
    // unreadable; the installed rule still counts there).
    const [locks, origin] = await Promise.all([locksOf(d), d.tabOrigin(r.tabId).catch(() => undefined)]);
    const locked = locks === null ? null : locks.killSwitchHosts;
    return d.engine.status(r.tabId, origin === undefined ? { locked } : { origin, locked });
  },
  'approval-get': async (r, d) => d.approvals.get(r.id),
  'approval-answer': async (r, d) => {
    // An allow may still be turned into a block by a policy that changed while the person was asked,
    // or applied once only: the window is told (and left open to say so) instead of closing as allowed.
    const outcome = r.choice === 'deny' ? null : d.engine.approvalOutcome(r.id);
    if (outcome === null) return d.approvals.answer(r.id, r.choice);
    if (!d.approvals.answer(r.id, r.choice, { keepWindow: true })) return false;
    let note: Awaited<typeof outcome> = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      note = await Promise.race([outcome, new Promise<null>((done) => (timer = setTimeout(() => done(null), APPROVAL_NOTE_WAIT_MS)))]);
    } catch {
      note = null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      d.approvals.closeAnswered(r.id, note === null);
    }
    return note === null ? true : { ok: true, note };
  },
  'kill-switch': async (r, d) => {
    let locked: readonly string[] = [];
    if (!r.on) {
      // Turning off needs the organization's hosts; when they cannot be read it is refused.
      const org = await organizationHosts(d);
      if (!org.ok) return org;
      locked = org.hosts;
    }
    const origin = await d.tabOrigin(r.tabId);
    return d.engine.setKillSwitch(r.tabId, r.on, origin, locked);
  },
  'kill-switch-host': async (r, d) => {
    // `example.test.` and `example.test` are one host to the kill switch.
    const host = plainHost(r.host);
    if (!isHost(host)) return { ok: false, error: 'invalid' };
    if (!r.on) {
      // A subdomain of a host the organization switched off is covered by it: refused too. A parent
      // of one is not: its own switch goes, the organization's rule stays.
      const org = await organizationHosts(d);
      if (!org.ok) return { ok: false, error: org.error };
      if (coveringHost(host, org.hosts) !== null) return { ok: false, error: 'locked' };
    }
    let changed: boolean;
    try {
      changed = await d.killSwitch.set(host, r.on);
    } catch (e) {
      return { ok: false, error: e instanceof KillSwitchFullError ? 'full' : 'storage' };
    }
    // A person's change, never throttled (spec §7: every kill-switch change is logged). A set that
    // changed nothing (already on, or a turn-off that removed nothing) answers ok and logs no row.
    if (changed) await personRow(d, { type: 'kill-switch', site: host, on: r.on });
    return { ok: true };
  },
  'settings-get': async (_r, d): Promise<SettingsGetAnswer> => {
    const read = await d.writer.read();
    if (!read.ok && read.error === 'storage') return { ok: false, error: 'storage' };
    // One state: the settings, the locks, the managed rules and the policy shown cannot come from two policies.
    let policy: PolicyState;
    try {
      policy = await d.policy.getState();
    } catch {
      return { ok: false, error: 'policy' };
    }
    // The kill-switch sites as Chrome holds them: hosts the installed rule still holds are
    // shown and locked, and a rule that could not be installed is an issue.
    let installed: string[] | null;
    try {
      installed = await d.killSwitch.policyHosts();
    } catch {
      installed = null;
    }
    policy = withKillSwitchInstalled(policy, installed, d.killSwitch.policyApplyFailed());
    const locks = locksFrom(policy.policy);
    const managedRules = policy.policy.rules?.rules ?? [];
    // The settings calls are decided with: the policy's values over the stored ones (`rev` stays the stored one).
    if (read.ok) return { ok: true, settings: applyPolicy(read.settings, policy.policy), locks, managedRules, policy };
    if (read.error !== 'invalid') return { ok: false, error: 'storage' };
    return { ok: false, error: 'invalid', errors: read.errors, rev: read.rev, ...rawData(read.raw), locks, managedRules, policy };
  },
  'settings-write': async (r, d) => {
    // Read in order with writes: when the write succeeds at baseRev, this is what it replaced.
    const stored = await storedSettings(d);
    const before = stored !== null && stored.rev === r.baseRev ? stored : null;
    const result = await d.writer.write(r.baseRev, r.patch);
    if (result.ok) {
      written(d, result.settings);
      await personRow(d, { type: 'settings-write', fields: changedFields(before, result.settings, Object.keys(r.patch)) });
    }
    return result;
  },
  'settings-reset': async (_r, d) => {
    const before = await storedSettings(d);
    const result = await d.writer.reset();
    if (result.ok) {
      written(d, result.settings);
      await personRow(d, { type: 'settings-reset', fields: changedFields(before, result.settings, SETTINGS_FIELDS) });
    }
    return result;
  },
  'sites-list': async (_r, d) => {
    const locks = await locksOf(d);
    if (locks === null) return { ok: false, error: 'policy' };
    // Pin counts come from the pin index (one small entry), never from the pins themselves.
    let pinSites: PinSiteSummary[];
    let off: { person: string[]; policy: string[] };
    try {
      [pinSites, off] = await Promise.all([d.pins.sites(), d.killSwitch.hosts()]);
    } catch {
      return { ok: false, error: 'storage' };
    }
    // Off: by the person's switches or the organization's INSTALLED rule (never the policy alone).
    const hosts = plainHosts([...off.person, ...off.policy]);
    // Locked: what the organization keeps off, as its policy sets it or its rule holds it.
    const locked = plainHosts([...locks.killSwitchHosts, ...off.policy]);
    // Settings that cannot be read list no site actions (the dashboard says so from settings-get).
    let actions: Settings['siteActions'] = [];
    try {
      const s = await d.settings();
      if (s.ok) actions = s.settings.siteActions;
    } catch {
      // no site actions
    }
    const sites = new Map<string, SiteSummary>();
    const entry = (site: string): SiteSummary => {
      let e = sites.get(site);
      if (e === undefined) {
        const host = hostOfSite(site);
        e = { site, host, killSwitch: false, killSwitchVia: null, killSwitchLocked: coveringHost(host, locked) !== null, killSwitchBy: null, action: null, pins: 0, lastSeen: null };
        sites.set(site, e);
      }
      return e;
    };
    for (const p of pinSites) {
      const e = entry(p.site);
      e.pins = p.count;
      e.lastSeen = p.lastPinnedAt;
    }
    for (const a of actions) entry(a.site).action = a.action;
    const covered = new Set([...sites.values()].map((e) => e.host));
    for (const h of hosts) if (!covered.has(h)) entry(h);
    // The rule covers subdomains: a row is off by its own host's switch or the nearest parent's.
    for (const e of sites.values()) {
      const via = coveringHost(e.host, hosts);
      e.killSwitch = via !== null;
      e.killSwitchVia = via !== null && via !== plainHost(e.host) ? via : null;
      const byPerson = coveringHost(e.host, off.person) !== null;
      const byPolicy = coveringHost(e.host, off.policy) !== null;
      e.killSwitchBy = byPerson && byPolicy ? 'both' : byPolicy ? 'organization' : byPerson ? 'person' : null;
    }
    const all = [...sites.values()].sort((a, b) => (a.site < b.site ? -1 : a.site > b.site ? 1 : 0));
    const truncated = all.length > MAX_SITES_LISTED;
    return { ok: true, items: all.slice(0, MAX_SITES_LISTED), ...(truncated ? { truncated: true as const } : {}) };
  },
  'pins-list': async (r, d) => {
    const items = await d.pins.list(r.site, MAX_PINS_LISTED + 1);
    return { ok: true, items: items.slice(0, MAX_PINS_LISTED), ...(items.length > MAX_PINS_LISTED ? { truncated: true as const } : {}) };
  },
  'pins-reset': async (r, d) => {
    // A hashed key (a long or unusual name) is logged as the tool's stored, cut name, not as the hash.
    const named = r.tool !== undefined && r.tool.startsWith(PIN_HASHED_KEY_PREFIX) ? await storedNameOf(d, r.site, r.tool) : r.tool;
    const removed = await d.pins.remove(r.site, r.tool);
    if (removed > 0) await personRow(d, { type: 'pins-reset', site: cleanText(r.site, SITE_LOG_CHARS), tool: named === undefined ? null : cleanText(named, NAME_LOG_CHARS), removed });
    return { ok: true, removed };
  },
  'pins-sites': async (r, d) => {
    const items = await d.pins.sites(MAX_SITES_LISTED + 1, r.match);
    return { ok: true, items: items.slice(0, MAX_SITES_LISTED), ...(items.length > MAX_SITES_LISTED ? { truncated: true as const } : {}) };
  },
  'pins-reset-all': async (_r, d) => {
    const removed = await d.pins.removeAll();
    // Logged even when nothing was remembered: the person asked to forget everything.
    await personRow(d, { type: 'pins-reset', site: null, tool: null, removed });
    return { ok: true, removed };
  },
  'grants-list': async (_r, d) => {
    const items = await d.grants.list(MAX_GRANTS_LISTED + 1);
    return { ok: true, items: items.slice(0, MAX_GRANTS_LISTED), ...(items.length > MAX_GRANTS_LISTED ? { truncated: true as const } : {}) };
  },
  'grants-revoke': async (r, d) => {
    const existed = await d.grants.has(r.key);
    await d.grants.remove(r.key);
    if (existed) await personRow(d, { type: 'grants-revoke', key: cleanText(r.key, SITE_LOG_CHARS + NAME_LOG_CHARS) });
    return { ok: true };
  },
  'log-page': async (r, d) => d.log.page(r.query),
  'log-trace': async (r, d) => ({ ok: true, items: await d.log.trace(r.tid, r.tabId) }),
  'fail-open-history': async (r, d) => {
    const events: LogEvent[] = [];
    let before: LogCursor | null = null;
    let scanned = 0;
    let more = false;
    // Bounded: at most FAIL_OPEN_SCAN_MAX records read in all, in pages of LOG_PAGE_MAX.
    for (let pages = 0; pages < Math.ceil(FAIL_OPEN_SCAN_MAX / LOG_PAGE_MAX) * 2; pages++) {
      const page = await d.log.page({ types: ['firewall_inactive'], since: r.since, pageSize: LOG_PAGE_MAX, ...(before === null ? {} : { before }) });
      events.push(...page.events);
      scanned += page.scanned;
      before = page.next;
      more = before !== null;
      if (!more || events.length >= FAIL_OPEN_SCAN_MAX || scanned >= FAIL_OPEN_SCAN_MAX) break;
    }
    const items = failOpenSummary(events.slice(0, FAIL_OPEN_SCAN_MAX), d.now());
    return { ok: true, items, ...(more ? { truncated: true as const } : {}) };
  },
  'scan-now': async (r, d) => {
    const got = await d.engine.scanInput(r.tabId);
    if (!got.ok) return got;
    const report = buildScanReport(got.input, d.now());
    if (report === null) return { ok: false, error: 'failed' };
    let stored = true;
    try {
      await d.scans.put(report.site, report.at, report);
    } catch {
      stored = false;
    }
    return { ok: true, report, stored };
  },
  'scan-history': async (r, d) => (isPlainSiteKey(r.site) ? { ok: true, items: await d.scans.list(r.site) } : { ok: false, error: 'invalid' }),
  'scan-sites': async (_r, d) => {
    const got = await d.scans.sites();
    const sites = [...new Set(Array.isArray(got) ? got.filter(isPlainSiteKey) : [])].sort();
    return { ok: true, items: sites.slice(0, MAX_SCAN_SITES), ...(sites.length > MAX_SCAN_SITES ? { truncated: true as const } : {}) };
  },
};

function written(d: PageApiDeps, s: Settings): void {
  try {
    d.onSettingsWritten(s);
  } catch {
    // the write is stored; the cache reloads from storage on its change event
  }
}

/** Answers one request with its kind's response shape, or its failed form. Never rejects. */
export async function handlePageRequest(req: PageRequest, deps: PageApiDeps): Promise<unknown> {
  let kind: PageKind;
  try {
    if (!isPageRequest(req)) return undefined;
    kind = req.kind;
  } catch {
    return undefined;
  }
  try {
    const handler = HANDLERS[kind] as (r: PageRequest, d: PageApiDeps) => Promise<unknown>;
    return await handler(req, deps);
  } catch {
    try {
      return FAILED[kind]();
    } catch {
      return undefined;
    }
  }
}

// ---- fail-open history --------------------------------------------------------------------------

const DAY_MS = 86_400_000;

/**
 * `firewall_inactive` rows grouped by origin, most recent first, at most MAX_SITES_LISTED. Only real
 * fail-opens count: an `engine-error` whose detail is in NOT_FAIL_OPEN_DETAILS (approval caps and
 * rate, stale frame: calls were still blocked, or the grey heals) is left out, the rule
 * `StatusView.failOpen` follows. Rows with no origin are left out. Flagged: FAIL_OPEN_FLAG_COUNT or
 * more in the 24 hours up to `now`. Pure.
 */
export function failOpenSummary(events: LogEvent[], now: number): FailOpenSite[] {
  const by = new Map<string, { count: number; last: number; recent: number; reasons: Set<InactiveReason> }>();
  for (const e of events) {
    if (e.type !== 'firewall_inactive' || typeof e.origin !== 'string' || typeof e.t !== 'number') continue;
    if (e.reason === 'engine-error' && e.detail !== undefined && NOT_FAIL_OPEN_DETAILS.has(e.detail)) continue;
    let s = by.get(e.origin);
    if (s === undefined) {
      s = { count: 0, last: -Infinity, recent: 0, reasons: new Set() };
      by.set(e.origin, s);
    }
    s.count++;
    s.last = Math.max(s.last, e.t);
    if (e.t > now - DAY_MS && e.t <= now) s.recent++;
    s.reasons.add(e.reason);
  }
  return [...by]
    .map(([origin, s]) => ({ origin, count: s.count, last: s.last, reasons: [...s.reasons].sort(), flagged: s.recent >= FAIL_OPEN_FLAG_COUNT }))
    .sort((a, b) => b.last - a.last || (a.origin < b.origin ? -1 : a.origin > b.origin ? 1 : 0))
    .slice(0, MAX_SITES_LISTED);
}
