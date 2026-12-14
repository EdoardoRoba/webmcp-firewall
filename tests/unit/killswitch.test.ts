import { describe, expect, it, vi } from 'vitest';
import {
  coveringHost,
  dnrKillSwitch,
  KillSwitchFullError,
  killSwitchRule,
  MAX_PERSON_KILL_SWITCHES,
  POLICY_KILL_SWITCH_RULE_ID,
  policyKillSwitchRule,
} from '../../src/engine/killswitch';
import { STORAGE_KEYS } from '../../src/shared/constants';
import { fakeStorageArea } from '../helpers/fake-chrome';

type Rule = chrome.declarativeNetRequest.Rule;

/**
 * Chrome's dynamic rules in miniature: an update is applied whole or not at all (a duplicate id,
 * or a host `refuse` names, rejects it and changes nothing), like `updateDynamicRules`.
 */
function fakeDnr(initial: Rule[] = [], opts: { refuse?: (host: string) => boolean } = {}) {
  let rules: Rule[] = structuredClone(initial);
  const calls: chrome.declarativeNetRequest.UpdateRuleOptions[] = [];
  const dnr = {
    async getDynamicRules(filter?: { ruleIds?: number[] }) {
      const ids = filter?.ruleIds;
      return structuredClone(ids === undefined ? rules : rules.filter((r) => ids.includes(r.id)));
    },
    async updateDynamicRules(o: chrome.declarativeNetRequest.UpdateRuleOptions) {
      calls.push(structuredClone(o));
      const remove = new Set(o.removeRuleIds ?? []);
      const next = rules.filter((r) => !remove.has(r.id));
      for (const r of o.addRules ?? []) {
        if (next.some((x) => x.id === r.id)) throw new Error(`duplicate id ${r.id}`);
        if ((r.condition.requestDomains ?? []).some((h) => opts.refuse?.(h) === true)) throw new Error('invalid requestDomains');
        next.push(structuredClone(r));
      }
      rules = next;
    },
  };
  return { dnr: dnr as unknown as typeof chrome.declarativeNetRequest, rules: () => rules, calls };
}

const policyRule = (rules: Rule[]) => rules.find((r) => r.id === POLICY_KILL_SWITCH_RULE_ID);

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

