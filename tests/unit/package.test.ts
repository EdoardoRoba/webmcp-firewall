// @vitest-environment node
/**
 * `npm run package` (scripts/package.ts): files of a folder become entries with their own type, a
 * clean folder becomes a zip and a `.sha256` that hold no local path, and a folder holding a test
 * build, a stray file or a symlink is refused with nothing written. The real build is packaged by
 * `npm run package` and loaded by e2e/package.spec.ts.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { manifest } from '../../src/manifest';
import { makePackage, packageEntries, packageFileName } from '../../scripts/package';
import { REQUIRED_FILES } from '../../scripts/package-check';
import { readZip } from '../../scripts/zip';

const V = '1.2.3';
let dir = '';
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

/** A fake production build in `<tmp>/dist`. */
function fakeDist(): { root: string; dist: string; out: string } {
  dir = mkdtempSync(join(tmpdir(), 'fw-package-'));
  const dist = join(dir, 'dist');
  for (const p of [...REQUIRED_FILES, 'assets/popup-AbC_12.js']) {
    mkdirSync(join(dist, p, '..'), { recursive: true });
    writeFileSync(join(dist, p), p === 'manifest.json' ? `${JSON.stringify(manifest(V), null, 2)}\n` : `fake ${p}\n`);
  }
  return { root: dir, dist, out: join(dir, 'release') };
}

describe('npm run package', () => {
  it('packageEntries gives relative forward-slash paths, the bytes, and each file type', () => {
    const { dist } = fakeDist();
    symlinkSync('/etc/hosts', join(dist, 'assets', 'link-A.js'));
    const entries = packageEntries(dist);
    const paths = entries.map((e) => e.path);
    expect(paths).toContain('icons/icon-16.png');
    expect(paths).toContain('assets/popup-AbC_12.js');
    expect(paths.every((p) => !p.includes('\\') && !p.startsWith('/') && !p.includes(dist))).toBe(true);
    expect(entries.find((e) => e.path === 'sw.js')!.data.toString()).toBe('fake sw.js\n');
    expect(entries.find((e) => e.path === 'sw.js')!.mode! & 0o170000).toBe(0o100000);
    expect(entries.find((e) => e.path === 'assets/link-A.js')!.mode! & 0o170000).toBe(0o120000);
  });

  it('a clean build gives the zip and its sha256, the same bytes twice, with no local path', () => {
    const { dist, out } = fakeDist();
    const a = makePackage({ distDir: dist, outDir: out, version: V });
    if (!a.ok) throw new Error(a.problems.join('\n'));
    expect(a.zipPath).toBe(join(out, packageFileName(V)));
    expect(packageFileName(V)).toBe('webmcp-firewall-1.2.3.zip');
    const zip = readFileSync(a.zipPath);
    expect(a.size).toBe(zip.length);
    expect(a.sha256).toBe(createHash('sha256').update(zip).digest('hex'));
    // The sha256sum form, with the bare file name: `sha256sum -c` works from release/.
    expect(readFileSync(a.shaPath, 'utf8')).toBe(`${a.sha256}  webmcp-firewall-1.2.3.zip\n`);
    expect(readZip(zip).map((e) => e.path)).toEqual(packageEntries(dist).map((e) => e.path).sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))));
    // No path of this machine and no user name in the zip (names, headers, data) or the hash file.
    for (const local of [dist, out, dir, homedir(), resolve('.')]) {
      expect(zip.includes(local), local).toBe(false);
      expect(readFileSync(a.shaPath, 'utf8')).not.toContain(local);
    }
    const user = userInfo().username;
    if (user.length >= 4) expect(zip.includes(user)).toBe(false);

    const b = makePackage({ distDir: dist, outDir: out, version: V });
    expect(b.ok && b.sha256).toBe(a.sha256);
  });

  const refused: [string, (dist: string) => void, string][] = [
    ['a test build', (d) => writeFileSync(join(d, 'sw.js'), 'globalThis.__fwTest = { __fwInstalls: [] };'), 'test hooks: sw.js contains __fwTest'],
    ['a stray file', (d) => writeFileSync(join(d, '.DS_Store'), 'x'), 'not an allowed file: .DS_Store'],
    ['a source map', (d) => writeFileSync(join(d, 'assets', 'popup-AbC_12.js.map'), '{}'), 'source map'],
    ['a symlink', (d) => symlinkSync('/etc/hosts', join(d, 'assets', 'link-A.js')), 'not a regular file: assets/link-A.js'],
    ['an older version', (d) => writeFileSync(join(d, 'manifest.json'), JSON.stringify(manifest('1.2.2'))), 'manifest: version 1.2.2'],
  ];
  for (const [name, spoil, problem] of refused) {
    it(`refuses ${name}, writes nothing, and removes an older zip of the same name`, () => {
      const { dist, out } = fakeDist();
      const good = makePackage({ distDir: dist, outDir: out, version: V });
      expect(good.ok).toBe(true);
      spoil(dist);
      const r = makePackage({ distDir: dist, outDir: out, version: V });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.problems.some((p) => p.includes(problem)), JSON.stringify(r.problems)).toBe(true);
      expect(existsSync(join(out, packageFileName(V)))).toBe(false);
      expect(existsSync(join(out, `${packageFileName(V)}.sha256`))).toBe(false);
    });
  }

  it('a missing dist is a problem with the way out, not a crash', () => {
    dir = mkdtempSync(join(tmpdir(), 'fw-package-'));
    const r = makePackage({ distDir: join(dir, 'dist'), outDir: join(dir, 'release'), version: V });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.problems[0]).toMatch(/npm run package/);
  });

  it('the CLI run on a dist that holds the test build exits 1 and writes nothing', () => {
    const { root, dist } = fakeDist();
    writeFileSync(join(root, 'package.json'), JSON.stringify({ version: V }));
    writeFileSync(join(dist, 'sw.js'), 'if (true) globalThis.__fwTest = {};');
    const tsx = resolve('node_modules/tsx/dist/cli.mjs');
    const r = spawnSync(process.execPath, [tsx, resolve('scripts/package.ts')], { cwd: root, encoding: 'utf8' });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Not packaged');
    expect(r.stderr).toContain('test hooks: sw.js contains __fwTest');
    expect(existsSync(join(root, 'release', packageFileName(V)))).toBe(false);
  });

  it('the npm script builds a fresh production dist before it packages', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts.package).toBe('npm run build && tsx scripts/package.ts');
    expect(pkg.scripts.build).toBe('tsx scripts/build.ts');
    // The production build empties dist/ (Vite emptyOutDir) and has the test hooks off.
    expect(readFileSync('vite.config.ts', 'utf8')).toMatch(/emptyOutDir: true/);
    expect(readFileSync('.gitignore', 'utf8').split('\n')).toContain('release/');
  });

  it('git converts no line endings, so a checkout on any machine builds the same zip (final wave A6)', () => {
    expect(existsSync('.gitattributes'), '.gitattributes').toBe(true);
    expect(readFileSync('.gitattributes', 'utf8').split('\n').filter((l) => l.trim() !== '' && !l.startsWith('#'))).toEqual(['* -text']);
  });
});
