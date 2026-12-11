/**
 * Documents that are not a plain fresh load: one restored from the back/forward cache, and one
 * prerendered by speculation rules and then activated. Both must stay gated. Each test first proves
 * the browser really did the thing (pageshow `persisted`, `document.prerendering`), since an
 * ordinary load would be gated too and would prove nothing.
 *
 * The hook ports' `frameId` / `documentLifecycle` / `documentId` are recorded as annotations
 * (`prerender-lifecycle`, `bfcache-lifecycle`) for open decision 4 (calls from a non-current top
 * document). They are read by a second, observe-only `onConnect` listener added to the worker.
 */
import type { Page } from '@playwright/test';
import type { LogEvent } from '../src/engine/log';
import { PORT_NAME } from '../src/shared/constants';
import { blockedOutput, CdpAgent } from './support/agent';
import { expect, fixtureUrl, test, until, type Engine } from './support/fixtures';

const DENY_RULES = { preset: 'balanced', userRules: { format: 'webmcp-firewall.rules', version: 1, rules: [{ site: 'localhost:5190', tool: 'deny_*', action: 'block' }] } };

interface SeenPort {
  url: string | undefined;
  tabId: number | undefined;
  frameId: number | undefined;
  documentId: string | undefined;
  documentLifecycle: string | undefined;
  frameType: string | undefined;
}

type Observed = { __seenPorts?: SeenPort[] };

/** Records every hook port that connects from now on (observe only: the engine's listener is untouched). */
async function watchPorts(engine: Engine): Promise<() => Promise<SeenPort[]>> {
  const worker = await engine.worker();
  await worker.evaluate((name) => {
    const g = globalThis as unknown as Observed;
    if (g.__seenPorts) return;
    const seen: SeenPort[] = [];
    g.__seenPorts = seen;
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== name) return;
      const s = port.sender as (chrome.runtime.MessageSender & { documentLifecycle?: string; frameType?: string }) | undefined;
      seen.push({ url: s?.url, tabId: s?.tab?.id, frameId: s?.frameId, documentId: s?.documentId, documentLifecycle: s?.documentLifecycle, frameType: s?.frameType });
    });
  }, PORT_NAME);
  return async () => (await engine.worker()).evaluate(() => (globalThis as unknown as Observed).__seenPorts ?? []);
}

const registrationsOf = async (engine: Engine, name: string): Promise<LogEvent[]> =>
  (await engine.log(['registration'])).filter((e) => e.type === 'registration' && e.tool.name === name);

const ran = (page: Page): Promise<string[]> => page.evaluate(() => (window as unknown as { fixture: { ran: string[] } }).fixture.ran);

const describePorts = (ports: SeenPort[], path: string): string =>
  JSON.stringify(ports.filter((p) => p.url?.includes(path)).map(({ url, ...rest }) => ({ path: url === undefined ? undefined : new URL(url).pathname, ...rest })));

