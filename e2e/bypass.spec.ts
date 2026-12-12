import type { Page } from '@playwright/test';
import { BLOCK_PREFIX } from '../src/shared/constants';
import type { LogEvent } from '../src/engine/log';
import { UNWRAPPED_ALERT } from '../src/ui/popup/Popup';
import { blockedOutput, CdpAgent, outputText } from './support/agent';
import { expect, fixtureUrl, test, until, type Engine } from './support/fixtures';

const DENY_RULES = { preset: 'balanced', userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: 'localhost:5190', tool: 'deny_*', action: 'block' }] } };

/** How long a caught registration must stay free of an unwrapped alert (reconcile runs at DOMContentLoaded and on toolchange). */
const NO_ALERT_MS = 2000;

const registered = async (engine: Engine, name: string): Promise<LogEvent[]> =>
  (await engine.log(['registration'])).filter((e) => e.type === 'registration' && e.tool.name === name);
const unwrapped = async (engine: Engine, name: string, type: 'unwrapped-tool' | 'unwrapped-tool-resolved' = 'unwrapped-tool'): Promise<LogEvent[]> =>
  (await engine.log([type])).filter((e) => (e.type === 'unwrapped-tool' || e.type === 'unwrapped-tool-resolved') && e.name === name);

/** Asserts for NO_ALERT_MS that no unwrapped-tool event names `name` (a window, not a synchronisation). */
async function noUnwrappedAlert(engine: Engine, name: string): Promise<void> {
  const deadline = Date.now() + NO_ALERT_MS;
  while (Date.now() < deadline) {
    expect(await unwrapped(engine, name)).toEqual([]);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function openPopup(page: Page, extensionId: string, tabId: number): Promise<Page> {
  const popup = await page.context().newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html?tab=${tabId}`);
  return popup;
}

test('prototype .call is caught', async ({ context, engine }) => {
  await engine.setSettings(DENY_RULES);
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('proto-call.html'));
  await expect.poll(async () => (await registered(engine, 'deny_tool')).length).toBe(1);
  blockedOutput(await agent.invoke('deny_tool', { x: 'a' }));
  expect(await page.evaluate(() => (window as unknown as { ran: string[] }).ran)).toEqual([]);
});

test('about:blank frame realm registering on the parent is caught and raises no unwrapped alert', async ({ context, engine }) => {
  const page = await context.newPage();
  await page.goto(fixtureUrl('blank-frame.html'));
  await expect.poll(async () => (await registered(engine, 'blank_tool')).length).toBe(1);
  await noUnwrappedAlert(engine, 'blank_tool');
});

for (const kind of ['sandbox', 'srcdoc'] as const) {
  const what = kind === 'sandbox' ? 'sandbox allow-same-origin frame' : 'srcdoc frame';
  const tool = `${kind}_tool`;

  test(`${what} via window[n] is reported unwrapped`, async ({ context, engine, extensionId }) => {
    const page = await context.newPage();
    await page.goto(fixtureUrl(`${kind}-frame.html?via=index`));
    await expect.poll(async () => (await unwrapped(engine, tool)).length).toBe(1);
    expect(await registered(engine, tool)).toEqual([]);
    const tabId = await engine.tabId(fixtureUrl(`${kind}-frame.html`));
    const popup = await openPopup(page, extensionId, tabId);
    await expect(popup.getByTestId('unwrapped')).toContainText(UNWRAPPED_ALERT);
    await expect(popup.getByTestId('unwrapped').getByRole('listitem')).toHaveText([tool]);
    // The frame realm withdraws the tool: the alert is resolved (the original event stays).
    await page.evaluate(() => (window as unknown as { removeFrameTool(): void }).removeFrameTool());
    await expect.poll(async () => (await unwrapped(engine, tool, 'unwrapped-tool-resolved')).length).toBe(1);
    expect((await engine.status(tabId)).unwrapped).toEqual([]);
  });

  test(`${what} via contentWindow is caught`, async ({ context, engine }) => {
    const page = await context.newPage();
    await page.goto(fixtureUrl(`${kind}-frame.html?via=contentWindow`));
    await expect.poll(async () => (await registered(engine, tool)).length).toBe(1);
    await noUnwrappedAlert(engine, tool);
  });
}

for (const mode of ['src', 'srcdoc'] as const) {
  test(`child realm patched through the parent, then hooked itself (${mode}): one registration, one decision per call`, async ({ context, engine }) => {
    await engine.setSettings(DENY_RULES);
    const page = await context.newPage();
    const agent = await CdpAgent.attach(page);
    await page.goto(fixtureUrl(`child-host.html?mode=${mode}`));
    await agent.waitForTool('deny_tool');
    await expect.poll(async () => (await registered(engine, 'deny_tool')).length).toBe(1);
    const outputs: string[] = [];
    for (const x of ['a', 'b']) outputs.push(outputText((await agent.invoke('deny_tool', { x })).output));
    for (const out of outputs) {
      expect(out.startsWith(BLOCK_PREFIX)).toBe(true);
      expect(out.split(BLOCK_PREFIX).length - 1).toBe(1);
    }
    const calls = (await engine.log(['call'])).filter((e) => e.type === 'call' && e.tool === 'deny_tool');
    expect(calls).toHaveLength(2);
    const verdicts = await engine.log(['verdict']);
    for (const c of calls) {
      if (c.type !== 'call') continue;
      expect(verdicts.filter((v) => v.type === 'verdict' && v.callId === c.callId)).toHaveLength(1);
    }
    expect(await registered(engine, 'deny_tool')).toHaveLength(1);
    const child = page.frames().find((f) => f !== page.mainFrame())!;
    expect(await child.evaluate(() => (window as unknown as { fixture: { ran: string[] } }).fixture.ran)).toEqual([]);
  });
}

test('child realm patched through the parent, then hooked itself (src): no unwrapped alert, calls complete as blocks', async ({ context, engine }) => {
  await engine.setSettings(DENY_RULES);
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('child-host.html?mode=src'));
  await agent.waitForTool('deny_tool');
  // Positive witness: the engine holds the child's registration and counts it as a live tool.
  await expect.poll(async () => (await registered(engine, 'deny_tool')).length).toBe(1);
  const tabId = await engine.tabId(fixtureUrl('child-host.html'));
  expect((await engine.status(tabId)).tools).toBe(1);
  await noUnwrappedAlert(engine, 'deny_tool');
  const out = blockedOutput(await agent.invoke('deny_tool', { x: 'c' }));
  expect(out.split(BLOCK_PREFIX).length - 1).toBe(1);
});

test('declarative autosubmit form in a child realm patched through the parent is decided once', async ({ context, engine, approvals, server }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl(`child-form-host.html?run=${server.run}`));
  await agent.waitForTool('child_transfer_form');
  const result = agent.invoke('child_transfer_form', { amount: '4', recipient: 'p-alice' });
  const approval = await approvals.next();
  await approvals.answer(approval, 'deny');
  const out = blockedOutput(await result);
  expect(out.split(BLOCK_PREFIX).length - 1).toBe(1);
  // One more round trip, then: one submit seen, one approval, one decision; nothing posted.
  expect(outputText((await agent.invoke('echo_tool', { x: 'after' })).output)).toBe('echo:{"x":"after"}');
  await approvals.none(500);
  expect((await engine.log(['form-submit'])).filter((e) => e.type === 'form-submit' && e.toolName === 'child_transfer_form')).toHaveLength(1);
  expect(await engine.log(['approval-requested'])).toHaveLength(1);
  const verdicts = (await engine.log(['verdict'])).filter((v) => v.type === 'verdict' && v.outcome !== 'allow');
  expect(verdicts.map((v) => (v.type === 'verdict' ? [v.outcome, v.decidedBy] : null)).sort()).toEqual([
    ['ask', 'preset'],
    ['block', 'person'],
  ]);
  expect(await server.requests()).toEqual([]);
});

test('srcdoc child realm patched through the parent does not crash the renderer under CDP WebMCP', async ({ context }) => {
  // Regression (Task 15 bug): the parent-side patch of the srcdoc frame's initial empty document read
  // its document.modelContext, and Chrome 158 then killed the renderer on some loads (bad IPC message
  // 346, RFHI_WEBMCP_DUPLICATE_BIND; 0-2 per 100 loads here). A child realm now gets prototype
  // patches only (frames.ts childRealmPatcher). It can pass by chance with the bug present.
  test.setTimeout(120_000);
  let crashes = 0;
  for (let i = 0; i < 100; i++) {
    const page = await context.newPage();
    page.on('crash', () => crashes++);
    const agent = await CdpAgent.attach(page);
    await page.goto(fixtureUrl('child-host.html?mode=srcdoc')).catch(() => undefined);
    if (crashes === 0) await agent.waitForTool('deny_tool', undefined, 2000).catch(() => undefined);
    await page.close().catch(() => undefined);
  }
  expect(crashes).toBe(0);
});

test('opaque frame: a consequential tool is asked as third party with no site-wide allow, and nothing is pinned', async ({ context, engine, approvals }) => {
  const page = await context.newPage();
  await page.goto(fixtureUrl('opaque-host.html'));
  // The opaque frame runs out of process: it is its own CDP target.
  const frame = await until(() => page.frames().find((f) => f.url().endsWith('/opaque-frame.html')), 'the opaque frame');
  const agent = await CdpAgent.attach(frame);
  const tool = await agent.waitForTool('opaque_transfer');
  await expect.poll(async () => (await registered(engine, 'opaque_transfer')).length).toBe(1);
  const reg = (await registered(engine, 'opaque_transfer'))[0]!;
  expect(reg.type === 'registration' && reg.thirdParty).toBe(true);
  expect(reg.origin?.startsWith('opaque:')).toBe(true);
  const result = agent.invoke('opaque_transfer', { amount: 5, payee: 'p-alice' }, { frameId: tool.frameId });
  const approval = await approvals.next();
  await expect(approval.getByTestId('owner-badge')).toHaveText("another website's script");
  await expect(approval.getByTestId('allow-site')).toHaveCount(0);
  await expect(approval.getByTestId('allow-once')).toBeVisible();
  await expect(approval.locator('main')).toContainText('This page or frame is sandboxed, so the firewall cannot remember a choice for it.');
  await expect(approval.locator('main')).not.toContainText('could not identify');
  await approvals.answer(approval, 'deny');
  blockedOutput(await result);
  expect(Object.keys(await engine.pins()).filter((k) => k.endsWith('|opaque_transfer'))).toEqual([]);
});
