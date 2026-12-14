import { describe, expect, it } from 'vitest';
import { RULESET_LIMITS, type Rule } from '../../src/engine/rules';
import { utf8Bytes } from '../../src/ui/shared/export';
import { IMPORT_MAX_BYTES, IMPORT_MAX_DEPTH, IMPORT_TEXT, importSummary, parseRulesImport } from '../../src/ui/shared/import';
import { RULE_EDIT_TEXT } from '../../src/ui/shared/rule-edit';

const BOM = String.fromCharCode(0xfeff);
const RLO = String.fromCodePoint(0x202e);
const set = (rules: unknown[], over: Record<string, unknown> = {}) => JSON.stringify({ format: 'webmcp-firewall.rules', version: 1, rules, ...over });
const rule = (over: Record<string, unknown> = {}) => ({ site: 'shop.test', tool: 'get_*', action: 'ask', ...over });
const parse = (text: string) => parseRulesImport(text, utf8Bytes(text));

describe('parseRulesImport', () => {
  it.each([
    ['over 1 MiB (byteLength)', () => parseRulesImport(set([]), IMPORT_MAX_BYTES + 1), IMPORT_TEXT.tooLarge],
    ['a byteLength that is not a number', () => parseRulesImport(set([]), Number.NaN), IMPORT_TEXT.tooLarge],
    ['not JSON', () => parse('{"format": '), IMPORT_TEXT.notJson],
    ['a JSON array', () => parse('[]'), IMPORT_TEXT.notRulesFile],
    ['version: 2', () => parse(set([], { version: 2 })), 'version: must be 1'],
    ['a missing format', () => parse(JSON.stringify({ version: 1, rules: [] })), IMPORT_TEXT.notRulesFile],
    ['1,001 rules', () => parse(set(Array.from({ length: RULESET_LIMITS.maxRules + 1 }, () => rule()))), 'rules: at most 1000 rules'],
    ['a 1,001-char site', () => parse(set([rule({ site: 'a'.repeat(1001) })])), 'rules[0].site: at most 1000 characters'],
    ['a deep eq over the value cap', () => parse(set([rule({ when: { a: { eq: [[[['x'.repeat(1000)]]]] } } })])), 'rules[0].when.a.eq: at most 1000 characters as JSON'],
    ['an extra top-level key', () => parse(set([], { extra: true })), 'rule set: unknown key "extra"'],
    ['a settings backup file', () => parse(JSON.stringify({ rev: 3, preset: 'balanced', userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [] } })), IMPORT_TEXT.settingsFile],
    ['a log export', () => parse(JSON.stringify({ format: 'webmcp-firewall.log', version: 1, untrusted: true, events: [] })), IMPORT_TEXT.notRulesFile],
    ['a duplicate key', () => parse('{"format":"webmcp-firewall.rules","version":1,"rules":[{"site":"a.test","tool":"t","action":"block","action":"allow"}]}'), IMPORT_TEXT.duplicateKey('action')],
    ['a duplicate key written with an escape', () => parse('{"format":"webmcp-firewall.rules","version":1,"version":1,"rules":[]}'.replace('"version":1,"rules"', '"\\u0076ersion":1,"rules"')), IMPORT_TEXT.duplicateKey('version')],
  ])('import refuses %s', (_label, run, error) => {
    const r = run();
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors).toContain(error);
  });

  it('import refuses {"__proto__":{"polluted":true}} and pollutes nothing', () => {
    const r = parse('{"__proto__":{"polluted":true}}');
    expect(r.ok).toBe(false);
    const withFormat = parse('{"format":"webmcp-firewall.rules","version":1,"rules":[],"__proto__":{"polluted":true}}');
    expect(withFormat.ok).toBe(false);
    if (!withFormat.ok) expect(withFormat.errors).toContain('rule set: unknown key "__proto__"');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('import accepts "constructor" and "__proto__" keys inside when as data, and nothing changes', () => {
    const text = '{"format":"webmcp-firewall.rules","version":1,"rules":[{"site":"a.test","tool":"t","when":{"constructor":{"eq":1},"__proto__":{"eq":2}},"action":"block"}]}';
    const r = parse(text);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const when = r.rules.rules[0]!.when!;
    expect(Object.keys(when)).toEqual(['constructor', '__proto__']);
    expect(Object.getPrototypeOf(when)).toBe(Object.prototype);
    expect(typeof ({} as { constructor: unknown }).constructor).toBe('function');
    expect(({} as Record<string, unknown>).eq).toBeUndefined();
  });

  it('accepts a file with a BOM', () => {
    const text = BOM + set([rule()]);
    const r = parseRulesImport(text, utf8Bytes(text));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.rules.rules).toEqual([rule()]);
    // Only one BOM is taken off.
    expect(parse(BOM + BOM + set([])).ok).toBe(false);
  });

  it('a megabyte of nested arrays is refused before parsing, quickly and without a stack overflow', () => {
    const half = (IMPORT_MAX_BYTES - 2) / 2;
    const text = '['.repeat(half) + ']'.repeat(half);
    const r = parse(text);
    expect(r).toEqual({ ok: false, errors: [IMPORT_TEXT.tooDeep] });
    const objects = '{"a":'.repeat(200_000);
    expect(parse(objects)).toEqual({ ok: false, errors: [IMPORT_TEXT.tooDeep] });
  });

  it('nesting up to the bound a valid rule set can need is read', () => {
    let value: unknown = 1;
    for (let i = 0; i < 60; i++) value = [value];
    const r = parse(set([rule({ when: { a: { in: [value] } } })]));
    expect(r.ok).toBe(true);
    expect(IMPORT_MAX_DEPTH).toBeGreaterThanOrEqual(70);
  });

  it('errors are cut and cleaned: a long or hostile key never makes a long or invisible message', () => {
    const key = `${RLO}${'k'.repeat(100_000)}`;
    const r = parse(set([{ ...rule(), [key]: 1 }]));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    for (const e of r.errors) {
      expect(e.length).toBeLessThanOrEqual(300);
      expect(e).not.toContain(RLO);
    }
    expect(r.errors.join('\n')).toContain('⟨U+202E⟩');
  });

  it('many errors are capped with a count of the rest', () => {
    const r = parse(set(Array.from({ length: 500 }, () => ({ site: 1, tool: 2, action: 3 }))));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.errors.length).toBeLessThanOrEqual(101);
    expect(r.errors[r.errors.length - 1]).toMatch(/^and [\d,]+ more$/);
  });

  it('the summary counts rules, Allow rules, wide rules and sites that never match', () => {
    const rules: Rule[] = [
      { site: 'shop.test', tool: '*', action: 'allow' },
      { site: '*', tool: 'pay', action: 'allow' },
      { site: 'shop.test', tool: 'get_x', action: 'allow' },
      { site: 'https://shop.test', tool: 'x', action: 'block' },
      { site: 'shop.test', tool: 'x', action: 'ask' },
    ];
    const r = parse(set(rules));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.summary).toEqual({ rules: 5, allow: 3, wide: 2, neverMatch: 1 });
    expect(importSummary(rules).wide).toBe(2);
    expect(RULE_EDIT_TEXT.warnings.everyToolOnSite.length).toBeGreaterThan(0);
  });
});
