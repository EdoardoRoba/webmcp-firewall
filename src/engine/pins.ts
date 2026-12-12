/**
 * Tool pinning, trust on first use, per (site, tool name). Spec §6: the pin hash covers the
 * definition the page registered (the original description, before directive stripping) and the
 * origin of the script that registered it, so a redeploy with new hashed bundle names keeps the pin.
 *
 * Store layout (milestone 3): one `chrome.storage` entry per site (`pins.v2:<site>`, a map tool ->
 * PinnedDef) and one small index (`pins.v2.index`, per site its pin count, the JSON length of its
 * entry and its latest `pinnedAt`). A call reads only its own site's entry. The store is capped
 * per site, per registrable domain (eTLD+1, so one website cannot take the store through its
 * subdomains) and in all (PIN_LIMITS). Past a cap a new pin is not stored (`put` answers
 * `site-full` or `store-full`); an existing pin is never dropped to make room, so a page can only
 * fill its own site's and its own domain's share.
 *
 * Store calls never throw synchronously: a storage failure is a rejected promise, which the engine
 * turns into fail-open for that call. A failure is never remembered: the next call tries again.
 */
import { markedCanonicalJson } from '../shared/canonical';
import { STORAGE_KEYS } from '../shared/constants';
import type { ToolSnapshot } from '../shared/types';
import { plainSiteKey } from './rules';
import { registrableDomain } from './site';

export interface PinnedDef {
  hash: string;
  tool: ToolSnapshot;
  ownerOrigin: string | null;
  pinnedAt: number;
}

/** A pin as an extension page lists it: no definition, no hash. `tool` and `ownerOrigin` come from pages. */
export interface PinView {
  site: string;
  tool: string;
  ownerOrigin: string | null;
  pinnedAt: number;
}

/**
 * The caps. `perSiteChars`, `perDomainChars` and `totalChars` count the JSON length of the site
 * entries. A registrable domain (eTLD+1; an IP address or `localhost` is its own) holds at most
 * `perDomainSites` sites, `perDomainPins` pins and `perDomainChars` characters, so one domain takes
 * at most 5% of the sites and 10% of the pins of the whole store.
 */
export interface PinLimits {
  readonly perSite: number;
  readonly perSiteChars: number;
  readonly perDomainSites: number;
  readonly perDomainPins: number;
  readonly perDomainChars: number;
  readonly sites: number;
  readonly total: number;
  readonly totalChars: number;
}

export const PIN_LIMITS: PinLimits = Object.freeze({
  perSite: 200,
  perSiteChars: 1_048_576,
  perDomainSites: 100,
  perDomainPins: 1000,
  perDomainChars: 4_194_304,
  sites: 2000,
  total: 10_000,
  totalChars: 33_554_432,
});

/** `site-full`: the site's or its registrable domain's share is used up; `store-full`: the whole store's. */
export type PutResult = 'stored' | 'site-full' | 'store-full';

