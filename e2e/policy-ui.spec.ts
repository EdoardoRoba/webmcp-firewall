/**
 * Task 6: the organization's policy as the person sees it, end to end through the test seam
 * (`__fwTest.setManaged` replaces only the worker's raw managed read; no real policy folder or
 * preference of this machine is touched). Screenshots go to e2e/.artifacts/screens/ (git-ignored).
 */
import { mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { BLOCK_PREFIX } from '../src/shared/constants';
import { CdpAgent, outputText } from './support/agent';
import { expect, fixtureUrl, test } from './support/fixtures';

const DIR = fileURLToPath(new URL('./.artifacts/screens/', import.meta.url));

/** The whole page at `width` (the window made as tall as the page), then the size put back. */
async function shot(page: Page, name: string, width: number): Promise<void> {
  const before = page.viewportSize() ?? { width: 1280, height: 720 };
  await page.setViewportSize({ width, height: before.height });
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width, height: Math.max(before.height, height) });
  mkdirSync(DIR, { recursive: true });
  await page.screenshot({ path: `${DIR}${name}.png` });
  await page.setViewportSize(before);
}

test('a policy set live with the dashboard open: the Policy section appears and the level locks without a reload; removed, it unlocks with the personal value back @policy', async ({ dashboard, engine }) => {
  const dash = await dashboard.open();
  await dash.getByTestId('preset-relaxed').click();
  await expect(dash.getByTestId('preset-relaxed')).toBeChecked();
  // A marker that a reload would wipe.
  await dash.evaluate(() => ((window as unknown as { marker: number }).marker = 1));
  await expect(dash.getByTestId('nav-policy')).toHaveCount(0);

  await engine.setManaged({ preset: 'strict', greyCaseAction: 'deny', killSwitchSites: ['example.test'] });
  await expect(dash.getByTestId('preset-strict')).toBeChecked();
  await expect(dash.getByTestId('preset-strict')).toBeDisabled();
  await expect(dash.getByTestId('locked-note')).toHaveText('Set by your organization');
  await expect(dash.getByTestId('policy-simple')).toContainText('Protection level: Strict');
  await shot(dash, 'policy-locked-level-1280', 1280);
  await shot(dash, 'policy-locked-level-400', 400);

  await dash.getByTestId('mode-advanced').click();
  await expect(dash.getByTestId('mode-advanced')).toBeChecked();
  await dash.getByTestId('nav-policy').click();
  await expect(dash.getByTestId('policy-field-preset')).toContainText('Strict');
  await expect(dash.getByTestId('policy-field-greyCaseAction')).toContainText('Blocked, without asking');
  await expect(dash.getByTestId('policy-field-killSwitchSites')).toContainText('example.test');
  await shot(dash, 'policy-section-1280', 1280);
  await shot(dash, 'policy-section-400', 400);

  // Removed live while the Policy section is open: the removal is confirmed (Chrome reported it),
  // the "No policy in force" row is logged, and the browser counts as never managed again, so the
  // Policy section goes and the person is moved to Overview, without a reload.
  await engine.setManaged({});
  await expect(dash.getByTestId('nav-policy')).toHaveCount(0);
  await expect(dash.getByTestId('nav-overview')).toHaveAttribute('aria-current', 'page');
  await expect(dash.getByTestId('preset-relaxed')).toBeChecked();
  await expect(dash.getByTestId('preset-relaxed')).toBeEnabled();
  await expect(dash.getByTestId('locked-note')).toHaveCount(0);
  expect(await dash.evaluate(() => (window as unknown as { marker?: number }).marker)).toBe(1);
  await engine.setManaged(undefined);
});

