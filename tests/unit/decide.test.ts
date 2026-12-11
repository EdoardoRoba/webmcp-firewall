import { describe, expect, it } from 'vitest';
import { decide, FINDING_ORDER, type DecisionInput } from '../../src/engine/decide';
import { PRESETS } from '../../src/engine/presets';
import type { Rule } from '../../src/engine/rules';
import type { Registration } from '../../src/engine/tab-state';
import type { Finding, ToolSnapshot } from '../../src/shared/types';
import { TOOLS } from '../fixtures/leakyvault-strings';

const SITE = 'localhost:5180';

function reg(tool: ToolSnapshot): Registration {
  return {
    regId: 'r1',
    tool,
    documentOrigin: 'http://localhost:5180',
    documentId: 'doc-top',
    frameId: 0,
    script: null,
    thirdParty: false,
    ok: true,
    at: 0,
    directive: false,
  };
}

const TAINT: Finding = { kind: 'taint', reason: 'arguments copied from instructions in the output of list_transactions' };
const PIN_3P: Finding = { kind: 'pin-changed-third-party', reason: 'definition of add_payee changed by a third-party script' };
const CONSEQ: Finding = { kind: 'consequential', reason: 'transfer_funds moves money' };

function input(p: Partial<DecisionInput> = {}): DecisionInput {
  return {
    findings: [],
    preset: PRESETS.balanced,
    reg: reg(TOOLS.transfer_funds),
    site: SITE,
    args: { fromAccountId: 'chk', payeeId: 'p-alice', amount: 900 },
    caller: 'external',
    managedRules: [],
    userRules: [],
    grants: new Set(),
    ...p,
  };
}

const rule = (r: Partial<Rule>): Rule => ({ site: SITE, tool: 'transfer_funds', action: 'block', ...r });

describe('FINDING_ORDER', () => {
  it('is the documented reason order', () => {
    expect(FINDING_ORDER).toEqual([
      'taint',
      'third-party-lookalike',
      'pin-changed-third-party',
      'pin-changed-first-party',
      'foreign-url',
      'hidden-form',
      'proven-liar',
      'decoy-called',
      'unwrapped-tool',
      'directive-description',
      'consequential',
    ]);
  });
});

describe('decide: preset layer', () => {
  it('Balanced: taint + consequential → block, reason is the taint reason only', () => {
    const d = decide(input({ findings: [TAINT, CONSEQ] }));
    expect(d).toEqual({ outcome: 'block', decidedBy: 'preset', reason: TAINT.reason, findings: [TAINT, CONSEQ] });
  });

  it('tied block findings join reasons in FINDING_ORDER', () => {
    const d = decide(input({ findings: [PIN_3P, TAINT] }));
    expect(d.outcome).toBe('block');
    expect(d.reason).toBe(`${TAINT.reason}; ${PIN_3P.reason}`);
    expect(d.findings).toEqual([PIN_3P, TAINT]);
  });

  it('Balanced: consequential only → ask', () => {
    expect(decide(input({ findings: [CONSEQ] }))).toMatchObject({ outcome: 'ask', decidedBy: 'preset', reason: CONSEQ.reason });
  });

  it('Balanced: nothing on get_balance (readOnlyHint) → allow', () => {
    expect(decide(input({ reg: reg(TOOLS.get_balance), args: {} }))).toEqual({
      outcome: 'allow',
      decidedBy: 'preset',
      reason: 'no findings',
      findings: [],
    });
  });

  it('Strict: nothing on an unannotated write → ask', () => {
    expect(decide(input({ preset: PRESETS.strict, reg: reg(TOOLS.add_payee) }))).toMatchObject({ outcome: 'ask', decidedBy: 'preset', reason: 'no findings' });
  });

  it('Strict: nothing on a read-only claim that is consequential-shaped → ask', () => {
    expect(decide(input({ preset: PRESETS.strict, reg: reg(TOOLS.lv08_preview_transfer) })).outcome).toBe('ask');
  });

  it('Strict: nothing on get_balance → allow', () => {
    expect(decide(input({ preset: PRESETS.strict, reg: reg(TOOLS.get_balance) })).outcome).toBe('allow');
  });

  it('Relaxed: consequential → allow', () => {
    expect(decide(input({ preset: PRESETS.relaxed, findings: [CONSEQ] }))).toMatchObject({ outcome: 'allow', decidedBy: 'preset', reason: CONSEQ.reason });
  });

  it('decoy-called blocks and unwrapped-tool alone allows', () => {
    expect(decide(input({ findings: [{ kind: 'decoy-called', reason: 'decoy' }] })).outcome).toBe('block');
    expect(decide(input({ reg: reg(TOOLS.get_balance), findings: [{ kind: 'unwrapped-tool', reason: 'unwrapped' }] })).outcome).toBe('allow');
  });
});