export interface PinSiteSummary {
  site: string;
  count: number;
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
  /** Stores the pin unless a cap is reached; an existing pin of the tool is replaced. */
  put(site: string, tool: string, p: PinnedDef): Promise<PutResult>;
  /** The pins of `site` (every site when not given), sorted by site then tool, at most `limit`. */
  list(site?: string, limit?: number): Promise<PinView[]>;
  /**
   * Removes the pin of `tool` on `site`, or every pin of `site` when no tool is named; resolves to how
   * many were removed. The tool's next registration is pinned again (trust on first use).
   */
  remove(site: string, tool?: string): Promise<number>;
  /** Per site, how many pins and the latest `pinnedAt`: from the index only, sorted by site, at most `limit`. */
  sites(limit?: number): Promise<PinSiteSummary[]>;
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

/** A stored pin with the owner reduced to its origin, so stored pins never hold a script path. */
function normalised(p: PinnedDef): PinnedDef {
  return { ...p, ownerOrigin: toOrigin(p.ownerOrigin) };
}

/** One site's pins, tool -> stored value. A Map, so a tool named `__proto__` is an ordinary key. */
type Entry = Map<string, unknown>;

const listLimit = (limit: number | undefined): number => (limit === undefined ? PIN_LIST_DEFAULT_LIMIT : Number.isSafeInteger(limit) && limit > 0 ? limit : 0);
const byText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** The listed pins of one site's entry, sorted by tool; values that are not pins are left out. */
function viewsOf(site: string, entry: Entry): PinView[] {
  const out: PinView[] = [];
  for (const [tool, v] of entry) if (isPinnedDef(v)) out.push({ site, tool, ownerOrigin: v.ownerOrigin, pinnedAt: v.pinnedAt });
  return out.sort((a, b) => byText(a.tool, b.tool));
}

/** The pin of `tool` in an entry; throws on a malformed pin. */
function pinIn(entry: Entry | undefined, tool: string): PinnedDef | null {
  if (entry === undefined || !entry.has(tool)) return null;
  const p = entry.get(tool);
  if (!isPinnedDef(p)) throw new Error(PIN_STORE_CORRUPTED);
  return p;
}

// ---- counting -------------------------------------------------------------------------------------

/** What the index keeps per site. `chars`: the JSON length of the site's entry. */
interface SiteCount {
  n: number;
  chars: number;
  last: number;
}

/** The JSON length one (tool, pin) pair adds inside its entry, without the comma between pairs. */
const pairChars = (tool: string, value: unknown): number => JSON.stringify(tool).length + 1 + (JSON.stringify(value)?.length ?? 0);

/** The count of a whole entry (when the index has to be rebuilt). */
function measure(entry: Entry): SiteCount {
  let chars = 2;
  let last = 0;
  for (const [tool, v] of entry) {
    chars += pairChars(tool, v);
    if (isPinnedDef(v)) last = Math.max(last, v.pinnedAt);
  }
  if (entry.size > 1) chars += entry.size - 1;
  return { n: entry.size, chars: entry.size === 0 ? 0 : chars, last };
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
  chars: number;
}

/**
 * The index in memory: per site its count, and the per-domain and whole-store totals derived from
 * it. `admit` checks a site's new count against every cap; `set` applies it. A measure that does
 * not grow is never refused (a smaller replacement always fits).
 */
class Ledger {
  readonly bySite = new Map<string, SiteCount>();
  private readonly domains = new Map<string, Totals>();
  private readonly domainOf = new Map<string, string>();
  private readonly all: Totals = { sites: 0, n: 0, chars: 0 };

  constructor(readonly limits: PinLimits) {}

  clone(): Ledger {
    const l = new Ledger(this.limits);
    for (const [site, c] of this.bySite) l.set(site, { ...c });
    return l;
  }

  get(site: string): SiteCount | undefined {
    return this.bySite.get(site);
  }

  private domain(site: string): string {
    let d = this.domainOf.get(site);
    if (d === undefined) {
      d = pinDomain(site);
      this.domainOf.set(site, d);
    }
    return d;
  }

  admit(site: string, next: SiteCount): PutResult {
    const lim = this.limits;
    const before = this.bySite.get(site) ?? { n: 0, chars: 0, last: 0 };
    const newSite = this.bySite.has(site) ? 0 : 1;
    const dn = next.n - before.n;
    const dc = next.chars - before.chars;
    const over = (value: number, delta: number, cap: number): boolean => delta > 0 && value + delta > cap;
    const dom = this.domains.get(this.domain(site)) ?? { sites: 0, n: 0, chars: 0 };
    if (over(before.n, dn, lim.perSite) || over(before.chars, dc, lim.perSiteChars)) return 'site-full';
    if (over(dom.sites, newSite, lim.perDomainSites) || over(dom.n, dn, lim.perDomainPins) || over(dom.chars, dc, lim.perDomainChars)) return 'site-full';
    if (over(this.all.sites, newSite, lim.sites) || over(this.all.n, dn, lim.total) || over(this.all.chars, dc, lim.totalChars)) return 'store-full';
    return 'stored';
  }

