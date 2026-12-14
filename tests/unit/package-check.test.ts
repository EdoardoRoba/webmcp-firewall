// @vitest-environment node
/**
 * The store package check (scripts/package-check.ts): a clean package passes, and each rule
 * refuses one deliberately bad package. The package here is made of fake files with the real
 * manifest (src/manifest.ts) for the version under test, so the check pins what the build makes.
 */
import { describe, expect, it } from 'vitest';
import { manifest } from '../../src/manifest';
import { HOST_PERMISSIONS, PERMISSIONS } from '../../src/manifest';
import { ALLOWED_PATTERNS, checkPackage, MAX_ENTRY_BYTES, MAX_PACKAGE_BYTES, PINNED_HOST_PERMISSIONS, PINNED_MANIFEST_KEYS, PINNED_PERMISSIONS, REQUIRED_FILES } from '../../scripts/package-check';
import { TEST_HOOKS_MARKERS } from '../../scripts/test-hooks-check';
import type { ZipEntry } from '../../scripts/zip';

const V = '1.2.3';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

function text(path: string): string {
  if (path.endsWith('.html')) return `<!doctype html><html lang="en"><head><meta charset="utf-8"><script type="module" src="/assets/popup-AbC_12.js"></script><link rel="modulepreload" href="assets/decide.worker-B1x-9.js"><link rel="stylesheet" href="/assets/Icon-vg5EmCL7.css?v=1"><link rel="icon" href="icons/icon-16.png#x"></head><body></body></html>\n`;
  if (path.endsWith('.js')) return `(function(){console.warn("fake ${path}")})();\n`;
  if (path.endsWith('.css')) return ':root{--fg:#111111}\n';
  return `fake ${path}\n`;
}

/** A package as the production build makes it, with fake file contents. */
function clean(version = V): ZipEntry[] {
  const out: ZipEntry[] = [];
  for (const path of REQUIRED_FILES) {
    if (path === 'manifest.json') out.push({ path, data: Buffer.from(`${JSON.stringify(manifest(version), null, 2)}\n`) });
    else if (path.endsWith('.png')) out.push({ path, data: PNG });
    else out.push({ path, data: Buffer.from(text(path)) });
  }
  for (const path of ['assets/popup-AbC_12.js', 'assets/Icon-vg5EmCL7.css', 'assets/decide.worker-B1x-9.js']) out.push({ path, data: Buffer.from(text(path)) });
  return out;
}

const withFile = (path: string, data: Buffer | string, base = clean()): ZipEntry[] => [...base.filter((e) => e.path !== path), { path, data: Buffer.from(data) }];
const without = (path: string): ZipEntry[] => clean().filter((e) => e.path !== path);
const editManifest = (edit: (m: Record<string, unknown>) => void, version = V): ZipEntry[] => {
  const m = JSON.parse(JSON.stringify(manifest(version))) as Record<string, unknown>;
  edit(m);
  return withFile('manifest.json', JSON.stringify(m));
};
const appendTo = (path: string, more: string): ZipEntry[] => withFile(path, Buffer.concat([clean().find((e) => e.path === path)!.data, Buffer.from(more)]));

