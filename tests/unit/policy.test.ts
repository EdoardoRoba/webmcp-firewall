import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyPolicy,
  locksFrom,
  parsePolicy,
  POLICY_FIELD_LABELS,
  POLICY_FIELDS,
  POLICY_LIMITS,
  POLICY_NOT_SET_HINT,
  POLICY_NOT_SET_TEXT,
  withFallback,
  type ManagedPolicy,
  type PolicyError,
} from '../../src/engine/policy';
import { DEFAULT_SETTINGS, type Settings } from '../../src/engine/settings';
import { ALL_UNLOCKED } from '../../src/shared/locks';
import { JARGON } from '../../src/ui/shared/plain';

const ONE_RULE = { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: 'example.test', tool: 'transfer_*', action: 'block' }] };
const rulesOf = (n: number) => ({ format: 'webmcp-firewall.rules', version: 1, rules: Array.from({ length: n }, (_, i) => ({ site: `s${i}.test`, tool: '*', action: 'ask' })) });

const FULL = {
  preset: 'strict',
  rules: JSON.stringify(ONE_RULE),
  greyCaseAction: 'deny',
  decoys: true,
  logRetentionDays: 90,
  killSwitchSites: ['example.test', 'tools.example.test'],
  disableUserOverride: true,
};

const errorFields = (errors: PolicyError[]) => errors.map((e) => e.field);

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parsePolicy', () => {
  it('a full valid policy parses', () => {
    const { policy, errors } = parsePolicy(FULL);
    expect(errors).toEqual([]);
    expect(policy.rules?.rules.length).toBe(1);
    expect(policy).toEqual({ ...FULL, rules: ONE_RULE });
  });

  it('an empty policy, or one with only unknown keys, sets nothing and is no error', () => {
    expect(parsePolicy({})).toEqual({ policy: {}, errors: [] });
    expect(parsePolicy({ Preset: 'strict', colour: 'red' })).toEqual({ policy: {}, errors: [] });
    // A field whose value is undefined is absent (unset), not broken.
    expect(parsePolicy({ preset: undefined })).toEqual({ policy: {}, errors: [] });
  });

  it('each bad field is reported alone', () => {
    const { policy, errors } = parsePolicy({ preset: 'Strict', decoys: true });
    expect(policy).toEqual({ decoys: true });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatchObject({ field: 'preset' });
    expect(errors[0]!.error).not.toContain('preset');
  });

  it('a broken field is left out, never replaced by a looser value', () => {
    const { policy } = parsePolicy({ ...FULL, greyCaseAction: 'never', disableUserOverride: 'yes' });
    expect(Object.hasOwn(policy, 'greyCaseAction')).toBe(false);
    expect(Object.hasOwn(policy, 'disableUserOverride')).toBe(false);
    expect(policy.preset).toBe('strict');
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['rules that are not JSON', { rules: '{"format":' }, 'rules'],
    ['rules with 1,001 rules', { rules: JSON.stringify(rulesOf(1001)) }, 'rules'],
    ['rules as an object, not a string', { rules: ONE_RULE }, 'rules'],
    ['rules that are JSON but not a rule set', { rules: '[]' }, 'rules'],
    ['rules naming a key twice', { rules: '{"format":"webmcp-firewall.rules","version":1,"rules":[],"rules":[]}' }, 'rules'],
    ['a preset in the wrong case', { preset: 'Strict' }, 'preset'],
    ['greyCaseAction never', { greyCaseAction: 'never' }, 'greyCaseAction'],
    ['logRetentionDays 0', { logRetentionDays: 0 }, 'logRetentionDays'],
    ['logRetentionDays 366', { logRetentionDays: 366 }, 'logRetentionDays'],
    ['logRetentionDays 1.5', { logRetentionDays: 1.5 }, 'logRetentionDays'],
    ['logRetentionDays as text', { logRetentionDays: '30' }, 'logRetentionDays'],
    ['a kill-switch site that is an address', { killSwitchSites: ['https://example.test/'] }, 'killSwitchSites'],
    ['a kill-switch site of 254 characters', { killSwitchSites: ['a'.repeat(254)] }, 'killSwitchSites'],
    ['1,001 kill-switch sites', { killSwitchSites: Array.from({ length: 1001 }, (_, i) => `s${i}.example.test`) }, 'killSwitchSites'],
    ['kill-switch sites as one string', { killSwitchSites: 'example.test' }, 'killSwitchSites'],
    ['decoys as text', { decoys: 'true' }, 'decoys'],
    ['disableUserOverride as a number', { disableUserOverride: 1 }, 'disableUserOverride'],
    ['a null value', { preset: null }, 'preset'],
  ])('refuses %s', (_name, raw, field) => {
    const { policy, errors } = parsePolicy(raw);
    expect(errorFields(errors)).toEqual([field]);
    expect(Object.hasOwn(policy, field)).toBe(false);
  });

  it.each([
    ['an IPv6 literal', '[::1]'],
    ['an empty label', 'a..example.test'],
    ['a leading dot', '.example.test'],
    ['a port', 'example.test:443'],
    ['a wildcard', '*.example.test'],
    ['a path', 'example.test/x'],
    ['an empty string', ''],
    ['a lone dot', '.'],
    ['a non-ASCII name', 'bücher.example.test'],
    ['an invisible character', `exa${String.fromCodePoint(0x200b)}mple.test`],
    ['a bidi control', `example${String.fromCodePoint(0x202e)}.test`],
    ['a space', 'example .test'],
    ['an IPv4 address written short', '127.1'],
    ['a label of 64 characters', `${'a'.repeat(64)}.test`],
    ['a user name', 'user@example.test'],
    ['a Kelvin sign (lower-cases to ASCII k)', `${String.fromCodePoint(0x212a)}.example.test`],
    ['a tab', 'example\t.test'],
    ['not a string', 42],
  ])('refuses a kill-switch site with %s, naming its index', (_name, bad) => {
    const { policy, errors } = parsePolicy({ killSwitchSites: ['example.test', bad] });
    expect(policy).toEqual({});
    expect(errors).toHaveLength(1);
    expect(errors[0]!.field).toBe('killSwitchSites');
    expect(errors[0]!.error).toContain('2');
  });

  it.each(['example.test', 'xn--bcher-kva.example.test', '127.0.0.1', 'localhost', 'a-b.example.test', `${'a'.repeat(63)}.test`])('accepts the kill-switch site %s', (host) => {
    expect(parsePolicy({ killSwitchSites: [host] })).toEqual({ policy: { killSwitchSites: [host] }, errors: [] });
  });

  it('hosts are stored plain, each once', () => {
    expect(parsePolicy({ killSwitchSites: ['Example.TEST.', 'example.test', 'other.example.test'] }).policy).toEqual({ killSwitchSites: ['example.test', 'other.example.test'] });
  });

  it('accepts exactly 1,000 kill-switch sites and 253 characters', () => {
    const many = Array.from({ length: POLICY_LIMITS.maxKillSwitchSites }, (_, i) => `s${i}.example.test`);
    expect(parsePolicy({ killSwitchSites: many }).errors).toEqual([]);
    const long = `${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}`;
    expect(long.length).toBe(253);
    expect(parsePolicy({ killSwitchSites: [long] }).errors).toEqual([]);
    expect(parsePolicy({ killSwitchSites: [] })).toEqual({ policy: { killSwitchSites: [] }, errors: [] });
  });

  it('accepts the bounds of every field', () => {
    for (const preset of ['relaxed', 'balanced', 'strict']) expect(parsePolicy({ preset }).errors).toEqual([]);
    for (const days of [1, 365]) expect(parsePolicy({ logRetentionDays: days }).errors).toEqual([]);
    for (const g of ['ask', 'deny']) expect(parsePolicy({ greyCaseAction: g }).errors).toEqual([]);
    for (const b of [true, false]) expect(parsePolicy({ decoys: b, disableUserOverride: b }).errors).toEqual([]);
    expect(parsePolicy({ rules: JSON.stringify(rulesOf(1000)) }).errors).toEqual([]);
  });

  it('a rules error lists at most five of the rule set errors, joined by "; "', () => {
    const bad = { format: 'webmcp-firewall.rules', version: 1, rules: Array.from({ length: 8 }, () => ({ site: 'a.test', tool: 't', action: 'maybe' })) };
    const [e] = parsePolicy({ rules: JSON.stringify(bad) }).errors;
    expect(e!.field).toBe('rules');
    expect(e!.error.split('; ')).toHaveLength(5);
    expect(e!.error).toContain('rules[0].action');
  });

  describe('oversized and hostile values are refused cheaply', () => {
    it('a rules string of 5,000,000 characters is refused without parsing', () => {
      const parse = vi.spyOn(JSON, 'parse');
      const { errors } = parsePolicy({ rules: ' '.repeat(5_000_000) });
      expect(parse).not.toHaveBeenCalled();
      expect(errorFields(errors)).toEqual(['rules']);
      expect(errors[0]!.error).toContain('1,048,576');
    });

    it('a rules string of exactly the limit is read', () => {
      const text = JSON.stringify(ONE_RULE);
      const padded = text + ' '.repeat(POLICY_LIMITS.maxRulesJsonChars - text.length);
      expect(parsePolicy({ rules: padded }).errors).toEqual([]);
      expect(errorFields(parsePolicy({ rules: `${padded} ` }).errors)).toEqual(['rules']);
    });

    it('a __proto__ or constructor key in the policy sets nothing and changes no prototype', () => {
      const raw: unknown = JSON.parse('{"__proto__":{"x":1,"preset":"relaxed"},"constructor":{"prototype":{"y":1}},"decoys":true}');
      const { policy, errors } = parsePolicy(raw);
      expect(errors).toEqual([]);
      expect(policy).toEqual({ decoys: true });
      expect(Object.getPrototypeOf(policy)).toBe(Object.prototype);
      expect(Object.hasOwn(policy, '__proto__')).toBe(false);
      expect(Object.hasOwn(policy, 'constructor')).toBe(false);
      expect((policy as Record<string, unknown>).x).toBeUndefined();
      expect(({} as Record<string, unknown>).x).toBeUndefined();
      expect(({} as Record<string, unknown>).y).toBeUndefined();
    });

    it('a field inherited through the prototype is not read', () => {
      const raw = Object.create({ preset: 'relaxed', decoys: false }) as Record<string, unknown>;
      raw.logRetentionDays = 7;
      expect(parsePolicy(raw)).toEqual({ policy: { logRetentionDays: 7 }, errors: [] });
    });

    it('a __proto__ key inside the rules JSON is refused by the rule set check and pollutes nothing', () => {
      const { policy, errors } = parsePolicy({ rules: '{"format":"webmcp-firewall.rules","version":1,"rules":[],"__proto__":{"polluted":1}}' });
      expect(errorFields(errors)).toEqual(['rules']);
      expect(errors[0]!.error).toContain('__proto__');
      expect(policy).toEqual({});
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    });

    it('rules nested 10,000 deep give one bounded error, before JSON.parse', () => {
      const parse = vi.spyOn(JSON, 'parse');
      const { errors } = parsePolicy({ rules: `${'['.repeat(10_000)}${']'.repeat(10_000)}` });
      expect(parse).not.toHaveBeenCalled();
      expect(errorFields(errors)).toEqual(['rules']);
      expect(errors[0]!.error.length).toBeLessThanOrEqual(POLICY_LIMITS.maxIssueChars);
    });

    it('keys that read as fields of other objects are only data', () => {
      const { errors } = parsePolicy({ rules: '{"constructor":1,"toString":2}' });
      expect(errorFields(errors)).toEqual(['rules']);
    });

    it('every error is at most 300 characters and holds no long policy string', () => {
      const long = 'k'.repeat(10_000);
      const many = { format: 'webmcp-firewall.rules', version: 1, rules: [{ [long]: 1, site: 'a.test', tool: 't', action: 'block', note: 'n'.repeat(5000) }] };
      const raw = {
        preset: long,
        rules: JSON.stringify(many),
        greyCaseAction: long,
        decoys: long,
        logRetentionDays: long,
        killSwitchSites: [long],
        disableUserOverride: long,
      };
      const { policy, errors } = parsePolicy(raw);
      expect(policy).toEqual({});
      expect(errorFields(errors)).toEqual([...POLICY_FIELDS]);
      for (const e of errors) {
        expect(e.error.length).toBeLessThanOrEqual(POLICY_LIMITS.maxIssueChars);
        expect(e.error).not.toMatch(/k{65}|n{65}/);
      }
    });

    it('a rules value that is a huge string of the wrong JSON is refused with a short error', () => {
      const { errors } = parsePolicy({ rules: `{"x":"${'y'.repeat(500_000)}` });
      expect(errorFields(errors)).toEqual(['rules']);
      expect(errors[0]!.error.length).toBeLessThanOrEqual(POLICY_LIMITS.maxIssueChars);
      expect(errors[0]!.error).not.toContain('yyyy');
    });

    it('a value whose getter throws is reported for that field only', () => {
      const raw = { decoys: true };
      Object.defineProperty(raw, 'preset', {
        enumerable: true,
        get() {
          throw new Error('boom');
        },
      });
      const { policy, errors } = parsePolicy(raw);
      expect(policy).toEqual({ decoys: true });
      expect(errorFields(errors)).toEqual(['preset']);
    });

    it('a proxy that throws on every read is one policy error, never a throw', () => {
      const hostile = new Proxy(
        {},
        {
          get() {
            throw new Error('boom');
          },
          getOwnPropertyDescriptor() {
            throw new Error('boom');
          },
          has() {
            throw new Error('boom');
          },
        },
      );
      expect(() => parsePolicy(hostile)).not.toThrow();
      const { policy, errors } = parsePolicy(hostile);
      expect(policy).toEqual({});
      expect(errors.length).toBeGreaterThan(0);
    });
  });

  it.each([null, undefined, 'strict', 42, true, [], [FULL]])('a non-object policy (%j) gives one policy error and no fields', (raw) => {
    const { policy, errors } = parsePolicy(raw);
    expect(policy).toEqual({});
    expect(errors).toHaveLength(1);
    expect(errors[0]!.field).toBe('policy');
  });

  it('the result shares nothing with the input', () => {
    const sites = ['example.test'];
    const { policy } = parsePolicy({ killSwitchSites: sites });
    sites.push('other.test');
    expect(policy.killSwitchSites).toEqual(['example.test']);
  });
});

