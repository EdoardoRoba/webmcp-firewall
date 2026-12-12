import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { canonicalJson } from '../../src/shared/canonical';
import { firstMatchingRule, globMatch, isSiteKey, legacySiteKey, plainSiteKey, RULESET_LIMITS, siteKey, validateRuleSet, type Rule } from '../../src/engine/rules';

const valid = {
  format: 'webmcp-firewall.rules',
  version: 1,
  rules: [{ site: 'localhost:5180', tool: 'transfer_funds', when: { amount: { gt: 500 } }, action: 'block', note: 'cap' }],
};
const validRule = valid.rules[0]!;

const accepted: Record<string, unknown> = {
  'the cap rule set': valid,
  'an empty rule list': { format: 'webmcp-firewall.rules', version: 1, rules: [] },
  'every condition key': {
    format: 'webmcp-firewall.rules',
    version: 1,
    rules: [
      {
        site: '*',
        tool: '*',
        when: { a: { eq: { x: 1 }, ne: null, gt: 1, gte: 1, lt: 9, lte: 9, in: [1, 'a'], notIn: [], glob: 'p-*' } },
        action: 'ask',
      },
    ],
  },
};

const L = RULESET_LIMITS;
const withRule = (r: Record<string, unknown>) => ({ ...valid, rules: [{ ...validRule, ...r }] });
const keys = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`a${i}`, { gt: 1 }]));
const items = (n: number) => Array.from({ length: n }, (_, i) => i);
/** An object whose canonical JSON is exactly `chars` long: {"s":"xxx..."} is 8 characters plus the run. */
const jsonOf = (chars: number) => ({ s: 'x'.repeat(chars - 8) });

/** At the limits: still valid. */
const atLimits: Record<string, unknown> = {
  '1,000 rules': { ...valid, rules: Array.from({ length: L.maxRules }, () => validRule) },
  'a 1,000-char site, tool, note and glob': withRule({ site: 's'.repeat(1000), tool: 't'.repeat(1000), note: 'n'.repeat(1000), when: { a: { glob: 'g'.repeat(1000) } } }),
  '20 when keys': withRule({ when: keys(L.maxWhenKeys) }),
  'in and notIn of 100 items': withRule({ when: { a: { in: items(100), notIn: items(100) } } }),
  // 1,000 code points, 2,000 UTF-16 units: JSON Schema maxLength counts code points.
  'a 1,000-code-point site of astral characters': withRule({ site: '\u{1F600}'.repeat(1000) }),
};

/** Over the limits, and checked by both validators. */
const overLimits: Record<string, unknown> = {
  '1,001 rules': { ...valid, rules: Array.from({ length: L.maxRules + 1 }, () => validRule) },
  'a 1,001-char site': withRule({ site: 's'.repeat(1001) }),
  'a 1,001-char tool': withRule({ tool: 't'.repeat(1001) }),
  'a 1,001-char note': withRule({ note: 'n'.repeat(1001) }),
  'a 1,001-char glob': withRule({ when: { a: { glob: 'g'.repeat(1001) } } }),
  'a 1,001-char argument name': withRule({ when: { ['a'.repeat(1001)]: { gt: 1 } } }),
  '21 when keys': withRule({ when: keys(L.maxWhenKeys + 1) }),
  'in of 101 items': withRule({ when: { a: { in: items(101) } } }),
  'notIn of 101 items': withRule({ when: { a: { notIn: items(101) } } }),
};

const rejected: Record<string, unknown> = {
  ...overLimits,
  'version 2': { ...valid, version: 2 },
  'unknown action': { ...valid, rules: [{ ...validRule, action: 'maybe' }] },
  'missing site': { ...valid, rules: [{ tool: 'transfer_funds', action: 'block' }] },
  'string gt': { ...valid, rules: [{ ...validRule, when: { amount: { gt: '500' } } }] },
  'extra top-level key': { ...valid, extra: true },
  'rules not an array': { ...valid, rules: {} },
  null: null,
  'unknown key in a rule': { ...valid, rules: [{ ...validRule, extra: 1 }] },
  'unknown condition key': { ...valid, rules: [{ ...validRule, when: { amount: { between: [1, 2] } } }] },
  'empty site': { ...valid, rules: [{ ...validRule, site: '' }] },
  'condition not an object': { ...valid, rules: [{ ...validRule, when: { amount: 500 } }] },
};
Object.assign(accepted, atLimits);

/**
 * Canonical-JSON length of `eq`/`ne` values and `in`/`notIn` items: Ajv cannot express it, so these
 * are checked against `validateRuleSet` only (not in the schema agreement test).
 */
