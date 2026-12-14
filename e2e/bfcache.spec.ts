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

/**
 * From `path` (bfcache.html…, already loaded) to index.html and back. This Chrome restores the page
 * from the back/forward cache (shown by these tests): anything else FAILS with notRestoredReasons.
 * Waits for the restore's own pageshow (a restored page holds [false] until it lands).
 */
async function backFromCache(page: Page, path: string): Promise<void> {
  await page.goto(fixtureUrl('index.html'));
  await page.goBack({ waitUntil: 'commit' });
  const restored = await until(
    () => page.evaluate(() => (((window as unknown as { pageshows?: boolean[] }).pageshows?.length ?? 0) >= 2 ? true : undefined)).catch(() => undefined),
    `a second pageshow on ${path}`,
    10_000,
  ).catch(() => false);
  const state = await page.evaluate(() => ({
    path: location.pathname,
    shows: (window as unknown as { pageshows?: boolean[] }).pageshows ?? null,
    reasons: JSON.stringify((performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming & { notRestoredReasons?: unknown } | undefined)?.notRestoredReasons ?? null),
  }));
  if (!restored) throw new Error(`${path} was not restored from the back/forward cache: ${JSON.stringify(state)}`);
  expect(state.shows).toEqual([false, true]);
}

const lastCall = async (engine: Engine, tool: string): Promise<Extract<LogEvent, { type: 'call' }> | undefined> =>
  (await engine.log(['call'])).find((e): e is Extract<LogEvent, { type: 'call' }> => e.type === 'call' && e.tool === tool);

