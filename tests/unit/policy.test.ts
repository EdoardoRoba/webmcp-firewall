import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyPolicy,
  effectiveRetention,
  effectiveSettings,
  locksFrom,
  managedPolicySource,
  mayUndoPolicyEffects,
  parsePolicy,
  parseStoredPolicy,
  POLICY_READ_TEXT,
  POLICY_NEVER_MANAGED_WAIT_MS,
  POLICY_READ_WAIT_MS,
  retentionPruner,
  UNMANAGED,
  POLICY_FIELD_LABELS,
  POLICY_FIELDS,
  POLICY_LIMITS,
  POLICY_NOT_SET_HINT,
  POLICY_NOT_SET_TEXT,
  withFallback,
  type ManagedPolicy,
  type PolicyError,
  type PolicyState,
  policyFingerprint,
  policySummary,
} from '../../src/engine/policy';
import { UNMANAGED as UNMANAGED_STATE } from '../../src/engine/policy-state';
import { DEFAULT_SETTINGS, type Settings } from '../../src/engine/settings';
import { LOG_RETENTION_DAYS_DEFAULT, STORAGE_KEYS } from '../../src/shared/constants';
import { ALL_UNLOCKED } from '../../src/shared/locks';
import { JARGON } from '../../src/ui/shared/plain';
import { fakeStorageArea, READ_ONLY_ERROR, type FakeStorageArea } from '../helpers/fake-chrome';
import { flush } from '../helpers/flush';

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
    expect(errors[0]!.error).toMatch(/^entry 2 \(counting from 1\): \S/);
  });

  it.each(['example.test', 'xn--bcher-kva.example.test', '127.0.0.1', 'localhost', 'a-b.example.test', `${'a'.repeat(63)}.test`])('accepts the kill-switch site %s', (host) => {
    expect(parsePolicy({ killSwitchSites: [host] })).toEqual({ policy: { killSwitchSites: [host] }, errors: [] });
  });

  it('the kill-switch list length is read once (a list cannot pass the count with one length and loop over another)', () => {
    let reads = 0;
    const sites = new Proxy(['example.test'], {
      get(target, key, receiver) {
        if (key === 'length') return ++reads === 1 ? 1 : 1e9;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    expect(parsePolicy({ killSwitchSites: sites })).toEqual({ policy: { killSwitchSites: ['example.test'] }, errors: [] });
    expect(reads).toBe(1);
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

    it('a field inherited through the prototype is not read: an object with its own prototype is no policy', () => {
      const raw = Object.create({ preset: 'relaxed', decoys: false }) as Record<string, unknown>;
      raw.logRetentionDays = 7;
      expect(parsePolicy(raw)).toEqual({ policy: {}, errors: [{ field: 'policy', error: expect.stringContaining('JSON object') }] });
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
      // Each field's own read throws: every field is reported, alone, and nothing else is.
      expect(errors).toEqual(POLICY_FIELDS.map((field) => ({ field, error: 'could not be read' })));
    });

    it('a proxy whose prototype cannot be read is one policy error', () => {
      const hostile = new Proxy(
        {},
        {
          getPrototypeOf() {
            throw new Error('boom');
          },
        },
      );
      expect(parsePolicy(hostile)).toEqual({ policy: {}, errors: [{ field: 'policy', error: expect.stringContaining('JSON object') }] });
    });

    it('a rules string of 50 MB is refused by its length alone', () => {
      const parse = vi.spyOn(JSON, 'parse');
      const huge = 'x'.repeat(50 * 1024 * 1024);
      const { policy, errors } = parsePolicy({ rules: huge, decoys: true });
      expect(parse).not.toHaveBeenCalled();
      expect(policy).toEqual({ decoys: true });
      expect(errors).toEqual([{ field: 'rules', error: 'at most 1,048,576 characters' }]);
    });
  });

  it('a policy with no prototype is read like a plain one', () => {
    const raw = Object.assign(Object.create(null) as Record<string, unknown>, { preset: 'strict', decoys: false });
    expect(parsePolicy(raw)).toEqual({ policy: { preset: 'strict', decoys: false }, errors: [] });
  });

  it.each([
    ['a Date', new Date(0)],
    ['a Map', new Map([['preset', 'strict']])],
    ['a class instance', new (class Policy {
      preset = 'strict';
    })()],
  ])('a policy that is %s, not a plain object, gives one policy error', (_name, raw) => {
    expect(parsePolicy(raw)).toEqual({ policy: {}, errors: [{ field: 'policy', error: expect.stringContaining('JSON object') }] });
  });

  it.each([
    ['NaN', Number.NaN],
    ['Infinity', Number.POSITIVE_INFINITY],
    ['minus Infinity', Number.NEGATIVE_INFINITY],
    ['minus zero', -0],
    ['1e400 (Infinity once parsed)', JSON.parse('1e400') as number],
  ])('refuses logRetentionDays %s', (_name, days) => {
    expect(parsePolicy({ logRetentionDays: days })).toEqual({ policy: {}, errors: [{ field: 'logRetentionDays', error: 'must be a whole number from 1 to 365' }] });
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

  it('a broken field locks what its last valid value locked, and nothing without one', () => {
    const broken = parsePolicy({ preset: 'turbo', killSwitchSites: ['https://example.test/'], disableUserOverride: 'yes' });
    expect(locksFrom(withFallback(broken, { preset: 'strict', killSwitchSites: ['example.test'], disableUserOverride: true }).policy)).toEqual({
      ...ALL_UNLOCKED,
      preset: true,
      userRules: true,
      siteActions: true,
      killSwitchHosts: ['example.test'],
    });
    expect(locksFrom(withFallback(broken, null).policy)).toEqual(ALL_UNLOCKED);
    // A broken field whose last valid value was false locks nothing it did not lock before.
    expect(locksFrom(withFallback(broken, { disableUserOverride: false }).policy)).toEqual(ALL_UNLOCKED);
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

// ---- the policy source (Task 3a) --------------------------------------------------------------

const KEY = STORAGE_KEYS.policyLastValid;

/** A source over a read-only managed area and a session area; `wait` only resolves when the test says so. */
function source(o: { session?: FakeStorageArea; local?: FakeStorageArea } = {}) {
  const session = o.session ?? fakeStorageArea();
  const local = o.local ?? fakeStorageArea();
  const managed = fakeStorageArea({ readOnly: true });
  const reader: { next: (() => Promise<unknown>) | null } = { next: null };
  let reads = 0;
  let t = 1000;
  const waits: { ms: number; go: () => void }[] = [];
  const src = managedPolicySource({
    read: () => {
      reads++;
      return reader.next !== null ? reader.next() : managed.area.get(null);
    },
    session: session.area,
    local: local.area,
    now: () => t,
    wait: (ms) => new Promise<void>((go) => waits.push({ ms, go })),
  });
  return {
    src,
    session,
    local,
    managed,
    reader,
    reads: () => reads,
    waits,
    /** Every wait started so far ends (the read's wait bound, the session read's, a write's). */
    releaseWaits() {
      for (const w of waits.splice(0)) w.go();
    },
    /** The administrator's policy (what Chrome hands over): replaces the managed area's content. */
    setManaged(p: Record<string, unknown>) {
      managed.data.clear();
      for (const [k, v] of Object.entries(p)) managed.data.set(k, v);
    },
    later(ms: number) {
      t += ms;
    },
    /** Makes the next reads wait until `release` is called with what they answer. */
    hold() {
      const held: { release: (v: unknown) => void; fail: (e: Error) => void }[] = [];
      reader.next = () =>
        new Promise((resolve, reject) => {
          held.push({ release: resolve, fail: reject });
        });
      return held;
    },
  };
}

const issueFields = (s: PolicyState) => s.issues.map((i) => `${i.field}:${i.kept}`);

/** A session area whose reads wait until the test answers them (`hang`), over a fake area. */
function heldSession(fake: FakeStorageArea = fakeStorageArea()) {
  const gets: { go: () => void; fail: (e: Error) => void }[] = [];
  let hang = true;
  const area = {
    ...fake.area,
    get: (keys?: unknown) => {
      if (!hang) return fake.area.get(keys as string);
      return new Promise((resolve, reject) => {
        gets.push({ go: () => void fake.area.get(keys as string).then(resolve, reject), fail: reject });
      });
    },
    set: (items: Record<string, unknown>) => fake.area.set(items),
  } as unknown as chrome.storage.StorageArea;
  return {
    fake,
    area,
    gets,
    answerNow() {
      hang = false;
    },
  };
}

/** A fresh, complete read: no issue, nothing wrong. */
const READ_OK = { issues: [], readError: null };

describe('managedPolicySource', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('getState is cached until invalidate', async () => {
    const s = source();
    s.setManaged({ preset: 'strict' });
    const a = await s.src.getState();
    const b = await s.src.getState();
    expect(s.reads()).toBe(1);
    expect(b).toBe(a);
    expect(a).toEqual({ managed: true, policy: { preset: 'strict' }, ...READ_OK, readAt: 1000, lastValidFrom: 'none', confirmed: true, everManaged: true });
    s.src.invalidate();
    s.later(5);
    expect((await s.src.getState()).readAt).toBe(1005);
    expect(s.reads()).toBe(2);
  });

  it('no policy reads as unmanaged, with the time it was read', async () => {
    const s = source();
    // The first worker of the browser session reads nothing: not confirmed (Chrome may hand the policy over later).
    expect(await s.src.getState()).toEqual({ ...UNMANAGED, readAt: 1000, lastValidFrom: 'none', confirmed: false, everManaged: false });
    expect(UNMANAGED).toBe(UNMANAGED_STATE);
    expect(UNMANAGED).toEqual({ managed: false, policy: {}, issues: [], readAt: null, readError: null, lastValidFrom: 'none', confirmed: false, everManaged: false });
  });

  it('a broken field after a valid one keeps the valid value', async () => {
    const s = source();
    s.setManaged({ preset: 'strict' });
    await s.src.getState();
    s.setManaged({ preset: 'turbo' });
    s.src.invalidate();
    const st = await s.src.getState();
    expect(st.policy).toEqual({ preset: 'strict' });
    expect(st.managed).toBe(true);
    expect(st.readError).toBeNull();
    expect(st.issues).toEqual([{ field: 'preset', error: 'must be relaxed, balanced or strict', kept: 'last-valid' }]);
  });

  it('last valid survives a new source (a worker restart in the same browser session)', async () => {
    const session = fakeStorageArea();
    const first = source({ session });
    first.setManaged({ preset: 'strict', killSwitchSites: ['example.test'] });
    await first.src.getState();
    await flush();
    expect(session.data.get(KEY)).toEqual({ preset: 'strict', killSwitchSites: ['example.test'] });
    const second = source({ session });
    second.setManaged({ preset: 'turbo', killSwitchSites: 'example.test' });
    const st = await second.src.getState();
    expect(st.policy).toEqual({ preset: 'strict', killSwitchSites: ['example.test'] });
    expect(issueFields(st)).toEqual(['preset:last-valid', 'killSwitchSites:last-valid']);
  });

  it('an unreadable managed area keeps the last valid policy and says the read failed', async () => {
    const s = source();
    s.setManaged({ preset: 'strict', decoys: true });
    await s.src.getState();
    s.src.invalidate();
    s.later(50);
    s.managed.failWith = new Error('managed storage is gone');
    const st = await s.src.getState();
    expect(st.policy).toEqual({ preset: 'strict', decoys: true });
    expect(st.managed).toBe(true);
    expect(st.readAt).toBe(1000);
    expect(st.readError).toBe('the policy could not be read: Error: managed storage is gone');
    expect(st.issues).toHaveLength(POLICY_FIELDS.length);
    expect(st.issues.filter((i) => i.kept === 'last-valid').map((i) => i.field)).toEqual(['preset', 'decoys']);
    for (const i of st.issues) expect(i.error).toBe(POLICY_READ_TEXT.readFailed);
  });

  it('an unreadable managed area with no last valid policy is unmanaged, reported', async () => {
    const s = source();
    s.managed.failWith = new Error('x'.repeat(5000));
    const st = await s.src.getState();
    expect(st.managed).toBe(false);
    expect(st.policy).toEqual({});
    expect(st.readAt).toBeNull();
    expect(st.readError!.length).toBeLessThanOrEqual(POLICY_LIMITS.maxIssueChars);
    expect(st.issues.every((i) => i.kept === 'unset')).toBe(true);
    expect(st.issues).toHaveLength(POLICY_FIELDS.length);
  });

  it('a failed read is retried by the next getState, which answers the failed state meanwhile', async () => {
    const s = source();
    s.setManaged({ preset: 'strict' });
    s.managed.failWith = new Error('hiccup');
    const failed = await s.src.getState();
    expect(failed.readError).not.toBeNull();
    s.managed.failWith = null;
    expect(await s.src.getState()).toBe(failed);
    await flush();
    expect(await s.src.getState()).toMatchObject({ managed: true, policy: { preset: 'strict' }, ...READ_OK, readAt: 1000 });
    expect(s.reads()).toBe(2);
  });

  it('no earlier policy and a broken field: unset and reported', async () => {
    const s = source();
    s.setManaged({ preset: 'turbo', decoys: true });
    const st = await s.src.getState();
    expect(st.policy).toEqual({ decoys: true });
    expect(st.issues).toEqual([{ field: 'preset', error: 'must be relaxed, balanced or strict', kept: 'unset' }]);
    expect(st.readError).toBeNull();
  });

  it('a field the administrator removed is not set, not broken, and its last valid value is gone', async () => {
    const s = source();
    s.setManaged({ preset: 'strict', decoys: true });
    await s.src.getState();
    s.setManaged({ decoys: true });
    s.src.invalidate();
    expect(await s.src.getState()).toMatchObject({ policy: { decoys: true }, issues: [] });
    await flush();
    expect(s.session.data.get(KEY)).toEqual({ decoys: true });
    // A later typo in the removed field has nothing to fall back on.
    s.setManaged({ preset: 'turbo', decoys: true });
    s.src.invalidate();
    const st = await s.src.getState();
    expect(st.policy).toEqual({ decoys: true });
    expect(issueFields(st)).toEqual(['preset:unset']);
  });

  it('invalidate during a read does not cache the old answer', async () => {
    const s = source();
    const held = s.hold();
    const old = s.src.getState();
    await flush();
    s.src.invalidate();
    const fresh = s.src.getState();
    await flush();
    expect(held).toHaveLength(2);
    held[1]!.release({ preset: 'strict' });
    held[0]!.release({ preset: 'relaxed' });
    expect((await fresh).policy).toEqual({ preset: 'strict' });
    // The old read answers its own callers only.
    expect((await old).policy).toEqual({ preset: 'relaxed' });
    expect((await s.src.getState()).policy).toEqual({ preset: 'strict' });
    expect(s.reads()).toBe(2);
  });

  it('a stale read does not overwrite a newer last valid', async () => {
    const s = source();
    const held = s.hold();
    const old = s.src.getState();
    await flush();
    s.src.invalidate();
    const fresh = s.src.getState();
    await flush();
    held[1]!.release({ preset: 'strict' });
    await fresh;
    await flush();
    expect(s.session.data.get(KEY)).toEqual({ preset: 'strict' });
    // The older read saw no policy; finishing late, it writes nothing back.
    held[0]!.release({});
    await old;
    await flush();
    expect(s.session.data.get(KEY)).toEqual({ preset: 'strict' });
    s.reader.next = null;
    s.setManaged({ preset: 'turbo' });
    s.src.invalidate();
    const st = await s.src.getState();
    expect(st.policy).toEqual({ preset: 'strict' });
    expect(issueFields(st)).toEqual(['preset:last-valid']);
  });

  it('a failed session read keeps the in-memory last valid', async () => {
    const s = source();
    s.setManaged({ preset: 'strict' });
    await s.src.getState();
    await flush();
    s.session.failWith = new Error('session gone');
    s.setManaged({ preset: 'turbo' });
    s.src.invalidate();
    const st = await s.src.getState();
    expect(st.policy).toEqual({ preset: 'strict' });
    expect(issueFields(st)[0]).toBe('preset:last-valid');
    // The same broken storage cannot save the last valid policy: said, not swallowed.
    await flush();
    const after = await s.src.getState();
    expect(issueFields(after)).toEqual(['preset:last-valid', 'policy:unset']);
    expect(after.issues[1]!.error).toBe(POLICY_READ_TEXT.notSaved);
  });

  it('a failed session read with no in-memory copy is no "none": the field is unset, the failure reported, and nothing written back', async () => {
    const session = fakeStorageArea();
    session.data.set(KEY, { preset: 'strict' });
    session.failWith = new Error('session gone');
    const s = source({ session });
    s.setManaged({ preset: 'turbo', decoys: true });
    const st = await s.src.getState();
    expect(st.policy).toEqual({ decoys: true });
    expect(issueFields(st)).toEqual(['preset:unset', 'policy:unset']);
    expect(st.issues[1]!.error).toBe(`${POLICY_READ_TEXT.lastValidUnreadable}: Error: session gone`);
    // Still reported while it is cached, and the session copy was not replaced by a looser one.
    expect(await s.src.getState()).toBe(st);
    session.failWith = null;
    await flush();
    expect(session.data.get(KEY)).toEqual({ preset: 'strict' });
    // Once the session can be read again, its last valid value counts.
    s.src.invalidate();
    const again = await s.src.getState();
    expect(again.policy).toEqual({ preset: 'strict', decoys: true });
    expect(issueFields(again)).toEqual(['preset:last-valid']);
  });

  it('a failed session read does not matter when every field is valid, and the new last valid is kept', async () => {
    const session = fakeStorageArea();
    session.failWith = new Error('session gone');
    const s = source({ session });
    s.setManaged({ preset: 'strict' });
    expect(await s.src.getState()).toMatchObject({ policy: { preset: 'strict' }, readError: null });
    await flush();
    // The policy applies; only the save of it failed, and that is said.
    expect((await s.src.getState()).issues).toEqual([{ field: 'policy', error: POLICY_READ_TEXT.notSaved, kept: 'unset' }]);
    s.setManaged({ preset: 'turbo' });
    s.src.invalidate();
    expect((await s.src.getState()).policy).toEqual({ preset: 'strict' });
  });

  it('the last valid policy read from session storage is checked again, field by field', async () => {
    const session = fakeStorageArea();
    session.data.set(KEY, {
      preset: 'turbo',
      decoys: true,
      logRetentionDays: 1e9,
      greyCaseAction: 'deny',
      killSwitchSites: ['https://example.test/'],
      rules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: '*', tool: '*', action: 'maybe' }] },
      disableUserOverride: 'yes',
      extra: 1,
    });
    const s = source({ session });
    s.managed.failWith = new Error('gone');
    const st = await s.src.getState();
    expect(st.policy).toEqual({ decoys: true, greyCaseAction: 'deny' });
    expect(st.issues.filter((i) => i.kept === 'last-valid').map((i) => i.field)).toEqual(['greyCaseAction', 'decoys']);
  });

  it('getState never rejects', async () => {
    const throwing = {
      get: () => {
        throw new Error('sync throw');
      },
      set: () => {
        throw new Error('sync throw');
      },
    } as unknown as chrome.storage.StorageArea;
    const src = managedPolicySource({
      read: () => {
        throw new Error('read throws');
      },
      session: throwing,
      local: throwing,
      now: () => 1,
      wait: () => new Promise<void>(() => undefined),
    });
    const st = await src.getState();
    expect(st.managed).toBe(false);
    expect(st.readError).toContain('read throws');
    expect(await src.getLocks()).toEqual(ALL_UNLOCKED);
    expect(await src.getManaged()).toBeNull();
    const broken = managedPolicySource({ read: async () => ({}), session: throwing, local: throwing, now: () => Number.NaN });
    await expect(broken.getState()).resolves.toMatchObject({ managed: false });
  });

  it(`the first read waits at most ${POLICY_READ_WAIT_MS} ms; past it the state is the last valid one, marked not read yet`, async () => {
    const session = fakeStorageArea();
    session.data.set(KEY, { preset: 'strict' });
    const local = fakeStorageArea();
    local.data.set(STORAGE_KEYS.policyEverManaged, true);
    const s = source({ session, local });
    const held = s.hold();
    const first = s.src.getState();
    await flush();
    // The flag read's own short bound, then the caller's wait for a profile that had a policy.
    expect(s.waits.map((w) => w.ms)).toContain(POLICY_READ_WAIT_MS);
    expect(s.waits.every((w) => w.ms === POLICY_READ_WAIT_MS || w.ms === POLICY_NEVER_MANAGED_WAIT_MS)).toBe(true);
    s.releaseWaits();
    const st = await first;
    expect(st.policy).toEqual({ preset: 'strict' });
    expect(st.readError).toBe(POLICY_READ_TEXT.notReadYet);
    expect(st.readAt).toBeNull();
    expect(st.lastValidFrom).toBe('session');
    // One whole-policy issue, not one per field.
    expect(st.issues).toEqual([{ field: 'policy', error: POLICY_READ_TEXT.notReadYet, kept: 'last-valid' }]);
    // Later calls do not wait again while the read is still out.
    expect((await s.src.getState()).readError).toBe(POLICY_READ_TEXT.notReadYet);
    expect(s.waits).toHaveLength(0);
    held[0]!.release({ preset: 'relaxed' });
    await flush();
    expect(await s.src.getState()).toEqual({ managed: true, policy: { preset: 'relaxed' }, ...READ_OK, readAt: 1000, lastValidFrom: 'session', confirmed: true, everManaged: true });
  });

  it('past the wait with nothing known, the state is unmanaged and says it is not read yet', async () => {
    const s = source();
    s.hold();
    const first = s.src.getState();
    await flush();
    s.releaseWaits();
    const st = await first;
    expect(st.managed).toBe(false);
    expect(st.policy).toEqual({});
    expect(st.readError).toBe(POLICY_READ_TEXT.notReadYet);
    expect(st.issues).toEqual([{ field: 'policy', error: POLICY_READ_TEXT.notReadYet, kept: 'unset' }]);
    expect(st.lastValidFrom).toBe('none');
    expect(st.confirmed).toBe(false);
  });

  it('past the wait, each call sees a last valid policy that arrived after the wait (not a snapshot)', async () => {
    const hs = heldSession();
    hs.fake.data.set(KEY, { preset: 'strict' });
    const s = source({ session: hs.fake });
    // Swap in the held session area for this source.
    const src = managedPolicySource({ read: () => new Promise(() => undefined), session: hs.area, local: fakeStorageArea().area, now: () => 1, wait: (ms) => new Promise<void>((go) => s.waits.push({ ms, go })) });
    const first = src.getState();
    await flush();
    s.releaseWaits();
    expect((await first).policy).toEqual({});
    hs.gets[0]!.go();
    await flush();
    const later = await src.getState();
    expect(later.policy).toEqual({ preset: 'strict' });
    expect(later).toMatchObject({ readError: POLICY_READ_TEXT.notReadYet, lastValidFrom: 'session', confirmed: true });
  });

  it('a hung session read does not stop a valid managed policy from applying at once', async () => {
    const hs = heldSession();
    const waits: (() => void)[] = [];
    const managed = { preset: 'strict' } as Record<string, unknown>;
    const src = managedPolicySource({ read: async () => ({ ...managed }), session: hs.area, local: fakeStorageArea().area, now: () => 1, wait: () => new Promise<void>((go) => waits.push(go)) });
    expect(await src.getState()).toMatchObject({ managed: true, policy: { preset: 'strict' }, ...READ_OK });
    // The last valid copy is written although the session read never answered.
    await flush();
    expect(hs.fake.data.get(KEY)).toEqual({ preset: 'strict' });
    // A broken field next: the in-memory copy (this worker) answers, without waiting on the session.
    managed.preset = 'turbo';
    src.invalidate();
    const st = await src.getState();
    expect(st.policy).toEqual({ preset: 'strict' });
    expect(st.lastValidFrom).toBe('this-worker');
    expect(issueFields(st)).toEqual(['preset:last-valid']);
    expect(hs.gets).toHaveLength(1);
  });

  it('a hung session read with a broken field is bounded, reported, and its late answer counts on the next call', async () => {
    const hs = heldSession();
    hs.fake.data.set(KEY, { preset: 'strict' });
    const waits: (() => void)[] = [];
    const src = managedPolicySource({ read: async () => ({ preset: 'turbo', decoys: true }), session: hs.area, local: fakeStorageArea().area, now: () => 1, wait: () => new Promise<void>((go) => waits.push(go)) });
    const first = src.getState();
    await flush();
    for (const go of waits.splice(0)) go();
    // The caller's own bound ends first: not read yet, nothing known.
    expect(await first).toMatchObject({ readError: POLICY_READ_TEXT.notReadYet, policy: {} });
    await flush();
    const st = await src.getState();
    expect(st.policy).toEqual({ decoys: true });
    expect(issueFields(st)).toEqual(['preset:unset', 'policy:unset']);
    expect(st.issues[1]!.error).toBe(`${POLICY_READ_TEXT.lastValidUnreadable}: ${POLICY_READ_TEXT.timedOut}`);
    // Nothing looser was written over the stored copy.
    expect(hs.fake.data.get(KEY)).toEqual({ preset: 'strict' });
    // Not kept: that call already started a read again, which waits on the same session read (one at a time).
    expect(hs.gets).toHaveLength(1);
    hs.gets[0]!.go();
    await flush();
    const again = await src.getState();
    expect(again.policy).toEqual({ preset: 'strict', decoys: true });
    expect(issueFields(again)).toEqual(['preset:last-valid']);
    expect(again.lastValidFrom).toBe('session');
  });

  it('a session read that failed once is tried again without an invalidate', async () => {
    const session = fakeStorageArea();
    session.data.set(KEY, { preset: 'strict' });
    session.failWith = new Error('hiccup');
    const s = source({ session });
    s.setManaged({ preset: 'turbo' });
    const st = await s.src.getState();
    expect(issueFields(st)).toEqual(['preset:unset', 'policy:unset']);
    session.failWith = null;
    expect(await s.src.getState()).toBe(st);
    await flush();
    const again = await s.src.getState();
    expect(again.policy).toEqual({ preset: 'strict' });
    expect(issueFields(again)).toEqual(['preset:last-valid']);
    expect(s.reads()).toBe(2);
  });

  it('a failed save of the last valid policy is reported until a later save succeeds', async () => {
    const session = fakeStorageArea();
    const s = source({ session });
    await s.src.getState();
    s.setManaged({ preset: 'strict' });
    const realSet = session.area.set.bind(session.area);
    let failSet = true;
    (session.area as { set: unknown }).set = (items: Record<string, unknown>) => (failSet ? Promise.reject(new Error('quota')) : realSet(items));
    s.src.invalidate();
    await s.src.getState();
    await flush();
    const st = await s.src.getState();
    expect(st.issues).toEqual([{ field: 'policy', error: POLICY_READ_TEXT.notSaved, kept: 'unset' }]);
    expect(Object.isFrozen(st)).toBe(true);
    failSet = false;
    s.src.invalidate();
    await s.src.getState();
    await flush();
    expect((await s.src.getState()).issues).toEqual([]);
    expect(session.data.get(KEY)).toEqual({ preset: 'strict' });
  });

  it('a save that has not finished in time is reported too', async () => {
    const session = fakeStorageArea();
    (session.area as { set: unknown }).set = () => new Promise(() => undefined);
    const s = source({ session });
    s.setManaged({ preset: 'strict' });
    await s.src.getState();
    await flush();
    expect((await s.src.getState()).issues).toEqual([]);
    s.releaseWaits();
    await flush();
    expect((await s.src.getState()).issues).toEqual([{ field: 'policy', error: POLICY_READ_TEXT.notSaved, kept: 'unset' }]);
  });

  it('lastValidFrom and confirmed tell a delivered policy from one that may not be delivered yet', async () => {
    const session = fakeStorageArea();
    const first = source({ session });
    // First worker of the browser session, empty managed area: not confirmed.
    expect(await first.src.getState()).toMatchObject({ lastValidFrom: 'none', confirmed: false, managed: false });
    // A later read of the same worker: the earlier read set an EMPTY last valid policy, which may
    // itself be a read Chrome answered before it handed the policy over: still not confirmed.
    first.src.invalidate();
    expect(await first.src.getState()).toMatchObject({ lastValidFrom: 'this-worker', confirmed: false });
    await flush();
    // A restarted worker in the same browser session finds the saved (empty) copy: not confirmed either.
    const second = source({ session });
    expect(await second.src.getState()).toMatchObject({ lastValidFrom: 'session', confirmed: false });
    // A read that returned a field is confirmed on its own, even a broken one.
    const third = source();
    third.setManaged({ preset: 'turbo' });
    expect(await third.src.getState()).toMatchObject({ lastValidFrom: 'none', confirmed: true });
  });

  it('I1: confirm() after an invalidate does not stamp a read that started before it', async () => {
    const s = source();
    const held = s.hold();
    const old = s.src.getState();
    await flush();
    s.src.invalidate();
    s.src.confirm();
    s.reader.next = null; // reads from now on answer the managed area at once
    const fresh = await s.src.getState();
    expect(fresh).toMatchObject({ confirmed: true, readError: null });
    expect(s.src.isCurrent(fresh)).toBe(true);
    expect(mayUndoPolicyEffects(s.src, fresh)).toBe(true);
    held[0]!.release({});
    const stale = await old;
    expect(stale).toMatchObject({ policy: {}, readError: null, confirmed: false });
    expect(s.src.isCurrent(stale)).toBe(false);
    expect(mayUndoPolicyEffects(s.src, stale)).toBe(false);
  });

  it('I1: a delivered read of a newer generation does not confirm an older empty read still out', async () => {
    const s = source();
    const held = s.hold();
    const old = s.src.getState();
    await flush();
    s.src.invalidate();
    s.reader.next = null;
    s.setManaged({ preset: 'strict' });
    expect((await s.src.getState()).confirmed).toBe(true);
    held[0]!.release({});
    expect((await old).confirmed).toBe(false);
  });

  it('mayUndoPolicyEffects needs the current generation, confirmed and a read that succeeded; it never throws', async () => {
    const s = source();
    const st0 = await s.src.getState();
    expect(st0.confirmed).toBe(false);
    expect(mayUndoPolicyEffects(s.src, st0)).toBe(false);
    s.src.confirm();
    const st1 = await s.src.getState();
    expect(mayUndoPolicyEffects(s.src, st1)).toBe(true);
    expect(mayUndoPolicyEffects(s.src, { ...st1, readError: 'x' })).toBe(false);
    expect(mayUndoPolicyEffects(s.src, UNMANAGED)).toBe(false);
    expect(mayUndoPolicyEffects({ isCurrent: () => { throw new Error('x'); } }, st1)).toBe(false);
  });

  it('a non-empty last valid policy confirms an empty read (a removal), and confirmed then stays for the worker', async () => {
    const session = fakeStorageArea();
    const s = source({ session });
    s.setManaged({ preset: 'strict' });
    expect((await s.src.getState()).confirmed).toBe(true);
    s.setManaged({});
    s.src.invalidate();
    expect(await s.src.getState()).toMatchObject({ managed: false, lastValidFrom: 'this-worker', confirmed: true });
    // The last valid policy is empty now; this worker already knew the policy was delivered.
    s.src.invalidate();
    expect((await s.src.getState()).confirmed).toBe(true);
    await flush();
    // A restarted worker whose saved copy is non-empty: confirmed.
    const session2 = fakeStorageArea();
    session2.data.set(KEY, { preset: 'strict' });
    expect(await source({ session: session2 }).src.getState()).toMatchObject({ lastValidFrom: 'session', confirmed: true, managed: false });
  });

  describe('a profile that never had a policy, and one that had', () => {
    /** Ends the waits of `ms` started so far. */
    const release = (s: ReturnType<typeof source>, ms: number) => {
      for (const w of s.waits.filter((x) => x.ms === ms)) w.go();
      s.waits.splice(0, s.waits.length, ...s.waits.filter((x) => x.ms !== ms));
    };
    /** Whether `p` has settled by now. */
    const settled = async (p: Promise<unknown>) => {
      let done = false;
      void p.then(() => (done = true));
      await flush();
      return done;
    };
    const everLocal = (v?: unknown) => {
      const local = fakeStorageArea();
      if (v !== undefined) local.data.set(STORAGE_KEYS.policyEverManaged, v);
      return local;
    };

    it('never managed: a read that has not answered is waited for only the short bound, and a later policy applies and sets the flag', async () => {
      const s = source({ local: everLocal() });
      const held = s.hold();
      const first = s.src.getState();
      await flush();
      // Only the short waits end (the flag read's, then the caller's): the answer comes; no long wait was needed.
      release(s, POLICY_NEVER_MANAGED_WAIT_MS);
      await flush();
      release(s, POLICY_NEVER_MANAGED_WAIT_MS);
      const st = await first;
      expect(st).toMatchObject({ managed: false, readError: POLICY_READ_TEXT.notReadYet, everManaged: false });
      held[0]!.release({ preset: 'strict' });
      await flush();
      expect(await s.src.getState()).toMatchObject({ managed: true, policy: { preset: 'strict' }, readError: null, everManaged: true });
      expect(s.local.data.get(STORAGE_KEYS.policyEverManaged)).toBe(true);
    });

    it('never managed and the read answers empty: the flag stays unset', async () => {
      const s = source({ local: everLocal() });
      expect(await s.src.getState()).toMatchObject({ managed: false, everManaged: false });
      await flush();
      expect(s.local.data.has(STORAGE_KEYS.policyEverManaged)).toBe(false);
    });

    it('a broken field counts as a policy for the flag', async () => {
      const s = source({ local: everLocal() });
      s.setManaged({ preset: 'turbo' });
      expect((await s.src.getState()).everManaged).toBe(true);
      await flush();
      expect(s.local.data.get(STORAGE_KEYS.policyEverManaged)).toBe(true);
    });

    it('ever managed: the first read is waited for up to POLICY_READ_WAIT_MS and applies when it answers within it', async () => {
      const s = source({ local: everLocal(true) });
      const held = s.hold();
      const first = s.src.getState();
      await flush();
      release(s, POLICY_NEVER_MANAGED_WAIT_MS);
      expect(await settled(first)).toBe(false);
      held[0]!.release({ preset: 'strict' });
      expect(await first).toMatchObject({ policy: { preset: 'strict' }, readError: null, everManaged: true });
    });

    it('ever managed and the read hangs: past the wait the last valid policy (or none) is in force, marked not read yet', async () => {
      const session = fakeStorageArea();
      session.data.set(KEY, { preset: 'strict' });
      const s = source({ session, local: everLocal(true) });
      s.hold();
      const first = s.src.getState();
      await flush();
      release(s, POLICY_READ_WAIT_MS);
      expect(await first).toMatchObject({ policy: { preset: 'strict' }, readError: POLICY_READ_TEXT.notReadYet, everManaged: true, lastValidFrom: 'session' });
      const none = source({ local: everLocal(true) });
      none.hold();
      const nothing = none.src.getState();
      await flush();
      release(none, POLICY_READ_WAIT_MS);
      expect(await nothing).toMatchObject({ policy: {}, readError: POLICY_READ_TEXT.notReadYet, everManaged: true, lastValidFrom: 'none' });
    });

    it('the flag cannot be read: a non-empty last valid policy in session means managed, else never managed', async () => {
      const failing = everLocal(true);
      failing.failWith = new Error('local gone');
      const session = fakeStorageArea();
      session.data.set(KEY, { preset: 'strict' });
      const withCopy = source({ session, local: failing });
      withCopy.hold();
      const a = withCopy.src.getState();
      await flush();
      release(withCopy, POLICY_NEVER_MANAGED_WAIT_MS);
      await flush();
      release(withCopy, POLICY_NEVER_MANAGED_WAIT_MS);
      // Counted as managed: the short waits are not enough, the caller waits the long bound.
      expect(await settled(a)).toBe(false);
      release(withCopy, POLICY_READ_WAIT_MS);
      expect((await a).everManaged).toBe(true);

      const empty = fakeStorageArea();
      empty.data.set(KEY, {});
      const failing2 = everLocal(true);
      failing2.failWith = new Error('local gone');
      const withoutCopy = source({ session: empty, local: failing2 });
      withoutCopy.hold();
      const b = withoutCopy.src.getState();
      await flush();
      release(withoutCopy, POLICY_NEVER_MANAGED_WAIT_MS);
      await flush();
      release(withoutCopy, POLICY_NEVER_MANAGED_WAIT_MS);
      expect((await b).everManaged).toBe(false);
    });

    /** A local area whose `get` answers only when `go()` runs (a slow first read of a cold browser). */
    const slowLocal = (v?: unknown) => {
      const local = everLocal(v);
      const answers: (() => void)[] = [];
      const realGet = local.area.get.bind(local.area);
      (local.area as { get: unknown }).get = (k: string) => new Promise((resolve, reject) => answers.push(() => void realGet(k).then(resolve, reject)));
      return { local, go: () => answers.splice(0).forEach((a) => a()) };
    };

    it('cold start of a managed browser (session empty, slow local read, managed read pending): the first decision waits and gets the policy, never a silent unmanaged state', async () => {
      const slow = slowLocal(true);
      const s = source({ local: slow.local });
      const held = s.hold();
      const first = s.src.getState();
      await flush();
      release(s, POLICY_NEVER_MANAGED_WAIT_MS);
      expect(await settled(first)).toBe(false);
      slow.go();
      await flush();
      release(s, POLICY_NEVER_MANAGED_WAIT_MS);
      expect(await settled(first)).toBe(false);
      held[0]!.release({ preset: 'strict' });
      expect(await first).toMatchObject({ managed: true, policy: { preset: 'strict' }, readError: null, everManaged: true });
    });

    it('cold start of a managed browser and the managed read hangs: past the long wait, not read yet and ever managed (the engine greys it)', async () => {
      const slow = slowLocal(true);
      const s = source({ local: slow.local });
      s.hold();
      const first = s.src.getState();
      await flush();
      slow.go();
      await flush();
      release(s, POLICY_NEVER_MANAGED_WAIT_MS);
      expect(await settled(first)).toBe(false);
      release(s, POLICY_READ_WAIT_MS);
      expect(await first).toMatchObject({ readError: POLICY_READ_TEXT.notReadYet, everManaged: true, lastValidFrom: 'none' });
    });

    it('never managed with a slow local read: no wait past the flag answer plus the short bound, and nothing marks it managed', async () => {
      const slow = slowLocal();
      const s = source({ local: slow.local });
      s.hold();
      const first = s.src.getState();
      await flush();
      slow.go();
      await flush();
      release(s, POLICY_NEVER_MANAGED_WAIT_MS);
      expect(await first).toMatchObject({ readError: POLICY_READ_TEXT.notReadYet, everManaged: false });
    });

    it('a failed flag write is retried by the next read that returns a field; this worker counts as managed meanwhile', async () => {
      const local = everLocal();
      const realSet = local.area.set.bind(local.area);
      let fail = true;
      (local.area as { set: unknown }).set = (items: Record<string, unknown>) => (fail ? Promise.reject(new Error('quota')) : realSet(items));
      const s = source({ local });
      s.setManaged({ preset: 'strict' });
      expect((await s.src.getState()).everManaged).toBe(true);
      await flush();
      expect(local.data.has(STORAGE_KEYS.policyEverManaged)).toBe(false);
      fail = false;
      s.src.invalidate();
      expect((await s.src.getState()).everManaged).toBe(true);
      await flush();
      expect(local.data.get(STORAGE_KEYS.policyEverManaged)).toBe(true);
    });

    it('an empty read never clears the flag by itself: only forgetManaged() does (the sync, once the policy is confirmed gone)', async () => {
      const s = source({ local: everLocal(true) });
      await s.src.getState();
      s.src.invalidate();
      await s.src.getState();
      await flush();
      expect(s.local.data.get(STORAGE_KEYS.policyEverManaged)).toBe(true);
      s.src.forgetManaged();
      expect((await s.src.getState()).everManaged).toBe(false);
      await flush();
      expect(s.local.data.has(STORAGE_KEYS.policyEverManaged)).toBe(false);
      // A later policy sets it again.
      s.setManaged({ preset: 'strict' });
      s.src.invalidate();
      expect((await s.src.getState()).everManaged).toBe(true);
      await flush();
      expect(s.local.data.get(STORAGE_KEYS.policyEverManaged)).toBe(true);
    });

    it('A-T3a: the flag answers false but this browser session has a non-empty last valid policy: counted as ever managed', async () => {
      const session = fakeStorageArea();
      session.data.set(KEY, { preset: 'strict' });
      const s = source({ session, local: everLocal(false) });
      s.setManaged({});
      expect((await s.src.getState()).everManaged).toBe(true);
    });
  });

  it('confirm() makes every later state confirmed, the cached one included', async () => {
    const s = source();
    const st = await s.src.getState();
    expect(st.confirmed).toBe(false);
    s.src.confirm();
    const now = await s.src.getState();
    expect(now).toEqual({ ...st, confirmed: true });
    expect(Object.isFrozen(now)).toBe(true);
    expect(s.reads()).toBe(1);
  });

  it('getLocks and getManaged come from the state', async () => {
    const s = source();
    const rules = { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: '*', tool: 'transfer_*', action: 'block' }] };
    s.setManaged({ preset: 'strict', rules: JSON.stringify(rules), killSwitchSites: ['Example.test'] });
    expect(await s.src.getLocks()).toEqual({ ...ALL_UNLOCKED, preset: true, killSwitchHosts: ['example.test'] });
    expect(await s.src.getManaged()).toEqual({ rules: rules.rules });
    expect(s.reads()).toBe(1);
  });

  it('the state is frozen: a caller cannot change what the next caller gets', async () => {
    const s = source();
    s.setManaged({ killSwitchSites: ['example.test'] });
    const st = await s.src.getState();
    expect(Object.isFrozen(st) && Object.isFrozen(st.policy) && Object.isFrozen(st.policy.killSwitchSites) && Object.isFrozen(st.issues)).toBe(true);
  });

  it('test helper self-check: the read-only fake managed area refuses writes', async () => {
    const s = source();
    s.setManaged({ preset: 'strict' });
    await s.src.getState();
    await expect(s.managed.area.set({ preset: 'relaxed' })).rejects.toThrow(READ_ONLY_ERROR);
    expect(s.managed.data.get('preset')).toBe('strict');
  });

  it('no source file changes the access level of session storage (content scripts must not read it)', () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.tsx?$/.test(name)) files.push(p);
      }
    };
    walk('src');
    expect(files.length).toBeGreaterThan(10);
    for (const f of files) expect(readFileSync(f, 'utf8'), f).not.toContain('setAccessLevel');
  });
});

