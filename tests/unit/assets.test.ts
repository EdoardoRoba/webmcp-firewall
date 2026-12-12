// @vitest-environment node
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { decodePng } from '../../scripts/png';
import { decodeCharacterReferences, remoteAssetProblems } from '../../scripts/remote-assets-check';
import { NAMED_COLOURS } from '../helpers/css-colours';
import { createHash } from 'node:crypto';
import { manifest } from '../../src/manifest';
import { APP_ICON, appIconSvg, GREY_STROKE, STORE_SCALE } from '../../src/ui/shared/app-icon';

/** Files under `dir` (any depth) whose name matches `re`. */
function filesUnder(dir: string, re: RegExp): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? filesUnder(p, re) : re.test(e.name) ? [p] : [];
  });
}

/**
 * What TSX must never hold: a `style` prop (styles live in ui.css, where the guard checks them), a
 * remote `src`/`href`/`srcSet`, or a colour literal in a string (a quoted `#hex`, `rgb(`/`hsl(`, or
 * a quoted colour name). UI text such as "Rule #12" or "a red flag" is not a colour literal.
 */
const COLOUR_PROPS = 'fill|stroke|color|stop-?color|flood-?color|lighting-?color|accent-?color|caret-?color|background(?:-?color)?|border(?:-?\\w+)?-?color|outline-?color|text-?decoration-?color';

export function tsxProblems(code: string): string[] {
  const out: string[] = [];
  if (/\bstyle\s*=/.test(code)) out.push('a style prop');
  if (/\b(?:src|href|srcSet|srcset)\s*=\s*\{?\s*[`'"]\s*(?:https?:|\/\/)/i.test(code)) out.push('a remote src or href');
  if (/[`'"]\s*#[0-9a-f]{3,8}\b/i.test(code)) out.push('a hex colour');
  if (/\b(?:rgba?|hsla?)\(/i.test(code)) out.push('an rgb() or hsl() colour');
  // Colour names only as a colour property's value: `class="field"` names a class, not the system colour.
  if (new RegExp(`\\b(?:${COLOUR_PROPS})\\s*[=:]\\s*\\{?\\s*[\`'"]\\s*(?:${NAMED_COLOURS.join('|')})\\s*[\`'"]`, 'i').test(code)) out.push('a colour name');
  return out;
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
      // Fix round 1 (M4).
      'i.svg': '<svg xmlns="http://www.w3.org/2000/svg"><image href="//img.example.invalid/x.png" /></svg>',
      'j.html': '<img src=//img.example.invalid/x.png>',
      'k.html': '<link rel="preload" as="image" imagesrcset="x.png 1x, //img.example.invalid/y.png 2x" />',
      'l.html': '<meta http-equiv="refresh" content="0; url=x.html" />',
      'm.html': '<a href="&#104;ttps&#58;&#x2F;&#x2F;example.invalid/">x</a>',
      'n.html': '<img src="&sol;&sol;img.example.invalid/x.png" />',
      'assets/o.css': 'a { background: u\\72l(x.png); }',
      'assets/p.css': '@\\69mport "x.css";',
      'q.svg': '<svg xmlns="http://www.w3.org/2000/svg"><style>@import "x.css";</style></svg>',
      // 3a re-review N2 to N4.
      'assets/r.css': 'a { fil\\74 er: invert(1); }',
      'assets/s.css': 'a { color: \\72 ed; }',
      't.html': '<a href="ht&#9;tps://example.invalid/">x</a>',
      'u.html': '<a href="h&#10;ttps://example.invalid/">x</a>',
      'v.html': '<img src="ht\ttp://img.example.invalid/x.png" />',
      'w.html': '<meta content="5" http-equiv="refresh" />',
      'x.html': '<meta http-equiv=Refresh content=0>',
    };
    for (const [name, text] of Object.entries(bad)) writeFileSync(join(dir, name), text);
    writeFileSync(join(dir, 'ok.html'), '<link rel="stylesheet" crossorigin href="./assets/ok.css" /><script type="module" src="./assets/ok.js"></script>');
    writeFileSync(join(dir, 'assets', 'ok.css'), 'a { color: var(--fg); }');
    // An SVG's own namespace declarations are names, not loads.
    writeFileSync(join(dir, 'ok.svg'), '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24"><path d="M0 0h24" /></svg>');
    // Scripts are not read: the bundles hold namespace URIs (http://www.w3.org/2000/svg) as data.
    writeFileSync(join(dir, 'assets', 'ok.js'), 'const ns = "http://www.w3.org/2000/svg";');
    const found = remoteAssetProblems(dir);
    for (const name of Object.keys(bad)) expect(found.some((f) => f.startsWith(`${name}:`)), `${name} → ${found.join(' | ')}`).toBe(true);
    expect(found.filter((f) => f.startsWith('ok.') || f.startsWith('assets/ok.'))).toEqual([]);
  });

  it('a character reference past U+10FFFF is left as written, not thrown on (N5)', () => {
    expect(decodeCharacterReferences('a&#x110000;b &#99999999999; &#x41;')).toBe('a&#x110000;b &#99999999999; A');
  });

  it('no style prop, remote src or colour literal in TSX: every colour is a token of ui.css', () => {
    expect(TSX.length).toBeGreaterThan(10);
    for (const file of TSX) expect(tsxProblems(readFileSync(file, 'utf8')), file).toEqual([]);
  });

  it('the TSX check finds each way around it, and leaves UI text alone', () => {
    const bad: [string, string][] = [
      ['<p style={{ margin: 0 }} />', 'a style prop'],
      ['<p style="margin: 0" />', 'a style prop'],
      ['<img src="https://img.example.invalid/x.png" />', 'a remote src or href'],
      ['<img srcSet={`//img.example.invalid/x.png 2x`} />', 'a remote src or href'],
      ['<a href={"http://example.invalid/"}>x</a>', 'a remote src or href'],
      ['const c = "#b3261e";', 'a hex colour'],
      ["<path fill='#fff' />", 'a hex colour'],
      ['const c = `rgb(1, 2, 3)`;', 'an rgb() or hsl() colour'],
      ["const s = { color: 'red' };", 'a colour name'],
      ['<path stroke={"White"} />', 'a colour name'],
      ['<path fill="CanvasText" />', 'a colour name'],
    ];
    for (const [code, what] of bad) expect(tsxProblems(code), code).toContain(what);
    for (const code of ['<p>Rule #12 was moved.</p>', '<p>{`Rule #${n}`}</p>', '<p>a red flag, a white list</p>', 'const label = "Red team";', '<a href="#log">Log</a>', '<div class="field" />', "const tone = 'grey';"]) expect(tsxProblems(code), code).toEqual([]);
  });
});