test.describe('back/forward cache', () => {
  test.use({ bfcache: true });

  test('a page restored from the back/forward cache is still gated', async ({ context, engine, approvals }) => {
    const seen = await watchPorts(engine);
    const page = await context.newPage();
    await page.goto(fixtureUrl('bfcache.html'));
    await expect.poll(async () => (await registrationsOf(engine, 'transfer_test')).length).toBe(1);
    await page.goto(fixtureUrl('index.html'));
    await page.goBack({ waitUntil: 'commit' });
    // Restored: a second pageshow with persisted === true. Reloaded: one pageshow (false) after load.
    const shows = await until(
      () =>
        page
          .evaluate(() => {
            const w = window as unknown as { pageshows?: boolean[] };
            return location.pathname === '/bfcache.html' && document.readyState === 'complete' && (w.pageshows?.length ?? 0) > 0 ? w.pageshows : undefined;
          })
          .catch(() => undefined),
      'bfcache.html shown again',
      10_000,
    );
    if (shows.at(-1) !== true) {
      const reasons = await page.evaluate(() => JSON.stringify((performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming & { notRestoredReasons?: unknown }).notRestoredReasons ?? null));
      test.info().annotations.push({ type: 'bfcache-not-restored', description: reasons });
      test.fixme(true, `Chrome for Testing did not restore bfcache.html from the back/forward cache; notRestoredReasons: ${reasons}`);
    }
    expect(shows).toEqual([false, true]);
    const tabId = await engine.tabId(fixtureUrl('bfcache.html'));

    // Attached after the restore, so the CDP session itself cannot keep the page out of the cache.
    const agent = await CdpAgent.attach(page);
    const result = agent.invoke('transfer_test', { amount: 5, payee: 'p-alice' });
    const approval = await approvals.next();
    await approvals.answer(approval, 'deny');
    blockedOutput(await result);
    expect(await ran(page)).toEqual([]);

    const call = (await engine.log(['call'])).find((e) => e.type === 'call' && e.tool === 'transfer_test');
    expect(call?.type === 'call' && call.tabId).toBe(tabId);
    const verdict = (await engine.log(['verdict'])).find((e) => e.type === 'verdict' && call?.type === 'call' && e.callId === call.callId);
    expect(verdict).toMatchObject({ type: 'verdict', tabId, outcome: 'block', decidedBy: 'person' });
    test.info().annotations.push({ type: 'bfcache-lifecycle', description: describePorts(await seen(), '/bfcache.html') });
  });
});

test('a prerendered page\'s calls are gated after activation', async ({ context, engine }) => {
  await engine.setSettings(DENY_RULES);
  const seen = await watchPorts(engine);
  const page = await context.newPage();
  // Observe only: Chrome's own account of the speculation rule (Ready, or Failure and why).
  const preload = await context.newCDPSession(page);
  const statuses: { status: string; prerenderStatus?: string; disallowedMojoInterface?: string }[] = [];
  preload.on('Preload.prerenderStatusUpdated' as never, (e: (typeof statuses)[number]) => void statuses.push(e));
  await preload.send('Preload.enable' as never);
  await page.goto(fixtureUrl('prerender.html'));
  const tabId = await engine.tabId(fixtureUrl('prerender.html'));
  const settled = await until(() => statuses.find((e) => e.status === 'Ready' || e.status === 'Failure'), 'the prerender of tools.html to be ready or to fail', 10_000);
  if (settled.status !== 'Ready') {
    const reason = JSON.stringify(settled);
    test.info().annotations.push({ type: 'prerender-lifecycle', description: JSON.stringify({ prerender: settled, ports: JSON.parse(describePorts(await seen(), '/')) as unknown }) });
    test.fixme(true, `Chrome for Testing did not prerender tools.html: ${reason}`);
  }
  // The prerendered tools.html registers while the tab still shows prerender.html.
  await expect.poll(async () => (await registrationsOf(engine, 'deny_tool')).length).toBe(1);
  const before = await engine.status(tabId);

  await page.click('#go');
  await page.waitForURL(fixtureUrl('tools.html'));
  const state = await page.evaluate(() => (window as unknown as { prerender: { atStart: boolean; activated: boolean } }).prerender);
  expect(state).toEqual({ atStart: true, activated: true });
  expect(await engine.tabId(fixtureUrl('tools.html'))).toBe(tabId);

  const agent = await CdpAgent.attach(page);
  blockedOutput(await agent.invoke('deny_tool', { x: 'a' }));
  expect(await ran(page)).toEqual([]);

  const after = await engine.status(tabId);
  test.info().annotations.push({
    type: 'prerender-lifecycle',
    description: JSON.stringify({
      ports: JSON.parse(describePorts(await seen(), '/')) as unknown,
      visibleTab: tabId,
      registrations: (await registrationsOf(engine, 'deny_tool')).map((e) => ({ tabId: e.tabId, origin: e.origin })),
      statusBeforeActivation: { status: before.status, tools: before.tools },
      statusAfterCall: { status: after.status, tools: after.tools, blocked: after.blocked },
    }),
  });
});
