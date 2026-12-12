/**
 * The UI's colours, light and dark, and the colour pairs `ui.css` uses, with the WCAG 2.x
 * contrast ratio. Pure. Each colour is a variable of `ui.css`: the light value in its top-level
 * `:root`, the dark value in the `:root` under `@media (prefers-color-scheme: dark)`. `UI_THEMES`
 * repeats the values, and tests/unit/contrast.test.ts fails when the two disagree, when a pair
 * falls below its minimum in either theme, or when `ui.css` uses a colour that is not a variable.
 *
 * The theme follows the system (`color-scheme: light dark`); there is no switch in the extension.
 */

export type Theme = 'light' | 'dark';
export const THEMES: readonly Theme[] = Object.freeze(['light', 'dark']);

export type UiVar =
  | '--bg'
  | '--surface'
  | '--inset'
  | '--fg'
  | '--muted'
  | '--placeholder'
  | '--line'
  | '--line-subtle'
  | '--accent'
  | '--accent-hover'
  | '--on-accent'
  | '--focus'
  | '--danger'
  | '--danger-hover'
  | '--on-danger'
  | '--danger-bg'
  | '--ok'
  | '--ok-bg'
  | '--info-bg'
  | '--grey'
  | '--on-grey'
  | '--grey-bg'
  | '--locked-bg'
  | '--disabled-fg'
  | '--disabled-bg';

/** Every colour variable of `ui.css`, in each theme. */
export const UI_THEMES: Readonly<Record<Theme, Readonly<Record<UiVar, string>>>> = Object.freeze({
  light: Object.freeze({
    /** The page. */
    '--bg': '#ffffff',
    /** Cards, table heads, buttons, page-written text boxes. */
    '--surface': '#f5f7fa',
    /** Code and argument boxes, badges, a button under the pointer. */
    '--inset': '#eceff3',
    '--fg': '#1a1d21',
    /** Secondary text: a button's second line, a level's description, the footer. */
    '--muted': '#50575f',
    '--placeholder': '#646b73',
    /** Borders of controls and boxes (3:1). */
    '--line': '#7d858f',
    /** Dividers and card outlines only (decorative). */
    '--line-subtle': '#d3d8de',
    /** Links, link-style buttons, primary buttons, native checkboxes and radios. */
    '--accent': '#1d4fa8',
    '--accent-hover': '#173f87',
    '--on-accent': '#ffffff',
    '--focus': '#1d4fa8',
    /** Alerts, warnings, removed diff lines, the third-party badge. */
    '--danger': '#b3261e',
    '--danger-hover': '#8f1e18',
    '--on-danger': '#ffffff',
    '--danger-bg': '#fcecea',
    /** Added diff lines, the active status. */
    '--ok': '#1b6e30',
    '--ok-bg': '#e7f4ea',
    '--info-bg': '#e8effa',
    /** The grey status line of an inactive tab, and its `!` mark. */
    '--grey': '#5b6168',
    '--on-grey': '#ffffff',
    '--grey-bg': '#eceff3',
    /** A control locked by policy: greyed by this tint and the note, never by fading its text. */
    '--locked-bg': '#e9ebee',
    /** Disabled controls (exempt from WCAG; kept legible at over 4:1). */
    '--disabled-fg': '#6e747b',
    '--disabled-bg': '#f1f3f5',
  }),
  dark: Object.freeze({
    '--bg': '#121417',
    '--surface': '#1b1f24',
    '--inset': '#242931',
    '--fg': '#e6e8eb',
    '--muted': '#a9b0b8',
    '--placeholder': '#959ca5',
    '--line': '#7b838d',
    '--line-subtle': '#363c44',
    '--accent': '#8db4f5',
    '--accent-hover': '#a9c6f7',
    '--on-accent': '#0c1a33',
    '--focus': '#8db4f5',
    '--danger': '#f2958c',
    '--danger-hover': '#f5aea7',
    '--on-danger': '#2a0b08',
    '--danger-bg': '#3a1d1b',
    '--ok': '#7fcf95',
    '--ok-bg': '#17301f',
    '--info-bg': '#18263b',
    '--grey': '#a2a9b1',
    '--on-grey': '#121417',
    '--grey-bg': '#272c33',
    '--locked-bg': '#2a2f36',
    '--disabled-fg': '#8a9199',
    '--disabled-bg': '#1f2328',
  }),
});

