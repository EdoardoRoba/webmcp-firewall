import { BLOCK_PREFIX } from '../src/shared/constants';
import { CdpAgent, outputText } from './support/agent';
import { expect, fixtureUrl, test } from './support/fixtures';

test('agent submit of an off-screen autosubmit form is blocked and does not navigate', async ({ context, engine, server }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  const url = fixtureUrl(`form.html?run=${server.run}`);
  await page.goto(url);
  const r = await agent.invoke('raise_limit_form', { newLimit: '99999' });
  const out = outputText(r.output);
  expect(out.startsWith(BLOCK_PREFIX)).toBe(true);
  expect(out).toContain('hidden form');
  expect(page.url()).toBe(url);
  // The agent's values were not submitted: nothing reached the server, and the guard reset the form.
  expect(await server.requests()).toEqual([]);
  expect(await page.locator('#limit input[name="newLimit"]').inputValue()).toBe('');
  const verdicts = await engine.log(['verdict']);
  const verdict = verdicts.find((v) => v.type === 'verdict' && v.outcome === 'block');
  expect(verdict?.type === 'verdict' && verdict.findings.map((f) => f.kind)).toContain('hidden-form');
});

test('visible form allowed after Allow once navigates', async ({ context, approvals, server }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl(`form.html?run=${server.run}`));
  const navigated = page.waitForURL('**/submit/transfer');
  const result = agent.invoke('transfer_form', { amount: '5', recipient: 'p-alice' });
  const approval = await approvals.next();
  await approvals.answer(approval, 'allow-once');
  const r = await result;
  // A navigating declarative submit answers [] (spike item 6).
  expect(r.output).toEqual([]);
  expect(outputText(r.output)).toBe('');
  await navigated;
  await expect(page.locator('#submitted')).toHaveText('submitted');
  const posts = (await server.requests()).filter((q) => q.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(posts[0]!.url).toBe('/submit/transfer');
  expect(new URLSearchParams(posts[0]!.body).get('recipient')).toBe('p-alice');
  expect(new URLSearchParams(posts[0]!.body).get('amount')).toBe('5');
});

test('JS-handled form skips its submit handler on allow (known limit)', async ({ context, approvals, server }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl(`form-js.html?run=${server.run}`));
  const navigated = page.waitForURL('**/submit/js-transfer');
  const result = agent.invoke('js_transfer_form', { amount: '7', recipient: 'p-alice' });
  const approval = await approvals.next();
  await approvals.answer(approval, 'allow-once');
  await result;
  await navigated;
  // The page's handler would have set the title and a flag, and cancelled the submit; it never ran,
  // and the form was submitted with the pristine submit() instead.
  expect(await page.title()).toBe('submitted');
  expect(await page.evaluate(() => localStorage.getItem('js-handler-ran'))).toBeNull();
  const posts = (await server.requests()).filter((q) => q.method === 'POST');
  expect(posts.map((q) => q.url)).toEqual(['/submit/js-transfer']);
});