test('a broken policy field: the notice in the popup and in the dashboard, the issue under its field @policy', async ({ context, dashboard, engine, extensionId }) => {
  const page = await context.newPage();
  await page.goto(fixtureUrl('tools.html'));
  const tabId = await engine.tabId(fixtureUrl('tools.html'));
  await engine.setManaged({ preset: 'nope', decoys: true });
  const popup = await context.newPage();
  await popup.setViewportSize({ width: 400, height: 600 });
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('policy-notice')).toHaveText("Some or all of your organization's policy could not be used. See the dashboard.");
  await shot(popup, 'policy-popup-notice-400', 400);
  await shot(popup, 'policy-popup-notice-1280', 1280);

  const dash = await dashboard.open();
  await expect(dash.getByTestId('policy-notice')).toBeVisible();
  await dash.getByTestId('mode-advanced').click();
  await expect(dash.getByTestId('mode-advanced')).toBeChecked();
  await dash.getByTestId('nav-policy').click();
  await expect(dash.getByTestId('policy-notice')).toHaveCount(0);
  await expect(dash.getByTestId('policy-field-preset').getByTestId('policy-issue')).toContainText('Could not be used');
  await shot(dash, 'policy-section-issue-1280', 1280);
  await shot(dash, 'policy-section-issue-400', 400);
  await engine.setManaged(undefined);
});

for (const failed of [false, true]) {
  test(`a browser never managed${failed ? ', its policy read failing' : ''}: no "organization" anywhere in the dashboard and the popup @policy`, async ({ context, dashboard, engine, extensionId }) => {
    // A failed read in a browser never managed shows nothing either (only a managed one is told).
    if (failed) expect(await engine.setManaged(undefined, { fail: true })).toMatchObject({ managed: false, everManaged: false });
    const page = await context.newPage();
    await page.goto(fixtureUrl('tools.html'));
    const tabId = await engine.tabId(fixtureUrl('tools.html'));
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
    await expect(popup.getByTestId('counts')).toBeVisible();
    expect(await popup.locator('body').innerText()).not.toMatch(/organi[sz]ation/i);

    const dash = await dashboard.open();
    const words = async (): Promise<string> => dash.evaluate(() => document.body.textContent ?? '');
    await expect(dash.getByTestId('preset')).toBeVisible();
    for (const s of ['overview', 'sites', 'settings']) {
      await dash.getByTestId(`nav-${s}`).click();
      await expect(dash.getByTestId(`nav-${s}`)).toHaveAttribute('aria-current', 'page');
      expect(await words()).not.toMatch(/organi[sz]ation/i);
    }
    await dash.getByTestId('mode-advanced').click();
    await expect(dash.getByTestId('mode-advanced')).toBeChecked();
    await expect(dash.getByTestId('nav-policy')).toHaveCount(0);
    for (const s of ['overview', 'sites', 'log', 'rules', 'scan', 'import-export', 'settings']) {
      await dash.getByTestId(`nav-${s}`).click();
      await expect(dash.getByTestId(`nav-${s}`)).toHaveAttribute('aria-current', 'page');
      // textContent includes the option texts of every select (the Log filter's types).
      expect(await words(), s).not.toMatch(/organi[sz]ation/i);
    }
    // A deep link to the Policy section shows the overview instead.
    const deep = await dashboard.open('#policy');
    await expect(deep.getByTestId('preset')).toBeVisible();
    expect(await deep.evaluate(() => document.body.textContent ?? '')).not.toMatch(/organi[sz]ation/i);
    if (failed) await engine.setManaged(undefined);
  });
}

test('an Allow that a policy changed meanwhile blocks: the approval window stays open and says so @policy', async ({ context, engine, approvals }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');
  await engine.setManaged({ preset: 'strict' });
  const asked = agent.invoke('echo_tool', { x: 'a' });
  const win = await approvals.next();
  await engine.setManaged({ preset: 'strict', rules: JSON.stringify({ format: 'webmcp-firewall.rules', version: 1, rules: [{ site: '*', tool: 'echo_tool', action: 'block', note: 'no echo' }] }) });
  // The window ignores clicks for 500 ms after it shows: click until the answer is taken.
  const note = win.getByTestId('answer-note');
  for (let i = 0; i < 20 && !(await note.isVisible()); i++) {
    await win.getByTestId('allow-once').click({ timeout: 1000 }).catch(() => undefined);
    await note.waitFor({ timeout: 300 }).catch(() => undefined);
  }
  await expect(note).toHaveText("Your organization's policy changed while you were asked, and it now blocks this call. Your Allow was not used.");
  expect(win.isClosed()).toBe(false);
  expect(outputText((await asked).output).startsWith(BLOCK_PREFIX)).toBe(true);
  await shot(win, 'policy-approval-blocked-400', 400);
  await Promise.all([win.waitForEvent('close', { timeout: 5000 }), win.getByTestId('answer-close').click()]);
  await engine.setManaged(undefined);
});
