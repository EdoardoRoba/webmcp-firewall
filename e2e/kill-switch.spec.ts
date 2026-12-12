import type { BrowserContext, Page } from '@playwright/test';
import { CdpAgent } from './support/agent';
import { expect, fixtureUrl, test, type Engine } from './support/fixtures';

const KILL_SWITCH_ON = 'Kill switch on for this site';
/** How long the agent must see no tools after the reload (tools are reported as the page registers them). */
const NO_TOOLS_MS = 1500;

/** The page's own registerTool outcome: 'ok' or the rejection's name. */
const tryRegister = (page: Page): Promise<string> =>
  page.evaluate(async () => {
    const mc = (document as Document & { modelContext: { registerTool(d: unknown): Promise<unknown> } }).modelContext;
    try {
      await mc.registerTool({ name: 'late_tool', description: 'Registered after load.', inputSchema: { type: 'object', properties: {} }, execute: () => 'late' });
      return 'ok';
    } catch (e) {
      return (e as Error).name;
    }
  });

/** Clicks the popup's kill-switch button and waits for the reload the popup asks for. */
async function toggle(page: Page, popup: Page, expectButton: string): Promise<void> {
  const reloaded = page.waitForEvent('load');
  await popup.getByTestId('kill-switch').click();
  await reloaded;
  await expect(popup.getByTestId('kill-switch')).toHaveText(expectButton);
}

/** Opens form.html with an agent attached and the popup for its tab. */
async function setUp(context: BrowserContext, engine: Engine, extensionId: string): Promise<{ page: Page; agent: CdpAgent; popup: Page; tabId: number }> {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('form.html'));
  await agent.waitForTool('echo_tool');
  await agent.waitForTool('transfer_form');
  const tabId = await engine.tabId(fixtureUrl('form.html'));
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  await expect(popup.getByTestId('kill-switch')).toHaveText('Kill switch for this site');
  return { page, agent, popup, tabId };
}

test('kill switch hides imperative and declarative tools from CDP', async ({ context, engine, extensionId }) => {
  const { page, agent, popup } = await setUp(context, engine, extensionId);
  const navigationsBefore = agent.navigations();
  await toggle(page, popup, 'Turn kill switch off');
  await expect(popup.getByTestId('status')).toHaveText(KILL_SWITCH_ON);
  // Witness: the agent's CDP session saw the reload, so an empty tool list below is not a dead session.
  await expect.poll(() => agent.navigations()).toBeGreaterThan(navigationsBefore);
  const deadline = Date.now() + NO_TOOLS_MS;
  while (Date.now() < deadline) {
    expect(agent.tools()).toEqual([]);
    await new Promise((r) => setTimeout(r, 50));
  }
  expect(await tryRegister(page)).toBe('NotAllowedError');
  expect(agent.tools()).toEqual([]);
  expect(await engine.badge(fixtureUrl('form.html'))).toBe('off');
  const logged = await engine.log(['kill-switch']);
  expect(logged.map((e) => (e.type === 'kill-switch' ? [e.site, e.on] : null))).toEqual([['localhost', true]]);
  // Second witness, on the same session: switched off again, the tools come back.
  await toggle(page, popup, 'Kill switch for this site');
  await agent.waitForTool('echo_tool');
  await agent.waitForTool('transfer_form');
});

test('turning the kill switch off restores tools after reload', async ({ context, engine, extensionId }) => {
  const { page, agent, popup, tabId } = await setUp(context, engine, extensionId);
  await toggle(page, popup, 'Turn kill switch off');
  expect(await tryRegister(page)).toBe('NotAllowedError');
  await toggle(page, popup, 'Kill switch for this site');
  await agent.waitForTool('echo_tool');
  await agent.waitForTool('transfer_form');
  expect(await tryRegister(page)).toBe('ok');
  // The popup reads the status once per load: reopen it now the page has registered again.
  await expect.poll(async () => (await engine.status(tabId)).status).toBe('active');
  await popup.reload();
  await expect(popup.getByTestId('status')).toHaveText('Active');
});

test('the kill switch for a host also covers the host written with a trailing dot', async ({ context, engine, extensionId }) => {
  const { page, popup } = await setUp(context, engine, extensionId);
  const dotted = await context.newPage();
  await dotted.goto('http://localhost.:5190/form.html');
  expect(new URL(dotted.url()).hostname).toBe('localhost.');
  // Witness: with the switch off, the dotted page registers tools.
  expect(await tryRegister(dotted)).toBe('ok');
  await toggle(page, popup, 'Turn kill switch off');
  // Chrome's DNR matches `requestDomains: ['localhost']` for `localhost.`: one rule covers both forms.
  await dotted.reload();
  expect(await tryRegister(dotted)).toBe('NotAllowedError');
  const logged = await engine.log(['kill-switch']);
  expect(logged.map((e) => (e.type === 'kill-switch' ? [e.site, e.on] : null))).toEqual([['localhost', true]]);
});

test('a subdomain under a switched-off parent host shows the switch on and disabled in the popup', async ({ context, engine, extensionId }) => {
  const { page, popup } = await setUp(context, engine, extensionId);
  await toggle(page, popup, 'Turn kill switch off');
  // Chrome resolves every *.localhost name to loopback: the fixture server answers it too.
  const SUB = 'http://sub.localhost:5190/form.html';
  const sub = await context.newPage();
  await sub.goto(SUB);
  expect(new URL(sub.url()).hostname).toBe('sub.localhost');
  // The parent's rule covers the subdomain.
  expect(await tryRegister(sub)).toBe('NotAllowedError');
  const subTab = await engine.tabId(SUB);
  const subPopup = await context.newPage();
  await subPopup.goto(`chrome-extension://${extensionId}/popup.html?tab=${subTab}`);
  await expect(subPopup.getByTestId('kill-switch-via')).toHaveText('Off because localhost is off. Change it in the dashboard, under Sites.');
  await expect(subPopup.getByTestId('kill-switch')).toHaveText('Turn kill switch off');
  await expect(subPopup.getByTestId('kill-switch')).toBeDisabled();
});
