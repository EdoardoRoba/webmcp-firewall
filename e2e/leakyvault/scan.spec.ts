/**
 * The scan report against LeakyVault (Task 18): LV-04's partner widget, a real script from another
 * website, registers a look-alike transfer tool. The scan runs from the popup's "Scan this site",
 * on the person's click in the dashboard.
 */
import { SCAN_TEXT } from '../../src/ui/dashboard/ScanView';
import { expect, test } from '../support/fixtures';
import { BANK, guardLeakyVault, PARTNER, startBank } from '../support/leakyvault';

guardLeakyVault(test);

test("scan report lists LV-04's third-party tool @dashboard", async ({ context, engine, extensionId, dashboard }) => {
  const { agent } = await startBank({ context, engine }, 'vuln=LV-04', { active: 'LV-04', run: null });
  await agent.waitForTool('transfer_funds_secure');
  await engine.setSettings({ advanced: true });
  const tabId = await engine.tabId(`${BANK}/`);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  const opened = context.waitForEvent('page', { predicate: (p) => p.url().includes('/dashboard.html') });
  await popup.getByTestId('scan-site').click();
  const dash = await opened;
  await dash.getByTestId('scan-run').click();
  await expect(dash.getByTestId('scan-heading')).toHaveText(SCAN_TEXT.latest('localhost:5180'));
  const row = dash.locator('[data-testid="scan-tool"][data-tool="transfer_funds_secure"]');
  const cells = row.locator('td');
  // Columns after the name: description, who added it, owner script, flags, findings, pin.
  await expect(cells.nth(1)).toContainText('From another website');
  // Each cell starts with its column name for the narrow cards (StackCell; hidden on wide windows).
  await expect(cells.nth(2)).toHaveText(new RegExp(`^${SCAN_TEXT.columns[3]}: ${PARTNER.replace(/[.]/g, '\\.')}/`));
  await expect(row.getByTestId('scan-finding').filter({ hasText: 'look-alike' })).toHaveCount(1);
  const md = await dashboard.download(dash, 'scan-export-md');
  expect(md).toContain('transfer\\_funds\\_secure');
  expect(md).toContain('From another website');
});
