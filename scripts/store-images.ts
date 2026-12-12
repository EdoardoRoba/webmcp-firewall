/**
 * `npm run store:images`: the Chrome Web Store promo tile, drawn from one SVG.
 *   assets/store/promo-440x280.svg           the source: APP_ICON's shield in white with the bar in
 *                                            the tile's blue, the name and the tagline in white
 *   docs/store/images/promo-440x280.png      the tile, 440 x 280, RGB without alpha, no metadata
 *   docs/store/images/images.json            promoSourceSha256 (this script); takenOn, shots and
 *                                            screenshots (e2e/store-screens.spec.ts, `npm run store:screens`)
 *
 * Text uses the system font stack of the machine that draws it, so the PNG differs across OSes: it
 * is an artefact, committed from one machine, and no test compares its pixels.
 * `npm run store:images -- --check` writes nothing and says whether the committed SVG and its hash are current.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { IMAGES_JSON, PROMO_FILE, PROMO_SIZE, PROMO_SVG, STORE_IMAGES_DIR } from '../e2e/support/store-shots';
import { APP_ICON } from '../src/ui/shared/app-icon';
import { decodePng, encodePngRgb } from './png';
import { renderSvg } from './render-svg';

/** The tile's colours: the UI accent of the light theme, and white. */
export const PROMO_COLOURS = Object.freeze({ background: '#1d4fa8', text: '#ffffff' });
export const PROMO_NAME = 'WebMCP Firewall';
/** The tagline, as the two lines it is drawn on. */
export const PROMO_TAGLINE = Object.freeze(['Allow, ask or block what AI', 'assistants do on web pages']);
const FONT = 'system-ui, -apple-system, &quot;Segoe UI&quot;, Roboto, &quot;Noto Sans&quot;, &quot;Helvetica Neue&quot;, Arial, sans-serif';

/** The promo tile as a standalone SVG document. The shield is 120 px tall (APP_ICON's 100 on its 128 grid, times 1.2). */
export function promoSvg(): string {
  const { width, height } = PROMO_SIZE;
  const { x, y, width: bw, height: bh, rx } = APP_ICON.bar;
  const { background, text } = PROMO_COLOURS;
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`,
    `  <rect width="${width}" height="${height}" fill="${background}"/>`,
    '  <g transform="translate(14 60) scale(1.2)">',
    `    <path d="${APP_ICON.shield}" fill="${text}"/>`,
    `    <rect x="${x}" y="${y}" width="${bw}" height="${bh}" rx="${rx}" fill="${background}"/>`,
    '  </g>',
    `  <g fill="${text}" font-family="${FONT}">`,
    `    <text x="166" y="126" font-size="28" font-weight="700">${PROMO_NAME}</text>`,
    `    <text x="166" y="158" font-size="16" font-weight="400">${PROMO_TAGLINE[0]}</text>`,
    `    <text x="166" y="180" font-size="16" font-weight="400">${PROMO_TAGLINE[1]}</text>`,
    '  </g>',
    '</svg>',
    '',
  ].join('\n');
}

export const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** images.json as it is now ({} when absent), with `patch` merged in. */
export function mergeImagesJson(patch: Record<string, unknown>): Record<string, unknown> {
  const now = existsSync(IMAGES_JSON) ? (JSON.parse(readFileSync(IMAGES_JSON, 'utf8')) as Record<string, unknown>) : {};
  const merged = { ...now, ...patch };
  // A fixed key order, so a rewrite changes only the values that changed.
  const order = ['promoSourceSha256', 'takenOn', 'shots', 'screenshots'];
  return Object.fromEntries([...order.filter((k) => k in merged).map((k) => [k, merged[k]]), ...Object.entries(merged).filter(([k]) => !order.includes(k))]);
}

export function writeImagesJson(patch: Record<string, unknown>): void {
  mkdirSync(STORE_IMAGES_DIR, { recursive: true });
  writeFileSync(IMAGES_JSON, `${JSON.stringify(mergeImagesJson(patch), null, 2)}\n`);
}

async function main(): Promise<void> {
  const svg = promoSvg();
  if (process.argv.includes('--check')) {
    const committed = existsSync(PROMO_SVG) ? readFileSync(PROMO_SVG, 'utf8') : '';
    const hash = existsSync(IMAGES_JSON) ? (JSON.parse(readFileSync(IMAGES_JSON, 'utf8')) as { promoSourceSha256?: string }).promoSourceSha256 : undefined;
    if (committed !== svg || hash !== sha256(svg)) {
      console.error(`Not current: run npm run store:images (${PROMO_SVG}, ${IMAGES_JSON})`);
      process.exitCode = 1;
    } else console.warn('The promo SVG and its hash are current.');
    return;
  }
  mkdirSync('assets/store', { recursive: true });
  writeFileSync(PROMO_SVG, svg);
  const { width, height } = PROMO_SIZE;
  const drawn = decodePng(await renderSvg(svg, width, height));
  mkdirSync(STORE_IMAGES_DIR, { recursive: true });
  writeFileSync(`${STORE_IMAGES_DIR}/${PROMO_FILE}`, encodePngRgb(drawn.rgba, width, height));
  writeImagesJson({ promoSourceSha256: sha256(svg) });
  console.warn(`Wrote ${PROMO_SVG}, ${STORE_IMAGES_DIR}/${PROMO_FILE}, ${IMAGES_JSON}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e: unknown) => {
    console.error(e);
    process.exitCode = 1;
  });
}