describe('manifest: permissions, host permissions and CSP unchanged', () => {
  it('exactly the current lists, and no CSP, web-accessible resources or external messaging', () => {
    const m = manifest('0.1.0');
    // The exact top-level keys. Task 4 added `icons` (and `action.default_icon`, inside `action`);
    // Task 8 extends this list on purpose (`version_name`); nothing else may appear.
    expect(Object.keys(m).sort()).toEqual(
      ['action', 'background', 'content_scripts', 'description', 'host_permissions', 'icons', 'manifest_version', 'minimum_chrome_version', 'name', 'options_page', 'permissions', 'storage', 'version'].sort(),
    );
    expect(Object.keys(m.action ?? {}).sort()).toEqual(['default_icon', 'default_popup', 'default_title']);
    // A prerelease adds `version_name` (Task 8) and nothing else.
    expect(Object.keys(manifest('0.4.0-beta.1')).sort()).toEqual([...Object.keys(m), 'version_name'].sort());
    expect(m.permissions).toEqual(['storage', 'unlimitedStorage', 'declarativeNetRequest']);
    expect(m.host_permissions).toEqual(['<all_urls>']);
    expect(m.optional_permissions).toBeUndefined();
    expect(m.optional_host_permissions).toBeUndefined();
    expect(m.content_security_policy).toBeUndefined();
    expect(m.web_accessible_resources).toBeUndefined();
    expect(m.externally_connectable).toBeUndefined();
  });
});

