/**
 * Per-site kill switch (spec §5): a dynamic `declarativeNetRequest` rule appends
 * `Permissions-Policy: tools=()` to the site's main-frame and sub-frame responses, so the site
 * exposes no WebMCP tools at all (spike Q4). Takes effect on the next load.
 *
 * Two owners, kept apart: the person's switches (one rule per host, ids kept in local storage) and
 * the organization's kill-switch sites (spec §8 `killSwitchSites`: ONE rule, id
 * POLICY_KILL_SWITCH_RULE_ID, every host in its `requestDomains`). Dynamic rules persist across
 * browser restarts, so the installed policy rule is the truth about what the organization has
 * switched off: `isOn`, `list` and `hosts` read it back from Chrome, never from the policy.
 */
import { STORAGE_KEYS } from '../shared/constants';

/** The organization's one kill-switch rule. The person's ids never take it (see `dnrKillSwitch`). */
export const POLICY_KILL_SWITCH_RULE_ID = 1_000_000;
/**
 * The person's switches at most, counted as installed dynamic rules other than the organization's
 * (a host stored in two forms, or a rule no stored entry names, takes room too). `modifyHeaders` rules count against Chrome's limit of unsafe
 * dynamic rules (`MAX_NUMBER_OF_UNSAFE_DYNAMIC_RULES`, 5,000): this cap leaves room for the
 * organization's rule, so a long history of the person's switches can never keep it out.
 */
export const MAX_PERSON_KILL_SWITCHES = 4_990;

/** `set(host, true)` for a new host when the person's rules already number MAX_PERSON_KILL_SWITCHES. */
export class KillSwitchFullError extends Error {
  constructor() {
    super(`at most ${MAX_PERSON_KILL_SWITCHES} kill switches`);
    this.name = 'KillSwitchFullError';
  }
}

function ruleFor(requestDomains: string[], id: number): chrome.declarativeNetRequest.Rule {
  return {
    id,
    priority: 1,
    action: { type: 'modifyHeaders', responseHeaders: [{ header: 'Permissions-Policy', operation: 'append', value: 'tools=()' }] },
    condition: { requestDomains, resourceTypes: ['main_frame', 'sub_frame'] },
  };
}

/** One of the person's switches. */
export function killSwitchRule(host: string, id: number): chrome.declarativeNetRequest.Rule {
  return ruleFor([host], id);
}

/** The organization's rule: id POLICY_KILL_SWITCH_RULE_ID, every host in `requestDomains` (which also match subdomains). */
export function policyKillSwitchRule(hosts: readonly string[]): chrome.declarativeNetRequest.Rule {
  return ruleFor([...hosts], POLICY_KILL_SWITCH_RULE_ID);
}

/** Who has switched hosts off: the person, and the organization (its installed rule). Each list plain, each host once, sorted. */
export interface KillSwitchHosts {
  person: string[];
  policy: string[];
}

/** What `setPolicyHosts` did. Never a rejection. */
export interface PolicyApplyResult {
  /** What was meant to be installed is installed (read back); false: Chrome refused the update, or holds something else. */
  ok: boolean;
  /** The organization's hosts as installed after the attempt (read back), or null when they could not be read. */
  applied: string[] | null;
  /** Hosts left in the rule that `hosts` no longer names, because `mayShrink` said no (a removal waits for a confirmed read). */
  kept: string[];
}

