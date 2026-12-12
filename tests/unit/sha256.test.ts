import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256Hex, utf16Bytes } from '../../src/shared/sha256';

describe('sha256Hex', () => {
  it('matches the standard digest for lengths around every padding boundary', () => {
    for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000, 100_000]) {
      const bytes = new Uint8Array(n).map((_, i) => (i * 31 + 7) & 0xff);
      expect(sha256Hex(bytes), String(n)).toBe(createHash('sha256').update(bytes).digest('hex'));
    }
    expect(sha256Hex(new TextEncoder().encode('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('utf16Bytes keeps lone surrogates apart', () => {
    expect(sha256Hex(utf16Bytes('a\ud800'))).not.toBe(sha256Hex(utf16Bytes('a\ud801')));
    expect([...utf16Bytes('A€')]).toEqual([0x41, 0, 0xac, 0x20]);
  });
});
