import { describe, expect, it } from 'vitest';
import { dnrKillSwitch, killSwitchRule, coveringHost } from '../../src/engine/killswitch';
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

describe('coveringHost (the rule\'s requestDomains also match subdomains)', () => {
  it('the host itself, else the nearest switched-off parent, else null', () => {
    expect(coveringHost('example.test', ['example.test'])).toBe('example.test');
    expect(coveringHost('Shop.Example.Test.', ['example.test.'])).toBe('example.test');
    expect(coveringHost('a.b.example.test', ['example.test', 'b.example.test'])).toBe('b.example.test');
    expect(coveringHost('notexample.test', ['example.test'])).toBeNull();
    expect(coveringHost('example.test', ['shop.example.test'])).toBeNull();
    expect(coveringHost('10.0.0.1', ['0.0.1', '0.1'])).toBeNull();
    expect(coveringHost('10.0.0.1', ['10.0.0.1'])).toBe('10.0.0.1');
    expect(coveringHost('[::1]', ['1]'])).toBeNull();
    expect(coveringHost('', [''])).toBeNull();
  });
});

describe('dnrKillSwitch', () => {
  it('isOn is true for a subdomain of a switched-off host', async () => {
    const ks = dnrKillSwitch(fakeDnr().dnr, fakeStorageArea().area);
    await ks.set('example.test', true);
    expect(await ks.isOn('shop.example.test')).toBe(true);
    expect(await ks.isOn('example.test')).toBe(true);
    expect(await ks.isOn('notexample.test')).toBe(false);
    expect(await ks.isOn('test')).toBe(false);
  });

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

  describe('trailing-dot hosts (Task 8 fix round 1)', () => {
    /** A store as milestone 1 left it: `example.test.` on, with its DNR rule (id 3). */
    function dotted() {
      const d = fakeDnr([killSwitchRule('example.test.', 3)]);
      const s = fakeStorageArea();
      s.data.set(STORAGE_KEYS.killSwitch, { 'example.test.': 3 });
      return { d, s, ks: dnrKillSwitch(d.dnr, s.area) };
    }

    it('a stored dotted host reads as on for the plain host and is listed once, plain', async () => {
      const { ks } = dotted();
      expect(await ks.isOn('example.test')).toBe(true);
      expect(await ks.isOn('example.test.')).toBe(true);
      expect(await ks.list()).toEqual(['example.test']);
    });

    it('turning the plain host off removes the dotted entry and its rule', async () => {
      const { d, s, ks } = dotted();
      expect(await ks.set('example.test', false)).toBe(true);
      expect(d.rules()).toEqual([]);
      expect(s.data.get(STORAGE_KEYS.killSwitch)).toEqual({});
      expect(await ks.isOn('example.test')).toBe(false);
    });

    it('turning off removes both forms when both are stored, with both rules', async () => {
      const d = fakeDnr([killSwitchRule('example.test.', 3), killSwitchRule('example.test', 4)]);
      const s = fakeStorageArea();
      s.data.set(STORAGE_KEYS.killSwitch, { 'example.test.': 3, 'example.test': 4 });
      const ks = dnrKillSwitch(d.dnr, s.area);
      expect(await ks.list()).toEqual(['example.test']);
      expect(await ks.set('example.test.', false)).toBe(true);
      expect(d.rules()).toEqual([]);
      expect(s.data.get(STORAGE_KEYS.killSwitch)).toEqual({});
    });

    it('turning on stores the plain form and drops a dotted duplicate (and its rule)', async () => {
      const { d, s, ks } = dotted();
      expect(await ks.set('Example.Test.', true)).toBe(false);
      const stored = s.data.get(STORAGE_KEYS.killSwitch) as Record<string, number>;
      expect(Object.keys(stored)).toEqual(['example.test']);
      expect(d.rules()).toEqual([killSwitchRule('example.test', stored['example.test']!)]);
    });

    it('set answers whether the switch changed: a turn-off that removed nothing is no change', async () => {
      const d = fakeDnr();
      const s = fakeStorageArea();
      const ks = dnrKillSwitch(d.dnr, s.area);
      expect(await ks.set('a.test', false)).toBe(false);
      expect(await ks.set('a.test', true)).toBe(true);
      expect(await ks.set('a.test', true)).toBe(false);
      expect(await ks.set('a.test', false)).toBe(true);
      expect(d.calls.filter((c) => (c.removeRuleIds ?? []).length > 0 && (c.addRules ?? []).length === 0)).toHaveLength(1);
    });
  });
});
