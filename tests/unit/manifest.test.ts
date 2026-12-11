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
