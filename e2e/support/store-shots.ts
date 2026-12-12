/**
 * The Chrome Web Store images (Task 9): file names and captions, kept apart from
 * e2e/store-screens.spec.ts so the unit test (tests/unit/store-assets.test.ts) can read them without
 * loading Playwright's test runner. The spec re-exports both.
 */

/** The made-up hosts the store screenshots show (mapped to 127.0.0.1 in the store spec's browser). */
export const STORE_HOSTS = Object.freeze({ shop: 'fake-shop.test', widgets: 'fake-widgets.test' });

/** Where the images go (committed). */
export const STORE_IMAGES_DIR = 'docs/store/images';

/** Set to `1` to let `npm run store:screens` overwrite the committed screenshots and images.json. */
export const STORE_UPDATE_ENV = 'FIREWALL_STORE_UPDATE';
/** Where `npm run store:screens` writes otherwise (git-ignored), so a run leaves the tree clean. */
export const STORE_PREVIEW_DIR = 'e2e/.artifacts/store';

/**
 * Where the store spec writes its screenshots, from the environment: the committed folder (and
 * images.json with it) only when `FIREWALL_STORE_UPDATE=1`, else the git-ignored preview folder.
 */
export function storeScreensTarget(env: Readonly<Record<string, string | undefined>>): { dir: string; committed: boolean } {
  return env[STORE_UPDATE_ENV] === '1' ? { dir: STORE_IMAGES_DIR, committed: true } : { dir: STORE_PREVIEW_DIR, committed: false };
}

/** The five screenshots, in store order, each with its caption (at most 12 words). */
export const STORE_SHOTS: readonly { file: string; caption: string; dark?: boolean }[] = Object.freeze([
  { file: 'screenshot-1-approval.png', caption: 'Asks you before an AI assistant uses tools that look like payments' },
  { file: 'screenshot-2-overview.png', caption: 'Blocks requests that look like an attack, and says why' },
  { file: 'screenshot-3-popup.png', caption: 'See at a glance what the firewall did on this page' },
  { file: 'screenshot-4-log.png', caption: 'Decisions are logged on your device, with the details' },
  { file: 'screenshot-5-scan-dark.png', caption: 'Scan a site to see each tool and who added it', dark: true },
]);

/** The store's screenshot size, and the promo tile's. */
export const SCREENSHOT_SIZE = Object.freeze({ width: 1280, height: 800 });
export const PROMO_SIZE = Object.freeze({ width: 440, height: 280 });
export const PROMO_FILE = 'promo-440x280.png';
export const PROMO_SVG = 'assets/store/promo-440x280.svg';
export const IMAGES_JSON = `${STORE_IMAGES_DIR}/images.json`;
