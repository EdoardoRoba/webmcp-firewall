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
  isOn(host: string): Promise<boolean>;
  set(host: string, on: boolean): Promise<void>;
  /** The hosts whose switch is on, sorted. */
  list(): Promise<string[]>;
}

type HostIds = Record<string, number>;

/**
 * Rule ids are kept per host under `STORAGE_KEYS.killSwitch` (`{ [host]: id }`). Hosts are compared
 * lowercased. Operations run one at a time; a failed rule update rejects and stores nothing.
 */
export function dnrKillSwitch(dnr: typeof chrome.declarativeNetRequest, area: chrome.storage.StorageArea): KillSwitch {
  const read = async (): Promise<HostIds> => {
    const got = (await area.get(STORAGE_KEYS.killSwitch)) as Record<string, unknown>;
    const v = got[STORAGE_KEYS.killSwitch];
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as HostIds) : {};
  };
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(op: () => Promise<T>): Promise<T> => {
    const next = queue.then(op);
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    async isOn(host) {
      return Object.hasOwn(await read(), host.toLowerCase());
    },
    async list() {
      return Object.keys(await read()).sort();
    },
    set(host, on) {
      const h = host.toLowerCase();
      return serial(async () => {
        const ids = await read();
        if (on) {
          let id = Object.hasOwn(ids, h) ? ids[h] : undefined;
          if (id === undefined) {
            const taken = (await dnr.getDynamicRules()).map((r) => r.id).concat(Object.values(ids));
            id = Math.max(0, ...taken) + 1;
          }
          await dnr.updateDynamicRules({ removeRuleIds: [id], addRules: [killSwitchRule(h, id)] });
          await area.set({ [STORAGE_KEYS.killSwitch]: { ...ids, [h]: id } });
        } else {
          if (!Object.hasOwn(ids, h)) return;
          await dnr.updateDynamicRules({ removeRuleIds: [ids[h]!] });
          const rest = { ...ids };
          delete rest[h];
          await area.set({ [STORAGE_KEYS.killSwitch]: rest });
        }
      });
    },
  };
}
