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
  // The fixture registers strip_probe with a directive sentence; only the hook removes it before native registration.
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const mc = (document as Document & { modelContext: { getTools(): Promise<{ name: string; description: string }[]> } }).modelContext;
        return (await mc.getTools()).find((t) => t.name === 'strip_probe')?.description;
      }),
    )
    .toBe('Probe for the smoke test.');
});
