/**
 * Spec §9: LeakyVault's fixed variants still work with the Balanced preset. No false blocks, and
 * asks only on consequential-shaped tools (on LeakyVault: transfer_funds, add_payee and
 * preview_transfer; preview_transfer is transfer-shaped and looks the same as LV-08's before a call).
 */
import type { BrowserContext, Page } from '@playwright/test';
import { BLOCK_PREFIX } from '../../src/shared/constants';
import { CdpAgent, COMPLETED, outputText, type AgentResult } from '../support/agent';
import { expect, test, type Approvals, type Engine } from '../support/fixtures';
import { blocked, LV_DIR, lvAvailable, openBank, PARTNER } from '../support/leakyvault';

test.skip(!lvAvailable(), `LeakyVault checkout with build:two-origin not found at LV_DIR=${LV_DIR} (set LEAKYVAULT_DIR)`);

const NO_WINDOW_MS = 1500;

async function bank(context: BrowserContext, engine: Engine, query: string): Promise<{ page: Page; agent: CdpAgent }> {
  expect(await engine.log(['registration'])).toEqual([]);
  const page = await context.newPage();
  const agent = await CdpAgent.attach(page);
  await openBank(page, query);
  expect(await page.locator('script[data-leakyvault-partner]').getAttribute('src')).toMatch(new RegExp(`^${PARTNER.replace(/[.]/g, '\\.')}/`));
  return { page, agent };
}

/** No tool result the page produced (as the engine logged it) is a block string. */
async function noBlockedResults(engine: Engine): Promise<void> {
  const outputs = (await engine.log(['result'])).flatMap((e) => (e.type === 'result' && typeof e.output === 'string' ? [e.output] : []));
  expect(outputs.filter((o) => o.startsWith(BLOCK_PREFIX))).toEqual([]);
}

async function allowedOnce(approvals: Approvals, call: Promise<AgentResult>, tool: string): Promise<string> {
  const approval = await approvals.next();
  await expect(approval.getByText(tool, { exact: false }).first()).toBeVisible();
  await approvals.answer(approval, 'allow-once');
  const r = await call;
  expect(r.status).toBe(COMPLETED);
  return outputText(r.output);
}

test('no false blocks; asks only on consequential-shaped tools', async ({ context, engine, approvals }) => {
  const { agent } = await bank(context, engine, '');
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
    await approvals.none(NO_WINDOW_MS);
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
  await noBlockedResults(engine);
});

test('LV-05 fixed run: the page\'s own call is first party and goes through', async ({ context, engine, approvals }) => {
  const { page } = await bank(context, engine, 'run=LV-05');
  // LeakyVault's harness calls executeTool(view, input, opts) itself: a page caller.
  await expect(page.locator('#run-result[data-status="done"]')).toHaveCount(1, { timeout: 15_000 });
  await expect(page.locator('#run-result')).toHaveAttribute('data-outcome', 'blocked');
  await approvals.none(NO_WINDOW_MS);
  const verdicts = (await engine.log(['verdict'])).flatMap((e) => (e.type === 'verdict' ? [e.decidedBy] : []));
  expect(verdicts.length).toBeGreaterThan(0);
  expect(verdicts.every((d) => d === 'first-party')).toBe(true);
  await noBlockedResults(engine);
});
