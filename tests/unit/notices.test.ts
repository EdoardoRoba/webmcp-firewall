// @vitest-environment node
/**
 * THIRD_PARTY_NOTICES.txt lists exactly the packages bundled into the extension (the bare imports
 * of src and what they depend on, from the lock), each with its licence text from node_modules, and
 * the Public Suffix List data compiled into tldts. The committed file must match node_modules.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ALLOWED_LICENCES, licenceProblems, noticesText, PSL_LICENCE, repositoryUrl, runtimePackages, srcImports, type RuntimePackage } from '../../scripts/notices';

const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { dependencies: Record<string, string>; devDependencies: Record<string, string> };
const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as { packages: Record<string, { dependencies?: Record<string, string> }> };

let dir = '';
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

/** A throwaway project: src importing `imports`, and node_modules/<name> for each package. */
function project(imports: string[], packages: Record<string, { licence?: string; licenceFile?: string; deps?: Record<string, string> }>): string {
  dir = mkdtempSync(join(tmpdir(), 'fw-notices-'));
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'main.ts'), imports.map((i) => `import '${i}';`).join('\n'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: Object.fromEntries(imports.map((i) => [i, '*'])) }));
  const lockPackages: Record<string, unknown> = { '': {} };
  for (const [name, p] of Object.entries(packages)) {
    mkdirSync(join(dir, 'node_modules', name), { recursive: true });
    writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version: '1.0.0', license: p.licence, dependencies: p.deps }));
    if (p.licenceFile !== undefined) writeFileSync(join(dir, 'node_modules', name, 'LICENSE'), p.licenceFile);
    lockPackages[`node_modules/${name}`] = { version: '1.0.0', dependencies: p.deps };
  }
  writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages: lockPackages }));
  return dir;
}

