// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { remoteAssetProblems } from '../../scripts/remote-assets-check';
import { manifest } from '../../src/manifest';

/** Files under `dir` (any depth) whose name matches `re`. */
function filesUnder(dir: string, re: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? filesUnder(p, re) : re.test(e.name) ? [p] : [];
  });
}

const PAGES = filesUnder('src/ui', /^index\.html$/);
const TSX = filesUnder('src/ui', /\.tsx$/);

let dir = '';
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

describe('nothing is loaded from outside the extension', () => {
  it('no remote resource in any extension page, and each page follows the system colour scheme', () => {
    expect(PAGES.length).toBeGreaterThanOrEqual(3);
    for (const page of PAGES) {
      const html = readFileSync(page, 'utf8');
      for (const m of html.matchAll(/\b(?:src|href)\s*=\s*["']([^"']*)["']/gi)) expect(m[1], page).not.toMatch(/^(?:https?:|\/\/)/i);
      // Form controls and scrollbars follow the theme before the stylesheet loads, too.
      expect(html, page).toMatch(/<meta name="color-scheme" content="light dark" \/>/);
    }
    for (const file of TSX) {
      const code = readFileSync(file, 'utf8');
      expect(code, file).not.toMatch(/\b(?:src|href)\s*=\s*\{?\s*[`'"]\s*(?:https?:|\/\/)/i);
    }
  });

  it('no CSS or HTML file in src/ references a remote URL, @import, url(), or a web font', () => {
    expect(remoteAssetProblems('src')).toEqual([]);
  });

  it('the check finds each way a page or stylesheet could load something remote', () => {
    dir = mkdtempSync(join(tmpdir(), 'fw-assets-'));
    mkdirSync(join(dir, 'assets'));
    const bad: Record<string, string> = {
      'a.html': '<link rel="stylesheet" href="https://cdn.example.invalid/x.css" />',
      'b.html': '<script src="//cdn.example.invalid/x.js"></script>',
      'c.html': '<img srcset="http://img.example.invalid/x.png 2x" />',
      'd.html': '<style>@import "x.css";</style>',
      'assets/e.css': '@import url(x.css);',
      'assets/f.css': 'a { background: url(x.png); }',
      'assets/g.css': '@font-face { font-family: X; src: local(X); }',
      'assets/h.css': 'a { font-family: X; } /* https://fonts.example.invalid/x.woff2 */',
    };
    for (const [name, text] of Object.entries(bad)) writeFileSync(join(dir, name), text);
    writeFileSync(join(dir, 'ok.html'), '<link rel="stylesheet" crossorigin href="./assets/ok.css" /><script type="module" src="./assets/ok.js"></script>');
    writeFileSync(join(dir, 'assets', 'ok.css'), 'a { color: var(--fg); }');
    // Scripts are not read: the bundles hold namespace URIs (http://www.w3.org/2000/svg) as data.
    writeFileSync(join(dir, 'assets', 'ok.js'), 'const ns = "http://www.w3.org/2000/svg";');
    const found = remoteAssetProblems(dir);
    for (const name of Object.keys(bad)) expect(found.some((f) => f.startsWith(`${name}:`)), `${name} → ${found.join(' | ')}`).toBe(true);
    expect(found.filter((f) => f.startsWith('ok.') || f.startsWith('assets/ok.'))).toEqual([]);
  });

  it('no colour literal in TSX: every colour is a token of ui.css', () => {
    expect(TSX.length).toBeGreaterThan(10);
    for (const file of TSX) {
      const code = readFileSync(file, 'utf8');
      expect(code, file).not.toMatch(/#[0-9a-f]{3,8}\b/i);
      expect(code, file).not.toMatch(/\b(?:rgba?|hsla?)\(/i);
    }
  });
});

describe('manifest: permissions, host permissions and CSP unchanged', () => {
  it('exactly the current lists, and no CSP, web-accessible resources or external messaging', () => {
    const m = manifest('0.1.0');
    expect(m.permissions).toEqual(['storage', 'unlimitedStorage', 'declarativeNetRequest']);
    expect(m.host_permissions).toEqual(['<all_urls>']);
    expect(m.optional_permissions).toBeUndefined();
    expect(m.optional_host_permissions).toBeUndefined();
    expect(m.content_security_policy).toBeUndefined();
    expect(m.web_accessible_resources).toBeUndefined();
    expect(m.externally_connectable).toBeUndefined();
  });
});
