import type { Page } from '@playwright/test';
import { expect, fixtureUrl, test } from './support/fixtures';

const CALLS = 200;
/** The first calls warm the path (worker, settings cache, IndexedDB); the rest are "warm". */
const WARM_UP = 5;

type Measured = { times: number[]; outputs: unknown[] };
const measure = (page: Page, n: number): Promise<Measured> =>
  page.evaluate((count) => (window as unknown as { fixture: { measure(name: string, n: number): Promise<Measured> } }).fixture.measure('echo_tool', count), n);

function percentile(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

test('first-party page calls: warm p95 under 50 ms, all decided first-party; first call after a worker kill under 1 s', async ({ context, engine }) => {
  const page = await context.newPage();
  await page.goto(fixtureUrl('tools.html'));
  await page.evaluate(() => (window as unknown as { fixture: { registered: Promise<unknown> } }).fixture.registered);
  const { times, outputs } = await measure(page, CALLS);
  expect(outputs).toEqual(Array.from({ length: CALLS }, (_, i) => `echo:{"x":"${i}"}`));
  const all = [...times].sort((a, b) => a - b);
  const warm = times.slice(WARM_UP).sort((a, b) => a - b);
  const stats = {
    allP50: percentile(all, 50),
    allP95: percentile(all, 95),
    warmP50: percentile(warm, 50),
    warmP95: percentile(warm, 95),
    max: all[all.length - 1]!,
  };
  process.stdout.write(`latency (ms, ${CALLS} first-party calls): ${JSON.stringify(Object.fromEntries(Object.entries(stats).map(([k, v]) => [k, Number(v.toFixed(2))])))}\n`);
  test.info().annotations.push({ type: 'latency', description: JSON.stringify(stats) });
  expect(stats.warmP95).toBeLessThan(50);

  // Every one of them was decided as first party (logged only), none otherwise.
  await expect.poll(async () => (await engine.log(['verdict'])).length).toBe(CALLS);
  const calls = (await engine.log(['call'])).filter((e) => e.type === 'call' && e.tool === 'echo_tool');
  expect(calls).toHaveLength(CALLS);
  expect(calls.every((c) => c.type === 'call' && c.caller === 'page-first-party')).toBe(true);
  const verdicts = await engine.log(['verdict']);
  expect(verdicts.filter((v) => v.type === 'verdict' && v.decidedBy === 'first-party' && v.outcome === 'allow')).toHaveLength(CALLS);

  // Cold: the worker is stopped and the call goes out at once, while the relay reconnects.
  const before = await engine.bootId();
  await engine.killWorker(page, { wait: false });
  const cold = await measure(page, 1);
  expect(cold.outputs).toEqual(['echo:{"x":"0"}']);
  process.stdout.write(`latency (ms) first call after killWorker: ${cold.times[0]!.toFixed(2)}\n`);
  test.info().annotations.push({ type: 'latency-after-kill', description: String(cold.times[0]) });
  expect(cold.times[0]!).toBeLessThan(1000);
  await expect.poll(() => engine.bootId()).not.toBe(before);
});
