import { describe, expect, it } from 'vitest';
import { firstMatchingRule, RULESET_LIMITS, validateRuleSet, type Rule } from '../../src/engine/rules';
import { allowsEverything, conditionsSummary, draftOf, moveRule, ruleOf, ruleWarning, RULE_EDIT_TEXT, defaultPortNote, rulesKey, siteNeverMatches, testRule, type RuleDraft } from '../../src/ui/shared/rule-edit';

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

describe('ruleWarning (fix round 1)', () => {
  const W = RULE_EDIT_TEXT.warnings;
  const allow = (site: string, tool: string, when?: Rule['when']): Rule => ({ site, tool, action: 'allow', ...(when === undefined ? {} : { when }) });

  it('one site, every tool', () => {
    expect(ruleWarning(allow('bank.test', '*'))).toBe(W.everyToolOnSite);
    expect(W.everyToolOnSite).toBe(
      "This rule lets every call to any tool on this site through without asking, even calls the protection level would ask about or block. Only your organization's rules or a trap tool being called on the tab block it, and a call whose input could not be read in full still asks you first.",
    );
  });

  it('every site, every tool: ?*, ** and *? sites count as every site', () => {
    for (const site of ['*', '**', '?*', '*?']) expect(ruleWarning(allow(site, '*')), site).toBe(W.everyToolEverySite);
    expect(W.everyToolEverySite).toBe(W.everyToolOnSite.replace('on this site', 'on every site'));
  });

  it('every site, one tool, no conditions', () => {
    for (const site of ['*', '?*']) expect(ruleWarning(allow(site, 'transfer_funds')), site).toBe(W.oneToolEverySite);
    expect(W.oneToolEverySite).toBe('This rule allows this tool on every site without asking. Any site can give a tool this name.');
  });

  it('no warning with conditions, for ask or block, or for one site and one tool', () => {
    expect(ruleWarning(allow('*', 'transfer_funds', { amount: { lt: 10 } }))).toBeNull();
    expect(ruleWarning(allow('*', '*', { amount: { lt: 10 } }))).toBeNull();
    expect(ruleWarning({ site: '*', tool: '*', action: 'ask' })).toBeNull();
    expect(ruleWarning(allow('bank.test', 'transfer_funds'))).toBeNull();
    expect(ruleWarning(allow('?', '*'))).toBe(W.everyToolEverySite);
    expect(ruleWarning(null as unknown as Rule)).toBeNull();
  });
});

describe('site patterns that can never match (fix round 1)', () => {
  const T = RULE_EDIT_TEXT;
  const site = (s: string) => ruleOf({ ...cap, site: s });

  it('a scheme, a path or user info is refused', () => {
    for (const s of ['https://bank.test', 'bank.test/', 'http://bank.test:80', 'user@bank.test', 'bank.test/*']) expect(site(s), s).toEqual({ ok: false, errors: [T.siteUrl] });
    expect(T.siteUrl).toBe('Write the site as bank.test, without https:// or a path.');
  });

  it('a query is refused; a glob ? is kept', () => {
    expect(site('bank.test?a=1')).toEqual({ ok: false, errors: [T.siteUrl] });
    expect(site('bank.tes?')).toMatchObject({ ok: true, rule: { site: 'bank.tes?' } });
    expect(site('?ank.test:?443')).toMatchObject({ ok: true });
  });

  it('a default port is accepted (http on 443, https on 80 are real sites) with a note', () => {
    expect(site('bank.test:443')).toMatchObject({ ok: true, rule: { site: 'bank.test:443' } });
    expect(site('bank.test:80')).toMatchObject({ ok: true, rule: { site: 'bank.test:80' } });
    expect(defaultPortNote('bank.test:443')).toBe('This matches only http://bank.test:443. For https://bank.test write bank.test.');
    expect(defaultPortNote('bank.test:80')).toBe('This matches only https://bank.test:80. For http://bank.test write bank.test.');
    expect(defaultPortNote(`a${String.fromCodePoint(0x202e)}.test:443`)).toContain('a⟨U+202E⟩.test');
    expect(defaultPortNote('bank.test:8443')).toBeNull();
    expect(defaultPortNote('bank.test')).toBeNull();
    expect(defaultPortNote(5)).toBeNull();
  });

  it('a trailing dot, an empty or leading-zero port, # and a backslash are refused, each with its message', () => {
    for (const s of ['bank.test.', 'bank.test.:8080']) expect(site(s), s).toEqual({ ok: false, errors: [T.siteDot] });
    for (const s of ['bank.test:', 'bank.test:0443', 'bank.test:00']) expect(site(s), s).toEqual({ ok: false, errors: [T.sitePortForm] });
    expect(site('bank.test#x')).toEqual({ ok: false, errors: [T.siteHash] });
    expect(site('bank\\test')).toEqual({ ok: false, errors: [T.siteBackslash] });
    for (const s of ['bank.test.', 'bank.test:', 'bank.test:0443', 'bank.test#x', 'bank\\test']) expect(siteNeverMatches(s), s).toBe(true);
    expect(site('bank.test:*')).toMatchObject({ ok: true });
    expect(site('bank.test:0')).toMatchObject({ ok: true });
  });

  it('upper case is lower-cased', () => {
    expect(site('Bank.TEST')).toMatchObject({ ok: true, rule: { site: 'bank.test' } });
  });

  it('non-ASCII names are refused with their xn-- form when it can be computed', () => {
    expect(site('bücher.test')).toEqual({ ok: false, errors: [T.siteIdn('xn--bcher-kva.test')] });
    expect(T.siteIdn('xn--bcher-kva.test')).toBe('Write international names in their xn-- form: xn--bcher-kva.test');
    expect(site('*.bücher.test')).toEqual({ ok: false, errors: [T.siteIdn('*.xn--bcher-kva.test')] });
    expect(site('bü*.test')).toEqual({ ok: false, errors: [T.siteIdn(null)] });
    expect(T.siteIdn(null)).toBe('Write international names in their xn-- form.');
  });

  it('siteNeverMatches names stored sites the engine can never key', () => {
    for (const s of ['https://bank.test', 'bank.test/', 'a@bank.test', 'bücher.test', 'bank.test?a=1', 'bank .test']) expect(siteNeverMatches(s), s).toBe(true);
    for (const s of ['bank.test', '*', '*.bank.test', 'Bank.Test', 'localhost:5190', 'bank.test:443', 'bank.test:80']) expect(siteNeverMatches(s), s).toBe(false);
    expect(siteNeverMatches(5)).toBe(false);
  });
});

