import { describe, expect, it } from 'vitest';
import { dnrKillSwitch, killSwitchRule } from '../../src/engine/killswitch';
import { STORAGE_KEYS } from '../../src/shared/constants';
import { fakeStorageArea } from '../helpers/fake-chrome';

type Rule = chrome.declarativeNetRequest.Rule;

function fakeDnr(initial: Rule[] = []) {
  let rules: Rule[] = structuredClone(initial);
  const calls: chrome.declarativeNetRequest.UpdateRuleOptions[] = [];
  const dnr = {
    async getDynamicRules() {
      return structuredClone(rules);
    },
    async updateDynamicRules(o: chrome.declarativeNetRequest.UpdateRuleOptions) {
      calls.push(structuredClone(o));
      const remove = new Set(o.removeRuleIds ?? []);
      rules = rules.filter((r) => !remove.has(r.id));
      for (const r of o.addRules ?? []) {
        if (rules.some((x) => x.id === r.id)) throw new Error(`duplicate id ${r.id}`);
        rules.push(structuredClone(r));
      }
    },
  };
  return { dnr: dnr as unknown as typeof chrome.declarativeNetRequest, rules: () => rules, calls };
}

describe('killSwitchRule', () => {
  it('appends Permissions-Policy tools=() to main and sub frames of the host', () => {
    expect(killSwitchRule('localhost', 4)).toEqual({
      id: 4,
      priority: 1,
      action: { type: 'modifyHeaders', responseHeaders: [{ header: 'Permissions-Policy', operation: 'append', value: 'tools=()' }] },
      condition: { requestDomains: ['localhost'], resourceTypes: ['main_frame', 'sub_frame'] },
    });
  });
});

describe('dnrKillSwitch', () => {
  it('set(host, true) twice adds one rule', async () => {
    const d = fakeDnr();
    const s = fakeStorageArea();
    const ks = dnrKillSwitch(d.dnr, s.area);
    await ks.set('localhost', true);
    await ks.set('localhost', true);
    expect(d.rules()).toEqual([killSwitchRule('localhost', 1)]);
    expect(await ks.isOn('localhost')).toBe(true);
    expect(s.data.get(STORAGE_KEYS.killSwitch)).toEqual({ localhost: 1 });
  });

  it('set(host, false) removes it', async () => {
    const d = fakeDnr();
    const s = fakeStorageArea();
    const ks = dnrKillSwitch(d.dnr, s.area);
    await ks.set('localhost', true);
    await ks.set('localhost', false);
    expect(d.rules()).toEqual([]);
    expect(await ks.isOn('localhost')).toBe(false);
    expect(s.data.get(STORAGE_KEYS.killSwitch)).toEqual({});
  });

  it('hosts get their own ids, never one already taken by a dynamic rule', async () => {
    const d = fakeDnr([killSwitchRule('other.invalid', 7)]);
    const s = fakeStorageArea();
    const ks = dnrKillSwitch(d.dnr, s.area);
    await Promise.all([ks.set('localhost', true), ks.set('127.0.0.1', true)]);
    expect(d.rules().map((r) => r.id).sort()).toEqual([7, 8, 9]);
    expect(await ks.isOn('127.0.0.1')).toBe(true);
    expect(await ks.isOn('example.test')).toBe(false);
  });

  it('list gives the hosts whose switch is on, sorted', async () => {
    const d = fakeDnr();
    const s = fakeStorageArea();
    const ks = dnrKillSwitch(d.dnr, s.area);
    expect(await ks.list()).toEqual([]);
    await ks.set('b.test', true);
    await ks.set('A.test', true);
    await ks.set('c.test', true);
    await ks.set('c.test', false);
    expect(await ks.list()).toEqual(['a.test', 'b.test']);
    s.failWith = new Error('gone');
    await expect(ks.list()).rejects.toThrow('gone');
  });

  it('host names are compared without case', async () => {
    const d = fakeDnr();
    const s = fakeStorageArea();
    const ks = dnrKillSwitch(d.dnr, s.area);
    await ks.set('Example.TEST', true);
    expect(await ks.isOn('example.test')).toBe(true);
    expect(d.rules()[0]?.condition.requestDomains).toEqual(['example.test']);
  });

  it('a failed update rejects and leaves the stored state unchanged', async () => {
    const d = fakeDnr();
    const s = fakeStorageArea();
    d.dnr.updateDynamicRules = (async () => {
      throw new Error('rule limit');
    }) as typeof d.dnr.updateDynamicRules;
    const ks = dnrKillSwitch(d.dnr, s.area);
    await expect(ks.set('localhost', true)).rejects.toThrow('rule limit');
    expect(await ks.isOn('localhost')).toBe(false);
  });
});
