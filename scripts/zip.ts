/**
 * A deterministic zip writer and a strict reader, with Node's zlib only (no dependency).
 *
 * The same entries give the same bytes in any input order and on any day: entries sorted by the
 * bytes of their UTF-8 path; every time and date fixed at 1980-01-01 00:00 (the first DOS date);
 * made by Unix, external attributes `0100644 << 16` (a regular file, rw-r--r--), no DOS bits;
 * flag bit 11 (UTF-8 names), and for a deflated entry bit 1 (level 9), nothing else: no data
 * descriptor and no encryption; no extra
 * field (no Unix time, uid or gid), no comment, no directory entry; forward slashes only. Each
 * file is deflated at level 9 or, when that does not make it smaller, stored. No zip64: the writer
 * throws past its limits, which a browser extension never reaches.
 *
 * Byte equality holds for one zlib build. Different Node versions ship different zlib builds, and
 * those may compress the same input to other (equally valid) bytes. What is fixed everywhere is
 * the content: the names and the bytes after inflate.
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib';

export interface ZipEntry {
  /** A relative file path with forward slashes, no `.` or `..` segment. */
  path: string;
  data: Buffer;
  /**
   * The Unix mode (type and permission bits). `readZip` gives the one stored in the zip; a reader
   * of a folder gives the file's own type (see scripts/package.ts) so a symlink can be refused.
   * The writer ignores it and always writes UNIX_FILE_MODE.
   */
  mode?: number;
}

/** Deflate level for every entry. */
export const DEFLATE_LEVEL = 9;
/** 1980-01-01 as a DOS date: year 0 since 1980 (bits 9-15), month 1 (bits 5-8), day 1 (bits 0-4). The time field is 0 (00:00:00). */
export const DOS_DATE_1980_01_01 = (0 << 9) | (1 << 5) | 1;
/** A regular file, rw-r--r--. */
export const UNIX_FILE_MODE = 0o100644;

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
/** General purpose flag bit 11: the name is UTF-8. */
const FLAG_UTF8 = 0x0800;
/** Flag bits 1-2 of a deflated entry: 01 = maximum compression (level 9), as APPNOTE 4.4.4 says. */
const FLAG_DEFLATE_MAX = 0x0002;
/** Version made by: host 3 (Unix) in the high byte, spec version 2.0 in the low byte. */
const MADE_BY = (3 << 8) | 20;
const STORED = 0;
const DEFLATED = 8;
/** Over these a zip needs zip64 records, which this writer does not make. */
const MAX_ENTRIES = 0xffff;
const MAX_U32 = 0xffffffff;

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (IEEE 802.3, the one zip uses). */
export function crc32(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/**
 * Why `path` cannot be a zip entry name, or null. A name is a relative file path: no leading `/`,
 * no backslash, no drive or other colon, no empty, `.` or `..` segment, no trailing `/` (no
 * directory entry), no control character.
 */
export function unsafePath(path: string): string | null {
  if (path === '') return 'an empty path';
  if (path.startsWith('/')) return 'a path starting with /';
  if (path.includes('\\')) return 'a path with a backslash';
  if (path.includes(':')) return 'a path with a colon';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(path)) return 'a path with a control character';
  if (path.endsWith('/')) return 'a directory path';
  for (const seg of path.split('/')) {
    if (seg === '') return 'a path with an empty segment';
    if (seg === '.' || seg === '..') return `a path with a ${seg} segment`;
  }
  return null;
}

