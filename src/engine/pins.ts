/**
 * Tool pinning, trust on first use, per (site, tool name). Spec §6: the pin hash covers the
 * definition the page registered (the original description, before directive stripping) and the
 * origin of the script that registered it, so a redeploy with new hashed bundle names keeps the pin.
 *
 * Store layout (milestone 3): one `chrome.storage` entry per site (`pins.v2:<site>`, a map tool ->
 * PinnedDef) and one small index (`pins.v2.index`, per site its pin count, the UTF-8 size of its
 * entry's JSON, its latest `pinnedAt`, and the count and size of the pins third-party scripts
 * registered). A call reads only its own site's entry.
 *
 * Caps (PIN_LIMITS, sizes in UTF-8 bytes of JSON): per pin (a larger definition is stored cut, with
 * the hash of the whole one, so a change is still noticed); per site; per registrable domain
 * (eTLD+1, so one website cannot take the store through its subdomains); in all; and a quarter of a
 * site's and a domain's share for tools that third-party scripts registered, so a script from
 * another website cannot use up the share of the site's own tools. Past a cap a new pin is not
 * stored (`put` says which cap); an existing pin is never dropped to make room.
 *
 * Store calls never throw synchronously: a storage failure is a rejected promise, which the engine
 * turns into fail-open for that call. A failure is never remembered: the next call tries again.
 */
import { markedCanonicalJson } from '../shared/canonical';
import { STORAGE_KEYS } from '../shared/constants';
import type { ToolSnapshot } from '../shared/types';
import { utf8Length, wellFormed } from '../shared/utf8';
import { headUnits } from '../shared/args-text';
import { sha256Hex, utf16Bytes } from '../shared/sha256';
import { LOG_FIELD_HEAD_CHARS } from './log';
import { plainSiteKey } from './rules';
import { registrableDomain } from './site';

/**
 * The full UTF-8 size of each part of a pin that was stored cut (name, owner, description, title: a
 * head; schema, annotations: null).
 */
export interface PinCut {
  name?: number;
  ownerOrigin?: number;
  description?: number;
  title?: number;
  inputSchema?: number;
  annotations?: number;
}

export interface PinnedDef {
  hash: string;
  /** The definition as stored: whole, or cut (`cut`) when it was over PIN_LIMITS.perPinBytes. */
  tool: ToolSnapshot;
  ownerOrigin: string | null;
  pinnedAt: number;
  /** The tool was registered by a script from another site (counts against the third-party share). */
  thirdParty?: true;
  /** Parts stored cut; `hash` is always the hash of the whole definition. */
  cut?: PinCut;
}

/**
 * A pin as an extension page lists it: no definition, no hash. `tool` and `ownerOrigin` come from
 * pages. `key`: the stored key, only when it is not the name itself (a long name, see `pinKey`):
 * `remove` takes the key.
 */
export interface PinView {
  site: string;
  tool: string;
  key?: string;
  ownerOrigin: string | null;
  pinnedAt: number;
}

/**
 * The caps; every size is UTF-8 bytes of JSON. A registrable domain (eTLD+1; an IP address or
 * `localhost` is its own) holds at most `perDomainSites` sites and `perDomainPins` pins, so one
 * domain takes at most 5% of the sites and 10% of the pins of the whole store. Pins registered by
 * third-party scripts may use at most a quarter of a site's and of a domain's share.
 */
export interface PinLimits {
  readonly perPinBytes: number;
  readonly perSite: number;
  readonly perSiteBytes: number;
  readonly perSiteThirdParty: number;
  readonly perSiteThirdPartyBytes: number;
  readonly perDomainSites: number;
  readonly perDomainPins: number;
  readonly perDomainBytes: number;
  readonly perDomainThirdParty: number;
  readonly perDomainThirdPartyBytes: number;
  readonly sites: number;
  readonly total: number;
  readonly totalBytes: number;
}

export const PIN_LIMITS: PinLimits = Object.freeze({
  perPinBytes: 65_536,
  perSite: 200,
  perSiteBytes: 1_048_576,
  perSiteThirdParty: 50,
  perSiteThirdPartyBytes: 262_144,
  perDomainSites: 100,
  perDomainPins: 1000,
  perDomainBytes: 4_194_304,
  perDomainThirdParty: 250,
  perDomainThirdPartyBytes: 1_048_576,
  sites: 2000,
  total: 10_000,
  totalBytes: 33_554_432,
});

/**
 * Which cap kept a pin out: the site's share (`site-full`), the third-party share of the site or its
 * domain (`third-party-full`), the registrable domain's share (`domain-full`), the whole store's (`store-full`).
 */
export type PutResult = 'stored' | 'site-full' | 'third-party-full' | 'domain-full' | 'store-full';

export interface PinSiteSummary {
  site: string;
  count: number;
  /** UTF-8 size of the site's entry. */
  bytes: number;
  lastPinnedAt: number;
}

