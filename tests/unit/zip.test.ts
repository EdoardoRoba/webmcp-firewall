// @vitest-environment node
/**
 * The store zip is written by scripts/zip.ts (plain code, every entry stored): the same entries give
 * the same bytes, in any input order, on any day, with any Node. These tests read it back two ways: with the repository's
 * own central-directory reader, and byte by byte against the zip format (APPNOTE.TXT 4.3), so a
 * field written wrong is seen even where a lenient reader would not mind it. The system `unzip -t`
 * run is in the task report and in `npm run package` checks (scripts/package.ts).
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { crc32, DOS_DATE_1980_01_01, MAX_ENTRY_BYTES, readZip, UNIX_FILE_MODE, zipDeterministic, type ZipEntry } from '../../scripts/zip';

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
      // Bit 11 (names are UTF-8) and nothing else: no encryption, no data descriptor.
      expect(r.flags, r.name).toBe(0x0800);
      // Stored, version needed 1.0, the compressed size is the size.
      expect(r.method, r.name).toBe(0);
      expect(r.needed, r.name).toBe(10);
      expect(r.compressed, r.name).toBe(r.size);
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

  it('CRC32 and sizes are right, and every entry is stored: the bytes are the files themselves', () => {
    expect(crc32(Buffer.from('123456789'))).toBe(0xcbf43926);
    expect(crc32(Buffer.alloc(0))).toBe(0);
    const tiny: ZipEntry = { path: 'tiny.txt', data: Buffer.from('a') };
    const empty: ZipEntry = { path: 'empty.txt', data: Buffer.alloc(0) };
    const all = [...THREE, tiny, empty];
    const zip = zipDeterministic(all);
    const { records } = centralRecords(zip);
    for (const r of records) {
      const e = all.find((x) => x.path === r.name)!;
      expect(r.size, r.name).toBe(e.data.length);
      expect(r.crc, r.name).toBe(crc32(e.data));
      expect(r.method, r.name).toBe(0);
      // The body right after the local header is the file, byte for byte.
      const body = r.offset + 30 + r.nameLength;
      expect(zip.subarray(body, body + r.size).equals(e.data), r.name).toBe(true);
    }
    // Nothing but headers and the files: the size is fixed by the names and the data alone.
    const names = all.reduce((n, e) => n + Buffer.byteLength(e.path), 0);
    expect(zip.length).toBe(all.reduce((n, e) => n + e.data.length, 0) + all.length * (30 + 46) + 2 * names + 22);
  });

  it('refuses a path that is unsafe or not a plain relative file path, and a duplicate', () => {
    for (const path of ['../x', 'a/../b', '/abs', 'a\\b', 'dir/', '', 'a//b', './a', 'a/./b', `a${String.fromCodePoint(0)}b`, 'C:/x']) {
      expect(() => zipDeterministic([{ path, data: Buffer.from('x') }]), JSON.stringify(path)).toThrow(/path/);
    }
    expect(() => zipDeterministic([{ path: 'a', data: Buffer.from('1') }, { path: 'a', data: Buffer.from('2') }])).toThrow(/twice/);
  });

  describe('readZip refuses any layout but its own', () => {
    // Two entries: a.txt then b.txt. Offsets of the fields in a local header (L) and a central record (C).
    const A = Buffer.from('hello hello hello hello');
    const B = Buffer.from('second file');
    const good = (): Buffer => zipDeterministic([{ path: 'a.txt', data: A }, { path: 'b.txt', data: B }]);
    const L1 = 0;
    const L2 = 30 + 5 + A.length;
    const C = L2 + 30 + 5 + B.length; // the central directory
    const C2 = C + 46 + 5;
    const END_AT = (z: Buffer): number => z.length - 22;
    /** The zip with the end record moved by `delta` bytes of central directory (after an insert). */
    const fixEnd = (z: Buffer, sizeDelta: number, startDelta = 0): Buffer => {
      const e = END_AT(z);
      z.writeUInt32LE(z.readUInt32LE(e + 12) + sizeDelta, e + 12);
      z.writeUInt32LE(z.readUInt32LE(e + 16) + startDelta, e + 16);
      return z;
    };
    const set16 = (at: number, v: number) => (z: Buffer): Buffer => (z.writeUInt16LE(v, at), z);
    const set32 = (at: number, v: number) => (z: Buffer): Buffer => (z.writeUInt32LE(v >>> 0, at), z);
    const both16 = (local: number, central: number, v: number) => (z: Buffer): Buffer => (z.writeUInt16LE(v, L1 + local), z.writeUInt16LE(v, C + central), z);
    const insertAt = (at: number, bytes: Buffer, z: Buffer): Buffer => Buffer.concat([z.subarray(0, at), bytes, z.subarray(at)]);

    const rows: [string, (z: Buffer) => Buffer, RegExp][] = [
      ['trailing data after the end record', (z) => Buffer.concat([z, Buffer.from('x')]), /last 22 bytes/],
      ['an end-record comment', (z) => (z.writeUInt16LE(1, END_AT(z) + 20), Buffer.concat([z, Buffer.from('c')])), /last 22 bytes|comment/],
      ['an end-record comment length with no comment', (z) => set16(END_AT(z) + 20, 1)(z), /comment/],
      ['the zip64 entry-count sentinel', (z) => (z.writeUInt16LE(0xffff, END_AT(z) + 8), z.writeUInt16LE(0xffff, END_AT(z) + 10), z), /zip64/],
      ['a zip64 central directory offset', (z) => set32(END_AT(z) + 16, 0xffffffff)(z), /zip64/],
      ['a cut file', (z) => z.subarray(0, z.length - 5), /end record/],
      ['data before the first local header', (z) => {
        const out = insertAt(0, Buffer.from('JUNK'), z);
        out.writeUInt32LE(out.readUInt32LE(C + 4 + 42) + 4, C + 4 + 42);
        out.writeUInt32LE(out.readUInt32LE(C2 + 4 + 42) + 4, C2 + 4 + 42);
        return fixEnd(out, 0, 4);
      }, /local header of a\.txt is at 4/],
      ['a gap between two entries', (z) => {
        const out = insertAt(L2, Buffer.from('GAP!'), z);
        out.writeUInt32LE(out.readUInt32LE(C2 + 4 + 42) + 4, C2 + 4 + 42);
        return fixEnd(out, 0, 4);
      }, /not right after the previous entry/],
      ['a gap before the central directory', (z) => fixEnd(insertAt(C, Buffer.from('GAP!'), z), 0, 4), /between the last entry and the central directory/],
      ['central records out of order', (z) => {
        const out = Buffer.from(z);
        const first = Buffer.from(z.subarray(C, C2));
        const second = Buffer.from(z.subarray(C2, END_AT(z)));
        Buffer.concat([second, first]).copy(out, C);
        return out;
      }, /local header of b\.txt is at/],
      ['an extra field in a central record', (z) => {
        const out = insertAt(C + 46 + 5, Buffer.from([0x75, 0x78, 0, 0]), z);
        out.writeUInt16LE(4, C + 30);
        return fixEnd(out, 4);
      }, /extra field or a comment in the central directory/],
      ['a file comment in a central record', (z) => {
        const out = insertAt(C + 46 + 5, Buffer.from('cmnt'), z);
        out.writeUInt16LE(4, C + 32);
        return fixEnd(out, 4);
      }, /extra field or a comment/],
      ['an extra field in a local header', (z) => {
        const out = insertAt(L1 + 30 + 5, Buffer.from([0x75, 0x78, 0, 0]), z);
        out.writeUInt16LE(4, L1 + 28);
        out.writeUInt32LE(out.readUInt32LE(C2 + 4 + 42) + 4, C2 + 4 + 42);
        return fixEnd(out, 0, 4);
      }, /extra field in its local header/],
      ['local flags unlike central flags', set16(L1 + 6, 0x0000), /local and central flags/],
      ['the encryption bit in the central record', both16(6, 8, 0x0801), /encrypted/],
      ['the encryption bit in the local header only', set16(L1 + 6, 0x0801), /encrypted \(local header\)/],
      ['a data descriptor flag in the central record', both16(6, 8, 0x0808), /data descriptor/],
      ['a data descriptor flag in the local header only', set16(L1 + 6, 0x0808), /data descriptor \(local header\)/],
      ['another flag bit', both16(6, 8, 0x0802), /only the UTF-8 flag/],
      ['a deflated entry', both16(8, 10, 8), /compression method 8/],
      ['local and central methods differ', set16(L1 + 8, 8), /methods of a\.txt differ/],
      ['a central CRC-32 unlike the local one', set32(C + 16, 0x12345678), /CRC-32 of a\.txt differ/],
      ['the same wrong CRC-32 in both', (z) => (z.writeUInt32LE(0x12345678, L1 + 14), z.writeUInt32LE(0x12345678, C + 16), z), /CRC-32 of a\.txt is wrong/],
      ['a central size unlike the local one', (z) => (z.writeUInt32LE(A.length - 1, C + 20), z.writeUInt32LE(A.length - 1, C + 24), z), /sizes of a\.txt differ/],
      ['a stored entry with two sizes', set32(C + 20, 3), /two different sizes/],
      ['a local time unlike the central one', set16(L1 + 10, 1), /headers of a\.txt differ/],
      ['a local name unlike the central one', (z) => (z.write('x', L1 + 30), z), /names of a\.txt differ/],
      ['a zip64 size sentinel', (z) => (z.writeUInt32LE(0xffffffff, C + 20), z.writeUInt32LE(0xffffffff, C + 24), z), /zip64/],
      ['a zip64 offset sentinel', set32(C + 42, 0xffffffff), /zip64/],
      ['made by MS-DOS', set16(C + 4, 20), /not made by Unix/],
      ['a symlink mode', set32(C + 38, (0o120777 << 16) >>> 0), /not a regular file/],
      ['a directory mode', set32(C + 38, (0o040755 << 16) >>> 0), /not a regular file/],
      ['a changed byte of data', (z) => (z[L1 + 30 + 5 + 2]! ^= 0xff, z), /CRC-32 of a\.txt is wrong/],
      ['a wrong central directory size', (z) => set32(END_AT(z) + 12, 999)(z), /central directory does not end/],
    ];
    it('the good zip reads back', () => {
      expect(readZip(good()).map((e) => e.path)).toEqual(['a.txt', 'b.txt']);
    });
    for (const [name, spoil, why] of rows) {
      it(`refuses ${name}`, () => {
        expect(() => readZip(spoil(good()))).toThrow(why);
      });
    }

    it('checks the size bound before it reads the body', () => {
      // A central record claiming one byte over the bound, in a zip far smaller than that.
      const z = good();
      for (const at of [L1 + 18, L1 + 22]) z.writeUInt32LE(MAX_ENTRY_BYTES + 1, at);
      for (const at of [C + 20, C + 24]) z.writeUInt32LE(MAX_ENTRY_BYTES + 1, at);
      expect(() => readZip(z)).toThrow(/over 4194304/);
    });
  });

  it('the writer stops at the zip64 sentinels', () => {
    const many = Array.from({ length: 0xffff }, (_, i) => ({ path: `f${i}`, data: Buffer.alloc(0) }));
    expect(() => zipDeterministic(many)).toThrow(/too many entries/);
    expect(() => zipDeterministic(many.slice(1))).not.toThrow();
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
