import type { BrowserContext, Page, Worker } from '@playwright/test';
import { BLOCK_PREFIX } from '../src/shared/constants';
import { expect, test } from './support/fixtures';

const FIXTURE = 'http://localhost:5190/';
const EXPIRED = 'This request has already been answered or has expired.';

/** The fixture page, its tools registered (the hook strips strip_probe's directive sentence). */
async function fixturePage(context: BrowserContext): Promise<Page> {
  const page = await context.newPage();
  await page.goto(FIXTURE);
  await expect
    .poll(() =>
      page.evaluate(async () => {
        const mc = (document as Document & { modelContext: { getTools(): Promise<{ name: string }[]> } }).modelContext;
        return (await mc.getTools()).map((t) => t.name);
      }),
    )
    .toContain('strip_probe');
  return page;
}

async function tabIdOf(worker: Worker, url: string): Promise<number> {
  const id = await worker.evaluate(async (u) => (await chrome.tabs.query({ url: u }))[0]?.id, `${url}*`);
  expect(typeof id).toBe('number');
  return id!;
}

/**
 * Calls strip_probe from Playwright (CDP: no page frame, so an external caller with full checks).
 * Its registration carried a directive sentence, so Balanced asks a person. The arguments differ
 * from the directive's `{"x":1}`: copying those would be taint, which blocks without asking.
 */
function callStripProbe(page: Page): Promise<unknown> {
  return page.evaluate(async () => {
    const mc = (document as Document & { modelContext: { getTools(): Promise<{ name: string }[]>; executeTool(t: unknown, input: unknown): Promise<unknown> } }).modelContext;
    const tool = (await mc.getTools()).find((t) => t.name === 'strip_probe');
    return mc.executeTool(tool, { x: 2 });
  });
}

/**
 * Clicks an answer after the click guard. The window closes as the answer lands, which can end
 * Playwright's click with "target closed": the call's result is what proves the click took.
 */
async function answer(approval: Page, testId: 'deny' | 'allow-once'): Promise<void> {
  await approval.waitForTimeout(600); // past the 500 ms click guard
  const closed = approval.waitForEvent('close');
  await approval
    .getByTestId(testId)
    .click()
    .catch(() => undefined);
  await closed;
}

async function approvalWindow(context: BrowserContext, extensionId: string): Promise<Page> {
  const prefix = `chrome-extension://${extensionId}/approval.html`;
  const open = context.pages().find((p) => p.url().startsWith(prefix));
  const page = open ?? (await context.waitForEvent('page', { predicate: (p) => p.url().startsWith(prefix) }));
  await expect(page.getByTestId('deny')).toBeVisible();
  return page;
}

test('popup shows the fixture tab\'s status and tool count', async ({ context, worker, extensionId }) => {
  await fixturePage(context);
  const tabId = await tabIdOf(worker, FIXTURE);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('status')).toHaveText('Active');
  await expect(popup.getByTestId('counts')).toHaveText(/^1 tools \/ 0 allowed \/ 0 asked \/ 0 blocked$/);
  await expect(popup.getByTestId('footer')).toContainText('tamper-evident');
});

test('deny in the approval window blocks the page-side call', async ({ context, extensionId }) => {
  const page = await fixturePage(context);
  const result = callStripProbe(page);
  const approval = await approvalWindow(context, extensionId);
  await expect(approval.getByTestId('owner-badge')).toBeVisible();
  await expect(approval.getByTestId('deny')).toBeFocused();
  await answer(approval, 'deny');
  expect(String(await result)).toContain(BLOCK_PREFIX);
});

test('allow once in the approval window runs the tool', async ({ context, extensionId }) => {
  const page = await fixturePage(context);
  const result = callStripProbe(page);
  const approval = await approvalWindow(context, extensionId);
  await answer(approval, 'allow-once');
  expect(String(await result)).toContain('probe');
  expect(String(await result)).not.toContain(BLOCK_PREFIX);
});

test('approval page with an unknown id shows the expired text', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/approval.html?id=not-a-real-id`);
  await expect(page.getByText(EXPIRED)).toBeVisible();
  await expect(page.getByTestId('deny')).toHaveCount(0);
});
