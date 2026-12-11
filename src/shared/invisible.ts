/**
 * Characters that are invisible or reorder text when shown: C0/C1 controls, zero-width and
 * joiner characters, line/paragraph separators, bidi embeddings, overrides, isolates and marks,
 * fillers and blanks that render empty, variation selectors, the BOM and tag characters. Built
 * from code points (no invisible literals in source). For display and log strings only: the
 * engine removes them from log text, the UI pages show them as visible tokens.
 */
export const INVISIBLE_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x1f],
  [0x7f, 0x9f],
  [0x00ad, 0x00ad], // soft hyphen
  [0x034f, 0x034f], // combining grapheme joiner
  [0x061c, 0x061c],
  [0x115f, 0x1160], // Hangul fillers
  [0x17b4, 0x17b5], // Khmer inherent vowels
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2060, 0x2064],
  [0x2066, 0x2069],
  [0x2800, 0x2800], // braille blank
  [0x3164, 0x3164], // Hangul filler
  [0xfe00, 0xfe0f], // variation selectors
  [0xfeff, 0xfeff],
  [0xffa0, 0xffa0], // halfwidth Hangul filler
  [0xe0000, 0xe007f], // tags
  [0xe0100, 0xe01ef], // variation selectors supplement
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
