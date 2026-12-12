/**
 * A deterministic zip writer and a strict reader, in plain code (no dependency, not even zlib).
 *
 * Every entry is STORED (method 0, no compression), so the bytes depend on nothing but the files:
 * the same commit gives the same zip on any machine and any Node version (deflated bytes depend on
 * the zlib build, which differs between Node versions). The extension is about 600 kB stored.
 *
 * The same entries give the same bytes in any input order and on any day: entries sorted by the
 * bytes of their UTF-8 path; every time and date fixed at 1980-01-01 00:00 (the first DOS date);
 * made by Unix, external attributes `0100644 << 16` (a regular file, rw-r--r--), no DOS bits;
 * flag bit 11 (UTF-8 names) and no other flag: no data descriptor, no encryption; no extra field
 * (no Unix time, uid or gid), no comment, no directory entry; forward slashes only. No zip64: the
 * writer throws at its limits, which a browser extension never reaches.
 */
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

/** 1980-01-01 as a DOS date: year 0 since 1980 (bits 9-15), month 1 (bits 5-8), day 1 (bits 0-4). The time field is 0 (00:00:00). */
export const DOS_DATE_1980_01_01 = (0 << 9) | (1 << 5) | 1;
/** A regular file, rw-r--r--. */
export const UNIX_FILE_MODE = 0o100644;

