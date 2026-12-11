import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  workers: 2,
  timeout: 60_000,
  retries: 0,
  reporter: 'list',
  // No `use` launch options: the fixtures in e2e/support launch Chrome with the extension.
  projects: [{ name: 'native' }],
  webServer: [{ command: 'tsx e2e/fixtures/serve.ts', url: 'http://localhost:5190/', reuseExistingServer: !process.env.CI }],
});
