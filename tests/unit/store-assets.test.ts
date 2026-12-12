// @vitest-environment node
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { IMAGES_JSON, PROMO_FILE, PROMO_SIZE, PROMO_SVG, SCREENSHOT_SIZE, STORE_HOSTS, STORE_IMAGES_DIR, STORE_PREVIEW_DIR, STORE_SHOTS, storeScreensTarget } from '../../e2e/support/store-shots';
import { decodePng, encodePngRgb } from '../../scripts/png';
import { PROMO_TAGLINE, promoSvg } from '../../scripts/store-images';
import { APP_ICON } from '../../src/ui/shared/app-icon';

/** The a11y `words()` rule (tests/unit/a11y.test.tsx): tokens holding a letter or digit. */
const words = (s: string): number => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

interface Png {
  width: number;
  height: number;
  colourType: number;
  chunks: string[];
}

/** The chunk list and the IHDR of a PNG file. */
function inspect(path: string): Png {
  const b = readFileSync(path);
  expect(b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
  const chunks: string[] = [];
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  while (at < b.length) {
    const len = b.readUInt32BE(at);
    const type = b.toString('latin1', at + 4, at + 8);
    chunks.push(type);
    if (type === 'IHDR') {
      width = b.readUInt32BE(at + 8);
      height = b.readUInt32BE(at + 12);
      colourType = b[at + 17]!;
    }
    at += 12 + len;
  }
  return { width, height, colourType, chunks };
}

/** Only the critical chunks: no text, time, colour-profile or other ancillary chunk; no alpha (colour type 2, RGB). */
function expectPlainPng(path: string, size: { width: number; height: number }): void {
  const p = inspect(path);
  expect({ width: p.width, height: p.height }, path).toEqual({ width: size.width, height: size.height });
  expect(p.colourType, `${path}: RGB without alpha`).toBe(2);
  expect(new Set(p.chunks), path).toEqual(new Set(['IHDR', 'IDAT', 'IEND']));
}

const json = (): { promoSourceSha256: string; takenOn: string; shots: { file: string; caption: string }[]; screenshots: { platform: string; chromeVersion: string; build: string } } =>
  JSON.parse(readFileSync(IMAGES_JSON, 'utf8'));

describe('where npm run store:screens writes', () => {
  it('to the git-ignored preview folder by default, to the committed folder only with FIREWALL_STORE_UPDATE=1', () => {
    expect(storeScreensTarget({})).toEqual({ dir: STORE_PREVIEW_DIR, committed: false });
    expect(storeScreensTarget({ FIREWALL_STORE_UPDATE: '0' })).toEqual({ dir: STORE_PREVIEW_DIR, committed: false });
    expect(storeScreensTarget({ FIREWALL_STORE_UPDATE: 'true' })).toEqual({ dir: STORE_PREVIEW_DIR, committed: false });
    expect(storeScreensTarget({ FIREWALL_STORE_UPDATE: '1' })).toEqual({ dir: STORE_IMAGES_DIR, committed: true });
    const ignored = readFileSync('.gitignore', 'utf8').split('\n');
    expect(ignored.some((l) => l !== '' && STORE_PREVIEW_DIR.startsWith(l.replace(/\/$/, ''))), '.gitignore covers the preview folder').toBe(true);
  });
});

describe('store images', () => {
  it('five screenshots at 1280 x 800', () => {
    expect(STORE_SHOTS).toHaveLength(5);
    for (const s of STORE_SHOTS) expectPlainPng(`${STORE_IMAGES_DIR}/${s.file}`, SCREENSHOT_SIZE);
  });

  it('the promo tile is 440 x 280', () => {
    expectPlainPng(`${STORE_IMAGES_DIR}/${PROMO_FILE}`, PROMO_SIZE);
  });

  it('images.json matches the promo SVG', () => {
    const svg = readFileSync(PROMO_SVG, 'utf8');
    expect(svg).toBe(promoSvg());
    expect(json().promoSourceSha256).toBe(createHash('sha256').update(svg, 'utf8').digest('hex'));
  });

  it('the promo SVG draws the app icon shield and refers to nothing outside itself', () => {
    const svg = promoSvg();
    expect(svg).toContain(`d="${APP_ICON.shield}"`);
    expect(svg).toContain('WebMCP Firewall');
    expect(svg).not.toMatch(/url\(|href=|<image|<style|@import/i);
  });

  it('images.json lists the shots with their captions, the day they were taken and the browser', () => {
    const j = json();
    expect(j.shots).toEqual(STORE_SHOTS.map((s) => ({ file: s.file, caption: s.caption })));
    expect(j.takenOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(j.screenshots.chromeVersion).toMatch(/^\d+\./);
    expect(j.screenshots.build).toBe('production');
  });

  it('encodePngRgb writes opaque pixels as RGB that decodePng reads back, and refuses transparency', () => {
    const rgba = new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 1, 2, 3, 255]);
    const png = encodePngRgb(rgba, 2, 2);
    expect(png[25]).toBe(2);
    expect(decodePng(png)).toEqual({ width: 2, height: 2, rgba });
    expect(() => encodePngRgb(new Uint8Array([0, 0, 0, 254]), 1, 1)).toThrow(/not opaque/);
  });

  it('the captions and the promo tagline are the approved texts', () => {
    expect(STORE_SHOTS.map((s) => [s.file, s.caption, s.dark ?? false])).toEqual([
      ['screenshot-1-approval.png', 'Asks you before an AI assistant uses tools that look like payments', false],
      ['screenshot-2-overview.png', 'Blocks requests that look like an attack, and says why', false],
      ['screenshot-3-popup.png', 'See at a glance what the firewall did on this page', false],
      ['screenshot-4-log.png', 'Decisions are logged on your device, with the details', false],
      ['screenshot-5-scan-dark.png', 'Scan a site to see each tool and who added it', true],
    ]);
    expect(PROMO_TAGLINE).toEqual(['Allow, ask or block the', 'page tools AI assistants use']);
    expect(promoSvg()).toContain('>Allow, ask or block the<');
    expect(promoSvg()).toContain('>page tools AI assistants use<');
  });

  it('the captions are plain', () => {
    for (const { caption } of STORE_SHOTS) {
      expect(caption, caption).not.toMatch(/\bagents?\b/i);
      expect(caption, caption).not.toContain(String.fromCodePoint(0x2014));
      expect(words(caption), caption).toBeLessThanOrEqual(12);
    }
  });

  it('no screenshot name or caption mentions localhost', () => {
    for (const { file, caption } of STORE_SHOTS) expect(`${file} ${caption}`).not.toMatch(/localhost|127\.0\.0\.1/i);
    expect(Object.values(STORE_HOSTS).every((h) => h.endsWith('.test'))).toBe(true);
  });
});
