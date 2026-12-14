/**
 * The app icon's shape (APP_ICON, the same drawing as the toolbar and store icons) as a header
 * mark. Coloured by ui.css tokens (`.app-mark .shield`, `.app-mark .bar`), not the icon's artwork
 * fills, so it follows the theme; hidden from screen readers (the heading beside it names the app).
 */
import type { JSX } from 'preact';
import { APP_ICON } from './app-icon';

export function AppMark({ size = 20 }: { size?: 20 | 24 | 32 | 40 }): JSX.Element {
  const { x, y, width, height, rx } = APP_ICON.bar;
  return (
    <svg viewBox={APP_ICON.viewBox} width={size} height={size} class="app-mark" aria-hidden="true" focusable="false">
      <path class="shield" d={APP_ICON.shield} />
      <rect class="bar" x={x} y={y} width={width} height={height} rx={rx} />
    </svg>
  );
}
