import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MANAGED_SCHEMA_FILE, manifest } from '../src/manifest';

/** The managed storage schema in the source tree. */
export const MANAGED_SCHEMA_SOURCE = 'schemas/managed_schema.json';

/** The project licence and the third-party notices (`npm run notices`), copied to the extension root. */
export const LICENSE_FILE = 'LICENSE';
export const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';

/** The version in package.json, the one source of the extension's version (see `manifestVersion`). */
export function packageVersion(): string {
  return (JSON.parse(readFileSync('package.json', 'utf8')) as { version: string }).version;
}

/** The committed icon PNGs (`npm run icons`); the build copies them to `<outDir>/icons/`. */
export const ICONS_SOURCE = 'assets/icons';

/**
 * The files the build writes beside the bundles, after the Vite builds (which empty `outDir`):
 * the managed storage schema at the extension root, the icon PNGs under `icons/` (only the PNGs:
 * not the SVG source nor icons.json), `LICENSE` and `THIRD_PARTY_NOTICES.txt` at the root, then
 * `manifest.json`. Throws when the manifest names another
 * schema file or an icon that was not copied, or a copy fails, so a build can never ship a
 * manifest Chrome refuses.
 */
export function writeExtensionFiles(outDir: string, version: string): void {
  const m = manifest(version);
  // The copy throws when the source is missing; the manifest must name the very file copied.
  if (m.storage?.managed_schema !== MANAGED_SCHEMA_FILE) throw new Error(`manifest names a managed schema that is not in ${outDir}`);
  copyFileSync(MANAGED_SCHEMA_SOURCE, join(outDir, MANAGED_SCHEMA_FILE));
  const pngs = readdirSync(ICONS_SOURCE).filter((n) => n.endsWith('.png'));
  mkdirSync(join(outDir, 'icons'), { recursive: true });
  for (const n of pngs) copyFileSync(join(ICONS_SOURCE, n), join(outDir, 'icons', n));
  const named = [...Object.values(m.icons ?? {}), ...Object.values((m.action?.default_icon ?? {}) as Record<string, string>)];
  for (const p of named) if (!p.startsWith('icons/') || !pngs.includes(p.slice('icons/'.length))) throw new Error(`manifest names an icon that is not in ${outDir}: ${p}`);
  for (const f of [LICENSE_FILE, NOTICES_FILE]) copyFileSync(f, join(outDir, f));
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(m, null, 2)}\n`);
}
