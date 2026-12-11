import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { firstMatchingRule, globMatch, siteKey, validateRuleSet, type Rule } from '../../src/engine/rules';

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

const rejected: Record<string, unknown> = {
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
