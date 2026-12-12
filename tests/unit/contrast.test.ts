import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { contrastRatio, minimumFor, UI_COLOURS, UI_VARS } from '../../src/ui/shared/contrast';

const CSS = readFileSync('src/ui/shared/ui.css', 'utf8');
const NO_COMMENTS = CSS.replace(/\/\*[\s\S]*?\*\//g, '');

/** The `:root` block, and its custom properties. */
const ROOT = /:root\s*\{([^}]*)\}/.exec(NO_COMMENTS)?.[1] ?? '';
const rootVars = (): Map<string, string> => new Map([...ROOT.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim().toLowerCase()]));
/** Colour literals: hex, rgb()/hsl() and system colour keywords. */
const COLOUR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?)\(|\b(?:Highlight|HighlightText|Canvas|CanvasText|ButtonFace|ButtonText|GrayText|Field|FieldText|LinkText|Mark)\b/gi;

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

  it('ui.css uses no colour outside its :root variables', () => {
    const outside = NO_COMMENTS.replace(/:root\s*\{[^}]*\}/, '');
    expect(outside.match(COLOUR) ?? []).toEqual([]);
    // Text is never faded with opacity below 1 (that would lower its contrast below the pairs above).
    expect(outside).not.toMatch(/opacity\s*:\s*(0|\.)/);
  });

  it('one light colour scheme: there is no dark theme, so the pairs above are what is shown', () => {
    expect(ROOT).toMatch(/color-scheme:\s*light;/);
    expect(NO_COMMENTS).not.toMatch(/prefers-color-scheme/);
    // The page's own text and background come from the variables, not the browser's defaults.
    expect(NO_COMMENTS).toMatch(/body\s*\{[^}]*color:\s*var\(--fg\)[^}]*background:\s*var\(--bg\)/);
  });
});