describe('withFallback', () => {
  it('withFallback keeps the last valid value', () => {
    const parsed = parsePolicy({ preset: 'Strict', decoys: true });
    const kept = withFallback(parsed, { preset: 'strict' });
    expect(kept.policy).toEqual({ preset: 'strict', decoys: true });
    expect(kept.issues).toEqual([{ field: 'preset', error: parsed.errors[0]!.error, kept: 'last-valid' }]);

    const none = withFallback(parsed, null);
    expect(none.policy).toEqual({ decoys: true });
    expect(none.issues).toEqual([{ field: 'preset', error: parsed.errors[0]!.error, kept: 'unset' }]);
  });

  it('a field the last valid policy did not set stays unset', () => {
    const kept = withFallback(parsePolicy({ logRetentionDays: 0 }), { preset: 'strict' });
    expect(kept.policy).toEqual({});
    expect(kept.issues).toEqual([expect.objectContaining({ field: 'logRetentionDays', kept: 'unset' })]);
  });

  it('a field absent now is unset, whatever the last valid policy had (removal is not an error)', () => {
    expect(withFallback(parsePolicy({}), { preset: 'strict', decoys: true })).toEqual({ policy: {}, issues: [] });
  });

  it('a non-object policy falls back field by field', () => {
    const last: ManagedPolicy = { preset: 'strict', killSwitchSites: ['example.test'], rules: ONE_RULE as ManagedPolicy['rules'] };
    const { policy, issues } = withFallback(parsePolicy('not an object'), last);
    expect(policy).toEqual(last);
    expect(issues).toHaveLength(POLICY_FIELDS.length);
    expect(issues.map((i) => i.field)).toEqual([...POLICY_FIELDS]);
    const keptFields = issues.filter((i) => i.kept === 'last-valid').map((i) => i.field);
    expect(keptFields).toEqual(['preset', 'rules', 'killSwitchSites']);
    // A copy: changing the result does not change the last valid policy.
    policy.killSwitchSites!.push('other.test');
    expect(last.killSwitchSites).toEqual(['example.test']);
  });

  it('issues are capped, each field once, each text cut', () => {
    const errors: PolicyError[] = [
      ...Array.from({ length: 50 }, () => ({ field: 'preset' as const, error: 'x'.repeat(1000) })),
      { field: 'decoys', error: 'must be true or false' },
    ];
    const { issues } = withFallback({ policy: { preset: 'relaxed' }, errors }, null);
    expect(issues.map((i) => i.field)).toEqual(['preset', 'decoys']);
    expect(issues[0]!.error.length).toBeLessThanOrEqual(POLICY_LIMITS.maxIssueChars);

    const flood = Array.from({ length: 100 }, (_, i) => ({ field: POLICY_FIELDS[i % POLICY_FIELDS.length]!, error: `e${i}` }));
    expect(withFallback({ policy: {}, errors: [...flood, { field: 'policy', error: 'p' }] }, null).issues.length).toBeLessThanOrEqual(POLICY_LIMITS.maxIssues);
  });

  it('an errored field is never taken from the parsed policy', () => {
    const { policy } = withFallback({ policy: { preset: 'relaxed' }, errors: [{ field: 'preset', error: 'broken' }] }, null);
    expect(policy).toEqual({});
  });
});

