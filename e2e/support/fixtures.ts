import { fileURLToPath } from 'node:url';
import { test as base, type BrowserContext, type Worker } from '@playwright/test';
import { launchWithExtension } from './browser';

/** e2e always loads the test build (`npm run build:test`). */
export const EXT_DIR = fileURLToPath(new URL('../../dist-test/', import.meta.url));

interface ExtensionFixtures {
  context: BrowserContext;
  extensionId: string;
  worker: Worker;
}

interface Launched extends ExtensionFixtures {
  launched: ExtensionFixtures;
}

/** Each test gets a fresh profile with the extension loaded. */
export const test = base.extend<Launched>({
  // Playwright requires an object pattern for fixture dependencies, even when there are none.
  // eslint-disable-next-line no-empty-pattern
  launched: async ({}, use) => {
    const launched = await launchWithExtension(EXT_DIR);
    await use(launched);
    await launched.context.close();
  },
  context: async ({ launched }, use) => use(launched.context),
  extensionId: async ({ launched }, use) => use(launched.extensionId),
  worker: async ({ launched }, use) => use(launched.worker),
});

export { expect } from '@playwright/test';
