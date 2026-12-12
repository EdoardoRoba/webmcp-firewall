/**
 * The extension's icons: inline SVG drawn here on a 24 grid (stroke 2, round caps and joins), no
 * icon pack and nothing loaded. An icon takes the colour of the text around it (`currentColor`) and
 * its size from its own `width`/`height` attributes, never from CSS, so ui.css keeps no icon widths
 * (preflight P8) and no colour literal appears in TSX.
 *
 * Hidden from screen readers by default: an icon sits beside words that already say the state
 * (colour and shape are never the only signal). Give `label` only where the icon stands alone; it
 * is then an image with that name; an empty `label` counts as none. `label` is a fixed UI string, never page text.
 *
 *   shield  the extension, protection on
 *   check   allowed, active, done
 *   alert   blocked, an attack, a warning
 *   info    information
 *   lock    set by your organization
 *   off     inactive, switched off
 */
import type { JSX } from 'preact';

export const ICON_NAMES = Object.freeze(['shield', 'check', 'alert', 'info', 'lock', 'off'] as const);
export type IconName = (typeof ICON_NAMES)[number];

const SHAPES: Readonly<Record<IconName, () => JSX.Element>> = Object.freeze({
  shield: () => <path d="M12 2 L20 5 V11 C20 16.5 16.5 20.5 12 22 C7.5 20.5 4 16.5 4 11 V5 Z" />,
  check: () => <polyline points="5,12 10,17 19,7" />,
  alert: () => (
    <>
      <path d="M12 3 L22 20 H2 Z" />
      <line x1="12" y1="9" x2="12" y2="14" />
      <circle cx="12" cy="17" r="1" fill="currentColor" />
    </>
  ),
  info: () => (
    <>
      <circle cx="12" cy="12" r="9" />
      <line x1="12" y1="11" x2="12" y2="17" />
      <circle cx="12" cy="7.5" r="1" fill="currentColor" />
    </>
  ),
  lock: () => (
    <>
      <rect x="5" y="11" width="14" height="10" rx="2" />
      <path d="M8 11 V8 a4 4 0 0 1 8 0 V11" />
    </>
  ),
  off: () => (
    <>
      <circle cx="12" cy="12" r="9" />
      <line x1="5.6" y1="5.6" x2="18.4" y2="18.4" />
    </>
  ),
});

export function Icon({ name, size = 16, label }: { name: IconName; size?: 16 | 20 | 24; label?: string }): JSX.Element {
  const a11y = label === undefined || label === '' ? { 'aria-hidden': 'true' as const } : { role: 'img' as const, 'aria-label': label };
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      class="icon"
      focusable="false"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      {...a11y}
    >
      {SHAPES[name]()}
    </svg>
  );
}
