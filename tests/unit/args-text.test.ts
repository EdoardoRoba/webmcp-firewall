import { afterEach, describe, expect, it, vi } from 'vitest';
import { ARG_HEAD_CHARS, ARG_KEY_CHARS, ARG_STRING_CHARS, ARG_TAIL_CHARS, argsText, EXACT_COUNT_UNITS } from '../../src/shared/args-text';

/** The M1 renderer's string cut (Array.from over the whole string): the reference for short strings. */
function m1StringValue(s: string): string {
  const cps = Array.from(s);
  if (cps.length <= ARG_STRING_CHARS) return JSON.stringify(s);
  const head = cps.slice(0, ARG_HEAD_CHARS).join('');
  const tail = cps.slice(cps.length - ARG_TAIL_CHARS).join('');
  return `${JSON.stringify(head)} … (${cps.length - ARG_HEAD_CHARS - ARG_TAIL_CHARS} characters not shown) … ${JSON.stringify(tail)}`;
}
function m1KeyText(k: string): string {
  const cps = Array.from(k);
  if (cps.length <= ARG_KEY_CHARS) return JSON.stringify(k);
  return `${JSON.stringify(cps.slice(0, ARG_KEY_CHARS).join(''))}… (${cps.length - ARG_KEY_CHARS} more characters)`;
}

const emoji = '\u{1F642}';
const hi = '\ud83d';
const lo = '\ude42';

/** The longest string any spied call received. */
function longestStringArg(spy: { mock: { calls: unknown[][] } }): number {
  let max = 0;
  for (const args of spy.mock.calls) for (const a of args) if (typeof a === 'string') max = Math.max(max, a.length);
  return max;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('argsText: bounded work on huge strings', () => {
  it('a 20 MB string renders head and tail without copying or scanning it whole', () => {
    const s = `${'a'.repeat(ARG_HEAD_CHARS - 1)}${emoji}${'b'.repeat(20_000_000)}${emoji}${'c'.repeat(ARG_TAIL_CHARS - 1)}`;
    const from = vi.spyOn(Array, 'from');
    const stringify = vi.spyOn(JSON, 'stringify');
    const { text, incomplete } = argsText({ memo: s, to: 'acct-attacker' });
    expect(incomplete).toBe(true);
    expect(text).toContain(`"${'a'.repeat(ARG_HEAD_CHARS - 1)}${emoji}" … (about 20000000 characters not shown) … "${emoji}${'c'.repeat(ARG_TAIL_CHARS - 1)}"`);
    expect(text).toContain('"to": "acct-attacker"');
    expect(longestStringArg(from)).toBeLessThanOrEqual(ARG_STRING_CHARS);
    expect(longestStringArg(stringify)).toBeLessThanOrEqual(2 * ARG_STRING_CHARS);
  });

  it('a huge key is cut the same way', () => {
    const k = `${'k'.repeat(ARG_KEY_CHARS - 1)}${emoji}${'z'.repeat(3_000_000)}`;
    const from = vi.spyOn(Array, 'from');
    const { text, incomplete } = argsText({ [k]: 1 });
    expect(incomplete).toBe(true);
    expect(text).toContain(`"${'k'.repeat(ARG_KEY_CHARS - 1)}${emoji}"… (about 3000000 more characters): 1`);
    expect(longestStringArg(from)).toBeLessThanOrEqual(ARG_STRING_CHARS);
  });

  it('astral characters at both cut boundaries are kept whole, on either side of the exact-count limit', () => {
    for (const middle of [1000, EXACT_COUNT_UNITS + 10]) {
      const s = `${'a'.repeat(ARG_HEAD_CHARS - 1)}${emoji}${emoji}${'b'.repeat(middle)}${emoji}${emoji}${'c'.repeat(ARG_TAIL_CHARS - 1)}`;
      const { text } = argsText(s);
      expect(text.startsWith(`"${'a'.repeat(ARG_HEAD_CHARS - 1)}${emoji}" … (`)).toBe(true);
      expect(text.endsWith(`… "${emoji}${'c'.repeat(ARG_TAIL_CHARS - 1)}"`)).toBe(true);
      expect(text).not.toMatch(/\\ud83d|\\ude42/i);
    }
  });

  it('under the exact-count limit the output is the M1 output, lone surrogates included', () => {
    const samples = [
      'x'.repeat(2000),
      'x'.repeat(2001),
      emoji.repeat(2000),
      emoji.repeat(2001),
      `${'a'.repeat(1499)}${hi}${'b'.repeat(1000)}${lo}${'c'.repeat(299)}`,
      `${'a'.repeat(1499)}${lo}${hi}${'b'.repeat(1000)}${hi}${lo}${lo}${'c'.repeat(299)}`,
      `${hi.repeat(3000)}`,
      `${lo}${emoji.repeat(1200)}${hi}${'d'.repeat(900)}${hi}`,
    ];
    for (const s of samples) expect(argsText(s).text).toBe(m1StringValue(s));
    for (const k of ['k'.repeat(100), 'k'.repeat(101), emoji.repeat(101), `${'k'.repeat(99)}${hi}${lo}${lo}zz`, `${hi.repeat(150)}`]) {
      expect(argsText({ [k]: 1 }).text).toBe(`{\n  ${m1KeyText(k)}: 1\n}`);
    }
  });
});
