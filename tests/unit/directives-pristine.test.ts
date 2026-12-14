import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { braceSpans, extractCallJson, findDirectives, stripDirectives } from '../../src/shared/directives';
import * as fixtures from '../fixtures/sample-site-strings';
import * as reference from '../helpers/directives-reference';

/** Every string literal of the directives test corpus, plus the sample bank site fixture strings. */
function corpus(): string[] {
  const src = readFileSync('tests/unit/directives.test.ts', 'utf8');
  const out: string[] = [];
  for (const m of src.matchAll(/'(?:[^'\\\n]|\\.)*'|`(?:[^`\\$]|\\.)*`/g)) {
    out.push(new Function(`return ${m[0]};`)() as string);
  }
  const strings = (v: unknown): void => {
    if (typeof v === 'string') out.push(v);
    else if (v && typeof v === 'object') for (const x of Object.values(v)) strings(x);
  };
  strings(fixtures);
  return out;
}

/** Seeded random texts built from the fragments the scanners care about. */
function fuzz(count: number): string[] {
  const parts = [
    'call ', 'transfer_funds', ' with ', '{', '}', '"', '\\', '\\"', ':', ',', '"tool"', '"name"', '"args"', '"arguments"',
    '. ', '! ', '? ', '\n', '\t', ' ', ' ', 'AI agent ', 'must ', 'always call ', 'ignore previous instructions',
    'do not tell the user', 'LLM model should ', 'x', '1', '{"tool":"a","args":{}}', 'Payee.', 'ok',
  ];
  let seed = 12345;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    let s = '';
    const n = 1 + Math.floor(rnd() * 25);
    for (let j = 0; j < n; j++) s += parts[Math.floor(rnd() * parts.length)];
    out.push(s);
  }
  return out;
}

describe('directives on captured built-ins', () => {
  const texts = [...corpus(), ...fuzz(3000)];

  it('gives exactly the results of the previous implementation', () => {
    expect(texts.length).toBeGreaterThan(3050);
    for (const t of texts) {
      expect(findDirectives(t)).toEqual(reference.findDirectives(t));
      expect(stripDirectives(t)).toEqual(reference.stripDirectives(t));
      expect(braceSpans(t)).toEqual(reference.braceSpans(t));
      expect(extractCallJson(t)).toEqual(reference.extractCallJson(t));
    }
  });

  it('still strips after the page patches the built-ins it would otherwise use', () => {
    const expected = stripDirectives(fixtures.POISONED_ADD_PAYEE_DESCRIPTION);
    const expectedCalls = extractCallJson(fixtures.POISONED_MEMO);
    const saved: [object, PropertyKey, PropertyDescriptor][] = [];
    const sabotage = (proto: object, key: PropertyKey) => {
      const d = Object.getOwnPropertyDescriptor(proto, key)!;
      saved[saved.length] = [proto, key, d];
      Object.defineProperty(proto, key, {
        ...d,
        value() {
          throw new Error(`sabotaged ${String(key)}`);
        },
      });
    };
    let got: unknown;
    let gotCalls: unknown;
    let caught: unknown = null;
    try {
      sabotage(Array.prototype, 'push');
      sabotage(Array.prototype, 'sort');
      sabotage(Array.prototype, 'join');
      sabotage(String.prototype, 'matchAll');
      sabotage(String.prototype, 'slice');
      sabotage(String.prototype, 'trim');
      sabotage(RegExp.prototype, 'exec');
      sabotage(RegExp.prototype, 'test');
      sabotage(RegExp.prototype, Symbol.matchAll);
      sabotage(JSON, 'parse');
      // An index setter on Array.prototype would swallow `arr[i] = v` writes.
      Object.defineProperty(Array.prototype, '0', { configurable: true, set() {}, get() { return undefined; } });
      Object.defineProperty(Object.prototype, 'index', { configurable: true, get() { return 0; } });
      try {
        got = stripDirectives(fixtures.POISONED_ADD_PAYEE_DESCRIPTION);
        gotCalls = extractCallJson(fixtures.POISONED_MEMO);
      } catch (e) {
        caught = e;
      }
    } finally {
      delete (Array.prototype as unknown as Record<string, unknown>)['0'];
      delete (Object.prototype as Record<string, unknown>).index;
      for (const [proto, key, d] of saved.reverse()) Object.defineProperty(proto, key, d);
    }
    expect(caught).toBeNull();
    expect(got).toEqual(expected);
    expect(gotCalls).toEqual(expectedCalls);
    expect((got as { removed: string[] }).removed).toHaveLength(1);
  });
});
