import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contrastRatio, minimumFor, UI_COLOURS, UI_VARS } from '../../src/ui/shared/contrast';

const CSS = readFileSync('src/ui/shared/ui.css', 'utf8');
const stripComments = (css: string): string => css.replace(/\/\*[\s\S]*?\*\//g, '');
const NO_COMMENTS = stripComments(CSS);

/** The `:root` block, and its custom properties. */
const rootOf = (css: string): string => /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
const ROOT = rootOf(NO_COMMENTS);
const rootVars = (): Map<string, string> => new Map([...ROOT.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim().toLowerCase()]));

/** CSS named colours (CSS Color 4) and system colours. */
const NAMED =
  'aliceblue antiquewhite aqua aquamarine azure beige bisque black blanchedalmond blue blueviolet brown burlywood cadetblue chartreuse chocolate coral cornflowerblue cornsilk crimson cyan darkblue darkcyan darkgoldenrod darkgray darkgreen darkgrey darkkhaki darkmagenta darkolivegreen darkorange darkorchid darkred darksalmon darkseagreen darkslateblue darkslategray darkslategrey darkturquoise darkviolet deeppink deepskyblue dimgray dimgrey dodgerblue firebrick floralwhite forestgreen fuchsia gainsboro ghostwhite gold goldenrod gray green greenyellow grey honeydew hotpink indianred indigo ivory khaki lavender lavenderblush lawngreen lemonchiffon lightblue lightcoral lightcyan lightgoldenrodyellow lightgray lightgreen lightgrey lightpink lightsalmon lightseagreen lightskyblue lightslategray lightslategrey lightsteelblue lightyellow lime limegreen linen magenta maroon mediumaquamarine mediumblue mediumorchid mediumpurple mediumseagreen mediumslateblue mediumspringgreen mediumturquoise mediumvioletred midnightblue mintcream mistyrose moccasin navajowhite navy oldlace olive olivedrab orange orangered orchid palegoldenrod palegreen paleturquoise palevioletred papayawhip peachpuff peru pink plum powderblue purple rebeccapurple red rosybrown royalblue saddlebrown salmon sandybrown seagreen seashell sienna silver skyblue slateblue slategray slategrey snow springgreen steelblue tan teal thistle tomato turquoise violet wheat white whitesmoke yellow yellowgreen ' +
  'accentcolor accentcolortext activetext buttonborder buttonface buttontext canvas canvastext field fieldtext graytext highlight highlighttext linktext mark marktext selecteditem selecteditemtext visitedtext';
const COLOUR_TOKEN = new RegExp(`#[0-9a-f]+\\b|\\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color|color-mix|light-dark)\\(|\\b(?:${NAMED.split(' ').join('|')})\\b`, 'gi');
/** The values a colour may take outside :root. */
const ALLOWED_OUTSIDE = /^(?:var\(--[\w-]+\)|inherit|currentcolor|transparent)$/i;

/** Declarations `[property, value]` of a block body. */
const declarations = (body: string): [string, string][] =>
  body
    .split(';')
    .map((d) => d.split(/:(.*)/s).map((x) => x.trim()))
    .filter((d) => d.length >= 2 && d[0] !== '' && d[1] !== '')
    .map((d) => [d[0]!.toLowerCase(), d[1]!]);

/** An opacity below 1, in any unit. */
function belowOne(v: string): boolean {
  const m = /^(-?[\d.]+)(%?)$/.exec(v.trim());
  if (m === null) return true;
  const n = Number(m[1]);
  return m[2] === '%' ? n < 100 : n < 1;
}

/**
 * Every way a colour could escape the pairs in UI_COLOURS: a :root colour that is not `#rrggbb`; a
 * colour outside :root that is not a variable (or inherit, currentColor, transparent); color-mix;
 * any filter; an opacity below 1.
 */
