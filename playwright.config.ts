import { defineConfig } from '@playwright/test';
import { LV_DIR, lvAvailable } from './e2e/support/leakyvault';

const fixtureServer = { command: 'tsx e2e/fixtures/serve.ts', url: 'http://localhost:5190/', reuseExistingServer: !process.env.CI };
// LeakyVault's two-origin build: bank on localhost:5180, partner widget on 127.0.0.1:5181 (its
// script starts the partner server first, so the bank answering means both are up).
const lv = JSON.stringify(LV_DIR);
const leakyVaultServer = {
  command: `npm --prefix ${lv} run build:two-origin && npm --prefix ${lv} run preview:two-origin`,
  url: 'http://localhost:5180/',
  reuseExistingServer: true,
  timeout: 180_000,
};

export default defineConfig({
  testDir: './e2e',
  workers: 2,
  timeout: 60_000,
  retries: 0,
  reporter: 'list',
  // No `use` launch options: the fixtures in e2e/support launch Chrome with the extension.
  projects: [{ name: 'native' }],
  webServer: lvAvailable() ? [fixtureServer, leakyVaultServer] : [fixtureServer],
});