describe('locksFrom', () => {
  it.each<[string, ManagedPolicy, Partial<typeof ALL_UNLOCKED>]>([
    ['empty', {}, {}],
    ['disableUserOverride', { disableUserOverride: true }, { userRules: true, siteActions: true }],
    ['disableUserOverride false', { disableUserOverride: false }, {}],
    ['preset, decoys, retention', { preset: 'relaxed', decoys: false, logRetentionDays: 30 }, { preset: true, decoys: true, logRetentionDays: true }],
    ['kill switch', { killSwitchSites: ['example.test'] }, { killSwitchHosts: ['example.test'] }],
    ['rules and greyCaseAction lock nothing', { rules: ONE_RULE as ManagedPolicy['rules'], greyCaseAction: 'deny' }, {}],
  ])('%s', (_name, p, on) => {
    expect(locksFrom(p)).toEqual({ ...ALL_UNLOCKED, ...on });
  });

  it('the locks share nothing with the policy', () => {
    const p: ManagedPolicy = { killSwitchSites: ['example.test'] };
    const locks = locksFrom(p);
    p.killSwitchSites!.push('other.test');
    expect(locks.killSwitchHosts).toEqual(['example.test']);
  });
});

describe('applyPolicy', () => {
  const stored: Settings = { ...structuredClone(DEFAULT_SETTINGS), preset: 'balanced', decoys: false, logRetentionDays: 30 };

  it('applyPolicy overlays only set fields and copies', () => {
    const before = structuredClone(stored);
    const out = applyPolicy(stored, { preset: 'strict', logRetentionDays: 90 });
    expect(out).toEqual({ ...stored, preset: 'strict', decoys: false, logRetentionDays: 90 });
    expect(stored).toEqual(before);
    expect(out).not.toBe(stored);
    expect(out.userRules).not.toBe(stored.userRules);
  });

  it('decoys false from the policy overrides a stored true; other policy fields do not touch settings', () => {
    const out = applyPolicy({ ...stored, decoys: true }, { decoys: false, greyCaseAction: 'deny', disableUserOverride: true, killSwitchSites: ['example.test'], rules: ONE_RULE as ManagedPolicy['rules'] });
    expect(out).toEqual({ ...stored, decoys: false });
  });
});

