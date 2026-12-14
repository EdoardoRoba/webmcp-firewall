import { BLOCK_PREFIX, GREY_DENY_REASON } from '../src/shared/constants';
import { CdpAgent, outputText } from './support/agent';
import { expect, fixtureUrl, test } from './support/fixtures';

// The policy seam end to end (Task 3b): `__fwTest.setManaged` replaces only the worker's raw read of
// chrome.storage.managed and runs the same handler a real onChanged event runs. No real policy
// folder or preference of this machine is touched.
test('a managed policy applies live and its removal too, with no reload of the extension @policy', async ({ context, engine, approvals }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');
  const boot = await engine.bootId();

  // Balanced (the default) allows a tool that does not say it only reads.
  expect(outputText((await agent.invoke('echo_tool', { x: 'a' })).output)).toBe('echo:{"x":"a"}');
  await approvals.none(300);

  // The organization sets Strict: the next call is asked.
  expect(await engine.setManaged({ preset: 'strict' })).toMatchObject({ managed: true, policy: { preset: 'strict' }, readError: null, confirmed: true });
  const asked = agent.invoke('echo_tool', { x: 'b' });
  await approvals.answer(await approvals.next(), 'deny');
  expect(outputText((await asked).output).startsWith(BLOCK_PREFIX)).toBe(true);

  // The field is removed: allowed again at once.
  expect(await engine.setManaged({})).toMatchObject({ managed: false, policy: {}, readError: null });
  expect(outputText((await agent.invoke('echo_tool', { x: 'c' })).output)).toBe('echo:{"x":"c"}');
  await approvals.none(300);

  // The same worker throughout (no restart), and one log row per change, newest first.
  expect(await engine.bootId()).toBe(boot);
  const rows = await engine.log(['policy']);
  expect(rows.map((r) => (r.type === 'policy' ? [r.managed, r.fields, r.issues] : null))).toEqual([
    [false, [], []],
    [true, ['preset'], []],
  ]);
  await engine.setManaged(undefined);
});

// Task 4: greyCaseAction 'deny' turns asks into blocks with the organization's reason, and no
// approval window opens; removing the field live asks again.
test("greyCaseAction 'deny' blocks a call that would ask, without a window, and removing it asks again @policy", async ({ context, engine, approvals }) => {
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await page.goto(fixtureUrl('tools.html'));
  await agent.waitForTool('echo_tool');

  await engine.setManaged({ preset: 'strict', greyCaseAction: 'deny' });
  const blocked = outputText((await agent.invoke('echo_tool', { x: 'a' })).output);
  expect(blocked.startsWith(BLOCK_PREFIX)).toBe(true);
  expect(blocked).toContain(GREY_DENY_REASON);
  await approvals.none(300);
  expect((await engine.log(['verdict']))[0]).toMatchObject({ outcome: 'block', decidedBy: 'policy', reason: GREY_DENY_REASON });

  await engine.setManaged({ preset: 'strict' });
  const asked = agent.invoke('echo_tool', { x: 'b' });
  await approvals.answer(await approvals.next(), 'allow-once');
  expect(outputText((await asked).output)).toBe('echo:{"x":"b"}');
  await engine.setManaged(undefined);
});
