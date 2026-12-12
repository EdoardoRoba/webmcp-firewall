import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { NAMED_COLOURS } from '../helpers/css-colours';
import { declarations, parseCss, rulesOf, stripComments, type CssBlock } from '../helpers/css';
import { contrastRatio, minimumFor, THEMES, UI_COLOURS, UI_PAIRS, UI_THEMES, type PairKind, type Theme, type UiVar } from '../../src/ui/shared/contrast';

const CSS = readFileSync('src/ui/shared/ui.css', 'utf8');
const NO_COMMENTS = stripComments(CSS);

const COLOUR_TOKEN = new RegExp(`#[0-9a-f]+\\b|\\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\\(|\\b(?:${NAMED_COLOURS.join('|')})\\b`, 'gi');
const hasColour = (v: string): boolean => (v.match(COLOUR_TOKEN) ?? []).length > 0;
/** The values a colour may take outside the two :root blocks. */
const ALLOWED_OUTSIDE = /^(?:var\(--[\w-]+\)|inherit|currentcolor|transparent)$/i;
const RRGGBB = /^#[0-9a-f]{6}$/i;
const DARK_MEDIA = /^@media\s*\(\s*prefers-color-scheme\s*:\s*dark\s*\)$/i;
/** Text and its marks drawn in these properties' colour (or shorthands holding it): `transparent` there hides them. */
const TEXT_COLOUR = new Set(['color', 'text-decoration-color', 'outline-color']);
const TEXT_COLOUR_SHORTHAND = new Set(['outline', 'text-decoration']);
/** Ways to change a colour after the pairs are checked, banned unless `none` or `normal`. */
const BANNED_PROPS = new Set(['filter', '-webkit-filter', 'backdrop-filter', '-webkit-backdrop-filter', 'box-shadow', 'text-shadow', 'mix-blend-mode', 'background-blend-mode', 'mask', '-webkit-mask']);
/**
 * Banned with any value: a text fill that bypasses `color`, and opting out of forced colours (a
 * later task may allow one stated use, with its own self-test row).
 */