describe('field list and wording', () => {
  it('the fields, limits and labels are the ones documented', () => {
    expect(POLICY_FIELDS).toEqual(['preset', 'rules', 'greyCaseAction', 'decoys', 'logRetentionDays', 'killSwitchSites', 'disableUserOverride']);
    expect(POLICY_LIMITS).toEqual({ maxRulesJsonChars: 1_048_576, maxKillSwitchSites: 1000, maxHostChars: 253, maxIssues: 20, maxIssueChars: 300 });
    expect(Object.keys(POLICY_FIELD_LABELS)).toEqual([...POLICY_FIELDS]);
    expect(POLICY_FIELD_LABELS).toEqual({
      preset: 'Protection level',
      rules: 'Rules',
      greyCaseAction: 'Calls that need approval',
      decoys: 'Trap tools',
      logRetentionDays: 'Keep the log for (days)',
      killSwitchSites: 'Kill switch on for',
      disableUserOverride: 'Your own rules and site choices',
    });
    expect(Object.isFrozen(POLICY_FIELDS) && Object.isFrozen(POLICY_LIMITS) && Object.isFrozen(POLICY_FIELD_LABELS)).toBe(true);
  });

  it('labels, the not-set wording and every error pass the plain-words check and use no em dash', () => {
    const { errors } = parsePolicy({ preset: 1, rules: 1, greyCaseAction: 1, decoys: 1, logRetentionDays: 'x', killSwitchSites: [1], disableUserOverride: 1 });
    const texts = [...Object.values(POLICY_FIELD_LABELS), POLICY_NOT_SET_TEXT, POLICY_NOT_SET_HINT, ...errors.map((e) => e.error), parsePolicy(1).errors[0]!.error];
    for (const t of texts) {
      for (const re of JARGON) expect(t).not.toMatch(re);
      expect(t).not.toContain('—');
    }
    expect(POLICY_NOT_SET_HINT).toContain(POLICY_NOT_SET_TEXT);
  });
});