const LOCAL_SIG = 0x04034b50;
const CENTRAL_SIG = 0x02014b50;
const END_SIG = 0x06054b50;
/** General purpose flag bit 11: the name is UTF-8. The only flag this zip sets or reads. */
export const FLAG_UTF8 = 0x0800;
/** Version made by: host 3 (Unix) in the high byte, spec version 2.0 in the low byte. */
const MADE_BY = (3 << 8) | 20;
const STORED = 0;
/** Version needed to extract a stored entry: 1.0. */
const NEEDED = 10;
/** At these values a zip64 record takes over (the field holds the sentinel), which this zip never makes. */
const ZIP64_ENTRIES = 0xffff;
const ZIP64_U32 = 0xffffffff;
/** The largest file `readZip` reads, checked before it reads the body (the largest bundle is about 150 kB). */
export const MAX_ENTRY_BYTES = 4_194_304;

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
  if (entries.length >= ZIP64_ENTRIES) throw new Error(`too many entries for a zip without zip64: ${entries.length}`);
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
    if (data.length >= ZIP64_U32) throw new Error(`zip: an entry of 4 GiB or more: ${name.toString('utf8')}`);
    const crc = crc32(data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(NEEDED, 4);
    local.writeUInt16LE(FLAG_UTF8, 6);
    local.writeUInt16LE(STORED, 8);
    local.writeUInt16LE(0, 10); // time 00:00:00
    local.writeUInt16LE(DOS_DATE_1980_01_01, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18); // stored: the compressed size is the size
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28); // no extra field
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(MADE_BY, 4);
    central.writeUInt16LE(NEEDED, 6);
    central.writeUInt16LE(FLAG_UTF8, 8);
    central.writeUInt16LE(STORED, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(DOS_DATE_1980_01_01, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); // extra field
    central.writeUInt16LE(0, 32); // comment
    central.writeUInt16LE(0, 34); // disk
    central.writeUInt16LE(0, 36); // internal attributes
    central.writeUInt32LE((UNIX_FILE_MODE << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);

    offset += local.length + name.length + data.length;
    if (offset >= ZIP64_U32) throw new Error('zip: 4 GiB or more in all');
  }
  const centralSize = centrals.reduce((n, b) => n + b.length, 0);
  if (centralSize >= ZIP64_U32 || offset + centralSize >= ZIP64_U32) throw new Error('zip: 4 GiB or more in all');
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
 * Every entry of `zip`, in the order stored. Strict: it reads only the layout this writer makes,
 * and throws on anything else:
 * - the end record is the last 22 bytes (no comment, nothing after it), one disk, counts equal and
 *   under the zip64 sentinel, the central directory ending where the end record starts;
 * - the first local header at offset 0, each next one where the previous body ended, the last body
 *   ending where the central directory starts, and the central records in that same order;
 * - each local header equal to its central record (version needed, flags, method, time, date,
 *   CRC-32, sizes, name); no extra field and no comment in either; flags exactly bit 11 (so no
 *   encryption, bit 0, and no data descriptor, bit 3); stored (method 0) only, so a deflated entry
 *   is refused; sizes and offsets under the zip64 sentinel;
 * - made by Unix (host 3), with a regular file mode;
 * - the size at most MAX_ENTRY_BYTES, checked before the body is read; the CRC-32 of the body right.
 */
export function readZip(zip: Buffer): ZipEntry[] {
  if (zip.length < 22) throw new Error('zip: too short for an end record');
  const e = zip.length - 22;
  if (zip.readUInt32LE(e) !== END_SIG) throw new Error('zip: no end record in the last 22 bytes (a comment or data after it)');
  if (zip.readUInt16LE(e + 20) !== 0) throw new Error('zip: the end record has a comment');
  if (zip.readUInt16LE(e + 4) !== 0 || zip.readUInt16LE(e + 6) !== 0) throw new Error('zip: a multi-disk zip');
  const count = zip.readUInt16LE(e + 10);
  if (zip.readUInt16LE(e + 8) !== count) throw new Error('zip: entry counts disagree');
  if (count >= ZIP64_ENTRIES) throw new Error('zip: the entry count is the zip64 sentinel');
  const size = zip.readUInt32LE(e + 12);
  const start = zip.readUInt32LE(e + 16);
  if (size >= ZIP64_U32 || start >= ZIP64_U32) throw new Error('zip: a zip64 central directory');
  if (start + size !== e) throw new Error('zip: the central directory does not end where the end record starts');

  const out: ZipEntry[] = [];
  let p = start;
  // Where the next local header must start: 0, then right after the previous body.
  let next = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > e || zip.readUInt32LE(p) !== CENTRAL_SIG) throw new Error(`zip: central record ${i} is damaged`);
    const madeBy = zip.readUInt16LE(p + 4);
    const fields = zip.subarray(p + 6, p + 28); // version needed .. size, as in the local header at +4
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
    if (p + 46 + nameLength > e) throw new Error(`zip: central record ${i} runs past the directory`);
    const nameBytes = zip.subarray(p + 46, p + 46 + nameLength);
    const path = nameBytes.toString('utf8');
    if (extraLength !== 0 || commentLength !== 0) throw new Error(`zip: ${path} has an extra field or a comment in the central directory`);
    if (flags & 0x0001) throw new Error(`zip: ${path} is encrypted`);
    if (flags & 0x0008) throw new Error(`zip: ${path} has a data descriptor`);
    if (flags !== FLAG_UTF8) throw new Error(`zip: ${path} has flags ${flags.toString(16)}, only the UTF-8 flag is read`);
    if (method !== STORED) throw new Error(`zip: ${path} uses compression method ${method}, only stored entries are read`);
    if (compressed >= ZIP64_U32 || length >= ZIP64_U32 || offset >= ZIP64_U32) throw new Error(`zip: ${path} needs zip64`);
    if (compressed !== length) throw new Error(`zip: ${path} is stored with two different sizes`);
    if (madeBy >>> 8 !== 3) throw new Error(`zip: ${path} was not made by Unix (host ${madeBy >>> 8})`);
    const mode = external >>> 16;
    if ((mode & 0o170000) !== 0o100000) throw new Error(`zip: ${path} is not a regular file (mode ${mode.toString(8)})`);
    if (length > MAX_ENTRY_BYTES) throw new Error(`zip: ${path} is ${length} bytes, over ${MAX_ENTRY_BYTES}`);

    if (offset !== next) throw new Error(`zip: the local header of ${path} is at ${offset}, not right after the previous entry (${next})`);
    if (offset + 30 > start || zip.readUInt32LE(offset) !== LOCAL_SIG) throw new Error(`zip: the local header of ${path} is damaged`);
    if (zip.readUInt16LE(offset + 28) !== 0) throw new Error(`zip: ${path} has an extra field in its local header`);
    const localFlags = zip.readUInt16LE(offset + 6);
    if (localFlags & 0x0001) throw new Error(`zip: ${path} is encrypted (local header)`);
    if (localFlags & 0x0008) throw new Error(`zip: ${path} has a data descriptor (local header)`);
    if (localFlags !== flags) throw new Error(`zip: the local and central flags of ${path} differ`);
    if (zip.readUInt16LE(offset + 8) !== method) throw new Error(`zip: the local and central methods of ${path} differ`);
    if (zip.readUInt32LE(offset + 14) !== crc) throw new Error(`zip: the local and central CRC-32 of ${path} differ`);
    if (zip.readUInt32LE(offset + 18) !== compressed || zip.readUInt32LE(offset + 22) !== length) throw new Error(`zip: the local and central sizes of ${path} differ`);
    if (!zip.subarray(offset + 4, offset + 26).equals(fields)) throw new Error(`zip: the local and central headers of ${path} differ`);
    if (zip.readUInt16LE(offset + 26) !== nameLength || !zip.subarray(offset + 30, offset + 30 + nameLength).equals(nameBytes)) throw new Error(`zip: the local and central names of ${path} differ`);
    const bodyStart = offset + 30 + nameLength;
    if (bodyStart + length > start) throw new Error(`zip: the data of ${path} runs into the central directory`);
    const data = Buffer.from(zip.subarray(bodyStart, bodyStart + length));
    if (crc32(data) !== crc) throw new Error(`zip: the CRC-32 of ${path} is wrong`);
    out.push({ path, data, mode });
    next = bodyStart + length;
    p += 46 + nameLength;
  }
  if (p !== e) throw new Error('zip: the central directory size is wrong');
  if (next !== start) throw new Error(`zip: ${start - next} bytes between the last entry and the central directory`);
  return out;
}
