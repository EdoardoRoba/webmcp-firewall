import { copyFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { MANAGED_SCHEMA_FILE, manifest } from '../src/manifest';

/** The managed storage schema in the source tree. */
export const MANAGED_SCHEMA_SOURCE = 'schemas/managed_schema.json';

/**
 * The files the build writes beside the bundles, after the Vite builds (which empty `outDir`):
 * the managed storage schema at the extension root, then `manifest.json`. Throws when the manifest
 * names another schema file, or the schema cannot be copied, so a build can never ship a manifest
 * Chrome refuses.
 */
export function writeExtensionFiles(outDir: string, version: string): void {
  const m = manifest(version);
  // The copy throws when the source is missing; the manifest must name the very file copied.
  if (m.storage?.managed_schema !== MANAGED_SCHEMA_FILE) throw new Error(`manifest names a managed schema that is not in ${outDir}`);
  copyFileSync(MANAGED_SCHEMA_SOURCE, join(outDir, MANAGED_SCHEMA_FILE));
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(m, null, 2)}\n`);
}
