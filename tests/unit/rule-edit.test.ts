import { describe, expect, it } from 'vitest';
import { firstMatchingRule, RULESET_LIMITS, validateRuleSet, type Rule } from '../../src/engine/rules';
import { allowsEverything, conditionsSummary, draftOf, moveRule, ruleOf, RULE_EDIT_TEXT, testRule, type RuleDraft } from '../../src/ui/shared/rule-edit';

const cap: RuleDraft = { site: 'localhost:5190', tool: 'transfer_test', when: '{"amount":{"gt":500}}', action: 'block', note: 'Amount cap 500' };
const capRule: Rule = { site: 'localhost:5190', tool: 'transfer_test', when: { amount: { gt: 500 } }, action: 'block', note: 'Amount cap 500' };

const validatorErrors = (rule: unknown): string[] => {
  const r = validateRuleSet({ format: 'webmcp-firewall.rules', version: 1, rules: [rule] });
  return r.ok ? [] : r.errors;
};

describe('ruleOf', () => {
  it('accepts the amount cap rule', () => {
    expect(ruleOf(cap)).toEqual({ ok: true, rule: capRule });
  });

  it('leaves out an empty note and empty conditions', () => {
    expect(ruleOf({ ...cap, when: '', note: '' })).toEqual({ ok: true, rule: { site: 'localhost:5190', tool: 'transfer_test', action: 'block' } });
    expect(ruleOf({ ...cap, when: '  \n ' })).toMatchObject({ ok: true, rule: { site: 'localhost:5190' } });
  });

  it("rejects a string where a number is needed with the validator's own error text", () => {
    const r = ruleOf({ ...cap, when: '{"amount":{"gt":"500"}}' });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    const expected = validatorErrors({ ...capRule, when: { amount: { gt: '500' } } });
    expect(expected.length).toBeGreaterThan(0);
    expect(r.errors).toEqual(expected.map((e) => e.replace(/^rules\[0\]\./, '')));
  });

  it('rejects conditions that are not JSON', () => {
    expect(ruleOf({ ...cap, when: '{' })).toEqual({ ok: false, errors: ['Conditions: not valid JSON'] });
  });

  it('rejects an empty site', () => {
    const r = ruleOf({ ...cap, site: '' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors.join('\n')).toContain('site: must be a non-empty string');
  });

  it('rejects conditions that are not an object', () => {
    const r = ruleOf({ ...cap, when: '[1]' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toEqual(['when: must be an object']);
  });

  it('rejects a site with spaces, which would never match', () => {
    expect(ruleOf({ ...cap, site: 'localhost:5190 ' })).toEqual({ ok: false, errors: [RULE_EDIT_TEXT.siteSpaces] });
  });

  it('rejects conditions text past its limit without parsing it', () => {
    expect(ruleOf({ ...cap, when: ' '.repeat(RULE_EDIT_TEXT.whenMaxChars + 1) })).toEqual({ ok: false, errors: [RULE_EDIT_TEXT.whenTooLong] });
  });

  it('an action that is not one of the three is refused', () => {
    expect(ruleOf({ ...cap, action: 'maybe' as never }).ok).toBe(false);
  });

  it('__proto__ in the conditions is an own argument name and changes no prototype', () => {
    const r = ruleOf({ ...cap, when: '{"__proto__":{"eq":1},"amount":{"gt":1}}' });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const when = r.rule.when!;
    expect(Object.hasOwn(when, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(when)).toBe(Object.prototype);
    expect(Object.keys(when)).toEqual(['__proto__', 'amount']);
    expect(({} as Record<string, unknown>).eq).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'eq')).toBe(false);
    // It matches only a call that has an own argument of that name.
    expect(firstMatchingRule([r.rule], 'localhost:5190', 'transfer_test', { amount: 2 })).toBeNull();
    expect(firstMatchingRule([r.rule], 'localhost:5190', 'transfer_test', JSON.parse('{"__proto__":1,"amount":2}'))).toBe(r.rule);
  });

  it('a rule round-trips through draftOf', () => {
    expect(draftOf(capRule)).toEqual({ ...cap, when: JSON.stringify(capRule.when, null, 2) });
    expect(ruleOf(draftOf(capRule))).toEqual({ ok: true, rule: capRule });
    expect(draftOf({ site: 'a.test', tool: 't', action: 'allow' })).toEqual({ site: 'a.test', tool: 't', when: '', action: 'allow', note: '' });
  });

  it('draftOf of a malformed stored rule never throws', () => {
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const bad of [null, 3, 'x', [], { site: 5, tool: {}, action: 'nope' }, { site: 'a', tool: 'b', action: 'block', when: cyclic }]) {
      const d = draftOf(bad as unknown as Rule);
      expect(typeof d.site).toBe('string');
      expect(typeof d.when).toBe('string');
      expect(['allow', 'ask', 'block']).toContain(d.action);
    }
  });
});

describe('moveRule', () => {
  const a: Rule = { site: 'a.test', tool: 'a', action: 'allow' };
  const b: Rule = { site: 'b.test', tool: 'b', action: 'ask' };
  const c: Rule = { site: 'c.test', tool: 'c', action: 'block' };

  it('moves a rule and returns a new list', () => {
    const list = [a, b, c];
    expect(moveRule(list, 0, 2)).toEqual([b, c, a]);
    expect(moveRule(list, 2, 1)).toEqual([a, c, b]);
    expect(list).toEqual([a, b, c]);
  });

  it('out of bounds or not whole numbers: the same order', () => {
    const list = [a, b, c];
    for (const [from, to] of [
      [0, -1],
      [2, 3],
      [-1, 0],
      [5, 0],
      [0.5, 1],
      [Number.NaN, 1],
    ]) {
      const moved = moveRule(list, from!, to!);
      expect(moved).toEqual(list);
      expect(moved).not.toBe(list);
    }
  });
});

describe('testRule', () => {
  const allowAll: Rule = { site: 'localhost:5190', tool: '*', action: 'allow' };

  it("uses the engine's matcher: the cap rule matches 900, not 100", () => {
    expect(testRule([capRule], 'localhost:5190', 'transfer_test', '{"amount":900}')).toEqual({ ok: true, match: 0, action: 'block' });
    expect(testRule([capRule], 'localhost:5190', 'transfer_test', '{"amount":100}')).toEqual({ ok: true, match: -1, action: null });
    const list = [capRule, allowAll];
    for (const args of [{ amount: 900 }, { amount: 100 }, {}]) {
      const r = testRule(list, 'localhost:5190', 'transfer_test', JSON.stringify(args));
      const engine = firstMatchingRule(list, 'localhost:5190', 'transfer_test', args);
      expect(r).toEqual({ ok: true, match: engine === null ? -1 : list.indexOf(engine), action: engine?.action ?? null });
    }
  });

  it('first matching rule wins', () => {
    expect(testRule([allowAll, capRule], 'localhost:5190', 'transfer_test', '{"amount":900}')).toEqual({ ok: true, match: 0, action: 'allow' });
  });

  it('empty arguments are a call with none', () => {
    expect(testRule([allowAll], 'localhost:5190', 'x', '')).toEqual({ ok: true, match: 0, action: 'allow' });
    expect(testRule([capRule], 'localhost:5190', 'transfer_test', '')).toEqual({ ok: true, match: -1, action: null });
  });

  it('invalid argument JSON, a site that is not a site key, or no tool: not ok', () => {
    expect(testRule([capRule], 'localhost:5190', 'transfer_test', '{').ok).toBe(false);
    expect(testRule([capRule], 'https://localhost:5190', 'transfer_test', '{}')).toEqual({ ok: false, error: RULE_EDIT_TEXT.testSite });
    expect(testRule([capRule], 'LOCALHOST:5190', 'transfer_test', '{}')).toEqual({ ok: false, error: RULE_EDIT_TEXT.testSite });
    expect(testRule([capRule], 'localhost:5190', '', '{}')).toEqual({ ok: false, error: RULE_EDIT_TEXT.testTool });
  });

  it('a matcher that throws on a malformed rule is not ok, never a throw', () => {
    const bad = { site: 'localhost:5190', tool: 'x', action: 'block', when: { a: { glob: 5 } } } as unknown as Rule;
    const r = testRule([bad], 'localhost:5190', 'x', '{"a":"s"}');
    expect(r.ok).toBe(false);
  });
});

describe('allowsEverything', () => {
  it('flags an allow rule with no conditions for every tool', () => {
    expect(allowsEverything({ site: 'a.test', tool: '*', action: 'allow' })).toBe(true);
    expect(allowsEverything({ site: 'a.test', tool: '**', action: 'allow', when: {} })).toBe(true);
    expect(allowsEverything({ site: 'a.test', tool: '?*', action: 'allow' })).toBe(true);
  });

  it('not for a named tool, conditions, or ask and block', () => {
    expect(allowsEverything({ site: 'a.test', tool: 'get_*', action: 'allow' })).toBe(false);
    expect(allowsEverything({ site: 'a.test', tool: '*', action: 'allow', when: { a: { eq: 1 } } })).toBe(false);
    expect(allowsEverything({ site: 'a.test', tool: '*', action: 'ask' })).toBe(false);
    expect(allowsEverything({ site: 'a.test', tool: '*', action: 'block' })).toBe(false);
    expect(allowsEverything(null as unknown as Rule)).toBe(false);
  });
});

describe('conditionsSummary', () => {
  it('reads each condition', () => {
    expect(conditionsSummary({ amount: { gt: 500 } })).toBe('amount > 500');
    expect(conditionsSummary({ to: { glob: '*.test' }, n: { in: [1, 2] } })).toBe('to matches "*.test"; n is one of [1,2]');
    expect(conditionsSummary(undefined)).toBe(RULE_EDIT_TEXT.noConditions);
    expect(conditionsSummary({})).toBe(RULE_EDIT_TEXT.noConditions);
  });

  it('is bounded whatever the conditions hold', () => {
    const when: Record<string, unknown> = {};
    for (let i = 0; i < RULESET_LIMITS.maxWhenKeys; i++) when[`${'k'.repeat(RULESET_LIMITS.maxStringChars - 3)}${i}`] = { in: Array.from({ length: 100 }, () => 'v'.repeat(990)) };
    expect(conditionsSummary(when as Rule['when']).length).toBeLessThanOrEqual(RULE_EDIT_TEXT.summaryChars + 20);
    expect(conditionsSummary('junk' as unknown as Rule['when'])).toBe(RULE_EDIT_TEXT.unreadable);
  });
});
