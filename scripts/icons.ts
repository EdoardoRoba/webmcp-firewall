/**
 * `npm run icons`: draws the app icon from `APP_ICON` (src/ui/shared/app-icon.ts) and writes
 *   assets/icon/icon.svg                     the one source drawing (the active icon)
 *   assets/icons/icon-{16,32,48,128}.png     the active icon (manifest `icons`, toolbar; the 128 at STORE_SCALE)
 *   assets/icons/grey-{16,32}.png            the grey icon: a hollow shield (toolbar, inactive tabs)
 *   assets/icons/icons.json                  { sourceSha256, chrome }: the SVG's hash and the renderer
 * The outputs are committed; the build only copies the PNGs (scripts/extension-files.ts).
 *
 * `npm run icons -- --check` writes nothing: it draws everything again and says which committed
 * file differs (exit 1). Same Chrome build, same machine: the same bytes (see scripts/render-svg.ts
 * on other platforms).
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { appIconSvg, type AppIconVariant } from '../src/ui/shared/app-icon';
import { CHROME_BUILD } from './install-browser';
import { openRenderer } from './render-svg';

export const ICON_SVG = 'assets/icon/icon.svg';
export const ICONS_DIR = 'assets/icons';

/** Every icon PNG: file name, variant, size. */
export const ICON_FILES: readonly (readonly [name: string, variant: AppIconVariant, size: number])[] = Object.freeze([
  ['icon-16.png', 'active', 16],
  ['icon-32.png', 'active', 32],
  ['icon-48.png', 'active', 48],
  ['icon-128.png', 'active', 128],
  ['grey-16.png', 'grey', 16],
  ['grey-32.png', 'grey', 32],
] as const);

/** Every output, path to bytes, drawn now. */
export async function drawIcons(): Promise<Map<string, Buffer>> {
  const svg = appIconSvg('active');
  const out = new Map<string, Buffer>([[ICON_SVG, Buffer.from(svg, 'utf8')]]);
  const r = await openRenderer();
  try {
    // The 128 px icon is the store's: drawn smaller, with transparent space around it (appIconSvg `store`).
    for (const [name, variant, size] of ICON_FILES) out.set(`${ICONS_DIR}/${name}`, await r.render(appIconSvg(variant, { store: size === 128 }), size, size));
  } finally {
    await r.close();
  }
  const meta = { sourceSha256: createHash('sha256').update(svg, 'utf8').digest('hex'), chrome: `Chrome for Testing ${CHROME_BUILD}` };
  out.set(`${ICONS_DIR}/icons.json`, Buffer.from(`${JSON.stringify(meta, null, 2)}\n`, 'utf8'));
  return out;
}

/** The committed files that differ from `drawn` (missing ones included). */
export function differences(drawn: Map<string, Buffer>): string[] {
  const out: string[] = [];
  for (const [path, bytes] of drawn) {
    let committed: Buffer | null = null;
    try {
      committed = readFileSync(path);
    } catch {
      committed = null;
    }
    if (committed === null || !committed.equals(bytes)) out.push(path);
  }
  return out;
}

async function main(): Promise<void> {
  const drawn = await drawIcons();
  if (process.argv.includes('--check')) {
    const diff = differences(drawn);
    if (diff.length > 0) {
      console.error(`Not what npm run icons draws on this machine: ${diff.join(', ')}`);
      process.exitCode = 1;
    } else console.warn('The committed icons are what npm run icons draws.');
    return;
  }
  mkdirSync('assets/icon', { recursive: true });
  mkdirSync(ICONS_DIR, { recursive: true });
  for (const [path, bytes] of drawn) writeFileSync(path, bytes);
  console.warn(`Wrote ${[...drawn.keys()].join(', ')}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
