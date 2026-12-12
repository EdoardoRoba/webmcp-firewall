import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** The marker of the e2e-only worker hooks; a production build must not contain it. */
export const TEST_HOOKS_MARKER = '__fwTest';

/**
 * Every name of the e2e-only worker hooks a production build must not contain: the hooks object,
 * the policy seam's override (`__fwTest.managed`, `setManaged`) and real read (`realManaged`), and
 * the log seam (`appendLog`), and the install seam's record (`__fwInstalls`, a name that cannot be
 * prose, so no UI string or kept comment trips it). sw.ts folds them away when `__TEST_HOOKS__` is false.
 */
export const TEST_HOOKS_MARKERS: readonly string[] = Object.freeze([TEST_HOOKS_MARKER, `${TEST_HOOKS_MARKER}.managed`, 'setManaged', 'realManaged', 'appendLog', '__fwInstalls']);

/** Files under `dir` (relative paths, any depth) whose text contains any of TEST_HOOKS_MARKERS. */
export function filesWithTestHooks(dir: string): string[] {
  const found: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const text = readFileSync(path, 'utf8');
        if (TEST_HOOKS_MARKERS.some((m) => text.includes(m))) found.push(relative(dir, path));
      }
    }
  };
  walk(dir);
  return found;
}