export function colourGuard(css: string): string[] {
  const src = stripComments(css);
  const out: string[] = [];
  if ((src.match(/:root\s*\{/g) ?? []).length > 1) out.push(':root: more than one :root block');
  for (const [prop, value] of declarations(rootOf(src))) {
    if (!prop.startsWith('--')) {
      // Not a variable: a colour in it must still come from a variable (color-scheme is a keyword).
      for (const token of value.split(/\s+(?![^(]*\))/)) {
        if (prop !== 'color-scheme' && (token.match(COLOUR_TOKEN) ?? []).length > 0 && !ALLOWED_OUTSIDE.test(token)) out.push(`:root ${prop}: ${token}`);
      }
      continue;
    }
    if ((value.match(COLOUR_TOKEN) ?? []).length > 0 && !/^#[0-9a-f]{6}$/i.test(value)) out.push(`:root ${prop}: ${value} is not #rrggbb`);
  }
  let roots = 0;
  for (const m of src.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selector = m[1]!.trim();
    // The first :root is checked above; any other is reported there and its colours checked here.
    if (selector === ':root' && roots++ === 0) continue;
    for (const [prop, value] of declarations(m[2]!)) {
      if (/color-mix\(/i.test(value)) out.push(`${selector} ${prop}: color-mix`);
      if (prop === 'filter' || prop === 'backdrop-filter') out.push(`${selector} ${prop}: ${value}`);
      if (prop === 'opacity' && belowOne(value)) out.push(`${selector} opacity: ${value}`);
      if (prop.startsWith('--')) out.push(`${selector} ${prop}: a variable defined outside :root`);
      for (const token of value.split(/\s+(?![^(]*\))/)) {
        if ((token.match(COLOUR_TOKEN) ?? []).length > 0 && !ALLOWED_OUTSIDE.test(token)) out.push(`${selector} ${prop}: ${token}`);
      }
    }
  }
  return out;
}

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
});

describe('UI colours', () => {
  it('every UI colour pair meets its minimum', () => {
    const failing = Object.entries(UI_COLOURS)
      .map(([name, p]) => ({ name, ratio: contrastRatio(p.fg, p.bg), min: minimumFor(p) }))
      .filter((r) => r.ratio < r.min);
    expect(failing).toEqual([]);
    expect(Object.keys(UI_COLOURS).length).toBeGreaterThan(15);
  });

  it('the greyed locked state keeps its text at 4.5:1 or more (the tint and the note show it, not faded text)', () => {
    const locked = Object.entries(UI_COLOURS).filter(([name]) => name.includes('locked'));
    expect(locked.length).toBeGreaterThan(0);
    for (const [, p] of locked.filter(([, p]) => p.graphic !== true)) expect(contrastRatio(p.fg, p.bg)).toBeGreaterThanOrEqual(4.5);
    expect(NO_COMMENTS).not.toMatch(/\.locked[^{]*\{[^}]*opacity/);
  });

  it('UI_COLOURS matches ui.css', () => {
    const vars = rootVars();
    const colourVars = [...vars].filter(([, v]) => /^#[0-9a-f]{6}$/.test(v));
    expect(colourVars.length).toBeGreaterThan(10);
    // Every :root colour has the value UI_VARS gives it, and nothing is missing either way.
    expect(Object.fromEntries(colourVars)).toEqual(Object.fromEntries(Object.entries(UI_VARS).map(([k, v]) => [k, v.toLowerCase()])));
    // Every colour variable is in some pair, and every pair names variables with their values.
    const named = new Set<string>();
    for (const [name, p] of Object.entries(UI_COLOURS)) {
      const m = /: (--[\w-]+) on (--[\w-]+)$/.exec(name);
      expect(m, name).not.toBeNull();
      expect(p.fg).toBe(UI_VARS[m![1] as keyof typeof UI_VARS]);
      expect(p.bg).toBe(UI_VARS[m![2] as keyof typeof UI_VARS]);
      named.add(m![1]!).add(m![2]!);
    }
    expect([...named].sort()).toEqual(Object.keys(UI_VARS).sort());
    // Every variable ui.css uses is defined in :root.
    for (const m of NO_COMMENTS.matchAll(/var\((--[\w-]+)\)/g)) expect(vars.has(m[1]!), m[1]).toBe(true);
  });

  it('ui.css uses no colour outside its :root variables, no colour that is not #rrggbb, no filter, no faded text', () => {
    expect(colourGuard(CSS)).toEqual([]);
  });

  it('the guard reports each way around it', () => {
    const bypasses: [string, string][] = [
      ['a { color: gray; }', 'a color: gray'],
      ['a { border: 1px solid silver; }', 'a border: silver'],
      ['a { background: #fff; }', 'a background: #fff'],
      ['a { color: rgb(1, 2, 3); }', 'a color: rgb(1, 2, 3)'],
      ['a { outline: 2px solid Highlight; }', 'a outline: Highlight'],
      ['a { color: color-mix(in srgb, var(--fg) 40%, white); }', 'a color: color-mix'],
      ['a { filter: opacity(0.5); }', 'a filter: opacity(0.5)'],
      ['a { opacity: 40%; }', 'a opacity: 40%'],
      ['a { opacity: .6; }', 'a opacity: .6'],
      [':root { --x: #aaa; } a { color: var(--x); }', ':root --x: #aaa is not #rrggbb'],
      [':root { --x: rgb(1, 2, 3); }', ':root --x: rgb(1, 2, 3) is not #rrggbb'],
      [':root { --x: silver; }', ':root --x: silver is not #rrggbb'],
      ['a { --x: #000000; }', 'a --x: a variable defined outside :root'],
      // A second :root block would be read by the browser but not by the pairs above.
      [':root { --fg: #000000; } :root { --fg: #777777; }', ':root: more than one :root block'],
      // A colour property set directly in :root, not through a variable.
      [':root { --fg: #000000; color: gray; }', ':root color: gray'],
      [':root { --fg: #000000; background: #fff; }', ':root background: #fff'],
    ];
    for (const [css, expected] of bypasses) {
      const found = colourGuard(css);
      expect(found.length, css).toBeGreaterThan(0);
      expect(found.some((f) => f.startsWith(expected.split(':')[0]!) && f.includes(expected.split(': ').pop()!.split(' ')[0]!)), `${css} → ${found.join(' | ')}`).toBe(true);
    }
    // What is allowed: variables, inherit, currentColor, transparent, opacity 1 and 100%.
    expect(colourGuard(':root { --fg: #000000; color-scheme: light; } a { color: var(--fg); border: 1px solid currentColor; background: transparent; color: inherit; opacity: 1; } b { opacity: 100%; }')).toEqual([]);
  });

  it('one light colour scheme: there is no dark theme, so the pairs above are what is shown', () => {
    expect(ROOT).toMatch(/color-scheme:\s*light;/);
    expect(NO_COMMENTS).not.toMatch(/prefers-color-scheme/);
    // The page's own text and background come from the variables, not the browser's defaults.
    expect(NO_COMMENTS).toMatch(/body\s*\{[^}]*color:\s*var\(--fg\)[^}]*background:\s*var\(--bg\)/);
  });
});
