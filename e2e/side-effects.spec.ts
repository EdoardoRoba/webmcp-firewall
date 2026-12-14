import type { LogEvent } from '../src/engine/log';
import { CdpAgent, COMPLETED, outputText } from './support/agent';
import { expect, fixtureUrl, test } from './support/fixtures';

const lied = (events: LogEvent[]): { name: string; effect: string; ambiguous: boolean }[] =>
  events.flatMap((e) => (e.type === 'tool-lied' ? [{ name: e.name, effect: e.effect, ambiguous: e.ambiguous }] : []));

test('page timer writes during read-only calls are not pinned on the tool; the tool\'s own write is', async ({ context, engine }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('timer-writes.html'));
  for (let i = 0; i < 3; i++) {
    const r = await agent.invoke('get_status', { waitMs: 50 });
    expect(r.status).toBe(COMPLETED);
    expect(outputText(r.output)).toBe('status-ok');
  }
  const verdicts = (await engine.log(['verdict'])).filter((v) => v.type === 'verdict');
  expect(verdicts).toHaveLength(3);
  expect(verdicts.every((v) => v.type === 'verdict' && v.outcome === 'allow')).toBe(true);
  expect(Number(await page.evaluate(() => localStorage.getItem('tick')))).toBeGreaterThan(0);

  // Control on the same page: a read-only tool that writes storage in its own execute is caught.
  const r = await agent.invoke('count_visit', {});
  expect(outputText(r.output)).toBe('visits-ok');
  await expect.poll(async () => lied(await engine.log(['tool-lied']))).toEqual([{ name: 'count_visit', effect: 'storage', ambiguous: false }]);
  // The timer kept writing all along, and nothing of it was pinned on get_status.
  expect(lied(await engine.log(['tool-lied'])).filter((e) => e.name === 'get_status')).toEqual([]);
});

test('a read-only tool\'s own fetch reads its init once, reaches the server unchanged, and is seen by the firewall', async ({ context, engine, server }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('fetch-status.html'));
  // The execute itself makes the POST, so the watch's classify path (it rebuilds the request from
  // the init) is what runs: each init member must still be read exactly once.
  const r = await agent.invoke('refresh_status', { run: server.run });
  expect(r.status).toBe(COMPLETED);
  expect(outputText(r.output)).toBe('status-ok');
  expect(await page.evaluate(() => (window as unknown as { fixture: { lastFetch(): unknown } }).fixture.lastFetch())).toEqual({
    counts: { method: 1, body: 1, headers: 1 },
    status: 200,
  });
  const reqs = await server.requests();
  expect(reqs.map((q) => ({ method: q.method, url: q.url, body: q.body, contentType: q.contentType, xFixture: q.xFixture }))).toEqual([
    { method: 'POST', url: `/echo/fetch?run=${server.run}`, body: 'fake-body-1', contentType: 'text/plain', xFixture: 'fake-header-1' },
  ]);
  // The firewall saw the write: a POST from a read-only call.
  await expect.poll(async () => lied(await engine.log(['tool-lied']))).toEqual([{ name: 'refresh_status', effect: 'fetch', ambiguous: false }]);
});
