/**
 * The UI's colours and the text/background pairs `ui.css` uses, with the WCAG 2.x contrast ratio.
 * Pure. Each colour is a `:root` variable of `ui.css`, defined there once; `UI_VARS` repeats the
 * values, and tests/unit/contrast.test.ts fails when the two disagree, when a colour variable is
 * missing here, or when `ui.css` uses a colour that is not a variable.
 *
 * There is no dark theme: `ui.css` sets `color-scheme: light`, so the pairs below are what every
 * person sees.
 */

/** Every colour variable of `ui.css` `:root`, by name. */
export const UI_VARS = Object.freeze({
  /** Text, and the nav links (the current section is bold and underlined, not another colour). */
  '--fg': '#000000',
  '--bg': '#ffffff',
  /** A button's second line and the footer. */
  '--muted': '#4d4d4d',
  /** Alerts, warnings, removed diff lines; the background of the third-party badge. */
  '--danger': '#b3261e',
  /** Added diff lines. */
  '--ok': '#1e7b34',
  /** The grey status line of an inactive tab, and the background of its `!` mark. */
  '--grey': '#666666',
  /** Text on --danger and --grey. */
  '--on-strong': '#ffffff',
  /** Code and argument boxes (`pre`). */
  '--tint-code': '#f0f0f0',
  /** Page-written text in a box of its own (`.boxed`). */
  '--tint-box': '#f5f5f5',
  '--tint-badge': '#e5e5e5',
  /** A control locked by policy: greyed by this tint and the note, never by fading its text. */
  '--tint-locked': '#ebebeb',
  '--button-bg': '#efefef',
  /** Disabled controls (exempt from WCAG; kept legible at over 4:1). */
  '--disabled-fg': '#767676',
  '--disabled-bg': '#f7f7f7',
  '--placeholder': '#6b6b6b',
  /**
   * Borders of buttons, boxes and tables. Native controls' own borders and accent (checkboxes,
   * radios, text fields, selects) are the browser's defaults, not set here.
   */
  '--line': '#858585',
  '--focus': '#0b57d0',
});

export type UiVar = keyof typeof UI_VARS;

export interface ColourPair {
  fg: string;
  bg: string;
  /** Large text (WCAG: 18pt, or 14pt bold): 3:1. */
  large?: boolean;
  /** Not text: a focus outline, a border, or a disabled control's text: 3:1. */
  graphic?: boolean;
}

/** The minimum ratio for a pair. */
export const minimumFor = (p: ColourPair): number => (p.large === true || p.graphic === true ? 3 : 4.5);

function pair(use: string, fg: UiVar, bg: UiVar, opts: Pick<ColourPair, 'large' | 'graphic'> = {}): [string, ColourPair] {
  return [`${use}: ${fg} on ${bg}`, { fg: UI_VARS[fg], bg: UI_VARS[bg], ...opts }];
}

/** Every text/background pair `ui.css` uses, keyed `<where>: <fg var> on <bg var>`. */
export const UI_COLOURS: Record<string, ColourPair> = Object.freeze(
  Object.fromEntries([
    pair('text, nav links, the current section, inputs', '--fg', '--bg'),
    pair('code and argument boxes, unchanged diff lines', '--fg', '--tint-code'),
    pair('page-written text boxes', '--fg', '--tint-box'),
    pair('badges, a button under the pointer', '--fg', '--tint-badge'),
    pair('a locked control and its note', '--fg', '--tint-locked'),
    pair('buttons', '--fg', '--button-bg'),
    pair('footer', '--muted', '--bg'),
    pair("a protection level's description", '--muted', '--bg'),
    pair('log times (link-style buttons)', '--focus', '--bg'),
    pair("a button's second line", '--muted', '--button-bg'),
    pair('alerts and warnings', '--danger', '--bg'),
    pair('an alert inside a locked control', '--danger', '--tint-locked'),
    pair('removed diff lines', '--danger', '--tint-code'),
    pair('added diff lines', '--ok', '--tint-code'),
    pair('the third-party badge and "Keeps failing open"', '--on-strong', '--danger'),
    pair('the grey status line', '--grey', '--bg'),
    pair('the grey ! mark', '--on-strong', '--grey'),
    pair('placeholder text', '--placeholder', '--bg'),
    pair('disabled controls', '--disabled-fg', '--disabled-bg', { graphic: true }),
    pair('focus outline', '--focus', '--bg', { graphic: true }),
    pair('focus outline in a locked control', '--focus', '--tint-locked', { graphic: true }),
    pair('focus outline by a code box', '--focus', '--tint-code', { graphic: true }),
    pair('focus outline by a text box', '--focus', '--tint-box', { graphic: true }),
    pair('borders', '--line', '--bg', { graphic: true }),
    pair('borders of a control in a locked part', '--line', '--tint-locked', { graphic: true }),
  ]),
);

function channel(c: number): number {
  const s = c / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
  if (m === null) throw new Error(`not a #rrggbb colour: ${hex}`);
  const [r, g, b] = [m[1]!, m[2]!, m[3]!].map((x) => channel(parseInt(x, 16)));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

/** WCAG 2.x contrast ratio of two `#rrggbb` colours, from 1 to 21. */
export function contrastRatio(fg: string, bg: string): number {
  const a = luminance(fg);
  const b = luminance(bg);
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
}
