import type { LogEvent } from '../src/engine/log';
import { PINS_FULL_DETAIL } from '../src/shared/constants';
import { CdpAgent, outputText } from './support/agent';
import { expect, fixtureUrl, test, THIRD_PARTY_ORIGIN, type Engine } from './support/fixtures';

/*
 * Stress (M3 task 1): a page on one site registers 1,500 tools with 20,000-character descriptions,
 * far past its share of the remembered tool versions. Another site, in another tab at the same
 * time, keeps being checked: its calls are answered, it is not greyed, and its tool is remembered.
 * The flooding tab is greyed once, as "some checks are off" (not failing open).
 */

const FLOOD = `${THIRD_PARTY_ORIGIN}/many-tools.html?n=1500`;

const inactiveRows = async (engine: Engine, tabId: number): Promise<Extract<LogEvent, { type: 'firewall_inactive' }>[]> =>
  (await engine.log(['firewall_inactive'])).filter((e): e is Extract<LogEvent, { type: 'firewall_inactive' }> => e.type === 'firewall_inactive' && e.tabId === tabId);

test('a page flooding its own remembered tool versions does not slow or grey another site @slow', async ({ context, engine }) => {
  test.setTimeout(180_000);
  const flood = await context.newPage();
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  // Not awaited past the load: the registrations stream in while the other tab calls.
  await flood.goto(FLOOD);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');
  for (let i = 0; i < 20; i++) {
    const r = await agent.invoke('echo_tool', { x: String(i) });
    expect(outputText(r.output)).toBe(`echo:{"x":"${i}"}`);
  }
  const tabA = await engine.tabId(`${THIRD_PARTY_ORIGIN}/many-tools.html`);
  const tabB = await engine.tabId(fixtureUrl('tools.html'));
  expect(await flood.evaluate(async () => (await (window as unknown as { many: { done: Promise<unknown[]> } }).many.done).length)).toBe(1500);

  await expect.poll(async () => (await inactiveRows(engine, tabA)).map((e) => e.detail), { timeout: 120_000 }).toEqual([PINS_FULL_DETAIL]);
  expect((await engine.status(tabA)).failOpen).toBeNull();
  expect((await engine.status(tabB)).failOpen).toBeNull();
  expect((await engine.status(tabB)).status).toBe('active');
  expect(await inactiveRows(engine, tabB)).toEqual([]);

  const pins = Object.keys(await engine.pins());
  expect(pins).toContain('localhost:5190|echo_tool');
  const flooded = pins.filter((k) => k.startsWith('127.0.0.1:5191|'));
  expect(flooded.length).toBeGreaterThan(0);
  expect(flooded.length).toBeLessThan(200);
});