export interface PinStore {
  /** Reads only that site's entry. */
  get(site: string, tool: string): Promise<PinnedDef | null>;
  /**
   * The pins of `sites`, read once (only those sites' entries): a lookup answering as `get` would
   * at the time of the read (a malformed pin throws PIN_STORE_CORRUPTED when it is looked up; a
   * site not asked for answers null). For work over many tools (a scan).
   */
  snapshot(sites: readonly string[]): Promise<(site: string, tool: string) => PinnedDef | null>;
  /** Stores the pin (cut to PIN_LIMITS.perPinBytes) unless a cap is reached; an existing pin of the tool is replaced. */
  put(site: string, tool: string, p: PinnedDef): Promise<PutResult>;
  /** The pins of `site` (every site when not given), sorted by site then tool, at most `limit`. */
  list(site?: string, limit?: number): Promise<PinView[]>;
  /**
   * Removes the pin stored under `key` on `site` (the tool's name, or a listed PinView's `key`), or
   * every pin of `site` when none is named; resolves to how many were removed. The tool's next
   * registration is pinned again (trust on first use).
   */
  remove(site: string, key?: string): Promise<number>;
  /** Removes every pin of every site; resolves to how many stored pins were removed. */
  removeAll(): Promise<number>;
  /**
   * Per site, how many pins, their size and the latest `pinnedAt`: from the index only, sorted by
   * site, at most `limit`; with `match`, only sites containing it (case ignored), filtered before the limit.
   */
  sites(limit?: number, match?: string): Promise<PinSiteSummary[]>;
}

/** What moving the single-entry store (`pins.v1`) to one entry per site did. */
export interface MigrationResult {
  /** Pins now in the per-site store. */
  migrated: number;
  /** Old pins not kept: past a cap, malformed, or of a site whose new entry is unreadable. */
  dropped: number;
  /** The old entry was not a map at all and was removed. */
  discarded: boolean;
}

/** Pins `list` returns when no limit is given. */
export const PIN_LIST_DEFAULT_LIMIT = 2000;

/**
 * Scheme + host + port of the owner script URL. A value that is not a URL with an origin is used
 * whole: an opaque owner such as a `data:` URL therefore hashes its whole URL.
 */
export function toOrigin(owner: string | null): string | null {
  if (owner === null) return null;
  try {
    const origin = new URL(owner).origin;
    return origin === 'null' ? owner : origin;
  } catch {
    return owner;
  }
}

/** Pin hashing canonicalises the definition to this many nested arrays/objects (the definition object included). */
export const PIN_MAX_DEPTH = 256;

/**
 * SHA-256 hex of the canonical JSON of the definition (name, description, inputSchema, annotations)
 * and the owner script's origin. Never rejects on hostile input: the text is `markedCanonicalJson`
 * with PIN_MAX_DEPTH, so within the cap it is exactly `canonicalJson` of the definition, and a part
 * nested past the cap or cyclic is replaced by a raw marker (`#over-cap#`, `#cycle#`, `#not-json#`)
 * that cannot occur in real JSON. The hash is therefore deterministic, and still changes when any
 * part within the cap changes (name, description, annotations, owner origin, the schema down to
 * the cap); only changes below the cap go unnoticed.
 */
