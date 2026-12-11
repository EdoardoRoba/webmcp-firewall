import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Browser, computeExecutablePath, install } from '@puppeteer/browsers';

/** Chrome for Testing build used by e2e (verified with native WebMCP and extensions in the spike). */
export const CHROME_BUILD = '158.0.8127.107';

/** Download cache, `.cache/browsers` at the repo root (gitignored). */
const CACHE_DIR = fileURLToPath(new URL('../.cache/browsers', import.meta.url));

/** Path to the installed Chrome for Testing executable, or null if it is not installed. */
export function chromePath(): string | null {
  const path = computeExecutablePath({ browser: Browser.CHROME, buildId: CHROME_BUILD, cacheDir: CACHE_DIR });
  return existsSync(path) ? path : null;
}

async function main(): Promise<void> {
  const installed = await install({
    browser: Browser.CHROME,
    buildId: CHROME_BUILD,
    cacheDir: CACHE_DIR,
    downloadProgressCallback: 'default',
  });
  process.stdout.write(`${installed.executablePath}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
