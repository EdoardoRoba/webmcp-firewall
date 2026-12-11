import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

/** The marker of the e2e-only worker hooks; a production build must not contain it. */
export const TEST_HOOKS_MARKER = '__fwTest';

/** Files under `dir` (relative paths, any depth) whose text contains TEST_HOOKS_MARKER. */
export function filesWithTestHooks(dir: string): string[] {
  const found: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && readFileSync(path, 'utf8').includes(TEST_HOOKS_MARKER)) found.push(relative(dir, path));
    }
  };
  walk(dir);
  return found;
}
