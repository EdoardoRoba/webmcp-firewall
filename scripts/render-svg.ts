/**
 * Renders an SVG document to a PNG with transparency, in Chrome for Testing (the build
 * `npm run browser:install` puts under `.cache/browsers`, the one the e2e use), launched headless
 * by Playwright with no profile of its own and no network: the SVG goes in as a `data:` URL, is
 * drawn on a canvas at the asked size, and its pixels come back. The PNG is written here
 * (`scripts/png.ts`), so its bytes depend only on the pixels.
 *
 * Never the person's own Chrome: `FIREWALL_CHROME` is not read here, and without Chrome for Testing
 * this throws (run `npm run browser:install`). The same Chrome build on the same machine draws the
 * same pixels; another platform's build may differ in a few edge pixels (anti-aliasing), so the
 * committed icons are checked against this machine's render only (e2e/icons.spec.ts).
 */
import { chromium, type Browser } from '@playwright/test';
import { chromePath } from './install-browser';
import { encodePng } from './png';

export interface SvgRenderer {
  render(svg: string, width: number, height: number): Promise<Buffer>;
  close(): Promise<void>;
}

/** One browser for several renders. */
export async function openRenderer(): Promise<SvgRenderer> {
  const executablePath = chromePath();
  if (executablePath === null) throw new Error('Chrome for Testing is not installed: run `npm run browser:install` first.');
  const browser: Browser = await chromium.launch({ executablePath, headless: true, args: ['--disable-gpu', '--force-color-profile=srgb'] });
  const page = await browser.newPage();
  // Nothing may be fetched: the page is about:blank and the SVG comes in as data.
  await page.route('**/*', (r) => (r.request().url().startsWith('data:') ? r.continue() : r.abort()));
  return {
    async render(svg, width, height) {
      // Only references inside the document (`url(#id)`, `href="#id"`): nothing outside it is loaded.
      if (!/^<svg\b/.test(svg.trim()) || /url\(\s*(?!['"]?#)|\bhref\s*=\s*(?!['"]#)/i.test(svg)) throw new Error('renderSvg: a standalone SVG that refers to nothing outside itself');
      const sized = /<svg\b[^>]*\bwidth=/.test(svg) ? svg : svg.replace(/<svg\b/, `<svg width="${width}" height="${height}"`);
      const b64 = await page.evaluate(
        async ({ src, w, h }) => {
          const img = new Image();
          img.src = `data:image/svg+xml;base64,${src}`;
          await img.decode();
          const canvas = document.createElement('canvas');
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d', { colorSpace: 'srgb' });
          if (ctx === null) throw new Error('no 2d context');
          ctx.drawImage(img, 0, 0, w, h);
          const data = ctx.getImageData(0, 0, w, h).data;
          let s = '';
          for (let i = 0; i < data.length; i++) s += String.fromCharCode(data[i]!);
          return btoa(s);
        },
        { src: Buffer.from(sized, 'utf8').toString('base64'), w: width, h: height },
      );
      return encodePng(new Uint8Array(Buffer.from(b64, 'base64')), width, height);
    },
    close: () => browser.close(),
  };
}

/** A PNG of `svg` at `width` x `height`, transparent where the SVG draws nothing. */
export async function renderSvg(svg: string, width: number, height: number): Promise<Buffer> {
  const r = await openRenderer();
  try {
    return await r.render(svg, width, height);
  } finally {
    await r.close();
  }
}
