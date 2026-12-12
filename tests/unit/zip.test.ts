// @vitest-environment node
/**
 * The store zip is written by scripts/zip.ts (Node's zlib only): the same entries give the same
 * bytes, in any input order, on any day. These tests read it back two ways: with the repository's
 * own central-directory reader, and byte by byte against the zip format (APPNOTE.TXT 4.3), so a
 * field written wrong is seen even where a lenient reader would not mind it. The system `unzip -t`
 * run is in the task report and in `npm run package` checks (scripts/package.ts).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { crc32, DEFLATE_LEVEL, DOS_DATE_1980_01_01, readZip, UNIX_FILE_MODE, zipDeterministic, type ZipEntry } from '../../scripts/zip';

const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;

/** 1 MB of bytes that compress a little but not to nothing (a fixed pseudo-random sequence). */
function megabyte(): Buffer {
  const b = Buffer.alloc(1_048_576);
  let x = 0x2545f491;
  for (let i = 0; i < b.length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    b[i] = i % 3 === 0 ? (x & 0xff) : 0x61 + (i % 7);
  }
  return b;
}

const UTF8_NAME = `assets/caf${String.fromCodePoint(0xe9)}-${String.fromCodePoint(0x4e16)}.txt`;
const THREE: ZipEntry[] = [
  { path: 'manifest.json', data: Buffer.from('{"name":"x"}\n') },
  { path: 'big.bin', data: megabyte() },
  { path: UTF8_NAME, data: Buffer.from('fake text, p-alice\n') },
];

interface Central {
  madeBy: number;
  needed: number;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  compressed: number;
  size: number;
  nameLength: number;
  extraLength: number;
  commentLength: number;
  disk: number;
  internal: number;
  external: number;
  offset: number;
  name: string;
}

/** Every central directory record, read field by field. */
function centralRecords(zip: Buffer): { records: Central[]; end: { count: number; size: number; offset: number; comment: number } } {
  const e = zip.length - 22;
  expect(zip.readUInt32LE(e)).toBe(END);
  const end = { count: zip.readUInt16LE(e + 10), size: zip.readUInt32LE(e + 12), offset: zip.readUInt32LE(e + 16), comment: zip.readUInt16LE(e + 20) };
  expect(zip.readUInt16LE(e + 8)).toBe(end.count);
  const records: Central[] = [];
  let p = end.offset;
  for (let i = 0; i < end.count; i++) {
    expect(zip.readUInt32LE(p)).toBe(CENTRAL);
    const nameLength = zip.readUInt16LE(p + 28);
    const extraLength = zip.readUInt16LE(p + 30);
    const commentLength = zip.readUInt16LE(p + 32);
    records.push({
      madeBy: zip.readUInt16LE(p + 4),
      needed: zip.readUInt16LE(p + 6),
      flags: zip.readUInt16LE(p + 8),
      method: zip.readUInt16LE(p + 10),
      time: zip.readUInt16LE(p + 12),
      date: zip.readUInt16LE(p + 14),
      crc: zip.readUInt32LE(p + 16),
      compressed: zip.readUInt32LE(p + 20),
      size: zip.readUInt32LE(p + 24),
      nameLength,
      extraLength,
      commentLength,
      disk: zip.readUInt16LE(p + 34),
      internal: zip.readUInt16LE(p + 36),
      external: zip.readUInt32LE(p + 38),
      offset: zip.readUInt32LE(p + 42),
      name: zip.subarray(p + 46, p + 46 + nameLength).toString('utf8'),
    });
    p += 46 + nameLength + extraLength + commentLength;
  }
  expect(p).toBe(end.offset + end.size);
  expect(p).toBe(e);
  return { records, end };
}

let dir = '';
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