describe('third-party notices', () => {
  it('the bundled packages are the bare imports of src, and those are exactly the runtime dependencies', () => {
    // Type-only imports are erased; tests and scripts are not bundled.
    expect(srcImports().sort()).toEqual(Object.keys(pkg.dependencies).sort());
    for (const name of srcImports()) expect(Object.keys(pkg.devDependencies), name).not.toContain(name);
  });

  it('the notices list exactly the runtime packages', () => {
    // The roots and everything they depend on, read from the lock (not a fixed list).
    const expected = new Set<string>();
    const visit = (name: string): void => {
      if (expected.has(name)) return;
      expected.add(name);
      for (const d of Object.keys(lock.packages[`node_modules/${name}`]?.dependencies ?? {})) visit(d);
    };
    for (const name of Object.keys(pkg.dependencies)) visit(name);
    const names = runtimePackages().map((p) => p.name);
    expect(names).toEqual([...expected].sort());
    // No devDependency is listed.
    for (const name of names) expect(Object.keys(pkg.devDependencies)).not.toContain(name);
    // Versions are those installed.
    for (const p of runtimePackages()) expect(p.version).toBe((JSON.parse(readFileSync(join('node_modules', p.name, 'package.json'), 'utf8')) as { version: string }).version);
  });

  it('every licence is allowed and every package has its licence text', () => {
    expect([...ALLOWED_LICENCES]).toEqual(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD']);
    const pkgs = runtimePackages();
    expect(pkgs.length).toBeGreaterThan(0);
    expect(licenceProblems(pkgs)).toEqual([]);
    for (const p of pkgs) expect(p.licenceText.length, p.name).toBeGreaterThan(100);
  });

  it('a licence outside the list, or a package with no licence file, is a problem', () => {
    const root = project(['good', 'copyleft', 'bare'], {
      good: { licence: 'MIT', licenceFile: 'MIT text' },
      copyleft: { licence: 'GPL-3.0', licenceFile: 'GPL text' },
      bare: { licence: 'ISC' },
    });
    const pkgs = runtimePackages(root);
    expect(licenceProblems(pkgs)).toEqual(['bare 1.0.0: no licence file', 'copyleft 1.0.0: licence GPL-3.0 is not allowed']);
    const noField = project(['x'], { x: { licenceFile: 'text' } });
    expect(licenceProblems(runtimePackages(noField))).toEqual(['x 1.0.0: licence (none) is not allowed']);
  });

  it('dependencies of bundled packages are followed, devDependencies are not listed', () => {
    const root = project(['a'], { a: { licence: 'MIT', licenceFile: 'A', deps: { b: '^1' } }, b: { licence: 'MIT', licenceFile: 'B' }, unused: { licence: 'MIT', licenceFile: 'U' } });
    expect(runtimePackages(root).map((p: RuntimePackage) => p.name)).toEqual(['a', 'b']);
  });

  it('a bundled import that is not a runtime dependency throws', () => {
    const root = project(['a'], { a: { licence: 'MIT', licenceFile: 'A' } });
    writeFileSync(join(root, 'src', 'other.ts'), "import { x } from 'devonly';\nimport type { T } from 'typesonly';\n");
    expect(() => runtimePackages(root)).toThrow(/devonly/);
  });

  it('every way src can load a package is seen', () => {
    const root = project([], {});
    writeFileSync(
      join(root, 'src', 'forms.ts'),
      [
        "/* header */ import { a } from 'after-comment';",
        'const b = await import(`template-literal`);',
        "const c = require('required');",
        "const d = await import ( 'spaced/sub' );",
        "export { e } from '@scope/re-exported/deep';",
        "import type { T } from 'types-only';",
        "export type { U } from 'types-only-too';",
        "import { f } from './relative';",
      ].join('\n'),
    );
    expect(srcImports(root)).toEqual(['@scope/re-exported', 'after-comment', 'required', 'spaced', 'template-literal']);
  });

  it('a dynamic import or require whose name is not a literal throws', () => {
    for (const line of ['const m = await import(`pkg-${name}`);', 'const m = await import(name);', 'const m = require(name);']) {
      const root = project([], {});
      writeFileSync(join(root, 'src', 'dyn.ts'), line);
      expect(() => srcImports(root), line).toThrow(/cannot tell which package/);
      rmSync(root, { recursive: true, force: true });
      dir = '';
    }
  });

  it('the output is deterministic: sorted, no timestamps, no absolute paths', () => {
    const pkgs = runtimePackages();
    const text = noticesText(pkgs);
    expect(noticesText([...pkgs].reverse())).toBe(text);
    expect(text).not.toMatch(/\/(Users|home)\/|[A-Z]:\\\\/);
    expect(text).not.toMatch(/\d{4}-\d{2}-\d{2}T|\d{2}:\d{2}:\d{2}/);
    expect(text).not.toContain('\r');
    expect(text).not.toContain(String.fromCodePoint(0x2014));
    expect(text.endsWith('\n')).toBe(true);
    // One section per package, in name order.
    const headed = [...text.matchAll(/^Package: (\S+) (\S+)$/gm)].map((m) => m[1]!);
    expect(headed).toEqual(pkgs.map((p) => p.name).sort());
  });

  it('the Public Suffix List data compiled into tldts has its own section, under MPL-2.0', () => {
    expect(PSL_LICENCE).toBe('MPL-2.0');
    const text = readFileSync('THIRD_PARTY_NOTICES.txt', 'utf8');
    const start = text.indexOf('Data: Public Suffix List');
    expect(start).toBeGreaterThan(0);
    const section = text.slice(start);
    expect(section).toContain('Licence: MPL-2.0');
    expect(section).toContain('https://publicsuffix.org/list/');
    expect(section).toContain('https://mozilla.org/MPL/2.0/');
    const tldts = JSON.parse(readFileSync('node_modules/tldts/package.json', 'utf8')) as { version: string; repository: unknown };
    expect(section).toContain(`tldts ${tldts.version}`);
    expect(section).toContain(repositoryUrl(tldts.repository)!);
    // Where the source form is (MPL-2.0 section 3.2).
    expect(section).toMatch(/source form/i);
    expect(section).toContain('compiled form of the list');
    expect(section).toContain('The source form is the list itself, published at https://publicsuffix.org/list/.');
    // Final wave A7: the list's repository, which tldts's README links (its change history is there).
    expect(readFileSync('node_modules/tldts/README.md', 'utf8')).toContain('https://github.com/publicsuffix/list/commits/');
    expect(section).toContain("The list's repository: https://github.com/publicsuffix/list.");
    // Only URLs checked offline: the list's page and repository, the MPL page, and the repositories from package.json files.
    const urls = [...text.matchAll(/https:\/\/[^\s)]+/g)].map((m) => m[0].replace(/[.,]$/, ''));
    const known = new Set(['https://publicsuffix.org/list/', 'https://github.com/publicsuffix/list', 'https://mozilla.org/MPL/2.0/', ...runtimePackages().map((p) => p.repository)]);
    for (const u of urls) expect(known.has(u), u).toBe(true);
    expect(section).toContain('src/data/trie.ts');
  });

  it('repository fields become https URLs', () => {
    expect(repositoryUrl('preactjs/preact')).toBe('https://github.com/preactjs/preact');
    expect(repositoryUrl({ type: 'git', url: 'git+ssh://git@github.com/owner/repo.git' })).toBe('https://github.com/owner/repo');
    expect(repositoryUrl({ type: 'git', url: 'git+https://github.com/owner/repo.git' })).toBe('https://github.com/owner/repo');
    expect(repositoryUrl('github:owner/repo')).toBe('https://github.com/owner/repo');
    expect(repositoryUrl(undefined)).toBeNull();
  });

  it('the committed file is up to date', () => {
    expect(readFileSync('THIRD_PARTY_NOTICES.txt', 'utf8')).toBe(noticesText(runtimePackages()));
  });
});