describe('validateRuleSet: value size (validateRuleSet only)', () => {
  test('the sample sizes are what they say', () => {
    expect(canonicalJson(jsonOf(1000)).length).toBe(1000);
    expect(canonicalJson(jsonOf(1001)).length).toBe(1001);
  });

  test('an eq object whose canonical JSON is 1,000 chars is accepted, 1,001 rejected', () => {
    expect(validateRuleSet(withRule({ when: { a: { eq: jsonOf(1000) } } })).ok).toBe(true);
    const r = validateRuleSet(withRule({ when: { a: { eq: jsonOf(1001) } } }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toContain('rules[0].when.a.eq');
  });

  test.each(['ne', 'in', 'notIn'])('%s values over the size limit are rejected', (k) => {
    const v = k === 'ne' ? jsonOf(1001) : [1, jsonOf(1001)];
    expect(validateRuleSet(withRule({ when: { a: { [k]: v } } })).ok).toBe(false);
  });
});

test('limits are the documented values', () => {
  expect(RULESET_LIMITS).toEqual({ maxRules: 1000, maxStringChars: 1000, maxWhenKeys: 20, maxListItems: 100, maxValueJsonChars: 1000 });
});

describe('validateRuleSet', () => {
  test.each(Object.entries(accepted))('accepts %s', (_name, x) => {
    const result = validateRuleSet(x);
    expect(result).toEqual({ ok: true, value: x });
  });

  test.each(Object.entries(rejected))('rejects %s', (_name, x) => {
    const result = validateRuleSet(x);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThan(0);
  });
});

test('JSON Schema and validateRuleSet agree', () => {
  const schemaPath = resolve(process.cwd(), 'schemas/rules.v1.schema.json');
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as object;
  const validate = new Ajv2020({ strict: true }).compile(schema);
  for (const x of [...Object.values(accepted), ...Object.values(rejected)]) {
    expect(validate(x)).toBe(validateRuleSet(x).ok);
  }
});

test('globMatch', () => {
  expect(globMatch('*.example.test', 'a.example.test')).toBe(true);
  expect(globMatch('*.example.test', 'example.test')).toBe(false);
  expect(globMatch('transfer_*', 'transfer_funds')).toBe(true);
  expect(globMatch('a?c', 'abc')).toBe(true);
  expect(globMatch('[x]', '[x]')).toBe(true);
  expect(globMatch('[x]', 'x')).toBe(false);
  expect(globMatch('Transfer_*', 'TRANSFER_FUNDS')).toBe(true);
  expect(globMatch('transfer', 'transfer_funds')).toBe(false);
});

test('siteKey', () => {
  expect(siteKey('http://localhost:5180')).toBe('localhost:5180');
  expect(siteKey('https://a.test')).toBe('a.test');
  expect(siteKey('https://a.test:443')).toBe('a.test');
});

test('a Unicode host becomes its punycode site key, so a look-alike shows as what it is (milestone 4, Task 5)', () => {
  const key = siteKey('http://' + String.fromCodePoint(0x430) + 'pple.test');
  expect(key.startsWith('xn--')).toBe(true);
  expect(key).toBe('xn--pple-43d.test');
  expect(key).not.toBe('apple.test');
});

test('siteKey drops one trailing dot of the host: example.test. is the site example.test', () => {
  expect(siteKey('http://example.test.')).toBe('example.test');
  expect(siteKey('http://example.test.:8080')).toBe('example.test:8080');
  expect(siteKey('https://example.test.:443')).toBe('example.test');
  expect(siteKey('http://127.0.0.1.')).toBe('127.0.0.1');
  expect(siteKey('http://[::1]:5180')).toBe('[::1]:5180');
});

test('isSiteKey: only what siteKey makes from an http(s) origin', () => {
  for (const ok of ['a.test', 'localhost:5180', 'a.test:80', 'a.test:443', '127.0.0.1', '[::1]:5180']) expect(isSiteKey(ok), ok).toBe(true);
  for (const bad of ['', 'a.test.', 'A.test', 'a.test/', 'a.test:0080', 'opaque:doc-1', 'http://a.test', 'u@a.test', 'a b']) expect(isSiteKey(bad), bad).toBe(false);
});

test('legacySiteKey: the dotted form a key had before', () => {
  expect(legacySiteKey('a.test')).toBe('a.test.');
  expect(legacySiteKey('a.test:8080')).toBe('a.test.:8080');
  expect(legacySiteKey('a.test.')).toBeNull();
  expect(legacySiteKey('[::1]:5180')).toBeNull();
  expect(legacySiteKey('opaque:doc-1')).toBeNull();
  expect(plainSiteKey('a.test.:8080')).toBe('a.test:8080');
  expect(plainSiteKey('a.test.')).toBe('a.test');
  expect(plainSiteKey('a.test')).toBeNull();
  expect(plainSiteKey('a.test..')).toBeNull();
});

describe('firstMatchingRule', () => {
  const cap: Rule = { site: 'localhost:5180', tool: 'transfer_funds', when: { amount: { gt: 500 } }, action: 'block', note: 'cap' };
  const SITE = 'localhost:5180';

  test('the cap rule matches only amounts over the cap', () => {
    expect(firstMatchingRule([cap], SITE, 'transfer_funds', { amount: 900 })).toBe(cap);
    expect(firstMatchingRule([cap], SITE, 'transfer_funds', { amount: 100 })).toBeNull();
  });

  test('a missing argument never matches a condition', () => {
    expect(firstMatchingRule([cap], SITE, 'transfer_funds', {})).toBeNull();
    expect(firstMatchingRule([cap], SITE, 'transfer_funds', undefined)).toBeNull();
  });

  test('site and tool must match', () => {
    expect(firstMatchingRule([cap], 'a.test', 'transfer_funds', { amount: 900 })).toBeNull();
    expect(firstMatchingRule([cap], SITE, 'get_balance', { amount: 900 })).toBeNull();
  });

  test('in and notIn', () => {
    const unknownPayee: Rule = { site: '*', tool: 'transfer_funds', when: { payeeId: { notIn: ['p-alice', 'p-bob'] } }, action: 'ask' };
    const knownPayee: Rule = { site: '*', tool: 'transfer_funds', when: { payeeId: { in: ['p-alice', 'p-bob'] } }, action: 'allow' };
    expect(firstMatchingRule([unknownPayee], SITE, 'transfer_funds', { payeeId: 'p-quickcash' })).toBe(unknownPayee);
    expect(firstMatchingRule([unknownPayee], SITE, 'transfer_funds', { payeeId: 'p-alice' })).toBeNull();
    expect(firstMatchingRule([knownPayee], SITE, 'transfer_funds', { payeeId: 'p-bob' })).toBe(knownPayee);
    expect(firstMatchingRule([knownPayee], SITE, 'transfer_funds', { payeeId: 'p-quickcash' })).toBeNull();
  });

  test('first match wins in list order', () => {
    const allowAll: Rule = { site: '*', tool: '*', action: 'allow' };
    expect(firstMatchingRule([cap, allowAll], SITE, 'transfer_funds', { amount: 900 })).toBe(cap);
    expect(firstMatchingRule([allowAll, cap], SITE, 'transfer_funds', { amount: 900 })).toBe(allowAll);
    expect(firstMatchingRule([cap, allowAll], SITE, 'transfer_funds', { amount: 100 })).toBe(allowAll);
  });

  test('eq, ne, range and glob conditions', () => {
    const rule = (when: Rule['when']): Rule => ({ site: '*', tool: '*', when, action: 'block' });
    expect(firstMatchingRule([rule({ to: { eq: { iban: 'LV12' } } })], SITE, 't', { to: { iban: 'LV12' } })).not.toBeNull();
    expect(firstMatchingRule([rule({ to: { ne: 'p-alice' } })], SITE, 't', { to: 'p-alice' })).toBeNull();
    expect(firstMatchingRule([rule({ n: { gte: 5, lt: 10 } })], SITE, 't', { n: 5 })).not.toBeNull();
    expect(firstMatchingRule([rule({ n: { gte: 5, lt: 10 } })], SITE, 't', { n: 10 })).toBeNull();
    expect(firstMatchingRule([rule({ n: { lte: 5 } })], SITE, 't', { n: '1' })).toBeNull();
    expect(firstMatchingRule([rule({ p: { glob: 'p-*' } })], SITE, 't', { p: 'P-Quick' })).not.toBeNull();
    expect(firstMatchingRule([rule({ p: { glob: 'p-*' } })], SITE, 't', { p: 7 })).toBeNull();
  });
});

describe('firstMatchingRule with hostile argument values', () => {
  function nested(levels: number, leaf: unknown): unknown {
    let v = leaf;
    for (let i = 0; i < levels; i++) v = [v];
    return v;
  }
  const r = (when: Rule['when']): Rule[] => [{ site: '*', tool: '*', when, action: 'block' }];
  const deep = { v: nested(3000, 'p-x') };
  const cyclic: Record<string, unknown> = {};
  cyclic.v = cyclic;

  it('a too-deep or cyclic value matches no eq/in and every ne/notIn, and never throws', () => {
    for (const args of [deep, cyclic]) {
      expect(firstMatchingRule(r({ v: { eq: 'p-x' } }), 's', 't', args)).toBeNull();
      expect(firstMatchingRule(r({ v: { in: ['p-x'] } }), 's', 't', args)).toBeNull();
      expect(firstMatchingRule(r({ v: { ne: 'p-x' } }), 's', 't', args)).not.toBeNull();
      expect(firstMatchingRule(r({ v: { notIn: ['p-x'] } }), 's', 't', args)).not.toBeNull();
    }
  });

  it('a BigInt value equals nothing', () => {
    expect(firstMatchingRule(r({ v: { eq: 1 } }), 's', 't', { v: 1n })).toBeNull();
  });

  it('shallow nested values still compare', () => {
    expect(firstMatchingRule(r({ v: { eq: [['p-x']] } }), 's', 't', { v: [['p-x']] })).not.toBeNull();
  });
});
