import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { manifest, manifestVersion } from '../../src/manifest';
import { NOTICES_FILE, packageVersion, writeExtensionFiles } from '../../scripts/extension-files';

const m = manifest('0.1.0');

test('MV3 with exactly the allowed permissions', () => {
  expect(m.manifest_version).toBe(3);
  expect(m.minimum_chrome_version).toBe('158');
  expect([...(m.permissions ?? [])].sort()).toEqual(['declarativeNetRequest', 'storage', 'unlimitedStorage']);
  expect(m.host_permissions).toEqual(['<all_urls>']);
});

test('the description is the store summary, at most 132 characters (Chrome\'s limit for description)', () => {
  expect(m.description).toBe('Checks what AI assistants ask web page tools to do: allow, ask you, or block. Nothing leaves your browser.');
  expect(m.description!.length).toBeLessThanOrEqual(132);
  expect(m.name).toBe('WebMCP Firewall');
});

test('ISOLATED relay is listed before the MAIN hook, both at document_start in all frames', () => {
  const [relay, hook] = m.content_scripts!;
  expect(relay).toMatchObject({ js: ['relay.js'], world: 'ISOLATED', run_at: 'document_start', all_frames: true, match_origin_as_fallback: true });
  expect(hook).toMatchObject({ js: ['hook.js'], world: 'MAIN', run_at: 'document_start', all_frames: true, match_origin_as_fallback: true });
});

test('the dashboard is the options page, and permissions stay exactly the M1 list', () => {
  expect(m.options_page).toBe('dashboard.html');
  expect(m.permissions).toEqual(['storage', 'unlimitedStorage', 'declarativeNetRequest']);
  expect(m.host_permissions).toEqual(['<all_urls>']);
  expect(m.optional_permissions).toBeUndefined();
  expect(m.optional_host_permissions).toBeUndefined();
});

test('no page can frame or message the extension: no web_accessible_resources, no externally_connectable', () => {
  expect(m.web_accessible_resources).toBeUndefined();
  expect(m.externally_connectable).toBeUndefined();
});

test('the managed storage schema is declared, and permissions stay exactly the same', () => {
  expect(m.storage).toEqual({ managed_schema: 'managed_schema.json' });
  expect(m.permissions).toEqual(['storage', 'unlimitedStorage', 'declarativeNetRequest']);
  expect(m.host_permissions).toEqual(['<all_urls>']);
});

test('icons at 16, 32, 48, 128 and an action icon at 16 and 32', () => {
  expect(m.icons).toEqual({ 16: 'icons/icon-16.png', 32: 'icons/icon-32.png', 48: 'icons/icon-48.png', 128: 'icons/icon-128.png' });
  expect(m.action).toEqual({ default_popup: 'popup.html', default_title: 'WebMCP Firewall', default_icon: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' } });
  // The build copies assets/icons/*.png to icons/: every path the manifest names is a committed file.
  const paths = [...Object.values(m.icons ?? {}), ...Object.values((m.action?.default_icon ?? {}) as Record<string, string>)];
  for (const p of paths) expect(existsSync(p.replace(/^icons\//, 'assets/icons/')), p).toBe(true);
});

describe('manifestVersion: package.json is the one source of the version', () => {
  it.each([
    ['0.4.0', { version: '0.4.0' }],
    ['0.4.0-beta.1', { version: '0.4.0', version_name: '0.4.0-beta.1' }],
    ['1.0.0', { version: '1.0.0' }],
    ['0.0.0', { version: '0.0.0' }],
    ['65535.65535.65535', { version: '65535.65535.65535' }],
    ['10.20.30', { version: '10.20.30' }],
  ])('%s', (input, expected) => {
    expect(manifestVersion(input)).toEqual(expected);
  });

  // Chrome refuses a part over 65535 and a part with a leading zero; the package version is semver.
  it.each(['1.2', '1.2.3.4', '70000.0.0', '1.65536.0', 'v1.0.0', '01.2.3', '1.02.3', '1.2.03', '', '1.2.3-', '1.2.3 ', '-1.2.3', '1.2.3+build'])('%j throws', (input) => {
    expect(() => manifestVersion(input)).toThrow();
  });

  it('the manifest carries the version from manifestVersion, and version_name only for a prerelease', () => {
    expect(manifest('0.4.0').version).toBe('0.4.0');
    expect('version_name' in manifest('0.4.0')).toBe(false);
    expect(manifest('0.4.0-beta.1')).toMatchObject({ version: '0.4.0', version_name: '0.4.0-beta.1' });
    expect(() => manifest('01.0.0')).toThrow();
  });

  it('the manifest takes the package.json version', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
    expect(packageVersion()).toBe(pkg.version);
    // The package-lock's root entry says the same.
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as { version: string; packages: Record<string, { version?: string }> };
    expect(lock.version).toBe(pkg.version);
    expect(lock.packages['']!.version).toBe(pkg.version);
    // The build passes packageVersion() and nothing else.
    const build = readFileSync('scripts/build.ts', 'utf8');
    expect(build).toContain('writeExtensionFiles(options.outDir, packageVersion())');
    const dir = mkdtempSync(join(tmpdir(), 'fw-manifest-'));
    try {
      writeExtensionFiles(dir, packageVersion());
      const built = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { version: string; version_name?: string };
      expect({ version: built.version, ...(built.version_name === undefined ? {} : { version_name: built.version_name }) }).toEqual(manifestVersion(pkg.version));
      // The licence and the third-party notices ship beside the manifest, unchanged.
      expect(readFileSync(join(dir, 'LICENSE'), 'utf8')).toBe(readFileSync('LICENSE', 'utf8'));
      expect(readFileSync(join(dir, NOTICES_FILE), 'utf8')).toBe(readFileSync(NOTICES_FILE, 'utf8'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