describe('deterministic zip', () => {
  it('the same entries give the same bytes, in any input order', () => {
    const a = zipDeterministic(THREE);
    const b = zipDeterministic([THREE[2]!, THREE[0]!, THREE[1]!].map((e) => ({ path: e.path, data: Buffer.from(e.data) })));
    expect(b.equals(a)).toBe(true);
  });

  it('readZip reads back every entry, names and bytes', () => {
    const back = readZip(zipDeterministic(THREE));
    expect(back.map((e) => e.path)).toEqual(['big.bin', UTF8_NAME, 'manifest.json'].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))));
    for (const e of THREE) expect(back.find((b) => b.path === e.path)!.data.equals(e.data), e.path).toBe(true);
    for (const e of back) expect(e.mode).toBe(UNIX_FILE_MODE);
  });

  it('entries are sorted by the bytes of their UTF-8 path, not by locale', () => {
    const names = ['b.txt', 'B.txt', 'a/z.txt', 'a.txt', UTF8_NAME, '_x.txt'];
    const back = readZip(zipDeterministic(names.map((path) => ({ path, data: Buffer.from(path) }))));
    expect(back.map((e) => e.path)).toEqual([...names].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))));
  });

  it('timestamps, attributes and flags are fixed; no extra field, comment, directory entry or data descriptor', () => {
    const zip = zipDeterministic(THREE);
    const { records, end } = centralRecords(zip);
    expect(end.count).toBe(3);
    expect(end.comment).toBe(0);
    expect(DOS_DATE_1980_01_01).toBe((0 << 9) | (1 << 5) | 1);
    for (const r of records) {
      expect(r.time, r.name).toBe(0);
      expect(r.date, r.name).toBe(DOS_DATE_1980_01_01);
      // Made by Unix (3), spec 2.0; regular file, rw-r--r--; no DOS attribute bits.
      expect(r.madeBy).toBe((3 << 8) | 20);
      expect(r.external).toBe(((UNIX_FILE_MODE << 16) >>> 0));
      expect(UNIX_FILE_MODE).toBe(0o100644);
      expect(r.internal).toBe(0);
      expect(r.disk).toBe(0);
      expect(r.extraLength).toBe(0);
      expect(r.commentLength).toBe(0);
      // Bit 11 (names are UTF-8), bit 1 for a deflated entry (maximum compression), and nothing
      // else: no encryption, no data descriptor.
      expect(r.flags, r.name).toBe(r.method === 8 ? 0x0802 : 0x0800);
      expect(r.name.endsWith('/')).toBe(false);
      expect(r.name).not.toContain('\\');
      // The local header repeats the same fields, with no extra field either.
      const p = r.offset;
      expect(zip.readUInt32LE(p)).toBe(LOCAL);
      expect(zip.readUInt16LE(p + 4)).toBe(r.needed);
      expect(zip.readUInt16LE(p + 6)).toBe(r.flags);
      expect(zip.readUInt16LE(p + 8)).toBe(r.method);
      expect(zip.readUInt16LE(p + 10)).toBe(0);
      expect(zip.readUInt16LE(p + 12)).toBe(DOS_DATE_1980_01_01);
      expect(zip.readUInt32LE(p + 14)).toBe(r.crc);
      expect(zip.readUInt32LE(p + 18)).toBe(r.compressed);
      expect(zip.readUInt32LE(p + 22)).toBe(r.size);
      expect(zip.readUInt16LE(p + 26)).toBe(r.nameLength);
      expect(zip.readUInt16LE(p + 28)).toBe(0);
    }
  });

  it('CRC32 and sizes are right; deflate at the fixed level, or stored when deflate does not help', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(crc32(Buffer.alloc(0))).toBe(0);
    expect(DEFLATE_LEVEL).toBe(9);
    const tiny: ZipEntry = { path: 'tiny.txt', data: Buffer.from('a') };
    const empty: ZipEntry = { path: 'empty.txt', data: Buffer.alloc(0) };
    const zip = zipDeterministic([...THREE, tiny, empty]);
    const { records } = centralRecords(zip);
    for (const r of records) {
      const e = [...THREE, tiny, empty].find((x) => x.path === r.name)!;
      expect(r.size, r.name).toBe(e.data.length);
      expect(r.crc, r.name).toBe(crc32(e.data));
      const deflated = deflateRawSync(e.data, { level: 9 });
      if (deflated.length < e.data.length) {
        expect(r.method, r.name).toBe(8);
        expect(r.needed, r.name).toBe(20);
        expect(r.compressed, r.name).toBe(deflated.length);
      } else {
        expect(r.method, r.name).toBe(0);
        expect(r.needed, r.name).toBe(10);
        expect(r.compressed, r.name).toBe(e.data.length);
      }
    }
    expect(records.find((r) => r.name === 'big.bin')!.method).toBe(8);
    expect(records.find((r) => r.name === 'tiny.txt')!.method).toBe(0);
  });

  it('refuses a path that is unsafe or not a plain relative file path, and a duplicate', () => {
    for (const path of ['../x', 'a/../b', '/abs', 'a\\b', 'dir/', '', 'a//b', './a', 'a/./b', `a${String.fromCodePoint(0)}b`, 'C:/x']) {
      expect(() => zipDeterministic([{ path, data: Buffer.from('x') }]), JSON.stringify(path)).toThrow(/path/);
    }
    expect(() => zipDeterministic([{ path: 'a', data: Buffer.from('1') }, { path: 'a', data: Buffer.from('2') }])).toThrow(/twice/);
  });

  it('readZip refuses a damaged zip: a changed byte of data, a cut file, a wrong size', () => {
    const zip = zipDeterministic([{ path: 'a.txt', data: Buffer.from('hello hello hello hello hello hello') }]);
    const flipped = Buffer.from(zip);
    flipped[30 + 'a.txt'.length + 2]! ^= 0xff;
    expect(() => readZip(flipped)).toThrow();
    expect(() => readZip(zip.subarray(0, zip.length - 5))).toThrow();
    const badSize = Buffer.from(zip);
    const { end } = centralRecords(zip);
    badSize.writeUInt32LE(999, end.offset + 24);
    expect(() => readZip(badSize)).toThrow();
  });

  it('the system unzip accepts it and lists the same files', () => {
    dir = mkdtempSync(join(tmpdir(), 'fw-zip-'));
    const file = join(dir, 'x.zip');
    writeFileSync(file, zipDeterministic(THREE));
    let out: string;
    try {
      out = execFileSync('unzip', ['-t', file], { encoding: 'utf8' });
    } catch (e) {
      // No unzip on this machine: the format tests above still hold.
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw e;
    }
    expect(out).toMatch(/No errors detected/);
    for (const name of ['manifest.json', 'big.bin']) expect(out).toContain(`testing: ${name}`);
  });
});