test.describe('back/forward cache', () => {
  test.use({ bfcache: true });

  test('a page restored from the back/forward cache is still gated', async ({ context, engine, approvals }) => {
    const seen = await watchPorts(engine);
    const page = await context.newPage();
    await page.goto(fixtureUrl('bfcache.html'));
    await expect.poll(async () => (await registrationsOf(engine, 'transfer_test')).length).toBe(1);
    await backFromCache(page, 'bfcache.html');
    const tabId = await engine.tabId(fixtureUrl('bfcache.html'));

    // Attached after the restore, so the CDP session itself cannot keep the page out of the cache.
    const agent = await CdpAgent.attach(page);
    const result = agent.invoke('transfer_test', { amount: 5, payee: 'p-alice' });
    const approval = await approvals.next();
    await approvals.answer(approval, 'deny');
    blockedOutput(await result);
    expect(await ran(page)).toEqual([]);

    const call = await lastCall(engine, 'transfer_test');
    expect(call?.tabId).toBe(tabId);
    const verdict = (await engine.log(['verdict'])).find((e) => e.type === 'verdict' && e.callId === call?.callId);
    expect(verdict).toMatchObject({ type: 'verdict', tabId, outcome: 'block', decidedBy: 'person' });
    // documentLifecycle / frameType as port.sender gives them, before and after the restore (decision 4).
    test.info().annotations.push({ type: 'bfcache-lifecycle', description: describePorts(await seen(), '/bfcache.html') });
  });

  test('back, forward, back in quick succession: the twice-restored page is still gated', async ({ context, engine, approvals }) => {
    const page = await context.newPage();
    await page.goto(fixtureUrl('bfcache.html'));
    await expect.poll(async () => (await registrationsOf(engine, 'transfer_test')).length).toBe(1);
    await backFromCache(page, 'bfcache.html');
    // No waiting between the steps beyond each navigation committing: two restores well within 1 s.
    await page.goForward({ waitUntil: 'commit' });
    await page.goBack({ waitUntil: 'commit' });
    const shows = await until(
      () => page.evaluate(() => {
        const w = window as unknown as { pageshows?: boolean[] };
        return location.pathname === '/bfcache.html' && (w.pageshows?.length ?? 0) >= 3 ? w.pageshows : undefined;
      }).catch(() => undefined),
      'a third pageshow on bfcache.html',
      10_000,
    );
    expect(shows).toEqual([false, true, true]);
    const tabId = await engine.tabId(fixtureUrl('bfcache.html'));
    const agent = await CdpAgent.attach(page);
    const result = agent.invoke('transfer_test', { amount: 5, payee: 'p-alice' });
    await approvals.answer(await approvals.next(), 'deny');
    blockedOutput(await result);
    expect(await ran(page)).toEqual([]);
    const call = await lastCall(engine, 'transfer_test');
    expect((await engine.log(['verdict'])).find((e) => e.type === 'verdict' && e.callId === call?.callId)).toMatchObject({ tabId, outcome: 'block', decidedBy: 'person' });
  });

  test('a call waiting for its approval when the page was frozen is never a silent allow after the restore', async ({ context, engine, approvals }) => {
    const page = await context.newPage();
    await page.goto(fixtureUrl('bfcache.html?third=1'));
    await page.waitForFunction(() => typeof (window as unknown as { deepCall?: unknown }).deepCall === 'function');
    await expect.poll(async () => (await registrationsOf(engine, 'transfer_test')).length).toBe(1);
    // A third-party script's consequential call asks; nobody answers before the page goes.
    await page.evaluate(() => {
      const w = window as unknown as { deepCall: (d: number) => Promise<unknown>; pendingResult?: string };
      void w.deepCall(1).then(
        (r) => (w.pendingResult = String(r)),
        (e: unknown) => (w.pendingResult = `threw: ${String(e)}`),
      );
    });
    await approvals.next();
    const askedRows = async (): Promise<number> =>
      (await engine.log(['approval-requested'])).filter((e) => e.type === 'approval-requested' && e.tool === 'transfer_test').length;
    const askedBefore = await askedRows();
    await backFromCache(page, 'bfcache.html?third=1');
    const tabId = await engine.tabId(fixtureUrl('bfcache.html'));
    // After the restore: answer (deny) any approval window that opens, until the call settles.
    let answeredAfter = 0;
    const outcome = await until(
      async () => {
        for (const w of approvals.open()) {
          await approvals.answer(w, 'deny').catch(() => undefined);
          answeredAfter++;
        }
        return page.evaluate(() => (window as unknown as { pendingResult?: string }).pendingResult);
      },
      'the frozen call to settle',
      30_000,
    );
    const status = await engine.status(tabId);
    const inactive = await engine.log(['firewall_inactive']);
    const ranIt = (await ran(page)).includes('transfer_test');
    test.info().annotations.push({ type: 'bfcache-frozen-call', description: JSON.stringify({ outcome, ranIt, askedBefore, askedAfter: await askedRows(), answeredAfter, status: status.status, failOpen: status.failOpen, inactive: inactive.map((e) => e.type === 'firewall_inactive' && [e.tabId, e.reason, e.detail]) }) });
    if (ranIt) {
      // It ran: only acceptable as a visible fail open (grey tab and a log row).
      expect(status.status).toBe('inactive');
      expect(inactive.some((e) => e.tabId === tabId)).toBe(true);
    } else {
      // Otherwise the replayed call was asked again after the restore (seen every run) and denied.
      expect(outcome).toBe('Blocked by WebMCP Firewall: denied by the person using this browser');
      expect(await askedRows()).toBeGreaterThan(askedBefore);
      expect(answeredAfter).toBeGreaterThanOrEqual(1);
    }
  });

  test('a restored page with a subframe is not left grey or stale, and both frames\' calls are decided', async ({ context, engine, approvals }) => {
    await engine.setSettings(DENY_RULES);
    const seen = await watchPorts(engine);
    const page = await context.newPage();
    await page.goto(fixtureUrl('bfcache.html?frame=1'));
    await expect.poll(async () => (await registrationsOf(engine, 'deny_tool')).length).toBe(2);
    await backFromCache(page, 'bfcache.html?frame=1');
    const tabId = await engine.tabId(fixtureUrl('bfcache.html'));
    const agent = await CdpAgent.attach(page);
    // The top frame's transfer_test asks (denied here).
    const result = agent.invoke('transfer_test', { amount: 5, payee: 'p-alice' });
    await approvals.answer(await approvals.next(), 'deny');
    blockedOutput(await result);
    // After a restore neither Playwright nor CDP WebMCP tracks the subframe any more (seen in Chrome
    // for Testing 158), so its tool is called from the page: a first-party page call, which the
    // engine must still decide and log (never a call the hook fails open on unseen).
    const frameOut = await page.evaluate(() => {
      const w = document.querySelector('iframe')!.contentWindow as unknown as { fixture: { call(n: string, i: unknown): Promise<unknown> } };
      return w.fixture.call('deny_tool', { x: 'sub' }).then(String, (e: unknown) => `threw: ${String(e)}`);
    });
    const subCall = (await engine.log(['call'])).find((e): e is Extract<LogEvent, { type: 'call' }> => e.type === 'call' && e.tool === 'deny_tool' && JSON.stringify(e.args).includes('sub'));
    expect(subCall, `subframe call logged (output ${frameOut})`).toBeDefined();
    expect((await engine.log(['verdict'])).some((e) => e.type === 'verdict' && e.callId === subCall?.callId)).toBe(true);
    // The subframe's relay reconnected after the restore too.
    expect((await seen()).filter((p) => p.url?.endsWith('/child-frame.html')).length).toBeGreaterThanOrEqual(2);
    // Settled: not grey (a subframe port that was stale has reconnected and healed).
    await expect.poll(async () => (await engine.status(tabId)).status).not.toBe('inactive');
    expect((await engine.status(tabId)).failOpen).toBeNull();
    test.info().annotations.push({
      type: 'bfcache-subframe',
      description: JSON.stringify({ ports: JSON.parse(describePorts(await seen(), '/')) as unknown, inactive: (await engine.log(['firewall_inactive'])).map((e) => e.type === 'firewall_inactive' && [e.reason, e.detail]) }),
    });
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
  // The visible page's own tool is the tab state the activation must reset (decision 4: the
  // prerendering document never navigates the tab; its activation reconnects and does).
  await expect.poll(async () => (await registrationsOf(engine, 'visible_tool')).length).toBe(1);
  const before = await engine.status(tabId);
  expect(before.tools).toBeGreaterThanOrEqual(1);

  await page.click('#go');
  await page.waitForURL(fixtureUrl('tools.html'));
  const state = await page.evaluate(() => (window as unknown as { prerender: { atStart: boolean; activated: boolean } }).prerender);
  expect(state).toEqual({ atStart: true, activated: true });
  expect(await engine.tabId(fixtureUrl('tools.html'))).toBe(tabId);
  // Reset on activation: only tools.html's five tools are live, not visible_tool.
  await expect.poll(async () => (await engine.status(tabId)).tools).toBe(5);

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
