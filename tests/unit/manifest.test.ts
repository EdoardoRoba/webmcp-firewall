import { existsSync } from 'node:fs';
import { manifest } from '../../src/manifest';

const m = manifest('0.1.0');

test('MV3 with exactly the allowed permissions', () => {
  expect(m.manifest_version).toBe(3);
  expect(m.minimum_chrome_version).toBe('158');
  expect([...(m.permissions ?? [])].sort()).toEqual(['declarativeNetRequest', 'storage', 'unlimitedStorage']);
  expect(m.host_permissions).toEqual(['<all_urls>']);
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
