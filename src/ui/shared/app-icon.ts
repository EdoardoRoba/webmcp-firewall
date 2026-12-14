/**
 * The extension's app icon: one drawing on a 128 grid, a shield with a bar across it. Pure data,
 * read by the icon SVG test, by `scripts/icons.ts` (which writes `assets/icon/icon.svg` and the
 * toolbar and store PNGs from it) and by the pages' header mark.
 *
 * The fills are artwork, not UI tokens: they are drawn into PNGs and sit on Chrome's toolbar, which
 * the extension does not colour. `tests/unit/badge.test.ts` checks them against both reference
 * toolbars below (3:1 or more, as a graphic) and the bar against both fills.
 *
 * Two variants:
 *   active  the shield filled with `fill`, the bar in `barFill`;
 *   grey    a hollow shield (stroke `greyFill`, GREY_STROKE on the 128 grid, no fill) and the bar in
 *           `greyFill`. The grey state differs in shape as well as in colour (preflight P22), so it
 *           does not rest on colour alone; the badge text (`!`, `off`) says it in words too.
 */
export const APP_ICON = Object.freeze({
  viewBox: '0 0 128 128',
  shield: 'M64 16 L108 32 V62 C108 90 90 108 64 116 C38 108 20 90 20 62 V32 Z',
  bar: Object.freeze({ x: 40, y: 56, width: 48, height: 16, rx: 8 }),
  fill: '#3a6fe0',
  greyFill: '#6f767e',
  barFill: '#ffffff',
});

/**
 * Chrome's toolbar behind the icon and the badge. `light` is Chrome's default light toolbar.
 * `dark` (`#282a2c`) is an ASSUMPTION about Chrome's dark toolbar, not verified against Chrome's
 * source or a measured render; themes and other versions may differ (preflight P22). On a toolbar
 * lighter than about `#35363a` no colour meets 3:1 against it and 4.5:1 under white text at once.
 */
export const REFERENCE_TOOLBARS = Object.freeze({ light: '#ffffff', dark: '#282a2c' });

/** The grey shield's stroke on the 128 grid: 2 px at 16 px (16 measured better than 12 on both toolbars). */
export const GREY_STROKE = 16;

/** The shield's box: x 20 to 108 (centre 64, half-width 44), y 16 to 116 (centre 66, half-height 50). */
const CENTRE = { x: 64, y: 66 } as const;
const HALF_HEIGHT = 50;

/** The store icon (128 px): the drawing scaled to about 96 px tall, centred, transparent around it. */
export const STORE_SCALE = 0.96;

export type AppIconVariant = 'active' | 'grey';

/**
 * The icon as a standalone SVG document (no size: the renderer gives it). Nothing in it loads
 * anything. `store`: the 128 px icon's drawing (STORE_SCALE about the middle of the square).
 * `greyStroke`: the hollow shield's stroke on the 128 grid (default GREY_STROKE).
 *
 * The hollow shield is scaled about the shield's centre so the outer edge of its stroke falls on
 * the filled shield's top and bottom (both icons are the same size in the toolbar).
 */
export function appIconSvg(variant: AppIconVariant, opts: { store?: boolean; greyStroke?: number } = {}): string {
  const { x, y, width, height, rx } = APP_ICON.bar;
  const bar = (fill: string): string => `<rect x="${x}" y="${y}" width="${width}" height="${height}" rx="${rx}" fill="${fill}"/>`;
  const stroke = opts.greyStroke ?? GREY_STROKE;
  const scale = round(1 - stroke / 2 / HALF_HEIGHT);
  const shield =
    variant === 'active'
      ? `<path d="${APP_ICON.shield}" fill="${APP_ICON.fill}"/>`
      : `<path d="${APP_ICON.shield}" fill="none" stroke="${APP_ICON.greyFill}" stroke-width="${round(stroke / scale)}" stroke-linejoin="round" transform="translate(${CENTRE.x} ${CENTRE.y}) scale(${scale}) translate(${-CENTRE.x} ${-CENTRE.y})"/>`;
  const parts = [shield, bar(variant === 'active' ? APP_ICON.barFill : APP_ICON.greyFill)];
  // The store icon: centred in the square (the shield's centre to 64, 64), then scaled.
  const body = opts.store === true ? [`<g transform="translate(64 64) scale(${STORE_SCALE}) translate(${-CENTRE.x} ${-CENTRE.y})">`, ...parts.map((p) => `  ${p}`), '</g>'] : parts;
  return [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${APP_ICON.viewBox}">`, ...body.map((p) => `  ${p}`), '</svg>', ''].join('\n');
}

const round = (n: number): number => Math.round(n * 100) / 100;