describe('dnrKillSwitch: the organization\'s kill-switch sites (M3 task 5)', () => {
  it('policy hosts are one rule', async () => {
    const d = fakeDnr();
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    expect(await ks.setPolicyHosts(['b.example.test', 'A.example.test.'], () => true)).toEqual({ ok: true, applied: ['a.example.test', 'b.example.test'], kept: [] });
    expect(d.rules()).toEqual([policyKillSwitchRule(['a.example.test', 'b.example.test'])]);
    expect(d.rules()[0]).toMatchObject({ id: 1_000_000, condition: { requestDomains: ['a.example.test', 'b.example.test'], resourceTypes: ['main_frame', 'sub_frame'] } });
    expect(d.rules()[0]!.action).toEqual(killSwitchRule('x', 1).action);
    expect(await ks.policyHosts()).toEqual(['a.example.test', 'b.example.test']);
  });

  it('empty policy hosts remove the rule', async () => {
    const d = fakeDnr();
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    await ks.setPolicyHosts(['a.test'], () => true);
    expect(await ks.setPolicyHosts([], () => true)).toEqual({ ok: true, applied: [], kept: [] });
    expect(d.rules()).toEqual([]);
    expect(await ks.isOn('a.test')).toBe(false);
    // Nothing installed and nothing wanted: no update call at all.
    const n = d.calls.length;
    expect(await ks.setPolicyHosts([], () => true)).toEqual({ ok: true, applied: [], kept: [] });
    expect(d.calls).toHaveLength(n);
  });

  it('replacing the hosts is ONE update call: remove and add together', async () => {
    const d = fakeDnr();
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    await ks.setPolicyHosts(['a.test'], () => true);
    await ks.setPolicyHosts(['b.test'], () => true);
    expect(d.calls.at(-1)).toEqual({ removeRuleIds: [POLICY_KILL_SWITCH_RULE_ID], addRules: [policyKillSwitchRule(['b.test'])] });
    expect(d.rules()).toEqual([policyKillSwitchRule(['b.test'])]);
  });

  it('isOn and list include policy hosts and their subdomains', async () => {
    const d = fakeDnr();
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    await ks.setPolicyHosts(['example.test'], () => true);
    await ks.set('person.test', true);
    expect(await ks.isOn('a.example.test')).toBe(true);
    expect(await ks.isOn('example.test')).toBe(true);
    expect(await ks.isOn('notexample.test')).toBe(false);
    expect(await ks.list()).toEqual(['example.test', 'person.test']);
    expect(await ks.hosts()).toEqual({ person: ['person.test'], policy: ['example.test'] });
  });

  it('a rule installed by an earlier browser session is the truth (read back, not remembered)', async () => {
    const d = fakeDnr([policyKillSwitchRule(['kept.test'])]);
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    expect(await ks.policyHosts()).toEqual(['kept.test']);
    expect(await ks.isOn('www.kept.test')).toBe(true);
  });

  it("turning the person's switch off leaves the policy rule", async () => {
    const d = fakeDnr();
    const s = fakeStorageArea();
    const ks = dnrKillSwitch(d.dnr, s.area);
    await ks.setPolicyHosts(['example.test'], () => true);
    await ks.set('example.test', true);
    expect(await ks.hosts()).toEqual({ person: ['example.test'], policy: ['example.test'] });
    expect(await ks.set('example.test', false)).toBe(true);
    expect(d.rules()).toEqual([policyKillSwitchRule(['example.test'])]);
    expect(await ks.isOn('example.test')).toBe(true);
    // A turn-off of a host only the organization has off removes nothing.
    expect(await ks.set('example.test', false)).toBe(false);
    expect(policyRule(d.rules())).toEqual(policyKillSwitchRule(['example.test']));
  });

  it("the person's next id does not collide", async () => {
    // Over the organization's rule: max(taken) + 1.
    const d = fakeDnr();
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    await ks.setPolicyHosts(['org.test'], () => true);
    await ks.set('a.test', true);
    expect(d.rules().map((r) => r.id).sort((x, y) => x - y)).toEqual([POLICY_KILL_SWITCH_RULE_ID, POLICY_KILL_SWITCH_RULE_ID + 1]);
    // The person's ids can climb (each new id is max + 1): the organization's id is skipped.
    const climbed = fakeDnr([killSwitchRule('high.test', POLICY_KILL_SWITCH_RULE_ID - 1)]);
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.killSwitch, { 'high.test': POLICY_KILL_SWITCH_RULE_ID - 1 });
    const ks2 = dnrKillSwitch(climbed.dnr, s.area);
    await ks2.set('next.test', true);
    expect((s.data.get(STORAGE_KEYS.killSwitch) as Record<string, number>)['next.test']).toBe(POLICY_KILL_SWITCH_RULE_ID + 1);
    // ...and the organization's rule still goes in after it.
    expect((await ks2.setPolicyHosts(['org.test'], () => true)).ok).toBe(true);
    expect(climbed.rules().map((r) => r.id).sort((x, y) => x - y)).toEqual([POLICY_KILL_SWITCH_RULE_ID - 1, POLICY_KILL_SWITCH_RULE_ID, POLICY_KILL_SWITCH_RULE_ID + 1]);
  });

  it("a stored entry with the organization's id is not the person's: no person's change removes or replaces that rule", async () => {
    const d = fakeDnr([policyKillSwitchRule(['org.test'])]);
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.killSwitch, { 'org.test': POLICY_KILL_SWITCH_RULE_ID, 'bad.test': 'x', 'neg.test': -3 });
    const ks = dnrKillSwitch(d.dnr, s.area);
    expect((await ks.hosts()).person).toEqual([]);
    expect(await ks.set('org.test', false)).toBe(false);
    expect(await ks.set('org.test', true)).toBe(true);
    expect(policyRule(d.rules())).toEqual(policyKillSwitchRule(['org.test']));
    expect(s.data.get(STORAGE_KEYS.killSwitch)).toEqual({ 'org.test': POLICY_KILL_SWITCH_RULE_ID + 1 });
    expect(await ks.set('org.test', false)).toBe(true);
    expect(d.rules()).toEqual([policyKillSwitchRule(['org.test'])]);
  });

  it("the person's switches are capped so the organization's rule always fits", async () => {
    const rules: Rule[] = [];
    const many: Record<string, number> = {};
    for (let i = 1; i <= MAX_PERSON_KILL_SWITCHES; i++) {
      many[`h${i}.test`] = i;
      rules.push(killSwitchRule(`h${i}.test`, i));
    }
    const d = fakeDnr(rules);
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.killSwitch, many);
    const ks = dnrKillSwitch(d.dnr, s.area);
    await expect(ks.set('one-more.test', true)).rejects.toBeInstanceOf(KillSwitchFullError);
    expect(Object.keys(s.data.get(STORAGE_KEYS.killSwitch) as object)).toHaveLength(MAX_PERSON_KILL_SWITCHES);
    // A host already on, and a turn-off, still work; the organization's rule goes in.
    await expect(ks.set('h1.test', true)).resolves.toBe(false);
    expect((await ks.setPolicyHosts(['org.test'], () => true)).ok).toBe(true);
    await expect(ks.set('h2.test', false)).resolves.toBe(true);
    await expect(ks.set('one-more.test', true)).resolves.toBe(true);
    expect(MAX_PERSON_KILL_SWITCHES + 1).toBeLessThanOrEqual(5000);
  });

  it("the cap counts the person's rules, not hosts: dotted and plain duplicates and orphan rules count, the organization's rule does not (E5)", async () => {
    const rules: Rule[] = [policyKillSwitchRule(['org.test'])];
    const stored: Record<string, number> = {};
    const plain = MAX_PERSON_KILL_SWITCHES - 3;
    for (let i = 1; i <= plain; i++) {
      stored[`h${i}.test`] = i;
      rules.push(killSwitchRule(`h${i}.test`, i));
    }
    // One host stored in both forms (two rules), and one rule no stored entry names.
    stored['dup.test.'] = plain + 1;
    stored['dup.test'] = plain + 2;
    rules.push(killSwitchRule('dup.test.', plain + 1), killSwitchRule('dup.test', plain + 2), killSwitchRule('orphan.test', plain + 3));
    const d = fakeDnr(rules);
    const s = fakeStorageArea();
    s.data.set(STORAGE_KEYS.killSwitch, stored);
    const ks = dnrKillSwitch(d.dnr, s.area);
    // MAX_PERSON_KILL_SWITCHES - 2 hosts, MAX_PERSON_KILL_SWITCHES rules of the person's.
    expect((await ks.hosts()).person).toHaveLength(MAX_PERSON_KILL_SWITCHES - 2);
    await expect(ks.set('one-more.test', true)).rejects.toBeInstanceOf(KillSwitchFullError);
    expect(d.rules()).toHaveLength(MAX_PERSON_KILL_SWITCHES + 1);
    // Turning the duplicated host on again folds its two rules into one: then a new host fits.
    await expect(ks.set('dup.test', true)).resolves.toBe(false);
    await expect(ks.set('one-more.test', true)).resolves.toBe(true);
    expect(d.rules().length).toBeLessThanOrEqual(5000);
  });

  it('mayShrink is required: a caller that leaves it out never shrinks the rule (E6)', async () => {
    const d = fakeDnr();
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    await ks.setPolicyHosts(['a.test', 'b.test'], () => true);
    // @ts-expect-error mayShrink has no default: leaving it out does not compile
    const r = await ks.setPolicyHosts(['b.test']);
    expect(r).toEqual({ ok: true, applied: ['a.test', 'b.test'], kept: ['a.test'] });
  });

  it('a shrink waits for mayShrink; adding hosts does not', async () => {
    const d = fakeDnr();
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    const no = vi.fn(() => false);
    // Adding: mayShrink is not even asked.
    expect(await ks.setPolicyHosts(['a.test'], no)).toEqual({ ok: true, applied: ['a.test'], kept: [] });
    expect(no).not.toHaveBeenCalled();
    // Replacing a by b without leave to shrink: b is added, a stays.
    expect(await ks.setPolicyHosts(['b.test'], no)).toEqual({ ok: true, applied: ['a.test', 'b.test'], kept: ['a.test'] });
    expect(no).toHaveBeenCalledTimes(1);
    // Removing everything without leave: nothing changes.
    expect(await ks.setPolicyHosts([], no)).toEqual({ ok: true, applied: ['a.test', 'b.test'], kept: ['a.test', 'b.test'] });
    expect(policyRule(d.rules())).toEqual(policyKillSwitchRule(['a.test', 'b.test']));
    // A mayShrink that throws counts as no.
    expect((await ks.setPolicyHosts([], () => { throw new Error('x'); })).applied).toEqual(['a.test', 'b.test']);
    // With leave: down to what is meant.
    expect(await ks.setPolicyHosts(['b.test'], () => true)).toEqual({ ok: true, applied: ['b.test'], kept: [] });
  });

  it('mayShrink is asked after every await, right before the update call (nothing can run in between)', async () => {
    const d = fakeDnr([policyKillSwitchRule(['a.test'])]);
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    const order: string[] = [];
    let ticked = false;
    const update = d.dnr.updateDynamicRules.bind(d.dnr);
    const get = d.dnr.getDynamicRules.bind(d.dnr);
    d.dnr.getDynamicRules = (async (f?: { ruleIds?: number[] }) => {
      order.push('get');
      return get(f);
    }) as typeof d.dnr.getDynamicRules;
    d.dnr.updateDynamicRules = (async (o: chrome.declarativeNetRequest.UpdateRuleOptions) => {
      // A microtask queued by the check has not run yet: no await came between the check and this call.
      order.push(ticked ? 'update after a tick' : 'update');
      return update(o);
    }) as typeof d.dnr.updateDynamicRules;
    await ks.setPolicyHosts([], () => {
      order.push('mayShrink');
      queueMicrotask(() => {
        ticked = true;
      });
      return true;
    });
    expect(order.slice(0, 3)).toEqual(['get', 'mayShrink', 'update']);
    expect(d.rules()).toEqual([]);
  });

  it('a refused update keeps the installed rule and says it failed; the next good one clears it', async () => {
    const d = fakeDnr([], { refuse: (h) => h === 'refused.test' });
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    expect(ks.policyApplyFailed()).toBe(false);
    await ks.setPolicyHosts(['a.test'], () => true);
    expect(await ks.setPolicyHosts(['a.test', 'refused.test'], () => true)).toEqual({ ok: false, applied: ['a.test'], kept: [] });
    expect(ks.policyApplyFailed()).toBe(true);
    // Chrome changed nothing: the earlier rule is still installed, and only it counts as off.
    expect(d.rules()).toEqual([policyKillSwitchRule(['a.test'])]);
    expect(await ks.isOn('a.test')).toBe(true);
    expect(await ks.isOn('refused.test')).toBe(false);
    expect(await ks.setPolicyHosts(['a.test', 'b.test'], () => true)).toEqual({ ok: true, applied: ['a.test', 'b.test'], kept: [] });
    expect(ks.policyApplyFailed()).toBe(false);
  });

  it('a rule that cannot be read, or reads back as something else, counts as not applied; setPolicyHosts never rejects', async () => {
    const d = fakeDnr();
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    const get = d.dnr.getDynamicRules.bind(d.dnr);
    d.dnr.getDynamicRules = (() => Promise.reject(new Error('gone'))) as typeof d.dnr.getDynamicRules;
    expect(await ks.setPolicyHosts(['a.test'], () => true)).toEqual({ ok: false, applied: null, kept: [] });
    expect(ks.policyApplyFailed()).toBe(true);
    d.dnr.getDynamicRules = get;
    const update = d.dnr.updateDynamicRules.bind(d.dnr);
    // Chrome holds a different list than the one sent.
    d.dnr.updateDynamicRules = (async () => update({ removeRuleIds: [POLICY_KILL_SWITCH_RULE_ID], addRules: [policyKillSwitchRule(['other.test'])] })) as typeof d.dnr.updateDynamicRules;
    expect(await ks.setPolicyHosts(['a.test'], () => true)).toEqual({ ok: false, applied: ['other.test'], kept: [] });
    expect(ks.policyApplyFailed()).toBe(true);
  });

  it("the organization's rule and the person's changes run one at a time", async () => {
    const d = fakeDnr();
    const ks = dnrKillSwitch(d.dnr, fakeStorageArea().area);
    await Promise.all([ks.set('a.test', true), ks.setPolicyHosts(['org.test'], () => true), ks.set('b.test', true)]);
    expect(d.rules().map((r) => r.id).sort((x, y) => x - y)).toEqual([1, POLICY_KILL_SWITCH_RULE_ID, POLICY_KILL_SWITCH_RULE_ID + 1]);
    expect(await ks.hosts()).toEqual({ person: ['a.test', 'b.test'], policy: ['org.test'] });
  });
});
