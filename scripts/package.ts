/**
 * `npm run package`: the store zip from a fresh production build.
 *
 * The npm script runs `npm run build` first (it empties `dist/` and builds with the test hooks
 * off), then this file: it reads every file of `dist/`, checks them (scripts/package-check.ts),
 * writes them into a deterministic zip (scripts/zip.ts), reads that zip back and checks what it
 * really holds, and only then writes `release/webmcp-firewall-<version>.zip` and
 * `release/webmcp-firewall-<version>.zip.sha256`. It prints the path, the size and the sha256.
 * On any problem it writes no zip (and removes an older one of the same name), prints the
 * problems and exits 1. Run alone on a `dist/` that holds a test build or stray files, the check
 * refuses it. No network.
 *
 * The same commit packaged with the same Node version gives the same bytes. Another Node version
 * can ship another zlib build that deflates to other bytes with the same content (scripts/zip.ts),
 * so the output names the Node and zlib versions next to the sha256.
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { packageVersion } from './extension-files';
import { checkPackage } from './package-check';
import { readZip, zipDeterministic, type ZipEntry } from './zip';

export const DIST_DIR = 'dist';
export const RELEASE_DIR = 'release';

/** The zip's file name for a version. */
export function packageFileName(version: string): string {
  return `webmcp-firewall-${version}.zip`;
}

/**
 * Every file under `dir` as a zip entry: its path relative to `dir` with forward slashes, its
 * bytes, and its own Unix mode from `lstat` (not followed), so the check can refuse a symlink
 * (whose data is then the link text) or any other non-regular file. Folders give no entry.
 */
export function packageEntries(dir: string): ZipEntry[] {
  const out: ZipEntry[] = [];
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs).sort()) {
      const path = join(abs, name);
      const relPath = rel === '' ? name : `${rel}/${name}`;
      const st = lstatSync(path);
      if (st.isDirectory()) walk(path, relPath);
      else if (st.isSymbolicLink()) out.push({ path: relPath, data: Buffer.from(readlinkSync(path)), mode: st.mode });
      else if (st.isFile()) out.push({ path: relPath, data: readFileSync(path), mode: st.mode });
      else out.push({ path: relPath, data: Buffer.alloc(0), mode: st.mode });
    }
  };
  walk(dir, '');
  return out;
}

export type PackageResult = { ok: true; zipPath: string; shaPath: string; size: number; sha256: string } | { ok: false; problems: string[] };

/**
 * Checks `distDir`, zips it, checks the zip's own contents, and writes the zip and its `.sha256`
 * (`<hex>  <file name>`, the `sha256sum` form, a bare file name) into `outDir`. Paths in the result
 * are as given (relative by default). On a problem nothing is written and an older zip and
 * `.sha256` of the same name are removed, so no stale package is left that looks current.
 */
export function makePackage(opts: { distDir?: string; outDir?: string; version?: string } = {}): PackageResult {
  const distDir = opts.distDir ?? DIST_DIR;
  const outDir = opts.outDir ?? RELEASE_DIR;
  const version = opts.version ?? packageVersion();
  const name = packageFileName(version);
  const zipPath = join(outDir, name);
  const shaPath = `${zipPath}.sha256`;
  rmSync(zipPath, { force: true });
  rmSync(shaPath, { force: true });

  let entries: ZipEntry[];
  try {
    entries = packageEntries(distDir);
  } catch (e) {
    return { ok: false, problems: [`cannot read ${distDir}/: ${(e as Error).message} (run npm run package, which builds it first)`] };
  }
  const before = checkPackage(entries, version);
  if (before.length > 0) return { ok: false, problems: before };

  const zip = zipDeterministic(entries);
  let back: ZipEntry[];
  try {
    back = readZip(zip);
  } catch (e) {
    return { ok: false, problems: [`the zip does not read back: ${(e as Error).message}`] };
  }
  const problems = checkPackage(back, version);
  const want = [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  if (back.length !== want.length || back.some((e, i) => e.path !== want[i]!.path || !e.data.equals(want[i]!.data))) problems.push('the zip does not hold exactly the files of dist/');
  if (problems.length > 0) return { ok: false, problems };

  const sha256 = createHash('sha256').update(zip).digest('hex');
  mkdirSync(outDir, { recursive: true });
  writeFileSync(zipPath, zip);
  writeFileSync(shaPath, `${sha256}  ${name}\n`);
  return { ok: true, zipPath, shaPath, size: zip.length, sha256 };
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = makePackage();
  if (!r.ok) {
    console.error(`Not packaged: the package has ${r.problems.length} problem(s):`);
    for (const p of r.problems) console.error(`  - ${p}`);
    process.exit(1);
  }
  // The zip's bytes depend on the zlib build, so a sha256 compares only with one made by the same Node.
  process.stdout.write(`Packaged ${r.zipPath} (${r.size} bytes)\nsha256 ${r.sha256}\nwrote ${r.shaPath}\nmade with Node ${process.version} (zlib ${process.versions.zlib})\n`);
}
