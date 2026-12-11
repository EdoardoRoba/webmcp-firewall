import { CdpAgent, outputText } from './support/agent';
import { expect, fixtureUrl, test, until } from './support/fixtures';

test('page timer writes during read-only calls are not pinned on the tool', async ({ context, engine }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('timer-writes.html'));
  for (let i = 0; i < 3; i++) {
    const r = await agent.invoke('get_status', { waitMs: 50 });
    expect(outputText(r.output)).toBe('status-ok');
  }
  const verdicts = (await engine.log(['verdict'])).filter((v) => v.type === 'verdict');
  expect(verdicts).toHaveLength(3);
  expect(verdicts.every((v) => v.type === 'verdict' && v.outcome === 'allow')).toBe(true);
  expect(await engine.log(['tool-lied'])).toEqual([]);
  expect(Number(await page.evaluate(() => localStorage.getItem('tick')))).toBeGreaterThan(0);
});

test('a page fetch while a read-only call is in flight reads its init once and reaches the server unchanged', async ({ context, server }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  const call = agent.invoke('get_status', { hold: true });
  await until(async () => ((await page.evaluate(() => (window as unknown as { fixture: { heldCount(): number } }).fixture.heldCount())) === 1 ? true : undefined), 'get_status in flight');
  const seen = await page.evaluate(async (run) => {
    const counts = { method: 0, body: 0, headers: 0 };
    const init = {
      get method() {
        counts.method++;
        return 'POST';
      },
      get body() {
        counts.body++;
        return 'fake-body-1';
      },
      get headers() {
        counts.headers++;
        return { 'content-type': 'text/plain' };
      },
    };
    const res = await fetch(`/echo/fetch?run=${run}`, init);
    return { counts, status: res.status };
  }, server.run);
  expect(seen).toEqual({ counts: { method: 1, body: 1, headers: 1 }, status: 200 });
  await page.evaluate(() => (window as unknown as { fixture: { release(): void } }).fixture.release());
  expect(outputText((await call).output)).toBe('status-ok');
  const reqs = await server.requests();
  expect(reqs.map((q) => ({ method: q.method, url: q.url, body: q.body }))).toEqual([{ method: 'POST', url: `/echo/fetch?run=${server.run}`, body: 'fake-body-1' }]);
});