describe('parseStoredPolicy', () => {
  it('keeps each valid field and drops the rest', () => {
    expect(parseStoredPolicy({ preset: 'strict', decoys: 'yes', rules: ONE_RULE })).toEqual({ preset: 'strict', rules: ONE_RULE });
  });

  it.each([undefined, null, 'strict', 42, [], new Map(), new Date(0)])('a stored value that is not a plain object (%#) is no last valid policy', (raw) => {
    expect(parseStoredPolicy(raw)).toBeNull();
  });

  it('a getter that throws drops that field only; a proxy never throws out', () => {
    const raw = { decoys: true };
    Object.defineProperty(raw, 'preset', {
      enumerable: true,
      get() {
        throw new Error('boom');
      },
    });
    expect(parseStoredPolicy(raw)).toEqual({ decoys: true });
    const hostile = new Proxy({}, { getPrototypeOf: () => { throw new Error('boom'); } });
    expect(parseStoredPolicy(hostile)).toBeNull();
  });

  it('a rule set over the limits is dropped, and the result shares nothing with the input', () => {
    expect(parseStoredPolicy({ rules: rulesOf(1001) })).toEqual({});
    const sites = ['example.test'];
    const out = parseStoredPolicy({ killSwitchSites: sites });
    sites.push('other.test');
    expect(out).toEqual({ killSwitchSites: ['example.test'] });
  });
});

