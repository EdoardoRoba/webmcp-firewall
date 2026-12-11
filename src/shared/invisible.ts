/**
 * Characters that are invisible or reorder text when shown: C0/C1 controls, zero-width and
 * joiner characters, line/paragraph separators, bidi embeddings, overrides, isolates and marks,
 * the BOM and tag characters. Built from code points (no invisible literals in source). Used by
 * the engine (removed from log text) and the UI pages (shown as visible tokens).
 */
export const INVISIBLE_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x061c, 0x061c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
  [0xe0000, 0xe007f],
];

const esc = (cp: number): string => `\\u{${cp.toString(16)}}`;

/** A global, unicode-aware class of INVISIBLE_RANGES, minus the code points in `except`. */
export function invisiblePattern(except: readonly number[] = []): RegExp {
  const parts: string[] = [];
  for (const [a, b] of INVISIBLE_RANGES) {
    let start = a;
    for (let cp = a; cp <= b + 1; cp++) {
      if (cp === b + 1 || except.includes(cp)) {
        if (cp > start) parts.push(cp - 1 === start ? esc(start) : `${esc(start)}-${esc(cp - 1)}`);
        start = cp + 1;
      }
    }
  }
  return new RegExp(`[${parts.join('')}]`, 'gu');
}
