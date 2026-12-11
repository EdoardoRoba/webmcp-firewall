import { defineConfig } from '@playwright/test';
import { leakyVaultServerWanted, LV_DIR, LV_SERVER_ENV, lvAvailable } from './e2e/support/leakyvault';

const fixtureServer = { command: 'tsx e2e/fixtures/serve.ts', url: 'http://localhost:5190/', reuseExistingServer: !process.env.CI };

// LeakyVault's two-origin build: bank on localhost:5180, partner widget on 127.0.0.1:5181 (its
// script starts the partner server first, so the bank answering means both are up). Started only
// when this run can include e2e/leakyvault (no file filter, or one naming it). The runner decides
// once and its workers inherit the answer through the environment.
process.env[LV_SERVER_ENV] ??= lvAvailable() && leakyVaultServerWanted(process.argv) ? '1' : '0';
const leakyVaultServer = {
  command: 'npm run build:two-origin && npm run preview:two-origin',
  cwd: LV_DIR,
  url: 'http://localhost:5180/',
  reuseExistingServer: !process.env.CI,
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
  webServer: process.env[LV_SERVER_ENV] === '1' ? [fixtureServer, leakyVaultServer] : [fixtureServer],
});
