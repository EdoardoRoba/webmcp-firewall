import { expect, test } from './support/fixtures';

test('extension loads with native WebMCP on @smoke', async ({ context, worker, extensionId }) => {
  expect(worker.url()).toBe(`chrome-extension://${extensionId}/sw.js`);
  const page = await context.newPage();
  await page.goto('http://localhost:5190/'); // fixture server (secure context: localhost)
  expect(await page.evaluate(() => typeof (document as Document & { modelContext?: unknown }).modelContext)).toBe('object');
});

test('hook and relay content scripts ran @smoke', async ({ context }) => {
  const page = await context.newPage();
  await page.goto('http://localhost:5190/');
  // e2e runs the dist-test build, where the stub hook sets the marker (Task 11 replaces this assertion)
  expect(await page.evaluate(() => document.documentElement.dataset.fwHook)).toBe('1');
});