describe('rulesKey (fix round 1)', () => {
  it('an empty note is the same as none', () => {
    expect(rulesKey([{ ...capRule, note: '' }])).toBe(rulesKey([{ site: capRule.site, tool: capRule.tool, when: capRule.when, action: 'block' }]));
    expect(rulesKey([capRule])).not.toBe(rulesKey([{ ...capRule, note: 'other' }]));
  });

  it('field order does not matter; a cyclic list gets a key of its own', () => {
    expect(rulesKey([{ action: 'block', tool: 't', site: 's' } as Rule])).toBe(rulesKey([{ site: 's', tool: 't', action: 'block' }]));
    const c: Record<string, unknown> = { site: 's', tool: 't', action: 'block' };
    c.when = c;
    expect(rulesKey([c as unknown as Rule])).not.toBe(rulesKey([c as unknown as Rule]));
  });
});

describe('wide-rule warnings by site pattern (fix round 2)', () => {
  const W = RULE_EDIT_TEXT.warnings;
  const allow = (site: string, tool: string): Rule => ({ site, tool, action: 'allow' });

  it('a wildcard in a label anyone can register is every site', () => {
    expect(ruleWarning(allow('*.github.io', '*'))).toBe(W.everyToolEverySite);
    for (const s of ['*.*', 'bank.*', '*.com', '?*.*', '*.*:*', '*:*', 'bank.te?t']) expect(ruleWarning(allow(s, '*')), s).toBe(W.everyToolEverySite);
    expect(ruleWarning(allow('*.*', 'transfer_funds'))).toBe(W.oneToolEverySite);
    expect(ruleWarning(allow('bank.*', 'transfer_funds'))).toBe(W.oneToolEverySite);
    expect(ruleWarning(allow('*.com', 'transfer_funds'))).toBe(W.oneToolEverySite);
  });

  it('a wildcard elsewhere is every site matching the pattern', () => {
    for (const s of ['*.bank.test', 'bank.test:*', 'a?.bank.test']) expect(ruleWarning(allow(s, '*')), s).toBe(W.everyToolPattern);
    expect(W.everyToolPattern).toBe(W.everyToolOnSite.replace('on this site', 'on every site matching this pattern'));
    expect(ruleWarning(allow('*.bank.test', 'transfer_funds'))).toBeNull();
  });

  it('a tool pattern on every site has its own warning', () => {
    expect(ruleWarning(allow('*', 'transfer_*'))).toBe(W.toolPatternEverySite);
    expect(ruleWarning(allow('*.com', 'get_?'))).toBe(W.toolPatternEverySite);
    expect(W.toolPatternEverySite).toBe('This rule allows every tool whose name matches this pattern on every site without asking. Any site can give a tool such a name.');
    expect(ruleWarning(allow('bank.test', 'transfer_*'))).toBeNull();
  });
});