describe('store package check', () => {
  it('a clean package passes', () => {
    expect(checkPackage(clean(), V)).toEqual([]);
  });

  it('the required files and the allowed patterns are the pinned ones', () => {
    expect([...REQUIRED_FILES].sort()).toEqual(
      [
        'manifest.json',
        'managed_schema.json',
        'sw.js',
        'hook.js',
        'relay.js',
        'popup.html',
        'approval.html',
        'dashboard.html',
        'welcome.html',
        'LICENSE',
        'THIRD_PARTY_NOTICES.txt',
        'icons/icon-16.png',
        'icons/icon-32.png',
        'icons/icon-48.png',
        'icons/icon-128.png',
        'icons/grey-16.png',
        'icons/grey-32.png',
      ].sort(),
    );
    const allowed = (p: string): boolean => ALLOWED_PATTERNS.some((re) => re.test(p));
    for (const p of REQUIRED_FILES) expect(allowed(p), p).toBe(true);
    // Vite chunk names: letters, digits, _ and -, and dots (a chunk named after a dotted module).
    for (const p of ['assets/a.js', 'assets/AppMark-BNgZu_Ow.js', 'assets/Icon-vg5EmCL7.css', 'assets/decide.worker-B1x-9.js']) expect(allowed(p), p).toBe(true);
    for (const p of ['assets/..js', 'assets/a..b.js', 'assets/../sw.js', 'assets/x/y.js', 'assets/a.js.map', 'assets/a.mjs', 'assets/sw.test-AbC.js', 'assets/x.spec.js', 'assets/test-AbC.js', 'assets/a.svg', 'icons/icon-64.png', 'sw.js.map', 'x/manifest.json']) {
      expect(allowed(p), p).toBe(false);
    }
    expect(MAX_PACKAGE_BYTES).toBe(10_485_760);
    expect(PINNED_PERMISSIONS).toEqual(['storage', 'unlimitedStorage', 'declarativeNetRequest']);
    expect(PINNED_HOST_PERMISSIONS).toEqual(['<all_urls>']);
    // One list for the build and the check (the manifest test keeps its own literal pin).
    expect(PINNED_PERMISSIONS).toBe(PERMISSIONS);
    expect(PINNED_HOST_PERMISSIONS).toBe(HOST_PERMISSIONS);
    expect([...PINNED_MANIFEST_KEYS].sort()).toEqual(Object.keys(manifest(V)).sort());
  });

  // Each row: a bad package and a fragment of the problem the check must report for it.
  const rows: [string, () => ZipEntry[], string][] = [
    ['a stray text file', () => withFile('extra.txt', 'x'), 'not an allowed file: extra.txt'],
    ['a .DS_Store', () => withFile('.DS_Store', 'x'), 'not an allowed file: .DS_Store'],
    ['a .DS_Store in a folder', () => withFile('icons/.DS_Store', 'x'), 'not an allowed file: icons/.DS_Store'],
    ['a .env file', () => withFile('.env', 'X=1'), 'not an allowed file: .env'],
    ['a test file', () => withFile('assets/sw.test.js', 'x'), 'not an allowed file: assets/sw.test.js'],
    ['the SVG icon source', () => withFile('icons/icon.svg', '<svg/>'), 'not an allowed file: icons/icon.svg'],
    ['icons.json', () => withFile('icons/icons.json', '{}'), 'not an allowed file: icons/icons.json'],
    ['a directory entry', () => withFile('assets/', ''), 'unsafe path: a directory path: assets/'],
    ['a missing required icon', () => without('icons/icon-128.png'), 'missing: icons/icon-128.png'],
    ['a missing manifest', () => without('manifest.json'), 'missing: manifest.json'],
    ['a missing notices file', () => without('THIRD_PARTY_NOTICES.txt'), 'missing: THIRD_PARTY_NOTICES.txt'],
    ['a missing welcome page', () => without('welcome.html'), 'missing: welcome.html'],
    ['a missing managed schema', () => without('managed_schema.json'), 'missing: managed_schema.json'],
    ['a source map file', () => withFile('assets/a.js.map', '{}'), 'source map: assets/a.js.map'],
    ['a sourceMappingURL comment', () => appendTo('assets/popup-AbC_12.js', '//# sourceMappingURL=popup.js.map\n'), 'source map: assets/popup-AbC_12.js'],
    ['__fwTest in sw.js', () => appendTo('sw.js', 'globalThis.__fwTest={};'), 'test hooks: sw.js contains __fwTest'],
    ['setManaged in an asset', () => appendTo('assets/popup-AbC_12.js', 'x.setManaged=1;'), 'test hooks: assets/popup-AbC_12.js contains setManaged'],
    ['an unreplaced __TEST_HOOKS__', () => appendTo('sw.js', 'if(__TEST_HOOKS__){}'), 'test build: sw.js contains __TEST_HOOKS__'],
    ['a manifest that is not JSON', () => withFile('manifest.json', '{'), 'manifest: not JSON'],
    ['version 0.3.0 in the manifest', () => editManifest((m) => (m.version = '0.3.0')), 'manifest: version 0.3.0, package.json gives 1.2.3'],
    ['a version_name in the manifest', () => editManifest((m) => (m.version_name = '1.2.3-beta.1')), 'manifest: version_name'],
    ['an added tabs permission', () => editManifest((m) => (m.permissions as string[]).push('tabs')), 'manifest: permissions'],
    ['an optional permission', () => editManifest((m) => (m.optional_permissions = ['tabs'])), 'manifest: keys'],
    ['another host permission', () => editManifest((m) => (m.host_permissions = ['https://*/*'])), 'manifest: host_permissions'],
    ['a content_security_policy key', () => editManifest((m) => (m.content_security_policy = { extension_pages: "script-src 'self'" })), 'manifest: content_security_policy'],
    ['web_accessible_resources', () => editManifest((m) => (m.web_accessible_resources = [{ resources: ['popup.html'], matches: ['<all_urls>'] }])), 'manifest: web_accessible_resources'],
    ['externally_connectable', () => editManifest((m) => (m.externally_connectable = { matches: ['https://x.invalid/*'] })), 'manifest: externally_connectable'],
    ['a changed content script', () => editManifest((m) => ((m.content_scripts as { all_frames: boolean }[])[0]!.all_frames = false)), 'manifest: content_scripts differs from the source manifest'],
    ['a changed minimum Chrome', () => editManifest((m) => (m.minimum_chrome_version = '100')), 'manifest: minimum_chrome_version differs from the source manifest'],
    ['a remote script in a page', () => withFile('popup.html', '<script src="https://cdn.invalid/x.js"></script>'), 'remote: popup.html: a remote URL'],
    ['a url( in a stylesheet', () => withFile('assets/Icon-vg5EmCL7.css', 'a{background:url(x.png)}'), 'remote: assets/Icon-vg5EmCL7.css: url('],
    ['a leading slash', () => withFile('/sw2.js', 'x'), 'unsafe path: a path starting with /: /sw2.js'],
    ['a .. segment', () => withFile('assets/../sw2.js', 'x'), 'unsafe path: a path with a .. segment: assets/../sw2.js'],
    ['a backslash', () => withFile('assets\\a.js', 'x'), 'unsafe path: a path with a backslash'],
    ['a symlink', () => [...clean(), { path: 'assets/link-A.js', data: Buffer.from('/etc/passwd'), mode: 0o120777 }], 'not a regular file: assets/link-A.js'],
    ['the same path twice', () => [...clean(), clean().find((e) => e.path === 'sw.js')!], 'twice: sw.js'],
    ['an entry over the size bound', () => withFile('assets/huge-A.js', Buffer.alloc(MAX_ENTRY_BYTES + 1, 0x61)), 'too large: assets/huge-A.js'],
    [
      '11 MB in all',
      () => [...clean(), ...[0, 1, 2].map((i) => ({ path: `assets/part${i}-A.js`, data: Buffer.alloc(Math.ceil(11_000_000 / 3), 0x61) }))],
      'too large: the package is',
    ],
    ['two paths equal ignoring case', () => withFile('assets/Popup-AbC_12.js', 'x'), 'twice ignoring case: assets/popup-AbC_12.js and assets/Popup-AbC_12.js'],
    ['a page script that is not in the package', () => withFile('popup.html', '<script type="module" src="/assets/gone-A.js"></script>'), 'page: popup.html names a file that is not in the package: /assets/gone-A.js'],
    ['a page stylesheet that is not in the package', () => withFile('dashboard.html', "<link rel=stylesheet href='assets/gone.css'>"), 'page: dashboard.html names a file that is not in the package: assets/gone.css'],
    ['a page icon that is not in the package', () => withFile('welcome.html', '<link rel="icon" href=icons/icon-64.png>'), 'page: welcome.html names a file that is not in the package: icons/icon-64.png'],
    ['a page reference above the root', () => withFile('welcome.html', '<script src="../sw.js"></script>'), 'page: welcome.html names a file that is not in the package: ../sw.js'],
    ['a page reference spelled with character references', () => withFile('welcome.html', '<script src="/assets/g&#111;ne.js"></script>'), 'page: welcome.html names a file that is not in the package: /assets/gone.js'],
    ['a home folder path', () => appendTo('sw.js', `"${['', 'Users', 'p-alice', 'project', 'x.ts'].join('/')}"`), 'a local path: sw.js'],
  ];

  for (const [name, bad, problem] of rows) {
    it(`refuses ${name}`, () => {
      const problems = checkPackage(bad(), V);
      expect(problems.some((p) => p.includes(problem)), `${problem} in ${JSON.stringify(problems)}`).toBe(true);
    });
  }

  it('every test-hooks marker is refused in any file, a PNG included', () => {
    for (const marker of TEST_HOOKS_MARKERS) {
      for (const path of ['sw.js', 'hook.js', 'dashboard.html', 'icons/icon-16.png', 'LICENSE']) {
        expect(checkPackage(appendTo(path, marker), V), `${marker} in ${path}`).toContainEqual(expect.stringContaining(`test hooks: ${path} contains ${marker}`));
      }
    }
  });

  it('a manifest naming a file that is not in the package is refused', () => {
    const m = JSON.parse(JSON.stringify(manifest(V))) as { icons: Record<string, string>; action: { default_icon: Record<string, string> } };
    m.icons['64'] = 'icons/icon-64.png';
    const problems = checkPackage(withFile('manifest.json', JSON.stringify(m)), V);
    expect(problems).toContainEqual(expect.stringContaining('manifest: names a file that is not in the package: icons/icon-64.png'));
  });

  it('a prerelease is never packaged for the store, even with its own manifest', () => {
    const pre = '1.2.3-beta.1';
    const problems = checkPackage(clean(pre), pre);
    expect(problems).toContainEqual(expect.stringContaining('a prerelease is never packaged for the store'));
    expect(problems).toContainEqual(expect.stringContaining('manifest: version_name'));
  });

  it('an invalid package.json version is a problem, not a crash', () => {
    expect(checkPackage(clean(), 'v1')).toContainEqual(expect.stringContaining('package.json version'));
  });
});
