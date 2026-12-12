import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { chromium, type BrowserContext, type Worker } from '@playwright/test';
import { chromePath } from '../../scripts/install-browser';

/** Where every temporary profile is made (git-ignored); the optional real-policy spec binds it into its sandbox. */
export const PROFILES_DIR = fileURLToPath(new URL('../.profiles/', import.meta.url));

/** Best effort: Chrome may still be flushing the profile when the context closes. */
function removeProfile(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // Left behind under e2e/.profiles/ (gitignored); harmless.
  }
}

/** The browser `launchWithExtension` runs by default: `FIREWALL_CHROME`, else Chrome for Testing; null: Playwright's Chromium. */
export function browserPath(): string | null {
  return process.env.FIREWALL_CHROME ?? chromePath();
}

/**
 * Launches Chrome with native WebMCP and the unpacked extension in a fresh profile.
 * Browser: `FIREWALL_CHROME`, else the installed Chrome for Testing, else Playwright's Chromium.
 * Never the headless shell (`channel` omitted with no executable): it cannot load extensions.
 * `bfcache: true` drops Playwright's default `--disable-back-forward-cache`, for the spec that
 * needs a real back/forward cache restore. `executablePath` overrides the browser (the optional
 * real-policy spec passes its sandbox wrapper); `extraArgs` are added after the usual ones.
 * Always English (`locale` and `--lang`), so native controls and dates are not localised.
 */
export async function launchWithExtension(
  extDir: string,
  opts?: { headless?: boolean; bfcache?: boolean; executablePath?: string; extraArgs?: string[] },
): Promise<{ context: BrowserContext; extensionId: string; worker: Worker }> {
  mkdirSync(PROFILES_DIR, { recursive: true });
  const userDataDir = mkdtempSync(PROFILES_DIR);
  const executablePath = opts?.executablePath ?? browserPath();
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: opts?.headless ?? !process.env.HEADED,
    ...(executablePath ? { executablePath } : { channel: 'chromium' }),
    ...(opts?.bfcache ? { ignoreDefaultArgs: ['--disable-back-forward-cache'] } : {}),
    // An English browser whatever the machine's language: native controls ("Choose file", date
    // fields) and dates read the same in every run and in the store screenshots.
    locale: 'en-US',
    // (Chrome on macOS takes its own interface language from the system, not from --lang: there the
    // file chooser and date fields still follow the machine's language.)
    args: ['--enable-features=WebMCP', '--lang=en-US', `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`, ...(opts?.extraArgs ?? [])],
  });
  context.on('close', () => removeProfile(userDataDir));
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent('serviceworker'));
  const extensionId = new URL(worker.url()).host;
  return { context, extensionId, worker };
}