describe('the app icon', () => {
  const ICONS = { 'icon-16': 16, 'icon-32': 32, 'icon-48': 48, 'icon-128': 128, 'grey-16': 16, 'grey-32': 32 } as const;

  it('the icon SVG is drawn from APP_ICON', () => {
    const svg = readFileSync('assets/icon/icon.svg', 'utf8');
    expect(svg).toContain(`viewBox="${APP_ICON.viewBox}"`);
    expect(svg).toContain(`d="${APP_ICON.shield}"`);
    const { x, y, width, height, rx } = APP_ICON.bar;
    expect(svg).toContain(`<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${rx}"`);
    expect(svg).toContain(`fill="${APP_ICON.fill}"`);
    // Exactly what scripts/icons.ts writes, and nothing in it loads anything (no url(), no href).
    expect(svg).toBe(appIconSvg('active'));
    expect(svg).not.toMatch(/url\(|href|<image|<style|<script/i);
  });

  it('the grey icon is a hollow shield: stroke only, no fill, the bar in the grey', () => {
    const grey = appIconSvg('grey');
    expect(grey).toContain(`<path d="${APP_ICON.shield}" fill="none" stroke="${APP_ICON.greyFill}"`);
    expect(grey).not.toContain(APP_ICON.fill);
    expect(grey).toContain(`fill="${APP_ICON.greyFill}"/>`);
    expect(grey).not.toMatch(/url\(|href/i);
  });

  it('M4/M5: the approved bar, the grey stroke, and the 128 px store drawing at 96 %', () => {
    expect(APP_ICON.bar).toEqual({ x: 40, y: 56, width: 48, height: 16, rx: 8 });
    expect(GREY_STROKE).toBe(16);
    expect(STORE_SCALE).toBe(0.96);
    expect(appIconSvg('active', { store: true })).toContain(`<g transform="translate(64 64) scale(${STORE_SCALE}) translate(-64 -66)">`);
    expect(appIconSvg('active')).not.toContain('<g');
  });

  it('icon PNGs have their sizes', () => {
    for (const [name, size] of Object.entries(ICONS)) {
      const png = readFileSync(`assets/icons/${name}.png`);
      expect(png.subarray(0, 8).toString('hex'), name).toBe('89504e470d0a1a0a');
      expect(png.subarray(12, 16).toString('latin1'), name).toBe('IHDR');
      expect([png.readUInt32BE(16), png.readUInt32BE(20)], name).toEqual([size, size]);
      // 8-bit RGBA: transparent around the shield.
      expect([png[24], png[25]], name).toEqual([8, 6]);
    }
    expect(readdirSync('assets/icons').sort()).toEqual([...Object.keys(ICONS).map((n) => `${n}.png`), 'icons.json'].sort());
  });

  it('the PNGs show the drawing: a filled shield with a white bar, a hollow grey shield, transparent around', () => {
    const hex = (c: string): number[] => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
    for (const [name, size] of Object.entries(ICONS)) {
      const p = decodePng(readFileSync(`assets/icons/${name}.png`));
      // The 128 px store icon is drawn at STORE_SCALE about the shield's centre, moved to the square's middle.
      const map = (v: number, c: number): number => (name === 'icon-128' ? 64 + (v - c) * STORE_SCALE : v);
      const at = (x: number, y: number): number[] => {
        const i = (Math.round((map(y, 66) * size) / 128) * size + Math.round((map(x, 64) * size) / 128)) * 4;
        return [...p.rgba.subarray(i, i + 4)];
      };
      const grey = name.startsWith('grey');
      // The shield's body (above the bar), the bar's centre, its left side, and a corner.
      expect(at(64, 40), `${name} body`).toEqual(grey ? [0, 0, 0, 0] : [...hex(APP_ICON.fill), 255]);
      expect(at(64, 64), `${name} bar`).toEqual([...hex(grey ? APP_ICON.greyFill : APP_ICON.barFill), 255]);
      // The left side, solid (a 16 px grey stroke is 2 px wide, anti-aliased: its pixel is nearly so).
      const side = at(24, 50);
      const want = hex(grey ? APP_ICON.greyFill : APP_ICON.fill);
      expect(side.slice(0, 3).every((c, i) => Math.abs(c - want[i]!) <= 2) && side[3]! >= 200, `${name} side ${side.join(',')}`).toBe(true);
      expect(at(0, 0)[3], `${name} corner`).toBe(0);
      // Transparent padding: the 128 px store icon keeps 16/128 clear on every side (about 96 px of
      // artwork); the toolbar sizes keep 12/128 (their drawing is not scaled down).
      const pad = ((name === 'icon-128' ? 16 : 12) * size) / 128;
      for (let y = 0; y < size; y++)
        for (let x = 0; x < size; x++) {
          const inside = x >= pad && x < size - pad && y >= pad && y < size - pad;
          if (!inside) expect(p.rgba[(y * size + x) * 4 + 3], `${name} (${x}, ${y})`).toBe(0);
        }
      // The bar lands on whole pixels at every size (y 56 to 72 on the 128 grid): its rows are opaque.
      if (name !== 'icon-128') for (const yy of [56, 71]) expect(p.rgba[(Math.floor((yy * size) / 128) * size + size / 2) * 4 + 3], `${name} bar row ${yy}`).toBe(255);
    }
  });

  it('icons.json matches the SVG', () => {
    const meta = JSON.parse(readFileSync('assets/icons/icons.json', 'utf8')) as { sourceSha256: string };
    expect(meta.sourceSha256).toBe(createHash('sha256').update(readFileSync('assets/icon/icon.svg')).digest('hex'));
  });
});