export async function pinHash(tool: ToolSnapshot, ownerOrigin: string | null): Promise<string> {
  const { text } = markedCanonicalJson(
    {
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
      annotations: tool.annotations,
      ownerOrigin: toOrigin(ownerOrigin),
    },
    PIN_MAX_DEPTH,
  );
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Thrown when stored pins are malformed. Reading that as "no pin" would silently re-pin whatever
 * the page registers now, so it fails like any storage failure (the engine fails open).
 */
export const PIN_STORE_CORRUPTED = 'pin store corrupted';

function isPinnedDef(v: unknown): v is PinnedDef {
  if (typeof v !== 'object' || v === null) return false;
  const p = v as PinnedDef;
  return (
    typeof p.hash === 'string' &&
    typeof p.tool === 'object' &&
    p.tool !== null &&
    typeof p.pinnedAt === 'number' &&
    (p.ownerOrigin === null || typeof p.ownerOrigin === 'string')
  );
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isThirdParty = (v: unknown): boolean => isPinnedDef(v) && v.thirdParty === true;

/** UTF-8 size of the JSON of `v`; Infinity when it has none (too deep, not JSON). */
function jsonBytes(v: unknown): number {
  try {
    const text = JSON.stringify(v);
    return text === undefined ? 0 : utf8Length(text);
  } catch {
    return Infinity;
  }
}

/** A cut description or title keeps its first this many characters (the log's cut copies keep as many, so they compare). */
export const PIN_HEAD_CHARS = LOG_FIELD_HEAD_CHARS;
/** A tool name of at most this many characters is its own key; a stored name is cut to it. */
export const PIN_NAME_MAX = 128;
/** A stored owner is cut to this many characters (an opaque owner, a `data:` URL, is kept whole otherwise). */
export const PIN_OWNER_MAX = 2048;
/** The key of a tool with a longer name (or a name that starts with this): this and the hash of the full name. */
export const PIN_HASHED_KEY_PREFIX = 'sha256:';

/**
 * The key a tool's pin is stored under in its site's entry: the name when it is at most
 * PIN_NAME_MAX characters, well formed (no lone surrogate) and does not start with
 * PIN_HASHED_KEY_PREFIX, else the prefix and the
 * SHA-256 hex of the name's UTF-16 units (so no two names share a key, lone surrogates included).
 * The comparison is on the definition hash, which covers the full name.
 */
export function pinKey(name: string): string {
  // A lone surrogate would be stored as U+FFFD (storage keeps UTF-8), so a later lookup would miss: hashed too.
  return name.length <= PIN_NAME_MAX && !name.startsWith(PIN_HASHED_KEY_PREFIX) && wellFormed(name) ? name : PIN_HASHED_KEY_PREFIX + sha256Hex(utf16Bytes(name));
}

/**
 * The pin as stored under `key`: the owner reduced to its origin (never a script path) and cut to
 * PIN_OWNER_MAX, the name cut to PIN_NAME_MAX, `thirdParty` only when true, and the definition cut
 * when the pair (key, pin) is still over `perPinBytes`: first the schema, then the annotations, the
 * title and the description, until it fits. Every cut text is a head that never splits a surrogate
 * pair (`headUnits`), and its full UTF-8 size is kept in `cut`. So a stored pin is at most about
 * `perPinBytes` plus the cut name, owner and heads.
 */
function storedPin(key: string, p: PinnedDef, perPinBytes: number): PinnedDef {
  const { thirdParty, ...rest } = p;
  delete rest.cut;
  const cut: PinCut = {};
  const t: ToolSnapshot = { ...rest.tool };
  if (typeof t.name === 'string' && t.name.length > PIN_NAME_MAX) {
    cut.name = utf8Length(t.name);
    t.name = headUnits(t.name, PIN_NAME_MAX);
  }
  let owner = toOrigin(p.ownerOrigin);
  if (owner !== null && owner.length > PIN_OWNER_MAX) {
    cut.ownerOrigin = utf8Length(owner);
    owner = headUnits(owner, PIN_OWNER_MAX);
  }
  const base: PinnedDef = { ...rest, tool: t, ownerOrigin: owner, ...(thirdParty === true ? { thirdParty: true as const } : {}) };
  const withCut = (): PinnedDef => (Object.keys(cut).length > 0 ? { ...base, tool: t, cut } : { ...base, tool: t });
  const fits = (): boolean => pairBytes(key, withCut()) <= perPinBytes;
  if (fits()) return withCut();
  if (t.inputSchema !== null && t.inputSchema !== undefined) {
    cut.inputSchema = jsonBytes(t.inputSchema);
    t.inputSchema = null;
  }
  if (!fits() && t.annotations !== null && t.annotations !== undefined) {
    cut.annotations = jsonBytes(t.annotations);
    t.annotations = null;
  }
  for (const field of ['title', 'description'] as const) {
    const text = t[field];
    if (fits() || typeof text !== 'string' || text.length <= PIN_HEAD_CHARS) continue;
    cut[field] = utf8Length(text);
    t[field] = headUnits(text, PIN_HEAD_CHARS);
  }
  return withCut();
}

/** One site's pins, tool -> stored value. A Map, so a tool named `__proto__` is an ordinary key. */
type Entry = Map<string, unknown>;

const listLimit = (limit: number | undefined): number => (limit === undefined ? PIN_LIST_DEFAULT_LIMIT : Number.isSafeInteger(limit) && limit > 0 ? limit : 0);
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The listed pins of one site's entry, sorted by tool; values that are not pins are left out. */
function viewsOf(site: string, entry: Entry): PinView[] {
  const out: PinView[] = [];
  for (const [key, v] of entry) {
    if (!isPinnedDef(v)) continue;
    const hashed = key.startsWith(PIN_HASHED_KEY_PREFIX) && typeof v.tool.name === 'string';
    out.push({ site, tool: hashed ? v.tool.name : key, ...(hashed ? { key } : {}), ownerOrigin: v.ownerOrigin, pinnedAt: v.pinnedAt });
  }
  return out.sort((a, b) => byText(a.tool, b.tool));
}

/** The pin of the tool named `name` in an entry; throws on a malformed pin. */
function pinIn(entry: Entry | undefined, name: string): PinnedDef | null {
  const key = pinKey(name);
  if (entry === undefined || !entry.has(key)) return null;
  const p = entry.get(key);
  if (!isPinnedDef(p)) throw new Error(PIN_STORE_CORRUPTED);
  return p;
}

// ---- counting -------------------------------------------------------------------------------------

/**
 * What the index keeps per site: pins `n`, the UTF-8 size of the entry's JSON `bytes`, the latest
 * `pinnedAt`, and of the pins third-party scripts registered their count `tn` and size `tb` (the
 * size of their (name, pin) pairs).
 */
interface SiteCount {
  n: number;
  bytes: number;
  last: number;
  tn: number;
  tb: number;
}

const ZERO: SiteCount = Object.freeze({ n: 0, bytes: 0, last: 0, tn: 0, tb: 0 });
const sameCount = (a: SiteCount | undefined, b: SiteCount | null): boolean =>
  a === undefined ? b === null : b !== null && a.n === b.n && a.bytes === b.bytes && a.last === b.last && a.tn === b.tn && a.tb === b.tb;

/** The UTF-8 size one (tool, pin) pair adds inside its entry, without the comma between pairs. */
const pairBytes = (tool: string, value: unknown): number => jsonBytes(tool) + 1 + jsonBytes(value);

/** The count of a whole entry (an empty one: null). */
function measure(entry: Entry): SiteCount | null {
  if (entry.size === 0) return null;
  const c: SiteCount = { n: entry.size, bytes: 2 + entry.size - 1, last: 0, tn: 0, tb: 0 };
  for (const [tool, v] of entry) {
    const pair = pairBytes(tool, v);
    c.bytes += pair;
    if (isPinnedDef(v)) c.last = Math.max(c.last, v.pinnedAt);
    if (isThirdParty(v)) {
      c.tn++;
      c.tb += pair;
    }
  }
  return c;
}

/** The domain a site counts against: its registrable domain (eTLD+1), or the site's host itself. */
export function pinDomain(site: string): string {
  const d = registrableDomain(`http://${site}/`);
  if (d !== null) return d;
  return /^(.*?)(:\d+)?$/.exec(site)?.[1] ?? site;
}

interface Totals {
  sites: number;
  n: number;
  bytes: number;
  tn: number;
  tb: number;
}

const zeroTotals = (): Totals => ({ sites: 0, n: 0, bytes: 0, tn: 0, tb: 0 });

/**
 * The index in memory: per site its count, and the per-domain and whole-store totals derived from
 * it. `admit` checks a site's new count against every cap; `set` applies it. A measure that does
 * not grow is never refused (a smaller replacement always fits).
 */
class Ledger {
  readonly bySite = new Map<string, SiteCount>();
  private readonly domains = new Map<string, Totals>();
  private readonly domainOf = new Map<string, string>();
  private readonly all: Totals = zeroTotals();

  constructor(readonly limits: PinLimits) {}

  clone(): Ledger {
    const l = new Ledger(this.limits);
    for (const [site, c] of this.bySite) l.set(site, { ...c });
    return l;
  }

  get(site: string): SiteCount | undefined {
    return this.bySite.get(site);
  }

  /** Pins counted in all. */
  get pins(): number {
    return this.all.n;
  }

  /** Cached only for the sites the ledger counts (`set`), so refused or forgotten sites leave nothing behind. */
  private domain(site: string): string {
    return this.domainOf.get(site) ?? pinDomain(site);
  }

  admit(site: string, next: SiteCount): PutResult {
    const lim = this.limits;
    const before = this.bySite.get(site) ?? ZERO;
    const newSite = this.bySite.has(site) ? 0 : 1;
    const dn = next.n - before.n;
    const db = next.bytes - before.bytes;
    const dtn = next.tn - before.tn;
    const dtb = next.tb - before.tb;
    const over = (value: number, delta: number, cap: number): boolean => delta > 0 && value + delta > cap;
    const dom = this.domains.get(this.domain(site)) ?? zeroTotals();
    if (over(before.tn, dtn, lim.perSiteThirdParty) || over(before.tb, dtb, lim.perSiteThirdPartyBytes)) return 'third-party-full';
    if (over(dom.tn, dtn, lim.perDomainThirdParty) || over(dom.tb, dtb, lim.perDomainThirdPartyBytes)) return 'third-party-full';
    if (over(before.n, dn, lim.perSite) || over(before.bytes, db, lim.perSiteBytes)) return 'site-full';
    if (over(dom.sites, newSite, lim.perDomainSites) || over(dom.n, dn, lim.perDomainPins) || over(dom.bytes, db, lim.perDomainBytes)) return 'domain-full';
    if (over(this.all.sites, newSite, lim.sites) || over(this.all.n, dn, lim.total) || over(this.all.bytes, db, lim.totalBytes)) return 'store-full';
    return 'stored';
  }

  /** Sets (or, with null, removes) a site's count, keeping the totals in step. */
  set(site: string, next: SiteCount | null): void {
    const before = this.bySite.get(site);
    const d = this.domain(site);
    const dom = this.domains.get(d) ?? zeroTotals();
    const add = (c: SiteCount, sign: 1 | -1): void => {
      for (const t of [dom, this.all]) {
        t.sites += sign;
        t.n += sign * c.n;
        t.bytes += sign * c.bytes;
        t.tn += sign * c.tn;
        t.tb += sign * c.tb;
      }
    };
    if (before !== undefined) add(before, -1);
    if (next === null) {
      this.bySite.delete(site);
      this.domainOf.delete(site);
    } else {
      this.bySite.set(site, next);
      this.domainOf.set(site, d);
      add(next, 1);
    }
    if (dom.sites === 0) this.domains.delete(d);
    else this.domains.set(d, dom);
  }

  clear(): void {
    for (const site of [...this.bySite.keys()]) this.set(site, null);
  }

  /** The stored form of the index. */
  toIndex(): Record<string, SiteCount> {
    return Object.fromEntries([...this.bySite].map(([s, c]) => [s, { n: c.n, bytes: c.bytes, last: c.last, tn: c.tn, tb: c.tb }]));
  }

  summaries(limit: number | undefined, match?: string): PinSiteSummary[] {
    const m = match === undefined || match === '' ? null : match.toLowerCase();
    const sites = [...this.bySite.keys()].filter((s) => m === null || s.toLowerCase().includes(m)).sort(byText);
    const max = limit === undefined ? sites.length : Number.isSafeInteger(limit) && limit > 0 ? limit : 0;
    return sites.slice(0, max).map((site) => {
      const c = this.bySite.get(site)!;
      return { site, count: c.n, bytes: c.bytes, lastPinnedAt: c.last };
    });
  }
}

const isCount = (v: unknown): v is SiteCount => {
  if (!isMap(v)) return false;
  const ok = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  return ok(v.n) && ok(v.bytes) && ok(v.last) && ok(v.tn) && ok(v.tb);
};

/** The stored index as a ledger, or null when it is not a well-formed index. */
function parseIndex(raw: unknown, limits: PinLimits): Ledger | null {
  if (!isMap(raw)) return null;
  const l = new Ledger(limits);
  for (const [site, c] of Object.entries(raw)) {
    if (!isCount(c)) return null;
    l.set(site, { n: c.n, bytes: c.bytes, last: c.last, tn: c.tn, tb: c.tb });
  }
  return l;
}

/**
 * The new count of a site after putting (tool, value) into `entry`, with `before` the site's count
 * in the ledger. A site with no entry starts from zero, whatever the ledger says (a stale row).
 */
function countAfterPut(before: SiteCount | undefined, entry: Entry | undefined, tool: string, value: PinnedDef): SiteCount {
  const base = entry === undefined || entry.size === 0 ? ZERO : (before ?? measure(entry) ?? ZERO);
  const old = entry !== undefined && entry.has(tool) ? entry.get(tool) : undefined;
  const pair = pairBytes(tool, value);
  const oldPair = old === undefined ? 0 : pairBytes(tool, old);
  const tp = value.thirdParty === true;
  const oldTp = isThirdParty(old);
  return {
    n: base.n + (old === undefined ? 1 : 0),
    bytes: old !== undefined ? base.bytes + pair - oldPair : base.n === 0 ? 2 + pair : base.bytes + 1 + pair,
    last: Math.max(base.last, value.pinnedAt),
    tn: base.tn - (oldTp ? 1 : 0) + (tp ? 1 : 0),
    tb: base.tb - (oldTp ? oldPair : 0) + (tp ? pair : 0),
  };
}

/** The new count of a site after removing `tool` from it (entry as before the removal). Null: the site is empty. */
function countAfterRemove(entry: Entry, tool: string): SiteCount | null {
  const rest = new Map(entry);
  rest.delete(tool);
  return measure(rest);
}

// ---- stores ---------------------------------------------------------------------------------------

const v2Key = (site: string): string => STORAGE_KEYS.pinSitePrefix + site;
/** Site entries read per `area.get` when many are read (rebuild, migration, list of every site). */
const READ_CHUNK = 100;
/** Migration items worked through between yields to the event loop (so calls are not starved). */
const MIGRATION_SLICE = 500;
/** One turn of the event loop (a message, not a timer: it runs as soon as the queue allows). */
const yieldNow = (): Promise<void> =>
  new Promise((resolve) => {
    if (typeof MessageChannel !== 'function') return void setTimeout(resolve, 0);
    const ch = new MessageChannel();
    ch.port1.onmessage = () => {
      ch.port1.close();
      resolve();
    };
    ch.port2.postMessage(null);
  });
/** Sites whose index row is checked against their entry on first use after start, remembered at most (then checked again). */
const MAX_CHECKED_SITES = 4096;

/** The single-entry store's key as (site, tool), a dotted host (before `siteKey` dropped the dot) joining the plain site. */
function splitV1Key(key: string): { site: string; tool: string; legacy: boolean } | null {
  const bar = key.indexOf('|');
  if (bar <= 0) return null;
  const stored = key.slice(0, bar);
  const tool = key.slice(bar + 1);
  const plain = plainSiteKey(stored);
  return plain === null ? { site: stored, tool, legacy: false } : { site: plain, tool, legacy: true };
}

/**
 * Pins in chrome.storage, one entry per site (see the file header). Every operation first awaits
 * `migrate()`, which moves the single-entry store of earlier versions (`pins.v1`) over: only a
 * successful migration is remembered; a failed one is tried again by the next operation.
 * `onMigrated` is told the result of the migration that succeeded (once per store).
 *
 * The index can only ever count too much (a write that failed after another site's write carried
 * its reservation, a removal cut short): it heals at start (rows of sites with no entry are dropped,
 * entries with no row are counted) and on a site's first use after start (its row is counted again
 * from the entry actually read).
 */
export function storagePinStore(
  area: chrome.storage.StorageArea,
  limits: PinLimits = PIN_LIMITS,
  opts: { onMigrated?: (r: MigrationResult) => void } = {},
): PinStore & { migrate(): Promise<MigrationResult> } {
  let ledger: Ledger | null = null;
  let loading: Promise<Ledger> | null = null;
  let migration: Promise<MigrationResult> | null = null;
  /** Per-site chains: writes of one site run one at a time; sites do not wait for each other. */
  const chains = new Map<string, Promise<unknown>>();
  /** `removeAll` runs alone: every site's work waits for it, and it waits for every site's work. */
  let barrier: Promise<unknown> = Promise.resolve();
  /** Sites whose row was checked against their entry since start. */
  const checked = new Set<string>();

  const onSite = <T>(site: string, work: () => Promise<T>): Promise<T> => {
    const next = Promise.all([chains.get(site), barrier]).then(work);
    const tail = next.catch(() => undefined);
    chains.set(site, tail);
    void tail.then(() => {
      if (chains.get(site) === tail) chains.delete(site);
    });
    return next;
  };

  const entryOf = (raw: unknown): Entry | undefined => {
    if (raw === undefined) return undefined;
    if (!isMap(raw)) throw new Error(PIN_STORE_CORRUPTED);
    return new Map(Object.entries(raw));
  };

  /** The entries of `sites`, in chunks; a missing site is absent from the answer; a malformed one is `bad`. */
  const readEntries = async (sites: readonly string[]): Promise<Map<string, Entry | 'bad'>> => {
    const out = new Map<string, Entry | 'bad'>();
    for (let i = 0; i < sites.length; i += READ_CHUNK) {
      const chunk = sites.slice(i, i + READ_CHUNK);
      const got = (await area.get(chunk.map(v2Key))) as Record<string, unknown>;
      for (const site of chunk) {
        const raw = got[v2Key(site)];
        if (raw === undefined) continue;
        out.set(site, isMap(raw) ? new Map(Object.entries(raw)) : 'bad');
      }
    }
    return out;
  };

  const readEntry = async (site: string): Promise<Entry | undefined> => {
    const key = v2Key(site);
    return entryOf(((await area.get(key)) as Record<string, unknown>)[key]);
  };

  /** The stored site keys, as sites. */
  const storedSites = async (): Promise<string[]> =>
    (await area.getKeys()).filter((k) => k.startsWith(STORAGE_KEYS.pinSitePrefix)).map((k) => k.slice(STORAGE_KEYS.pinSitePrefix.length));

  /**
   * The index, read once and checked against the stored site keys: a missing or malformed index is
   * rebuilt from the entries, a row with no entry is dropped and an entry with no row is counted
   * (an unreadable entry counts as a site with no pins: its key stays, and `get` on it fails open).
   * Written back when it changed.
   */
  const loadIndex = (): Promise<Ledger> => {
    if (ledger !== null) return Promise.resolve(ledger);
    loading ??= (async () => {
      try {
        const raw = ((await area.get(STORAGE_KEYS.pinIndex)) as Record<string, unknown>)[STORAGE_KEYS.pinIndex];
        const sites = await storedSites();
        const parsed = parseIndex(raw, limits);
        const l = parsed ?? new Ledger(limits);
        let changed = parsed === null && (raw !== undefined || sites.length > 0);
        const present = new Set(sites);
        for (const site of [...l.bySite.keys()]) {
          if (!present.has(site)) {
            l.set(site, null);
            changed = true;
          }
        }
        const uncounted = sites.filter((s) => l.get(s) === undefined);
        for (const [site, e] of await readEntries(uncounted)) {
          l.set(site, e === 'bad' ? { ...ZERO } : (measure(e) ?? { ...ZERO }));
          changed = true;
        }
        if (changed) await area.set({ [STORAGE_KEYS.pinIndex]: l.toIndex() });
        ledger = l;
        return l;
      } finally {
        loading = null;
      }
    })();
    return loading;
  };

  /** On a site's first use after start, its row is set from the entry just read (a row left counting too much heals). */
  const reconcile = (l: Ledger, site: string, entry: Entry | undefined): void => {
    if (checked.has(site)) return;
    if (checked.size >= MAX_CHECKED_SITES) checked.clear();
    checked.add(site);
    const real = entry === undefined ? null : (measure(entry) ?? null);
    if (!sameCount(l.get(site), real)) l.set(site, real);
  };

  const runMigration = async (): Promise<MigrationResult> => {
    const got = (await area.get(STORAGE_KEYS.pins)) as Record<string, unknown>;
    if (!Object.hasOwn(got, STORAGE_KEYS.pins)) return { migrated: 0, dropped: 0, discarded: false };
    const v1 = got[STORAGE_KEYS.pins];
    if (!isMap(v1)) {
      await area.remove(STORAGE_KEYS.pins);
      return { migrated: 0, dropped: 0, discarded: true };
    }
    let dropped = 0;
    let steps = 0;
    const pause = async (): Promise<void> => {
      if (++steps % MIGRATION_SLICE === 0) await yieldNow();
    };
    const best = new Map<string, { site: string; tool: string; p: PinnedDef; legacy: boolean }>();
    for (const [v1Key, value] of Object.entries(v1)) {
      await pause();
      const at = splitV1Key(v1Key);
      if (at === null || !isPinnedDef(value)) {
        dropped++;
        continue;
      }
      const id = `${at.site}|${at.tool}`;
      const had = best.get(id);
      // The plain key wins over its dotted twin; the twin is the same pin, not a lost one.
      if (had !== undefined && (!had.legacy || at.legacy)) continue;
      const key = pinKey(at.tool);
      best.set(id, { site: at.site, tool: key, p: storedPin(key, value, limits.perPinBytes), legacy: at.legacy });
    }
    const l = (await loadIndex()).clone();
    const existing = await readEntries([...new Set([...best.values()].map((c) => c.site))]);
    // Oldest first across every site, so the earliest trust-on-first-use pins are the ones kept.
    const order = [...best.values()].sort((a, b) => a.p.pinnedAt - b.p.pinnedAt || byText(a.site, b.site) || byText(a.tool, b.tool));
    const changed = new Map<string, Entry>();
    let migrated = 0;
    for (const c of order) {
      await pause();
      const had = existing.get(c.site);
      if (had === 'bad') {
        dropped++;
        continue;
      }
      const entry = changed.get(c.site) ?? new Map(had ?? []);
      // A crash between the write and the removal of pins.v1 left both: the per-site entry wins.
      if (entry.has(c.tool)) {
        migrated++;
        continue;
      }
      const next = countAfterPut(l.get(c.site), entry, c.tool, c.p);
      if (l.admit(c.site, next) !== 'stored') {
        dropped++;
        continue;
      }
      l.set(c.site, next);
      entry.set(c.tool, c.p);
      changed.set(c.site, entry);
      migrated++;
    }
    if (changed.size > 0) {
      const items: Record<string, unknown> = { [STORAGE_KEYS.pinIndex]: l.toIndex() };
      for (const [site, entry] of changed) items[v2Key(site)] = Object.fromEntries(entry);
      await area.set(items);
    }
    ledger = l;
    await area.remove(STORAGE_KEYS.pins);
    return { migrated, dropped, discarded: false };
  };

  const migrate = (): Promise<MigrationResult> => {
    if (migration !== null) return migration;
    const run = runMigration();
    migration = run;
    run.then(
      (r) => {
        try {
          opts.onMigrated?.(r);
        } catch {
          // the store does not depend on its listener
        }
      },
      () => {
        if (migration === run) migration = null;
      },
    );
    return run;
  };

  const writeIndex = (l: Ledger): Promise<void> => area.set({ [STORAGE_KEYS.pinIndex]: l.toIndex() });

  return {
    migrate,
    async get(site, tool) {
      await migrate();
      return pinIn(await readEntry(site), tool);
    },
    async snapshot(sites) {
      await migrate();
      const asked = [...new Set(sites)];
      const got = asked.length === 0 ? {} : ((await area.get(asked.map(v2Key))) as Record<string, unknown>);
      const entries = new Map<string, Entry | 'bad'>();
      for (const site of asked) {
        const raw = got[v2Key(site)];
        if (raw !== undefined) entries.set(site, isMap(raw) ? new Map(Object.entries(raw)) : 'bad');
      }
      return (site, tool) => {
        const e = entries.get(site);
        if (e === 'bad') throw new Error(PIN_STORE_CORRUPTED);
        return pinIn(e, tool);
      };
    },
    put(site, tool, p) {
      return onSite(site, async (): Promise<PutResult> => {
        await migrate();
        const l = await loadIndex();
        const entry = await readEntry(site);
        reconcile(l, site, entry);
        const key = pinKey(tool);
        const value = storedPin(key, p, limits.perPinBytes);
        const before = l.get(site);
        const next = countAfterPut(before, entry, key, value);
        const answer = l.admit(site, next);
        if (answer !== 'stored') return answer;
        // Reserved before the write, so puts for other sites cannot pass a cap together.
        l.set(site, next);
        const updated = new Map(entry ?? []);
        updated.set(key, value);
        try {
          await area.set({ [v2Key(site)]: Object.fromEntries(updated), [STORAGE_KEYS.pinIndex]: l.toIndex() });
        } catch (e) {
          if (l.get(site) === next) l.set(site, before ?? null);
          throw e;
        }
        return 'stored';
      });
    },
    async list(site, limit) {
      await migrate();
      const max = listLimit(limit);
      if (site !== undefined) {
        const entry = await readEntry(site);
        return entry === undefined ? [] : viewsOf(site, entry).slice(0, max);
      }
      const sites = (await loadIndex()).summaries(undefined).map((s) => s.site);
      const out: PinView[] = [];
      for (let i = 0; i < sites.length && out.length < max; i += READ_CHUNK) {
        const chunk = sites.slice(i, i + READ_CHUNK);
        const entries = await readEntries(chunk);
        for (const s of chunk) {
          const e = entries.get(s);
          if (e === 'bad') throw new Error(PIN_STORE_CORRUPTED);
          if (e !== undefined) out.push(...viewsOf(s, e));
        }
      }
      return out.slice(0, max);
    },
    remove(site, tool) {
      return onSite(site, async (): Promise<number> => {
        await migrate();
        const l = await loadIndex();
        const entry = await readEntry(site);
        if (entry === undefined || entry.size === 0) {
          // A row left for a site with no entry (a removal cut short) is dropped now.
          if (l.get(site) !== undefined) {
            l.set(site, null);
            await writeIndex(l);
          }
          return 0;
        }
        reconcile(l, site, entry);
        const gone = tool === undefined ? entry.size : entry.has(tool) ? 1 : 0;
        if (gone === 0) return 0;
        const next = tool === undefined ? null : countAfterRemove(entry, tool);
        const before = l.get(site);
        if (next === null) {
          // The entry first: a failure after it leaves the index counting too much, never too little.
          await area.remove(v2Key(site));
          l.set(site, null);
          await writeIndex(l);
        } else {
          const rest = new Map(entry);
          rest.delete(tool!);
          l.set(site, next);
          try {
            await area.set({ [v2Key(site)]: Object.fromEntries(rest), [STORAGE_KEYS.pinIndex]: l.toIndex() });
          } catch (e) {
            if (l.get(site) === next) l.set(site, before ?? null);
            throw e;
          }
        }
        return gone;
      });
    },
    removeAll() {
      const run = Promise.all([...chains.values(), barrier]).then(async (): Promise<number> => {
        await migrate();
        const l = await loadIndex();
        const sites = [...new Set([...l.bySite.keys(), ...(await storedSites())])];
        // What was really stored, not the ledger (which may still count a row left behind).
        let removed = 0;
        for (let i = 0; i < sites.length; i += READ_CHUNK) {
          const chunk = sites.slice(i, i + READ_CHUNK).map(v2Key);
          const got = (await area.get(chunk)) as Record<string, unknown>;
          for (const k of chunk) {
            const raw = got[k];
            if (isMap(raw)) removed += Object.values(raw).filter(isPinnedDef).length;
          }
          await area.remove(chunk);
        }
        l.clear();
        await writeIndex(l);
        return removed;
      });
      barrier = run.catch(() => undefined);
      return run;
    },
    async sites(limit, match) {
      await migrate();
      return (await loadIndex()).summaries(limit, match);
    },
  };
}

/** Pins in memory, with the same caps and the same cut (sizes: UTF-8 bytes of each site's entry's JSON). */
export function memoryPinStore(limits: PinLimits = PIN_LIMITS): PinStore {
  const entries = new Map<string, Map<string, PinnedDef>>();
  const ledger = new Ledger(limits);
  return {
    async get(site, tool) {
      const p = entries.get(site)?.get(pinKey(tool));
      return p ? structuredClone(p) : null;
    },
    async snapshot(sites) {
      const copy = new Map(sites.map((s) => [s, structuredClone(entries.get(s))] as const));
      return (site, tool) => copy.get(site)?.get(pinKey(tool)) ?? null;
    },
    async put(site, tool, p) {
      const key = pinKey(tool);
      const value = structuredClone(storedPin(key, p, limits.perPinBytes));
      const entry = entries.get(site);
      const next = countAfterPut(ledger.get(site), entry, key, value);
      const answer = ledger.admit(site, next);
      if (answer !== 'stored') return answer;
      ledger.set(site, next);
      if (entry === undefined) entries.set(site, new Map([[key, value]]));
      else entry.set(key, value);
      return 'stored';
    },
    async list(site, limit) {
      const sites = site === undefined ? [...entries.keys()].sort(byText) : [site];
      return sites.flatMap((s) => viewsOf(s, entries.get(s) ?? new Map())).slice(0, listLimit(limit));
    },
    async remove(site, tool) {
      const entry = entries.get(site);
      if (entry === undefined) return 0;
      const gone = tool === undefined ? entry.size : entry.has(tool) ? 1 : 0;
      if (gone === 0) return 0;
      const next = tool === undefined ? null : countAfterRemove(entry, tool);
      if (next === null) entries.delete(site);
      else entry.delete(tool!);
      ledger.set(site, next);
      return gone;
    },
    async removeAll() {
      let removed = 0;
      for (const e of entries.values()) removed += e.size;
      entries.clear();
      ledger.clear();
      return removed;
    },
    async sites(limit, match) {
      return ledger.summaries(limit, match);
    },
  };
}