describe('effective settings and retention', () => {
  const stored: Settings = { ...structuredClone(DEFAULT_SETTINGS), logRetentionDays: 30 };
  const state = (p: Partial<PolicyState>): PolicyState => ({ ...UNMANAGED, readAt: 1, ...p });

  it('effectiveSettings applies the policy to valid settings and passes a failure through unchanged', () => {
    expect(effectiveSettings({ ok: true, settings: stored }, { preset: 'strict' })).toEqual({ ok: true, settings: { ...stored, preset: 'strict' } });
    const invalid = { ok: false as const, error: 'preset: must be relaxed, balanced or strict' };
    expect(effectiveSettings(invalid, { preset: 'strict' })).toBe(invalid);
    const loaded = { ok: true as const, settings: stored };
    expect(effectiveSettings(loaded, { greyCaseAction: 'deny' })).toBe(loaded);
    // The same result as applyPolicy, for every field the policy can set.
    for (const p of [{ preset: 'relaxed' }, { decoys: true }, { logRetentionDays: 365 }, { preset: 'strict', decoys: false, logRetentionDays: 1 }] as ManagedPolicy[]) {
      expect(effectiveSettings(loaded, p)).toEqual({ ok: true, settings: applyPolicy(stored, p) });
    }
    expect(stored).toEqual({ ...structuredClone(DEFAULT_SETTINGS), logRetentionDays: 30 });
  });

  it('effectiveRetention: the policy over the person; unknown while the policy is unread or its retention broken', () => {
    expect(effectiveRetention({ ok: true, settings: stored }, state({ policy: { logRetentionDays: 365 } }))).toBe(365);
    expect(effectiveRetention({ ok: true, settings: stored }, state({}))).toBe(30);
    expect(effectiveRetention({ ok: false, error: 'x' }, state({}))).toBe(LOG_RETENTION_DAYS_DEFAULT);
    expect(effectiveRetention({ ok: true, settings: stored }, state({ readError: POLICY_READ_TEXT.notReadYet }))).toBeNull();
    expect(effectiveRetention({ ok: true, settings: stored }, state({ readError: 'x', policy: { logRetentionDays: 90 } }))).toBe(90);
    expect(effectiveRetention({ ok: true, settings: stored }, state({ issues: [{ field: 'logRetentionDays', error: 'x', kept: 'unset' }] }))).toBeNull();
  });

  it('a settings write under a policy retention of 365 does not prune the log to the stored 30 days', () => {
    const prune = vi.fn(async () => undefined);
    const pruner = retentionPruner(prune, () => 5);
    const managed = state({ managed: true, policy: { logRetentionDays: 365 } });
    pruner.apply({ ok: true, settings: stored }, managed);
    expect(prune).toHaveBeenCalledWith(5, 365);
    pruner.apply({ ok: true, settings: { ...stored, advanced: true } }, managed);
    expect(prune).toHaveBeenCalledTimes(1);
    // The organisation's value goes away: the person's own applies, and the log is pruned with it.
    pruner.apply({ ok: true, settings: stored }, state({}));
    expect(prune).toHaveBeenLastCalledWith(5, 30);
    // A policy that cannot be read prunes nothing.
    pruner.apply({ ok: true, settings: { ...stored, logRetentionDays: 1 } }, state({ readError: 'x' }));
    expect(prune).toHaveBeenCalledTimes(2);
  });

  it('a pruner whose prune rejects or throws never throws', () => {
    const pruner = retentionPruner(() => Promise.reject(new Error('x')), () => 1);
    expect(() => pruner.apply({ ok: true, settings: stored }, state({}))).not.toThrow();
    const throwing = retentionPruner(() => {
      throw new Error('x');
    }, () => 1);
    expect(() => throwing.apply({ ok: true, settings: stored }, state({}))).not.toThrow();
  });
});