  /** Sets (or, with null, removes) a site's count, keeping the totals in step. */
  set(site: string, next: SiteCount | null): void {
    const before = this.bySite.get(site);
    const d = this.domain(site);
    const dom = this.domains.get(d) ?? { sites: 0, n: 0, chars: 0 };
    const add = (c: SiteCount, sign: 1 | -1): void => {
      for (const t of [dom, this.all]) {
        t.sites += sign;
        t.n += sign * c.n;
        t.chars += sign * c.chars;
      }
    };
    if (before !== undefined) add(before, -1);
    if (next === null) this.bySite.delete(site);
    else {
      this.bySite.set(site, next);
      add(next, 1);
    }
    if (dom.sites === 0) this.domains.delete(d);
    else this.domains.set(d, dom);
  }

  /** The stored form of the index. */
  toIndex(): Record<string, SiteCount> {
    return Object.fromEntries([...this.bySite].map(([s, c]) => [s, { n: c.n, chars: c.chars, last: c.last }]));
  }

  summaries(limit: number | undefined): PinSiteSummary[] {
    const sites = [...this.bySite.keys()].sort(byText);
    const max = limit === undefined ? sites.length : Number.isSafeInteger(limit) && limit > 0 ? limit : 0;
    return sites.slice(0, max).map((site) => {
      const c = this.bySite.get(site)!;
      return { site, count: c.n, lastPinnedAt: c.last };
    });
  }
}

const isCount = (v: unknown): v is SiteCount => {
  if (!isMap(v)) return false;
  const ok = (x: unknown): boolean => typeof x === 'number' && Number.isFinite(x) && x >= 0;
  return ok(v.n) && ok(v.chars) && ok(v.last);
};

/** The stored index as a ledger, or null when it is not a well-formed index. */
function parseIndex(raw: unknown, limits: PinLimits): Ledger | null {
  if (!isMap(raw)) return null;
  const l = new Ledger(limits);
  for (const [site, c] of Object.entries(raw)) {
    if (!isCount(c)) return null;
    l.set(site, { n: c.n, chars: c.chars, last: c.last });
  }
  return l;
}

/**
 * The new count of a site after putting (tool, pin) into `entry` (absent: an empty entry), with
 * `before` the site's count in the ledger.
 */
function countAfterPut(before: SiteCount | undefined, entry: Entry | undefined, tool: string, value: PinnedDef): SiteCount {
  const base = before ?? (entry !== undefined && entry.size > 0 ? measure(entry) : { n: 0, chars: 0, last: 0 });
  const pair = pairChars(tool, value);
  const last = Math.max(base.last, value.pinnedAt);
  if (entry !== undefined && entry.has(tool)) return { n: base.n, chars: base.chars + pair - pairChars(tool, entry.get(tool)), last };
  return { n: base.n + 1, chars: base.n === 0 ? 2 + pair : base.chars + 1 + pair, last };
}

/** The new count of a site after removing `tool` from it (entry as before the removal). Null: the site is empty. */
function countAfterRemove(entry: Entry, tool: string): SiteCount | null {
  const rest = new Map(entry);
  rest.delete(tool);
  return rest.size === 0 ? null : measure(rest);
}

// ---- stores ---------------------------------------------------------------------------------------

const v2Key = (site: string): string => STORAGE_KEYS.pinSitePrefix + site;
/** Site entries read per `area.get` when many are read (rebuild, migration, list of every site). */
const READ_CHUNK = 100;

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

