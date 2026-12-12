// @vitest-environment node
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { filesWithTestHooks, TEST_HOOKS_MARKERS } from '../../scripts/test-hooks-check';

let dir = '';
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

describe('production build check (final review 11)', () => {
  it('lists every built file that mentions __fwTest, in subfolders too', () => {
    dir = mkdtempSync(join(tmpdir(), 'fw-build-'));
    mkdirSync(join(dir, 'assets'));
    writeFileSync(join(dir, 'sw.js'), 'globalThis.__fwTest = {};');
    writeFileSync(join(dir, 'assets', 'popup.js'), 'const x = 1;');
    writeFileSync(join(dir, 'assets', 'chunk.js'), 'x.__fwTest');
    writeFileSync(join(dir, 'manifest.json'), '{}');
    expect(filesWithTestHooks(dir).sort()).toEqual([join('assets', 'chunk.js'), 'sw.js']);
  });

  it('lists files that name the policy seam (setManaged, realManaged) too', () => {
    dir = mkdtempSync(join(tmpdir(), 'fw-build-'));
    writeFileSync(join(dir, 'sw.js'), 'const h = { setManaged() {} };');
    writeFileSync(join(dir, 'other.js'), 'h.realManaged();');
    writeFileSync(join(dir, 'clean.js'), 'const managed = 1;');
    expect(filesWithTestHooks(dir).sort()).toEqual(['other.js', 'sw.js']);
    expect(TEST_HOOKS_MARKERS).toEqual(['__fwTest', 'setManaged', 'realManaged']);
  });

  it('a clean build lists nothing', () => {
    dir = mkdtempSync(join(tmpdir(), 'fw-build-'));
    writeFileSync(join(dir, 'sw.js'), 'const ok = 1;');
    expect(filesWithTestHooks(dir)).toEqual([]);
  });
});