const BANNED_ALWAYS = new Set(['-webkit-text-fill-color', 'forced-color-adjust']);
/** Remote or extra assets, painted colours, and escapes that hide either, banned anywhere in the stylesheet. */
const BANNED_ANYWHERE: [RegExp, string][] = [
  [/@import\b/i, '@import'],
  [/@font-face\b/i, '@font-face'],
  [/\burl\(/i, 'url('],
  [/\bimage-set\(/i, 'image-set('],
  [/-gradient\(/i, '-gradient('],
  // `@\69mport`, `u\72l(`, `fil\74 er`, `\72 ed`: an escape can spell any name or value; ui.css has no backslash.
  [/\\/, 'a backslash (a CSS escape)'],
  // `!important` gets past the exact-value rules (`color: transparent !important`); ui.css needs none.
  [/!\s*important/i, '!important'],
];

/** An opacity below 1, in any unit. */
function belowOne(v: string): boolean {
  const m = /^(-?[\d.]+)(%?)$/.exec(v.trim());
  if (m === null) return true;
  const n = Number(m[1]);
  return m[2] === '%' ? n < 100 : n < 1;
}

/** Colour tokens of a value, split at spaces outside parentheses. */
const tokens = (value: string): string[] => value.split(/\s+(?![^(]*\))/);

/** The colour variables of the light `:root` and the dark `:root`, as `ui.css` defines them. */
export function themesOf(css: string): Record<Theme, Map<string, string>> {
  const { blocks } = parseCss(stripComments(css));
  const read = (b: CssBlock | undefined): Map<string, string> =>
    new Map(declarations(b?.decls ?? '').filter(([p, v]) => p.startsWith('--') && RRGGBB.test(v)).map(([p, v]) => [p, v.toLowerCase()]));
  const dark = blocks.find((b) => DARK_MEDIA.test(b.prelude))?.children.find((c) => c.prelude === ':root');
  return { light: read(blocks.find((b) => b.prelude === ':root')), dark: read(dark) };
}

/**
 * Every way a colour could escape the pairs in UI_PAIRS. Reads the stylesheet as nested blocks
 * (parseCss): exactly one top-level `:root` (light) and exactly one `@media (prefers-color-scheme: dark)`
 * holding exactly one `:root` (dark) and nothing else; the dark `:root` defines only `#rrggbb`
 * variables, the same names as the light `:root`'s colour variables; a token is a value, never
 * another token; no variable is defined anywhere else; a `var()` names a defined token; outside the
 * two `:root` blocks a colour is a variable, `inherit`, `currentColor` or `transparent`, and text
 * (its colour, decoration or outline) is never `transparent`, nor `initial`/`unset`/`revert`;
 * `color-scheme` only in the light `:root`, as `light dark`; no color-mix, filter, backdrop-filter,
 * shadow, blend mode, mask, `-webkit-text-fill-color`, `forced-color-adjust`, opacity below 1,
 * gradient, `url(`, `image-set(`, `@import`, `@font-face`, or CSS escape in an at-rule or function
 * name. The light `:root`'s own properties follow the same rules as any rule body.
 */
export function colourGuard(css: string): string[] {
  const src = stripComments(css);
  const out: string[] = [];
  /** One declaration that is not a token: the same rules in the light :root and in every rule body. */
  const checkDecl = (sel: string, prop: string, value: string, lightRoot: boolean): void => {
    if (prop === 'color-scheme') {
      // A keyword, not a colour: allowed once, in the light :root, as `light dark`.
      if (!lightRoot || value !== 'light dark') out.push(`${sel} color-scheme: ${value}: only the light :root sets color-scheme, exactly "light dark"`);
      return;
    }
    if (/color-mix\(/i.test(value)) out.push(`${sel} ${prop}: color-mix`);
    if (BANNED_PROPS.has(prop) && !/^(?:none|normal)$/i.test(value)) out.push(`${sel} ${prop}: ${value}`);
    if (BANNED_ALWAYS.has(prop)) out.push(`${sel} ${prop}: not allowed`);
    if (prop === 'opacity' && belowOne(value)) out.push(`${sel} opacity: ${value}`);
    if ((TEXT_COLOUR.has(prop) || BANNED_ALWAYS.has(prop)) && /^transparent$/i.test(value)) out.push(`${sel} ${prop}: transparent text`);
    if (TEXT_COLOUR_SHORTHAND.has(prop) && tokens(value).some((t) => /^transparent$/i.test(t))) out.push(`${sel} ${prop}: transparent text`);
    if (prop === 'color' && /^(?:initial|unset|revert|revert-layer)$/i.test(value)) out.push(`${sel} color: ${value}`);
    for (const token of tokens(value)) if (hasColour(token) && !ALLOWED_OUTSIDE.test(token)) out.push(`${sel} ${prop}: ${token}`);
  };
  for (const [re, name] of BANNED_ANYWHERE) if (re.test(src)) out.push(`${name}: not allowed in the stylesheet`);
  const { blocks, topLevel, errors } = parseCss(src);
  out.push(...errors);
  if (topLevel.trim() !== '') out.push(`a statement outside every block: ${topLevel.trim()}`);

  // The light :root: colour variables are #rrggbb; other tokens (fonts, sizes) hold no colour.
  const lights = blocks.filter((b) => b.prelude === ':root');
  if (lights.length !== 1) out.push(`:root: ${lights.length} top-level :root blocks, expected exactly one`);
  const lightColours = new Set<string>();
  const otherTokens = new Set<string>();
  for (const light of lights) {
    if (light.children.length > 0) out.push(':root: a block nested in the light :root');
    for (const [prop, value] of declarations(light.decls)) {
      if (!prop.startsWith('--')) {
        // Not a variable: every rule of a rule body applies (I1).
        checkDecl(':root', prop, value, true);
        continue;
      }
      if (/var\(/i.test(value)) out.push(`:root ${prop}: a token defined from another token (${value})`);
      if (hasColour(value)) {
        if (!RRGGBB.test(value)) out.push(`:root ${prop}: ${value} is not #rrggbb`);
        lightColours.add(prop);
      } else otherTokens.add(prop);
    }
  }

  // The dark block: one :root, colour variables only, the light names exactly.
  const darks = blocks.filter((b) => DARK_MEDIA.test(b.prelude));
  if (darks.length !== 1) out.push(`@media (prefers-color-scheme: dark): ${darks.length} blocks, expected exactly one`);
  for (const dark of darks) {
    if (declarations(dark.decls).length > 0) out.push('@media (prefers-color-scheme: dark): declarations outside its :root');
    const roots = dark.children.filter((c) => c.prelude === ':root');
    for (const c of dark.children.filter((x) => x.prelude !== ':root')) out.push(`@media (prefers-color-scheme: dark) ${c.prelude}: only one :root may be inside`);
    if (roots.length !== 1) out.push(`@media (prefers-color-scheme: dark): ${roots.length} :root blocks inside, expected exactly one`);
    for (const root of roots) {
      if (root.children.length > 0) out.push('dark :root: a block nested in the dark :root');
      const names = new Set<string>();
      for (const [prop, value] of declarations(root.decls)) {
        if (!prop.startsWith('--')) {
          out.push(`dark :root ${prop}: the dark :root defines only colour variables`);
          continue;
        }
        if (!RRGGBB.test(value)) out.push(`dark :root ${prop}: ${value} is not #rrggbb`);
        if (!lightColours.has(prop)) out.push(`dark :root ${prop}: not a colour variable of the light :root`);
        names.add(prop);
      }
      for (const name of lightColours) if (!names.has(name)) out.push(`dark :root: ${name} is missing`);
    }
  }

  // Every other block, at any depth.
  const walk = (b: CssBlock): void => {
    const sel = b.prelude;
    if (/prefers-color-scheme/i.test(sel)) out.push(`${sel}: the only colour-scheme block is @media (prefers-color-scheme: dark), at the top level`);
    if (/:root\b/.test(sel)) out.push(`${sel}: a :root block other than the light one and the dark one`);
    for (const [prop, value] of declarations(b.decls)) {
      if (prop.startsWith('--')) out.push(`${sel} ${prop}: a variable defined outside the two :root blocks`);
      checkDecl(sel, prop, value, false);
    }
    b.children.forEach(walk);
  };
  for (const b of blocks) if (!lights.includes(b) && !darks.includes(b)) walk(b);

  // Every token used is defined (a colour one in both themes: a missing dark name is reported above).
  for (const m of src.matchAll(/var\(\s*(--[\w-]+)/g)) {
    const name = m[1]!;
    if (!lightColours.has(name) && !otherTokens.has(name)) out.push(`var(${name}): used but not defined in the light :root`);
  }
  return [...new Set(out)];
}

/**
 * Rules that set a background (a token) whose text colour on it is not a pair of UI_PAIRS. The text
 * colour is the rule's own, else the last colour any rule sets for the same selector (`.alert` takes
 * `--fg` from `.alert, .notice, .grey-box`), else that of the selector without its state
 * (`button.danger:hover:not(:disabled)` from `button.danger`), else the page's `--fg`, which it
 * inherits. Checkboxes and radios hold no text: their marks are in DESCENDANT_PAIRS.
 */
export function rulePairProblems(css: string): string[] {
  const rules = rulesOf(parseCss(stripComments(css)).blocks).filter((r) => r.selector !== ':root');
  const tokenOf = (v: string | undefined): string | undefined => /^var\((--[\w-]+)\)/.exec(v?.trim() ?? '')?.[1];
  const colourOf = new Map<string, string>();
  for (const r of rules) {
    const c = tokenOf(r.decls.find(([p]) => p === 'color')?.[1]);
    if (c !== undefined) for (const sel of r.selector.split(',')) colourOf.set(sel.trim(), c);
  }
  const STATES = /:(?:hover|focus|active|checked|disabled|empty)(?![\w-])|:not\(:disabled\)/g;
  const resolve = (sel: string): string | undefined => colourOf.get(sel) ?? colourOf.get(sel.replace(STATES, ''));
  const listed = new Set(Object.values(UI_PAIRS).map((p) => `${p.fg} on ${p.bg}`));
  const out: string[] = [];
  for (const r of rules) {
    const bg = tokenOf(r.decls.find(([p]) => p === 'background' || p === 'background-color')?.[1]);
    if (bg === undefined) continue;
    for (const sel of r.selector.split(',').map((x) => x.trim())) {
      const own = tokenOf(r.decls.find(([p]) => p === 'color')?.[1]);
      if (own === undefined && /input\[type='(?:checkbox|radio)'\]/.test(sel)) continue;
      const fg = own ?? resolve(sel) ?? '--fg';
      if (!listed.has(`${fg} on ${bg}`)) out.push(`${sel}: ${fg} on ${bg} is not in UI_PAIRS`);
    }
  }
  return out;
}

/**
 * Colours drawn inside another rule's background, which a per-rule reading cannot see:
 * `[where, fg, bg]`. Each must be a pair of UI_PAIRS.
 */
export const DESCENDANT_PAIRS: readonly [string, UiVar, UiVar][] = [
  ['a filled primary button\'s second line (color: inherit)', '--on-accent', '--accent'],
  ['the same under the pointer', '--on-accent', '--accent-hover'],
  ['a filled danger button\'s second line', '--on-danger', '--danger'],
  ['the same under the pointer', '--on-danger', '--danger-hover'],
  ['a secondary button\'s second line', '--muted', '--surface'],
  ['a disabled button\'s second line', '--disabled-fg', '--disabled-bg'],
  ['.warn in an alert', '--danger', '--danger-bg'],
  ['.warn in a notice', '--danger', '--info-bg'],
  ['.warn in a grey box', '--danger', '--grey-bg'],
  ['.warn in a locked box', '--danger', '--locked-bg'],
  ['a checked checkbox\'s tick', '--on-accent', '--accent'],
  ['a checked radio\'s dot', '--accent', '--bg'],
  ['a locked checkbox or radio', '--disabled-fg', '--locked-bg'],
  ['a disabled link-style button', '--disabled-fg', '--bg'],
];

/** The two :root blocks as the guard accepts them, for the self-tests. */
const OK_LIGHT = ':root {\n  color-scheme: light dark;\n  --fg: #000000;\n  --bg: #ffffff;\n  --danger: #b3261e;\n  --space-1: 4px;\n}\n';
const OK_DARK = '@media (prefers-color-scheme: dark) {\n  :root {\n    --fg: #ffffff;\n    --bg: #000000;\n    --danger: #f2958c;\n  }\n}\n';
const OK = OK_LIGHT + OK_DARK;

describe('contrastRatio', () => {
  it('black on white is 21:1, a colour on itself 1:1, and order does not matter', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 2);
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 2);
    expect(contrastRatio('#777777', '#777777')).toBeCloseTo(1, 5);
    // A known value: #777777 on white is just under 4.5:1.
    expect(contrastRatio('#777777', '#ffffff')).toBeCloseTo(4.48, 2);
  });

  it('refuses anything but #rrggbb', () => {
    expect(() => contrastRatio('#fff', '#000000')).toThrow();
    expect(() => contrastRatio('red', '#000000')).toThrow();
  });

  it('the minimum by kind: text 4.5, large text 3, graphics 3, decorative dividers 1.3', () => {
    const at = (kind: PairKind): number => minimumFor({ fg: '#000000', bg: '#ffffff', kind });
    expect([at('text'), at('large'), at('graphic'), at('decorative')]).toEqual([4.5, 3, 3, 1.3]);
  });
});

describe('UI colours, light and dark', () => {
  const css = themesOf(CSS);

  it('two schemes: light by default, dark under prefers-color-scheme, the same colour variables', () => {
    const { blocks } = parseCss(NO_COMMENTS);
    const light = blocks.filter((b) => b.prelude === ':root');
    const dark = blocks.filter((b) => DARK_MEDIA.test(b.prelude));
    expect(light).toHaveLength(1);
    expect(dark).toHaveLength(1);
    // Form controls and scrollbars follow the theme; native checkboxes take the accent.
    expect(light[0]!.decls).toMatch(/color-scheme:\s*light dark;/);
    expect(light[0]!.decls).toMatch(/accent-color:\s*var\(--accent\);/);
    expect([...css.dark.keys()].sort()).toEqual([...css.light.keys()].sort());
    expect(css.light.size).toBe(25);
    // The page's own text and background come from the variables, not the browser's defaults.
    expect(NO_COMMENTS).toMatch(/body\s*\{[^}]*color:\s*var\(--fg\)[^}]*background:\s*var\(--bg\)/);
  });

  it('UI_THEMES matches ui.css, both blocks', () => {
    for (const theme of THEMES) expect(Object.fromEntries(css[theme]), theme).toEqual(UI_THEMES[theme]);
    expect(THEMES).toEqual(['light', 'dark']);
  });

  it('every pair passes in both themes, computed from the values in ui.css', () => {
    const failing: string[] = [];
    for (const theme of THEMES) {
      for (const [key, p] of Object.entries(UI_PAIRS)) {
        const fg = css[theme].get(p.fg);
        const bg = css[theme].get(p.bg);
        expect(fg, `${theme} ${key}: ${p.fg}`).toMatch(RRGGBB);
        expect(bg, `${theme} ${key}: ${p.bg}`).toMatch(RRGGBB);
        const ratio = contrastRatio(fg!, bg!);
        const min = minimumFor({ fg: fg!, bg: bg!, kind: p.kind });
        if (ratio < min) failing.push(`${theme} ${key}: ${ratio.toFixed(2)} < ${min}`);
      }
    }
    expect(failing).toEqual([]);
    // The plan's 54 pairs, the 15 the components use (preflight P25), 2 found in ui.css (3a), and
    // 4 for disabled and locked controls (3b, from the 3a review), 1 for a disabled link-style button (3b fix round 1),
    // 1 for a disabled radio in the chosen card (final wave A9).
    expect(Object.keys(UI_PAIRS)).toHaveLength(77);
    expect(UI_PAIRS['a disabled radio in the chosen card: --disabled-fg on --info-bg']).toEqual({ fg: '--disabled-fg', bg: '--info-bg', kind: 'graphic' });
    // UI_COLOURS is every pair in both themes, with the values of that theme.
    expect(Object.keys(UI_COLOURS)).toHaveLength(77 * 2);
    for (const theme of THEMES) for (const [key, p] of Object.entries(UI_PAIRS)) expect(UI_COLOURS[`${theme} ${key}`]).toEqual({ fg: UI_THEMES[theme][p.fg], bg: UI_THEMES[theme][p.bg], kind: p.kind });
  });

  it('every rule that sets a text colour and a background uses a checked pair (a hover rule takes its text colour from its base rule)', () => {
    expect(rulePairProblems(NO_COMMENTS)).toEqual([]);
    // The check itself: an unlisted pair is reported, in a rule and through a hover rule's base.
    expect(rulePairProblems('a { color: var(--ok); background: var(--danger-bg); }')).toEqual(['a: --ok on --danger-bg is not in UI_PAIRS']);
    expect(rulePairProblems('b.x { color: var(--ok); background: var(--ok-bg); }\nb.x:hover:not(:disabled) { background: var(--grey-bg); }')).toEqual(['b.x:hover:not(:disabled): --ok on --grey-bg is not in UI_PAIRS']);
    expect(rulePairProblems('a { color: var(--fg); background: var(--surface); }')).toEqual([]);
    // Fix M5: a rule that sets only a background takes the colour set for its selector elsewhere, else the page's --fg.
    expect(rulePairProblems('.c { color: var(--ok); }\n.c { background: var(--grey-bg); }')).toEqual(['.c: --ok on --grey-bg is not in UI_PAIRS']);
    expect(rulePairProblems('a { background: var(--danger); }')).toEqual(['a: --fg on --danger is not in UI_PAIRS']);
    expect(rulePairProblems("input[type='checkbox']:checked { background: var(--accent); }")).toEqual([]);
    // Colours drawn inside another rule's background.
    for (const [where, fg, bg] of DESCENDANT_PAIRS) expect(Object.values(UI_PAIRS).some((p) => p.fg === fg && p.bg === bg), `${where}: ${fg} on ${bg}`).toBe(true);
  });

  it('every colour variable is in some pair; decorative only for --line-subtle; keys name their variables', () => {
    const named = new Set<UiVar>();
    for (const [key, p] of Object.entries(UI_PAIRS)) {
      expect(key.endsWith(`: ${p.fg} on ${p.bg}`), key).toBe(true);
      named.add(p.fg).add(p.bg);
      if (p.kind === 'decorative') expect(p.fg, key).toBe('--line-subtle');
      if (p.fg === '--line-subtle') expect(p.kind, key).toBe('decorative');
    }
    expect([...named].sort()).toEqual(Object.keys(UI_THEMES.light).sort());
  });

  it('the plan\'s values: --fg on --bg 16.91 light and 15.03 dark; disabled controls kept over 4:1', () => {
    expect(contrastRatio(UI_THEMES.light['--fg'], UI_THEMES.light['--bg'])).toBeCloseTo(16.91, 2);
    expect(contrastRatio(UI_THEMES.dark['--fg'], UI_THEMES.dark['--bg'])).toBeCloseTo(15.03, 2);
    for (const theme of THEMES) expect(contrastRatio(UI_THEMES[theme]['--disabled-fg'], UI_THEMES[theme]['--disabled-bg'])).toBeGreaterThan(4);
  });

  it('the greyed locked state keeps its text at 4.5:1 or more (the tint and the note show it, not faded text)', () => {
    const locked = Object.entries(UI_COLOURS).filter(([, p]) => p.kind === 'text').filter(([name]) => name.endsWith('on --locked-bg'));
    expect(locked.length).toBeGreaterThanOrEqual(2 * 5);
    for (const [name, p] of locked) expect(contrastRatio(p.fg, p.bg), name).toBeGreaterThanOrEqual(4.5);
    expect(NO_COMMENTS).not.toMatch(/\.locked[^{]*\{[^}]*opacity/);
  });

  it('every variable ui.css uses is a token of the light :root, and a colour one of both', () => {
    for (const m of NO_COMMENTS.matchAll(/var\((--[\w-]+)\)/g)) {
      const name = m[1]!;
      if (css.light.has(name)) expect(css.dark.has(name), name).toBe(true);
      else expect(NO_COMMENTS, name).toMatch(new RegExp(`:root\\s*\\{[^}]*${name}\\s*:`));
    }
  });
});

describe('the colour guard', () => {
  it('ui.css uses no colour outside its two :root blocks, no colour that is not #rrggbb, no filter, no faded text', () => {
    expect(colourGuard(CSS)).toEqual([]);
  });

  it('the focus ring is pinned: :focus-visible draws a 2 px solid --focus outline, 2 px out, and nothing else', () => {
    const rules = parseCss(NO_COMMENTS).blocks.filter((b) => b.prelude === ':focus-visible');
    expect(rules).toHaveLength(1);
    expect(declarations(rules[0]!.decls)).toEqual([
      ['outline', '2px solid var(--focus)'],
      ['outline-offset', '2px'],
    ]);
  });

  it('reads the dark block as written in ui.css, and the same block with its inner } at column 0', () => {
    const { blocks } = parseCss(NO_COMMENTS);
    const dark = blocks.find((b) => DARK_MEDIA.test(b.prelude))!;
    expect(dark.children.map((c) => c.prelude)).toEqual([':root']);
    expect(dark.children[0]!.children).toEqual([]);
    // The as-written dark block, cut out of ui.css, beside the as-written light :root: no finding.
    const darkSource = /@media \(prefers-color-scheme: dark\) \{\n[\s\S]*?\n\}/.exec(NO_COMMENTS)?.[0] ?? '';
    const lightSource = /(?:^|\n):root \{\n[\s\S]*?\n\}/.exec(NO_COMMENTS)?.[0] ?? '';
    expect(darkSource).not.toBe('');
    expect(colourGuard(`${lightSource}\n${darkSource}\n`)).toEqual([]);
    // Unindented, the inner } no longer ends a regex match early; the parser still reads it as inside.
    const flat = darkSource.replace(/\n {2,}/g, '\n');
    expect(colourGuard(`${lightSource}\n${flat}\n`)).toEqual([]);
    expect(themesOf(`${lightSource}\n${flat}\n`).dark.size).toBe(25);
  });

  it('every @media block closes at column 0 with its inner rules indented, so the a11y regexes read whole blocks (P26)', () => {
    const { blocks } = parseCss(NO_COMMENTS);
    const media = blocks.filter((b) => b.prelude.startsWith('@media'));
    const byRegex = [...NO_COMMENTS.matchAll(/(@media[^{]*)\{([\s\S]*?)\n\}/g)].map((m) => [m[1]!.trim(), parseCss(m[2]!).blocks.length]);
    expect(byRegex).toEqual(media.map((b) => [b.prelude, b.children.length]));
  });

  it('reports each way around it', () => {
    const bypasses: [string, string][] = [
      ['a { color: gray; }', 'a color: gray'],
      ['a { border: 1px solid silver; }', 'a border: silver'],
      ['a { background: #fff; }', 'a background: #fff'],
      ['a { color: rgb(1, 2, 3); }', 'a color: rgb(1, 2, 3)'],
      ['a { outline: 2px solid Highlight; }', 'a outline: Highlight'],
      ['a { color: color-mix(in srgb, var(--fg) 40%, white); }', 'a color: color-mix'],
      ['a { color: light-dark(var(--fg), var(--bg)); }', 'a color: light-dark('],
      ['a { color: var(--fg, red); }', 'a color: var(--fg, red)'],
      ['a { filter: opacity(0.5); }', 'a filter: opacity(0.5)'],
      ['a { backdrop-filter: blur(2px); }', 'a backdrop-filter: blur(2px)'],
      ['a { mix-blend-mode: difference; }', 'a mix-blend-mode: difference'],
      ['a { background-blend-mode: multiply; }', 'a background-blend-mode: multiply'],
      ['a { opacity: 40%; }', 'a opacity: 40%'],
      ['a { opacity: .6; }', 'a opacity: .6'],
      ['a { box-shadow: 0 1px 2px var(--fg); }', 'a box-shadow: 0 1px 2px var(--fg)'],
      ['a { text-shadow: 0 0 1px var(--fg); }', 'a text-shadow: 0 0 1px var(--fg)'],
      ['a { color: transparent; }', 'a color: transparent text'],
      ['a { -webkit-text-fill-color: transparent; }', 'a -webkit-text-fill-color: transparent text'],
      ['a { background: url(https://fonts.example.invalid/x.woff2); }', 'url(: not allowed'],
      ['@import url(x.css);', '@import: not allowed'],
      ['@import "x.css";', 'a statement outside every block: @import "x.css";'],
      ['@font-face { font-family: X; src: local(X); }', '@font-face: not allowed'],
      ['a { background: image-set("x.png" 1x); }', 'image-set(: not allowed'],
      ['a { --x: #000000; }', 'a --x: a variable defined outside the two :root blocks'],
      ['a { color: var(--nowhere); }', 'var(--nowhere): used but not defined in the light :root'],
      ['@media (max-width: 480px) {\n  a { color: red; }\n}', 'a color: red'],
      // The light :root.
      [':root { --x: #aaa; } a { color: var(--x); }', ':root --x: #aaa is not #rrggbb'],
      [':root { --x: rgb(1, 2, 3); }', ':root --x: rgb(1, 2, 3) is not #rrggbb'],
      [':root { --x: silver; }', ':root --x: silver is not #rrggbb'],
      [':root { --x: var(--fg); }', ':root --x: a token defined from another token'],
      [':root { --fg: #000000; color: gray; }', ':root color: gray'],
      [':root { --fg: #000000; background: #fff; }', ':root background: #fff'],
      // A second :root would be read by the browser but not by the pairs.
      [`${OK} :root { --fg: #777777; }`, ':root: 2 top-level :root blocks'],
      [`${OK} @media (max-width: 480px) {\n  :root {\n    --fg: #777777;\n  }\n}`, ':root: a :root block other than the light one and the dark one'],
      [`${OK} html:root { color: var(--fg); }`, 'html:root: a :root block other than'],
      // The dark block.
      [OK_LIGHT, '@media (prefers-color-scheme: dark): 0 blocks, expected exactly one'],
      [`${OK}${OK_DARK}`, '@media (prefers-color-scheme: dark): 2 blocks, expected exactly one'],
      [OK_LIGHT + OK_DARK.replace('    --danger: #f2958c;\n', ''), 'dark :root: --danger is missing'],
      [OK_LIGHT + OK_DARK.replace('--fg: #ffffff;', '--fg: #ffffff;\n    --extra: #123456;'), 'dark :root --extra: not a colour variable of the light :root'],
      [OK_LIGHT + OK_DARK.replace('--fg: #ffffff;', '--fg: #fff;'), 'dark :root --fg: #fff is not #rrggbb'],
      [OK_LIGHT + OK_DARK.replace('--fg: #ffffff;', '--fg: #ffffff;\n    color-scheme: dark;'), 'dark :root color-scheme: the dark :root defines only colour variables'],
      [OK_LIGHT + OK_DARK.replace('--fg: #ffffff;', '--fg: #ffffff;\n    --space-1: 8px;'), 'dark :root --space-1: not a colour variable of the light :root'],
      [OK_LIGHT + OK_DARK.replace('  }\n}', '  }\n  a { color: var(--fg); }\n}'), '@media (prefers-color-scheme: dark) a: only one :root may be inside'],
      [`${OK}@media (prefers-color-scheme: light) {\n  a { color: var(--fg); }\n}`, '@media (prefers-color-scheme: light): the only colour-scheme block'],
      [`${OK}@media (prefers-color-scheme: dark) and (max-width: 480px) {\n  a { color: var(--fg); }\n}`, 'and (max-width: 480px): the only colour-scheme block'],
      ['a { color: var(--fg); ', 'unbalanced braces'],
      // Fix round 1: the light :root's own properties get every rule a rule body gets (I1).
      [':root { --fg: #000000; filter: invert(1); }', ':root filter: invert(1)'],
      [':root { --fg: #000000; opacity: .5; }', ':root opacity: .5'],
      [':root { --fg: #000000; mix-blend-mode: difference; }', ':root mix-blend-mode: difference'],
      [':root { --fg: #000000; box-shadow: 0 0 1px var(--fg); }', ':root box-shadow'],
      [':root { --fg: #000000; color: transparent; }', ':root color: transparent text'],
      // M2.
      ['a { -webkit-filter: invert(1); }', 'a -webkit-filter: invert(1)'],
      ['a { mask: var(--x); }', 'a mask: var(--x)'],
      ['a { -webkit-mask: var(--x); }', 'a -webkit-mask: var(--x)'],
      // M3.
      ['a { text-decoration-color: transparent; }', 'a text-decoration-color: transparent text'],
      ['a { outline-color: transparent; }', 'a outline-color: transparent text'],
      ['a { -webkit-text-fill-color: var(--fg); }', 'a -webkit-text-fill-color: not allowed'],
      ['a { background: linear-gradient(var(--fg), var(--bg)); }', '-gradient(: not allowed'],
      ['a { background: repeating-radial-gradient(var(--fg), var(--bg)); }', '-gradient(: not allowed'],
      ['a { color: initial; }', 'a color: initial'],
      ['a { color: unset; }', 'a color: unset'],
      ['a { color: revert; }', 'a color: revert'],
      ['a { color-scheme: dark; }', 'a color-scheme: dark: only the light :root sets color-scheme'],
      [':root { --fg: #000000; color-scheme: light; }', ':root color-scheme: light: only the light :root sets color-scheme, exactly "light dark"'],
      ['a { forced-color-adjust: none; }', 'a forced-color-adjust: not allowed'],
      ['@\\69mport "x.css";', 'a backslash (a CSS escape)'],
      ['a { background: u\\72l(x.png); }', 'a backslash (a CSS escape)'],
      ['a { background: u\\72 l(x.png); }', 'a backslash (a CSS escape)'],
      // 3a re-review N1, N2, N6.
      ['a { color: transparent !important; }', '!important: not allowed'],
      ['a { color: initial !important; }', '!important: not allowed'],
      ['a { color: var(--fg) ! important; }', '!important: not allowed'],
      ['a { fil\\74 er: invert(1); }', 'a backslash (a CSS escape)'],
      ['a { color: \\72 ed; }', 'a backslash (a CSS escape)'],
      ['a { outline: 2px solid transparent; }', 'a outline: transparent text'],
      ['a { text-decoration: underline transparent; }', 'a text-decoration: transparent text'],
    ];
    for (const [css, expected] of bypasses) {
      const found = colourGuard(css);
      expect(
        found.some((f) => f.includes(expected)),
        `${css} → ${found.join(' | ')}`,
      ).toBe(true);
    }
    // What is allowed: variables, inherit, currentColor, transparent backgrounds, opacity 1 and 100%,
    // no shadow, a normal blend, rules inside other @media blocks.
    expect(
      colourGuard(
        `${OK}a { color: var(--fg); border: 1px solid currentColor; background: transparent; color: inherit; opacity: 1; box-shadow: none; mix-blend-mode: normal; padding: var(--space-1); } b { opacity: 100%; }\n@media (max-width: 480px) {\n  a { color: var(--danger); }\n}\n`,
      ),
    ).toEqual([]);
  });
});