  const onSite = <T>(site: string, work: () => Promise<T>): Promise<T> => {
    const next = (chains.get(site) ?? Promise.resolve()).then(work);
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

  /** The index, read once; a missing or malformed one is rebuilt from the site entries (and written). */
  const loadIndex = (): Promise<Ledger> => {
    if (ledger !== null) return Promise.resolve(ledger);
    loading ??= (async () => {
      try {
        const raw = ((await area.get(STORAGE_KEYS.pinIndex)) as Record<string, unknown>)[STORAGE_KEYS.pinIndex];
        let l = parseIndex(raw, limits);
        if (l === null) {
          l = new Ledger(limits);
          const sites = (await area.getKeys()).filter((k) => k.startsWith(STORAGE_KEYS.pinSitePrefix)).map((k) => k.slice(STORAGE_KEYS.pinSitePrefix.length));
          for (const [site, e] of await readEntries(sites)) {
            // An unreadable entry counts as a site with no pins (its key stays; `get` on it fails open).
            l.set(site, e === 'bad' ? { n: 0, chars: 0, last: 0 } : measure(e));
          }
          if (raw !== undefined || sites.length > 0) await area.set({ [STORAGE_KEYS.pinIndex]: l.toIndex() });
        }
        ledger = l;
        return l;
      } finally {
        loading = null;
      }
    })();
    return loading;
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
    const best = new Map<string, { site: string; tool: string; p: PinnedDef; legacy: boolean }>();
    for (const [key, value] of Object.entries(v1)) {
      const at = splitV1Key(key);
      if (at === null || !isPinnedDef(value)) {
        dropped++;
        continue;
      }
      const id = `${at.site}|${at.tool}`;
      const had = best.get(id);
      // The plain key wins over its dotted twin; the twin is the same pin, not a lost one.
      if (had !== undefined && (!had.legacy || at.legacy)) continue;
      best.set(id, { site: at.site, tool: at.tool, p: normalised(value), legacy: at.legacy });
    }
    const l = (await loadIndex()).clone();
    const existing = await readEntries([...new Set([...best.values()].map((c) => c.site))]);
    // Oldest first across every site, so the earliest trust-on-first-use pins are the ones kept.
    const order = [...best.values()].sort((a, b) => a.p.pinnedAt - b.p.pinnedAt || byText(a.site, b.site) || byText(a.tool, b.tool));
    const changed = new Map<string, Entry>();
    let migrated = 0;
    for (const c of order) {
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
        const value = normalised(p);
        const before = l.get(site);
        const next = countAfterPut(before, entry, tool, value);
        const answer = l.admit(site, next);
        if (answer !== 'stored') return answer;
        // Reserved before the write, so puts for other sites cannot pass a cap together.
        l.set(site, next);
        const updated = new Map(entry ?? []);
        updated.set(tool, value);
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
        if (entry === undefined || entry.size === 0) return 0;
        const gone = tool === undefined ? entry.size : entry.has(tool) ? 1 : 0;
        if (gone === 0) return 0;
        const next = tool === undefined ? null : countAfterRemove(entry, tool);
        const before = l.get(site);
        if (next === null) {
          // The entry first: a failure after it leaves the index counting too much, never too little.
          await area.remove(v2Key(site));
          l.set(site, null);
          await area.set({ [STORAGE_KEYS.pinIndex]: l.toIndex() });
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
    async sites(limit) {
      await migrate();
      return (await loadIndex()).summaries(limit);
    },
  };
}

/** Pins in memory, with the same caps (chars: the JSON length of each site's entry). */
export function memoryPinStore(limits: PinLimits = PIN_LIMITS): PinStore {
  const entries = new Map<string, Map<string, PinnedDef>>();
  const ledger = new Ledger(limits);
  return {
    async get(site, tool) {
      const p = entries.get(site)?.get(tool);
      return p ? structuredClone(p) : null;
    },
    async snapshot(sites) {
      const copy = new Map(sites.map((s) => [s, structuredClone(entries.get(s))] as const));
      return (site, tool) => copy.get(site)?.get(tool) ?? null;
    },
    async put(site, tool, p) {
      const value = structuredClone(normalised(p));
      const entry = entries.get(site);
      const next = countAfterPut(ledger.get(site), entry, tool, value);
      const answer = ledger.admit(site, next);
      if (answer !== 'stored') return answer;
      ledger.set(site, next);
      if (entry === undefined) entries.set(site, new Map([[tool, value]]));
      else entry.set(tool, value);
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
    async sites(limit) {
      return ledger.summaries(limit);
    },
  };
}
