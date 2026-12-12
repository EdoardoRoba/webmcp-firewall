/**
 * Source hygiene: no raw bidi or invisible characters in source files (write them as `\u` escapes).
 * A raw one can make code read differently from how it runs (Trojan Source), and it is invisible in review.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';

const ROOT = join(__dirname, '..', '..');
const DIRS = ['src', 'tests', 'e2e', 'scripts'];
const SOURCE = /\.(ts|tsx|js|mjs|cjs|json|html|css|md)$/;
/** U+200B-200F, U+202A-202E, U+2066-2069, U+FEFF. */
const HIDDEN = /[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;

function files(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    if (n === 'node_modules' || n.startsWith('.')) return [];
    const p = join(dir, n);
    return statSync(p).isDirectory() ? files(p) : SOURCE.test(n) ? [p] : [];
  });
}

/** `file:line U+XXXX` for every line holding a hidden character. */
export function hiddenCharacters(paths: string[]): string[] {
  const found: string[] = [];
  for (const p of paths) {
    readFileSync(p, 'utf8')
      .split('\n')
      .forEach((line, i) => {
        const m = HIDDEN.exec(line);
        if (m) found.push(`${relative(ROOT, p)}:${i + 1} U+${m[0].codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`);
      });
  }
  return found;
}

it('no source file holds a raw bidi or invisible character', () => {
  const paths = DIRS.flatMap((d) => files(join(ROOT, d)));
  expect(paths.length).toBeGreaterThan(50);
  expect(hiddenCharacters(paths)).toEqual([]);
});

it('the pattern catches every banned range', () => {
  for (const cp of [0x200b, 0x200f, 0x202a, 0x202e, 0x2066, 0x2069, 0xfeff]) expect(HIDDEN.test(`a${String.fromCodePoint(cp)}b`)).toBe(true);
  for (const cp of [0x200a, 0x2010, 0x2029, 0x202f, 0x2065, 0x206a]) expect(HIDDEN.test(String.fromCodePoint(cp))).toBe(false);
});
