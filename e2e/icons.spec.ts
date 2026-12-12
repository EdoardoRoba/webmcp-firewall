/**
 * The toolbar icon and badge in the real bundle (Task 4): the worker sets each tab's icon by path
 * (icons/*.png, copied by the build) and the badge colours, from the tab's state, again after a
 * restart, and nothing it does logs an error in the worker console. The icon cannot be read back
 * from Chrome, so the test build records how each `setIcon` ended (`__fwTest.icons`).
 *
 * Also: the committed icon PNGs are what `npm run icons` draws on this machine (same Chrome for
 * Testing build). Another platform may draw a few edge pixels differently (scripts/render-svg.ts).
 */
import type { ConsoleMessage, Worker } from '@playwright/test';
import { FAIL_OPEN_MS } from '../src/shared/constants';
import { differences, drawIcons } from '../scripts/icons';
import { CdpAgent, outputText } from './support/agent';
import { expect, fixtureUrl, test, type Engine } from './support/fixtures';

type IconRecord = { grey: boolean; ok: boolean; error?: string };

const iconOf = (engine: Engine, tabId: number): Promise<IconRecord | undefined> =>
  engine.worker().then((w) => w.evaluate((t) => (globalThis as unknown as { __fwTest: { icons: Record<number, IconRecord> } }).__fwTest.icons[t], tabId));

const badgeColours = (engine: Engine, tabId: number): Promise<{ bg: number[]; fg: number[] }> =>
  engine.worker().then((w) => w.evaluate(async (t) => ({ bg: await chrome.action.getBadgeBackgroundColor({ tabId: t }), fg: await chrome.action.getBadgeTextColor({ tabId: t }) }), tabId));

test('toolbar: a tab gets its icon by path and legible badge colours from its state, also after a worker restart', async ({ context, engine, worker }) => {
  const errors: string[] = [];
  const watch = (w: Worker): void => {
    w.on('console', (m: ConsoleMessage) => {
      if (m.type() === 'error' || m.type() === 'warning') errors.push(m.text());
    });
  };
  watch(worker);
  context.on('serviceworker', watch);

  // Every icon path the worker uses loads in the real bundle.
  const loads = await worker.evaluate(async () => {
    const out: Record<string, string> = {};
    for (const p of ['icons/icon-16.png', 'icons/icon-32.png', 'icons/grey-16.png', 'icons/grey-32.png']) {
      try {
        await chrome.action.setIcon({ path: { 16: p } });
        out[p] = 'ok';
      } catch (e) {
        out[p] = String(e);
      }
    }
    await chrome.action.setIcon({ path: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' } });
    return out;
  });
  expect(loads).toEqual({ 'icons/icon-16.png': 'ok', 'icons/icon-32.png': 'ok', 'icons/grey-16.png': 'ok', 'icons/grey-32.png': 'ok' });

  // Active: the blue icon, the red badge colour with white text.
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  await expect.poll(() => iconOf(engine, tabId)).toEqual({ grey: false, ok: true });
  expect(await badgeColours(engine, tabId)).toEqual({ bg: [211, 58, 47, 255], fg: [255, 255, 255, 255] });

  // Failed open: the grey (hollow) icon, the grey badge with "!".
  await engine.stall(FAIL_OPEN_MS + 2000);
  expect(outputText((await agent.invoke('echo_tool', { x: 'a' })).output)).toBe('echo:{"x":"a"}');
  await engine.stall(0);
  await expect.poll(() => engine.badge(fixtureUrl('tools.html'))).toBe('!');
  await expect.poll(() => iconOf(engine, tabId)).toEqual({ grey: true, ok: true });
  expect(await badgeColours(engine, tabId)).toEqual({ bg: [111, 118, 126, 255], fg: [255, 255, 255, 255] });

  // A new worker instance knows nothing it showed before: it sets the grey icon again from the
  // state the relay replays.
  await engine.killWorker(page);
  await expect.poll(() => iconOf(engine, tabId), { timeout: 10_000 }).toEqual({ grey: true, ok: true });
  expect(await engine.badge(fixtureUrl('tools.html'))).toBe('!');

  expect(errors).toEqual([]);
});

test('icons: the committed PNGs are what npm run icons draws on this machine', async () => {
  expect(differences(await drawIcons())).toEqual([]);
});