describe('policyFingerprint and policySummary (the policy log row)', () => {
  const st = (p: Partial<PolicyState>): PolicyState => ({ ...UNMANAGED, readAt: 1, confirmed: true, ...p });

  it('a change of value counts, not only of field names (P10)', () => {
    const strict = st({ managed: true, policy: { preset: 'strict' } });
    const relaxed = st({ managed: true, policy: { preset: 'relaxed' } });
    expect(policySummary(strict)).toEqual(policySummary(relaxed));
    expect(policyFingerprint(strict)).not.toBe(policyFingerprint(relaxed));
    const rules = (tool: string) => st({ managed: true, policy: { rules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: '*', tool, action: 'block' }] } } });
    expect(policyFingerprint(rules('a'))).not.toBe(policyFingerprint(rules('b')));
  });

  it('ignores when it was read, whether it is confirmed, where the last valid policy came from and key order', () => {
    const a = st({ managed: true, policy: { preset: 'strict', decoys: true }, readAt: 5, confirmed: false, lastValidFrom: 'none', everManaged: false });
    const b = st({ managed: true, policy: { decoys: true, preset: 'strict' }, readAt: 99, confirmed: true, lastValidFrom: 'session', everManaged: true });
    expect(policyFingerprint(a)).toBe(policyFingerprint(b));
  });

  it('issues count; storage and not-read-yet issues do not (they are this browser, not the policy)', () => {
    const base = st({ managed: true, policy: { preset: 'strict' } });
    const broken = st({ ...base, issues: [{ field: 'decoys', error: 'must be true or false', kept: 'unset' }] });
    const notSaved = st({ ...base, issues: [{ field: 'policy', error: POLICY_READ_TEXT.notSaved, kept: 'unset' }] });
    expect(policyFingerprint(broken)).not.toBe(policyFingerprint(base));
    expect(policyFingerprint(notSaved)).toBe(policyFingerprint(base));
    expect(policySummary(broken)).toEqual({ managed: true, fields: ['preset'], issues: ['decoys: must be true or false'] });
  });

  it('the summary names fields in policy order, never values, and is bounded', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ field: 'preset' as const, error: `e${i} ${'x'.repeat(400)}`, kept: 'unset' as const }));
    const sum = policySummary(st({ managed: true, policy: { disableUserOverride: true, preset: 'strict', killSwitchSites: ['secret.example.test'] }, issues: many }));
    expect(sum.fields).toEqual(['preset', 'killSwitchSites', 'disableUserOverride']);
    expect(JSON.stringify(sum.fields)).not.toContain('secret');
    expect(sum.issues).toHaveLength(POLICY_LIMITS.maxIssues);
    for (const i of sum.issues) expect(i.length).toBeLessThanOrEqual(POLICY_LIMITS.maxIssueChars);
  });

  it('M6: an issue with a varying cause counts by its kind (a flaky session read writes no extra row)', () => {
    const base = st({ managed: true, policy: { preset: 'strict' } });
    const lost = (why: string) => st({ ...base, issues: [{ field: 'policy', error: `${POLICY_READ_TEXT.lastValidUnreadable}: ${why}`, kept: 'unset' }] });
    expect(policyFingerprint(lost('timed out'))).toBe(policyFingerprint(lost('Error: quota')));
    expect(policyFingerprint(lost('timed out'))).not.toBe(policyFingerprint(base));
    // The row itself still says why.
    expect(policySummary(lost('timed out')).issues).toEqual([`policy: ${POLICY_READ_TEXT.lastValidUnreadable}: timed out`]);
  });

  it('extra effects of the policy (Task 5) count', () => {
    const s0 = st({ managed: true, policy: { killSwitchSites: ['example.test'] } });
    expect(policyFingerprint(s0, { killSwitchApplied: false })).not.toBe(policyFingerprint(s0, { killSwitchApplied: true }));
    expect(policyFingerprint(s0)).toBe(policyFingerprint(s0, {}));
  });
});