/** The bytes of a zip of `entries`, the same bytes for the same entries (see the file comment). */
export function zipDeterministic(entries: readonly ZipEntry[]): Buffer {
  if (entries.length > MAX_ENTRIES) throw new Error(`too many entries for a zip without zip64: ${entries.length}`);
  const named = entries.map((e) => {
    const why = unsafePath(e.path);
    if (why !== null) throw new Error(`zip: ${why}: ${JSON.stringify(e.path)}`);
    return { name: Buffer.from(e.path, 'utf8'), data: e.data };
  });
  named.sort((a, b) => Buffer.compare(a.name, b.name));
  for (let i = 1; i < named.length; i++) if (named[i]!.name.equals(named[i - 1]!.name)) throw new Error(`zip: the path ${named[i]!.name.toString('utf8')} is given twice`);

  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const { name, data } of named) {
    if (data.length > MAX_U32) throw new Error(`zip: an entry over 4 GiB: ${name.toString('utf8')}`);
    const deflated = deflateRawSync(data, { level: DEFLATE_LEVEL });
    const stored = deflated.length >= data.length;
    const method = stored ? STORED : DEFLATED;
    const body = stored ? data : deflated;
    const needed = stored ? 10 : 20;
    const crc = crc32(data);
    const flags = stored ? FLAG_UTF8 : FLAG_UTF8 | FLAG_DEFLATE_MAX;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(needed, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); // time 00:00:00
    local.writeUInt16LE(DOS_DATE_1980_01_01, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // no extra field
    locals.push(local, name, body);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(MADE_BY, 4);
    central.writeUInt16LE(needed, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(DOS_DATE_1980_01_01, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra field
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE((UNIX_FILE_MODE << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + body.length;
    if (offset > MAX_U32) throw new Error('zip: over 4 GiB in all');
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_SIG, 0);
  end.writeUInt16LE(0, 4); // this disk
  end.writeUInt16LE(0, 6); // disk with the central directory
  end.writeUInt16LE(named.length, 8);
  end.writeUInt16LE(named.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20); // no comment
  return Buffer.concat([...locals, ...centrals, end]);
}

/**
 * Every entry of `zip`, read through its central directory, in the order stored. Strict: one disk,
 * no zip64, no encryption, stored or deflated only; each local header must agree with its central
 * record (name, method, CRC, sizes), and each inflated body must have the size and CRC-32 stored.
 * Throws on anything else. A directory entry comes back as a path ending in `/` with no data.
 */
export function readZip(zip: Buffer): ZipEntry[] {
  // The end record: 22 bytes, plus a comment of up to 65535 bytes, at the very end.
  let e = -1;
  for (let p = zip.length - 22; p >= Math.max(0, zip.length - 22 - 0xffff); p--) {
    if (zip.readUInt32LE(p) === END_SIG && p + 22 + zip.readUInt16LE(p + 20) === zip.length) {
      e = p;
      break;
    }
  }
  if (e < 0) throw new Error('zip: no end of central directory record');
  if (zip.readUInt16LE(e + 4) !== 0 || zip.readUInt16LE(e + 6) !== 0) throw new Error('zip: a multi-disk zip');
  const count = zip.readUInt16LE(e + 10);
  if (zip.readUInt16LE(e + 8) !== count) throw new Error('zip: entry counts disagree');
  const size = zip.readUInt32LE(e + 12);
  const start = zip.readUInt32LE(e + 16);
  if (start + size !== e) throw new Error('zip: the central directory is not where the end record says');

  const out: ZipEntry[] = [];
  let p = start;
  for (let i = 0; i < count; i++) {
    if (p + 46 > e || zip.readUInt32LE(p) !== CENTRAL_SIG) throw new Error(`zip: central record ${i} is damaged`);
    const flags = zip.readUInt16LE(p + 8);
    const method = zip.readUInt16LE(p + 10);
    const crc = zip.readUInt32LE(p + 16);
    const compressed = zip.readUInt32LE(p + 20);
    const length = zip.readUInt32LE(p + 24);
    const nameLength = zip.readUInt16LE(p + 28);
    const extraLength = zip.readUInt16LE(p + 30);
    const commentLength = zip.readUInt16LE(p + 32);
    const external = zip.readUInt32LE(p + 38);
    const offset = zip.readUInt32LE(p + 42);
    const nameBytes = zip.subarray(p + 46, p + 46 + nameLength);
    const path = nameBytes.toString('utf8');
    if (flags & 0x0001) throw new Error(`zip: ${path} is encrypted`);
    if (method !== STORED && method !== DEFLATED) throw new Error(`zip: ${path} uses compression method ${method}`);
    if (compressed === MAX_U32 || length === MAX_U32 || offset === MAX_U32) throw new Error(`zip: ${path} needs zip64`);

    if (offset + 30 > start || zip.readUInt32LE(offset) !== LOCAL_SIG) throw new Error(`zip: the local header of ${path} is damaged`);
    const localNameLength = zip.readUInt16LE(offset + 26);
    const localExtra = zip.readUInt16LE(offset + 28);
    const localName = zip.subarray(offset + 30, offset + 30 + localNameLength);
    if (!localName.equals(nameBytes)) throw new Error(`zip: the local and central names of ${path} differ`);
    if (zip.readUInt16LE(offset + 8) !== method) throw new Error(`zip: the local and central methods of ${path} differ`);
    // With a data descriptor (bit 3) the local header may hold zeros; the central record is the truth.
    if (!(flags & 0x0008) && (zip.readUInt32LE(offset + 14) !== crc || zip.readUInt32LE(offset + 18) !== compressed || zip.readUInt32LE(offset + 22) !== length)) {
      throw new Error(`zip: the local and central sizes or CRC of ${path} differ`);
    }
    const bodyStart = offset + 30 + localNameLength + localExtra;
    if (bodyStart + compressed > start) throw new Error(`zip: the data of ${path} runs past its end`);
    const body = zip.subarray(bodyStart, bodyStart + compressed);
    let data: Buffer;
    if (method === STORED) data = Buffer.from(body);
    else {
      try {
        data = inflateRawSync(body, { maxOutputLength: Math.max(1, length) });
      } catch (err) {
        throw new Error(`zip: ${path} does not inflate: ${(err as Error).message}`);
      }
    }
    if (data.length !== length) throw new Error(`zip: ${path} is ${data.length} bytes, the zip says ${length}`);
    if (crc32(data) !== crc) throw new Error(`zip: the CRC-32 of ${path} is wrong`);
    const madeByHost = zip.readUInt16LE(p + 4) >>> 8;
    out.push({ path, data, ...(madeByHost === 3 ? { mode: external >>> 16 } : {}) });
    p += 46 + nameLength + extraLength + commentLength;
  }
  if (p !== e) throw new Error('zip: the central directory size is wrong');
  return out;
}