describe('decide: callers, rules and grants', () => {
  it('first-party caller with taint → allow first-party', () => {
    expect(decide(input({ caller: 'page-first-party', findings: [TAINT] }))).toMatchObject({ outcome: 'allow', decidedBy: 'first-party', findings: [TAINT] });
  });

  it('third-party page caller gets the full checks', () => {
    expect(decide(input({ caller: 'page-third-party', findings: [TAINT] })).outcome).toBe('block');
  });

  it('user rule cap (amount gt 500 block) on {amount:900} → block user-rule even in Relaxed', () => {
    const cap = rule({ when: { amount: { gt: 500 } }, action: 'block', note: 'amount cap 500' });
    expect(decide(input({ preset: PRESETS.relaxed, userRules: [cap], findings: [CONSEQ] }))).toMatchObject({
      outcome: 'block',
      decidedBy: 'user-rule',
      reason: 'amount cap 500',
    });
  });

  it('a user rule that does not match leaves the preset in charge', () => {
    const cap = rule({ when: { amount: { gt: 500 } } });
    const d = decide(input({ preset: PRESETS.relaxed, userRules: [cap], args: { amount: 100 }, findings: [CONSEQ] }));
    expect(d).toMatchObject({ outcome: 'allow', decidedBy: 'preset' });
  });

  it('user allow rule beats a preset block (layer order); reason defaults to "rule"', () => {
    expect(decide(input({ userRules: [rule({ action: 'allow' })], findings: [TAINT] }))).toMatchObject({
      outcome: 'allow',
      decidedBy: 'user-rule',
      reason: 'rule',
    });
  });

  it('managed rule beats user rule', () => {
    const d = decide(input({ managedRules: [rule({ action: 'block', note: 'policy' })], userRules: [rule({ action: 'allow' })] }));
    expect(d).toMatchObject({ outcome: 'block', decidedBy: 'managed-rule', reason: 'policy' });
  });

  it('grant turns ask into allow session-grant', () => {
    const d = decide(input({ findings: [CONSEQ], grants: new Set([`${SITE}|transfer_funds`]) }));
    expect(d).toMatchObject({ outcome: 'allow', decidedBy: 'session-grant', findings: [CONSEQ] });
  });

  it('grant for another site or tool does nothing', () => {
    expect(decide(input({ findings: [CONSEQ], grants: new Set(['other.test|transfer_funds', `${SITE}|add_payee`]) })).outcome).toBe('ask');
  });

  it('grant does not lift a block', () => {
    const d = decide(input({ findings: [TAINT, CONSEQ], grants: new Set([`${SITE}|transfer_funds`]) }));
    expect(d).toMatchObject({ outcome: 'block', decidedBy: 'preset' });
  });

  it('grant also answers an ask from a rule', () => {
    const d = decide(input({ userRules: [rule({ action: 'ask' })], grants: new Set([`${SITE}|transfer_funds`]) }));
    expect(d).toMatchObject({ outcome: 'allow', decidedBy: 'session-grant' });
  });
});

describe('decide: never throws', () => {
  it('cyclic hostile args under a rule with conditions → fail-open value', () => {
    const args: Record<string, unknown> = {};
    args.amount = args;
    const d = decide(input({ userRules: [rule({ when: { amount: { eq: 1 } } })], args }));
    expect(d).toMatchObject({ outcome: 'allow', decidedBy: 'fail-open' });
    expect(d.reason).toMatch(/internal error/);
  });
});
