/**
 * Per-site kill switch (spec §5): a dynamic `declarativeNetRequest` rule appends
 * `Permissions-Policy: tools=()` to the site's main-frame and sub-frame responses, so the site
 * exposes no WebMCP tools at all (spike Q4). Takes effect on the next load.
 */
import { STORAGE_KEYS } from '../shared/constants';

export function killSwitchRule(host: string, id: number): chrome.declarativeNetRequest.Rule {
  return {
    id,
    priority: 1,
    action: { type: 'modifyHeaders', responseHeaders: [{ header: 'Permissions-Policy', operation: 'append', value: 'tools=()' }] },
    condition: { requestDomains: [host], resourceTypes: ['main_frame', 'sub_frame'] },
  };
}

export interface KillSwitch {
  /**
   * Whether the host's tools are switched off: its own switch or a parent host's is on (the rule's
   * `requestDomains` also match subdomains; a stored `h.` counts as `h`). See `coveringHost`.
   */
  isOn(host: string): Promise<boolean>;
  /** Sets the host's switch; resolves whether its on/off state changed (a turn-off that removed nothing is no change). */
  set(host: string, on: boolean): Promise<boolean>;
  /** The hosts whose switch is on, plain (no trailing dot), each once, sorted. */
  list(): Promise<string[]>;
}

type HostIds = Record<string, number>;

/** A host as the kill switch keeps it: lower-cased, one trailing dot dropped (`example.test.` is `example.test`). */
export function plainHost(h: string): string {
  const l = h.toLowerCase();
  return l.length > 1 && l.endsWith('.') ? l.slice(0, -1) : l;
}

/** A host as the kill switch takes it: what `new URL` gives as a hostname, at most 253 characters, no port. */
export function isHost(h: string): boolean {
  if (h.length === 0 || h.length > 253) return false;
  try {
    const u = new URL(`http://${h}/`);
    return u.hostname === h && u.port === '' && u.username === '' && u.password === '';
  } catch {
    return false;
  }
}

const IPV4 = /^[\d.]+$/;

/**
 * The switched-off host that covers `host`: the host itself if its switch is on, else its nearest
 * parent host whose switch is on (the kill-switch rule's `requestDomains` match the host and every
 * subdomain of it), else null. Hosts compare as `plainHost`. An IP address has no parent hosts.
 */
export function coveringHost(host: string, on: Iterable<string>): string | null {
  const h = plainHost(host);
  if (h === '') return null;
  const set = new Set<string>();
  for (const o of on) set.add(plainHost(o));
  if (set.has(h)) return h;
  if (h.startsWith('[') || IPV4.test(h)) return null;
  for (let i = h.indexOf('.'); i >= 0; i = h.indexOf('.', i + 1)) {
    const parent = h.slice(i + 1);
    if (parent !== '' && set.has(parent)) return parent;
  }
  return null;
}

/**
 * Rule ids are kept per host under `STORAGE_KEYS.killSwitch` (`{ [host]: id }`). Hosts are compared
 * as `plainHost`: milestone 1 could store a dotted host (`example.test.`, from a page at
 * `https://example.test./`); it reads as its plain host, a turn-off removes every stored form
 * (and its rule), and a turn-on stores the plain form only. Operations run one at a time; a failed
 * rule update rejects and stores nothing.
 */
export function dnrKillSwitch(dnr: typeof chrome.declarativeNetRequest, area: chrome.storage.StorageArea): KillSwitch {
  const read = async (): Promise<HostIds> => {
    const got = (await area.get(STORAGE_KEYS.killSwitch)) as Record<string, unknown>;
    const v = got[STORAGE_KEYS.killSwitch];
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as HostIds) : {};
  };
  /** The stored keys that are `host` in any form. */
  const formsOf = (ids: HostIds, host: string): string[] => Object.keys(ids).filter((k) => plainHost(k) === host);
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(op: () => Promise<T>): Promise<T> => {
    const next = queue.then(op);
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    async isOn(host) {
      return coveringHost(host, Object.keys(await read())) !== null;
    },
    async list() {
      return [...new Set(Object.keys(await read()).map(plainHost))].sort();
    },
    set(host, on) {
      const h = plainHost(host);
      return serial(async () => {
        const ids = await read();
        const forms = formsOf(ids, h);
        const rest: HostIds = {};
        for (const [k, id] of Object.entries(ids)) if (!forms.includes(k)) rest[k] = id;
        const formIds = forms.map((k) => ids[k]!);
        if (on) {
          let id = Object.hasOwn(ids, h) ? ids[h] : undefined;
          if (id === undefined) {
            const taken = (await dnr.getDynamicRules()).map((r) => r.id).concat(Object.values(ids));
            id = Math.max(0, ...taken) + 1;
          }
          await dnr.updateDynamicRules({ removeRuleIds: [...new Set([id, ...formIds])], addRules: [killSwitchRule(h, id)] });
          await area.set({ [STORAGE_KEYS.killSwitch]: { ...rest, [h]: id } });
          return forms.length === 0;
        }
        if (forms.length === 0) return false;
        await dnr.updateDynamicRules({ removeRuleIds: formIds });
        await area.set({ [STORAGE_KEYS.killSwitch]: rest });
        return true;
      });
    },
  };
}
