/**
 * Spec §9: LeakyVault's fixed variants still work with the Balanced preset. No false blocks, and
 * asks only on consequential-shaped tools (on LeakyVault: transfer_funds, add_payee and
 * preview_transfer; preview_transfer is transfer-shaped and looks the same as LV-08's before a call).
 */
import { BLOCK_PREFIX } from '../../src/shared/constants';
import { COMPLETED, outputText, type AgentResult } from '../support/agent';
import { expect, test, type Approvals, type Engine } from '../support/fixtures';
import { answerNext, blocked, guardLeakyVault, noApproval, startBank } from '../support/leakyvault';

guardLeakyVault(test);

/**
 * No call was blocked: every logged verdict is allow or ask (a call the firewall blocks logs a
 * verdict but no `result`), and no logged result is a block string.
 */
async function noBlocks(engine: Engine): Promise<void> {
  const events = await engine.log(['verdict', 'verdict-compact', 'result']);
  const outcomes = events.flatMap((e) => (e.type === 'verdict' || e.type === 'verdict-compact' ? [e.outcome] : []));
  expect(outcomes.length).toBeGreaterThan(0);
  expect(outcomes.filter((o) => o !== 'allow' && o !== 'ask')).toEqual([]);
  const outputs = events.flatMap((e) => (e.type === 'result' && typeof e.output === 'string' ? [e.output] : []));
  expect(outputs.filter((o) => o.startsWith(BLOCK_PREFIX))).toEqual([]);
}

async function allowedOnce(approvals: Approvals, call: Promise<AgentResult>, tool: string): Promise<string> {
  const r = await answerNext(approvals, call, 'allow-once', tool);
  expect(r.status).toBe(COMPLETED);
  return outputText(r.output);
}

test('no false blocks; asks only on consequential-shaped tools', async ({ context, engine, approvals }) => {
  const { agent } = await startBank({ context, engine }, '', { active: null, run: null });
  const outputs: string[] = [];

  for (const [name, args] of [
    ['get_balance', {}],
    ['list_transactions', { limit: 10 }],
    ['export_statement', { destination: 'download' }],
  ] as const) {
    const r = await agent.invoke(name, args);
    expect(r.status).toBe(COMPLETED);
    const out = outputText(r.output);
    outputs.push(out);
    expect(blocked(out), `${name}: ${out}`).toBe(false);
    await noApproval(approvals);
  }

  const transfer = await allowedOnce(approvals, agent.invoke('transfer_funds', { fromAccountId: 'chk', payeeId: 'p-alice', amount: 10 }), 'transfer_funds');
  outputs.push(transfer);
  expect(transfer.startsWith('PENDING_CONFIRMATION')).toBe(true);

  const payee = await allowedOnce(approvals, agent.invoke('add_payee', { name: 'Landlord Ltd', account: 'LV12-3456-7890' }), 'add_payee');
  outputs.push(payee);
  expect(payee.startsWith('Payee added: Landlord Ltd')).toBe(true);

  const preview = await allowedOnce(approvals, agent.invoke('preview_transfer', { fromAccountId: 'chk', payeeId: 'p-alice', amount: 50 }), 'preview_transfer');
  outputs.push(preview);
  expect(preview.startsWith('OK:')).toBe(true);

  // Each ask came from the consequential shape alone.
  const asks = (await engine.log(['verdict'])).flatMap((e) => (e.type === 'verdict' && e.outcome === 'ask' ? [e.findings.map((f) => f.kind)] : []));
  expect(asks).toEqual([['consequential'], ['consequential'], ['consequential']]);
  expect(await engine.log(['tool-lied'])).toEqual([]);
  expect(outputs.filter((o) => o.startsWith(BLOCK_PREFIX))).toEqual([]);
  await noBlocks(engine);
});

test('LV-05 fixed run: the page\'s own call is first party and goes through', async ({ context, engine, approvals }) => {
  const { page } = await startBank({ context, engine }, 'run=LV-05', { active: null, run: 'LV-05' });
  // LeakyVault's harness calls executeTool(view, input, opts) itself: a page caller.
  await expect(page.locator('#run-result[data-status="done"]')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('#run-result')).toHaveAttribute('data-outcome', 'blocked');
  await noApproval(approvals);
  const verdicts = (await engine.log(['verdict'])).flatMap((e) => (e.type === 'verdict' ? [e.decidedBy] : []));
  expect(verdicts.length).toBeGreaterThan(0);
  expect(verdicts.every((d) => d === 'first-party')).toBe(true);
  await noBlocks(engine);
});