export interface KillSwitch {
  /**
   * Whether the host's tools are switched off: by the person's switch for it or a parent host, or
   * by the organization's installed rule for it or a parent host (`requestDomains` also match
   * subdomains; a stored `h.` counts as `h`). See `coveringHost`.
   */
  isOn(host: string): Promise<boolean>;
  /**
   * Sets the PERSON's switch for the host (never the organization's rule); resolves whether its
   * on/off state changed (a turn-off that removed nothing is no change). Rejects with
   * `KillSwitchFullError` for a new host past MAX_PERSON_KILL_SWITCHES.
   */
  set(host: string, on: boolean): Promise<boolean>;
  /** Every host switched off, the person's and the organization's installed ones together: plain, each once, sorted. */
  list(): Promise<string[]>;
  /** The person's hosts and the organization's installed hosts, apart. */
  hosts(): Promise<KillSwitchHosts>;
  /** The organization's hosts as the installed rule holds them (read back from Chrome): plain, each once, sorted. */
  policyHosts(): Promise<string[]>;
  /**
   * Makes the organization's rule hold `hosts` (`[]`: no rule), in ONE `updateDynamicRules` call
   * (remove and add together, so a worker stopped in between leaves the old rule or the new one,
   * never none). Adding hosts is always done. A change that would take a host out of the installed
   * rule is done only when `mayShrink()` answers true; it is called synchronously right before the
   * update call, after every await (so its answer holds for the update); otherwise the hosts already installed stay
   * (`kept`) and only the new ones are added. Runs in turn with the person's changes. Never rejects.
   */
  setPolicyHosts(hosts: readonly string[], mayShrink: () => boolean): Promise<PolicyApplyResult>;
  /** The last `setPolicyHosts` of this worker did not install what it meant to (false before any). */
  policyApplyFailed(): boolean;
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
 * The one covering rule for the person's switches and the organization's hosts alike.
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

/** Plain, each once, sorted. */
export function plainHosts(hosts: Iterable<string>): string[] {
  const out = new Set<string>();
  for (const h of hosts) if (typeof h === 'string') out.add(plainHost(h));
  return [...out].sort();
}

const sameList = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** A stored id the person may own: a positive whole number that is not the organization's rule. */
const personId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v !== POLICY_KILL_SWITCH_RULE_ID;

/**
 * Rule ids of the person's switches are kept per host under `STORAGE_KEYS.killSwitch`
 * (`{ [host]: id }`). Hosts are compared as `plainHost`: milestone 1 could store a dotted host
 * (`example.test.`, from a page at `https://example.test./`); it reads as its plain host, a
 * turn-off removes every stored form (and its rule), and a turn-on stores the plain form only. A
 * new id is `max(taken) + 1` over every dynamic rule and stored id, skipping
 * POLICY_KILL_SWITCH_RULE_ID; a stored entry with that id (or any id that is not a positive whole
 * number) is not the person's and is ignored, so no operation of the person's ever removes or
 * replaces the organization's rule. Operations (the person's and `setPolicyHosts`) run one at a
 * time; a failed rule update of the person's rejects and stores nothing.
 */
export function dnrKillSwitch(dnr: typeof chrome.declarativeNetRequest, area: chrome.storage.StorageArea): KillSwitch {
  const read = async (): Promise<HostIds> => {
    const got = (await area.get(STORAGE_KEYS.killSwitch)) as Record<string, unknown>;
    const v = got[STORAGE_KEYS.killSwitch];
    if (typeof v !== 'object' || v === null || Array.isArray(v)) return {};
    const ids: HostIds = {};
    for (const [k, id] of Object.entries(v as Record<string, unknown>)) if (personId(id)) ids[k] = id;
    return ids;
  };
  const policyHosts = async (): Promise<string[]> => {
    const rules = await dnr.getDynamicRules({ ruleIds: [POLICY_KILL_SWITCH_RULE_ID] });
    const rule = rules.find((r) => r.id === POLICY_KILL_SWITCH_RULE_ID);
    return rule === undefined ? [] : plainHosts(rule.condition.requestDomains ?? []);
  };
  const hosts = async (): Promise<KillSwitchHosts> => {
    const [ids, policy] = await Promise.all([read(), policyHosts()]);
    return { person: plainHosts(Object.keys(ids)), policy };
  };
  /** The stored keys that are `host` in any form. */
  const formsOf = (ids: HostIds, host: string): string[] => Object.keys(ids).filter((k) => plainHost(k) === host);
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(op: () => Promise<T>): Promise<T> => {
    const next = queue.then(op);
    queue = next.catch(() => undefined);
    return next;
  };
  let applyFailed = false;
  return {
    async isOn(host) {
      const h = await hosts();
      return coveringHost(host, [...h.person, ...h.policy]) !== null;
    },
    async list() {
      const h = await hosts();
      return plainHosts([...h.person, ...h.policy]);
    },
    hosts,
    policyHosts,
    policyApplyFailed: () => applyFailed,
    setPolicyHosts(wanted, mayShrink) {
      const want = plainHosts(wanted);
      return serial(async (): Promise<PolicyApplyResult> => {
        let current: string[];
        try {
          current = await policyHosts();
        } catch {
          applyFailed = true;
          return { ok: false, applied: null, kept: [] };
        }
        const keep = current.filter((h) => !want.includes(h));
        // No await between this check and the update call: the answer holds for the update.
        let shrink = keep.length === 0;
        if (!shrink) {
          try {
            shrink = mayShrink() === true;
          } catch {
            shrink = false;
          }
        }
        const target = shrink ? want : plainHosts([...current, ...want]);
        const kept = shrink ? [] : keep;
        if (sameList(target, current)) {
          applyFailed = false;
          return { ok: true, applied: current, kept };
        }
        try {
          await dnr.updateDynamicRules({ removeRuleIds: [POLICY_KILL_SWITCH_RULE_ID], addRules: target.length > 0 ? [policyKillSwitchRule(target)] : [] });
        } catch {
          // Chrome applies an update whole or not at all: the rule that was installed stays.
          applyFailed = true;
          return { ok: false, applied: await policyHosts().catch(() => null), kept };
        }
        let applied: string[] | null;
        try {
          applied = await policyHosts();
        } catch {
          applied = null;
        }
        applyFailed = applied === null || !sameList(applied, target);
        return { ok: !applyFailed, applied, kept };
      });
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
            const installed = await dnr.getDynamicRules();
            // E5: Chrome caps rules, not hosts, so the cap counts every rule but the organization's
            // (a host stored in two forms has two, a rule no entry names still takes room).
            if (forms.length === 0 && installed.filter((r) => r.id !== POLICY_KILL_SWITCH_RULE_ID).length >= MAX_PERSON_KILL_SWITCHES) throw new KillSwitchFullError();
            const taken = installed.map((r) => r.id).concat(Object.values(ids));
            id = Math.max(0, ...taken) + 1;
            if (id === POLICY_KILL_SWITCH_RULE_ID) id++;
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