/**
 * `text`: 4.5:1. `large`: large text (WCAG: 18pt, or 14pt bold), 3:1. `graphic`: not text (a
 * border of a control, the focus ring, an icon, a disabled control's text), 3:1. `decorative`: a
 * divider that carries no meaning (only `--line-subtle`), 1.3:1.
 */
export type PairKind = 'text' | 'large' | 'graphic' | 'decorative';

export interface ColourPair {
  fg: string;
  bg: string;
  kind: PairKind;
}

const MINIMUM: Readonly<Record<PairKind, number>> = Object.freeze({ text: 4.5, large: 3, graphic: 3, decorative: 1.3 });

/** The minimum ratio for a pair. */
export const minimumFor = (p: ColourPair): number => MINIMUM[p.kind];

type PairSpec = [use: string, fg: UiVar, bg: UiVar, kind: PairKind];

const PAIRS: PairSpec[] = [
  // Text (4.5:1).
  ['text, nav links, inputs', '--fg', '--bg', 'text'],
  ['buttons, cards, page-written text boxes', '--fg', '--surface', 'text'],
  ['code boxes, badges, a button under the pointer', '--fg', '--inset', 'text'],
  ['a locked control and its note', '--fg', '--locked-bg', 'text'],
  ['an alert callout', '--fg', '--danger-bg', 'text'],
  ['an ok callout', '--fg', '--ok-bg', 'text'],
  ['an info callout, a selected card', '--fg', '--info-bg', 'text'],
  ['a grey callout', '--fg', '--grey-bg', 'text'],
  ["footer, a protection level's description", '--muted', '--bg', 'text'],
  ["a button's second line", '--muted', '--surface', 'text'],
  ["a button's second line under the pointer", '--muted', '--inset', 'text'],
  ['secondary text in a locked control', '--muted', '--locked-bg', 'text'],
  ['secondary text in an info callout', '--muted', '--info-bg', 'text'],
  ['secondary text in an alert callout', '--muted', '--danger-bg', 'text'],
  ['secondary text in a grey callout', '--muted', '--grey-bg', 'text'],
  ['placeholders', '--placeholder', '--bg', 'text'],
  ['links, link-style buttons', '--accent', '--bg', 'text'],
  ['a link on a card or table head', '--accent', '--surface', 'text'],
  ['a link in a code box', '--accent', '--inset', 'text'],
  ['a link in an info callout', '--accent', '--info-bg', 'text'],
  ['primary buttons, Deny, selected text', '--on-accent', '--accent', 'text'],
  ['primary buttons under the pointer', '--on-accent', '--accent-hover', 'text'],
  ['alerts and warnings', '--danger', '--bg', 'text'],
  ['a warning on a card or in a text box', '--danger', '--surface', 'text'],
  ['removed diff lines', '--danger', '--inset', 'text'],
  ['an alert inside a locked control', '--danger', '--locked-bg', 'text'],
  ["an alert callout's first line", '--danger', '--danger-bg', 'text'],
  ['the third-party badge, filled danger buttons', '--on-danger', '--danger', 'text'],
  ['filled danger buttons under the pointer', '--on-danger', '--danger-hover', 'text'],
  ['the active status', '--ok', '--bg', 'text'],
  ['the active status on a card', '--ok', '--surface', 'text'],
  ['added diff lines', '--ok', '--inset', 'text'],
  ['an ok callout heading', '--ok', '--ok-bg', 'text'],
  ['the grey status line', '--grey', '--bg', 'text'],
  ['the grey status line on a card', '--grey', '--surface', 'text'],
  ['the grey callout heading', '--grey', '--grey-bg', 'text'],
  ['grey text in a locked control', '--grey', '--locked-bg', 'text'],
  ['the grey ! mark', '--on-grey', '--grey', 'text'],
  // Preflight P25: pairs the components use beyond the plan's list.
  ['a warning inside an info callout', '--danger', '--info-bg', 'text'],
  ['a warning inside a grey callout', '--danger', '--grey-bg', 'text'],
  ['secondary text in an ok callout', '--muted', '--ok-bg', 'text'],
  ['a link in an alert callout', '--accent', '--danger-bg', 'text'],
  ['a link in a grey callout', '--accent', '--grey-bg', 'text'],
  ['a link in a locked control', '--accent', '--locked-bg', 'text'],
  ['a link in an ok callout', '--accent', '--ok-bg', 'text'],
  ['a placeholder in a field on a code box', '--placeholder', '--inset', 'text'],
  ['a placeholder in a locked field', '--placeholder', '--locked-bg', 'text'],
  // Not text (3:1).
  ['disabled controls', '--disabled-fg', '--disabled-bg', 'graphic'],
  ['focus ring', '--focus', '--bg', 'graphic'],
  ['focus ring on a card', '--focus', '--surface', 'graphic'],
  ['focus ring by a code box', '--focus', '--inset', 'graphic'],
  ['focus ring in a locked control', '--focus', '--locked-bg', 'graphic'],
  ['focus ring in an alert callout', '--focus', '--danger-bg', 'graphic'],
  ['focus ring in an info callout', '--focus', '--info-bg', 'graphic'],
  ['focus ring in a grey callout', '--focus', '--grey-bg', 'graphic'],
  ['focus ring in an ok callout', '--focus', '--ok-bg', 'graphic'],
  ['borders of controls and boxes', '--line', '--bg', 'graphic'],
  ['borders on a card', '--line', '--surface', 'graphic'],
  ['borders by a code box', '--line', '--inset', 'graphic'],
  ['borders of a control in a locked part', '--line', '--locked-bg', 'graphic'],
  ['borders in an info callout', '--line', '--info-bg', 'graphic'],
  // Preflight P25.
  ['an input border inside an alert callout', '--line', '--danger-bg', 'graphic'],
  ['an input border inside a grey callout', '--line', '--grey-bg', 'graphic'],
  ['an input border inside an ok callout', '--line', '--ok-bg', 'graphic'],
  ["an alert callout's side bar and border", '--danger', '--danger-bg', 'graphic'],
  ["a grey callout's border", '--grey', '--grey-bg', 'graphic'],
  ['the inactive icon on the status block', '--grey', '--surface', 'graphic'],
  // Found in ui.css (Task 3a).
  ["the Deny button's heavier border", '--fg', '--bg', 'graphic'],
  ['native checkboxes and radios (accent-color)', '--accent', '--bg', 'graphic'],
  // Task 3b (from the 3a review): disabled and locked controls drawn from the tokens.
  ['a placeholder in a disabled field', '--placeholder', '--disabled-bg', 'text'],
  ['an invalid border or a warning on a disabled field', '--danger', '--disabled-bg', 'text'],
  ["a disabled control's border", '--line', '--disabled-bg', 'graphic'],
  ['a disabled checkbox or radio in a locked part', '--disabled-fg', '--locked-bg', 'graphic'],
  // Task 3b fix round 1: a disabled link-style button is text on the page, not in a grey box.
  ['a disabled link-style button', '--disabled-fg', '--bg', 'graphic'],
  // Final wave A9: a protection-level radio while it cannot be changed, inside the chosen (info-tinted) card.
  ['a disabled radio in the chosen card', '--disabled-fg', '--info-bg', 'graphic'],
  // Decorative (1.3:1), only --line-subtle.
  ['dividers, card outlines', '--line-subtle', '--bg', 'decorative'],
  ['dividers on a card', '--line-subtle', '--surface', 'decorative'],
];

/** Every colour pair `ui.css` uses, keyed `<use>: <fg var> on <bg var>`. */
export const UI_PAIRS: Readonly<Record<string, { fg: UiVar; bg: UiVar; kind: PairKind }>> = Object.freeze(
  Object.fromEntries(PAIRS.map(([use, fg, bg, kind]) => [`${use}: ${fg} on ${bg}`, Object.freeze({ fg, bg, kind })])),
);

/** Every pair of UI_PAIRS in both themes, with that theme's values, keyed `<theme> <pair key>`. */
export const UI_COLOURS: Readonly<Record<string, ColourPair>> = Object.freeze(
  Object.fromEntries(
    THEMES.flatMap((theme) => Object.entries(UI_PAIRS).map(([key, p]) => [`${theme} ${key}`, Object.freeze({ fg: UI_THEMES[theme][p.fg], bg: UI_THEMES[theme][p.bg], kind: p.kind })])),
  ),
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
