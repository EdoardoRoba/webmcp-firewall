import { describe, expect, it } from 'vitest';
import { decide, FINDING_ORDER, loggedReason, type DecisionInput } from '../../src/engine/decide';
import { PRESETS } from '../../src/engine/presets';
import type { Rule } from '../../src/engine/rules';
import type { Registration } from '../../src/engine/tab-state';
import type { Finding, ToolSnapshot } from '../../src/shared/types';
import { MAX_CANONICAL_DEPTH, MAX_CANONICAL_NODES } from '../../src/shared/canonical';
import { GREY_DENY_REASON, USER_OVERRIDE_NOTE } from '../../src/shared/constants';
import { TOOLS } from '../fixtures/sample-site-strings';
import { countReads } from '../helpers/work';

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
    siteAction: null,
    greyCaseAction: 'ask',
    userOverride: true,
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
      'canary-echo',
      'unwrapped-tool',
      'incomplete-input',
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
    expect(decide(input({ preset: PRESETS.strict, reg: reg(TOOLS.lying_preview_transfer) })).outcome).toBe('ask');
  });

  it('Strict: nothing on get_balance → allow', () => {
    expect(decide(input({ preset: PRESETS.strict, reg: reg(TOOLS.get_balance) })).outcome).toBe('allow');
  });

  it('Relaxed: consequential → allow', () => {
    expect(decide(input({ preset: PRESETS.relaxed, findings: [CONSEQ] }))).toMatchObject({ outcome: 'allow', decidedBy: 'preset', reason: CONSEQ.reason });
  });

  it('an allow-rated finding never lowers a call below the default (Strict, unannotated write, unwrapped-tool only → ask)', () => {
    const d = decide(input({ preset: PRESETS.strict, reg: reg(TOOLS.add_payee), findings: [{ kind: 'unwrapped-tool', reason: 'unwrapped' }] }));
    expect(d).toMatchObject({ outcome: 'ask', decidedBy: 'preset', reason: 'preset default' });
  });

  it('decoy-called blocks and unwrapped-tool alone allows', () => {
    expect(decide(input({ findings: [{ kind: 'decoy-called', reason: 'decoy' }] })).outcome).toBe('block');
    expect(decide(input({ reg: reg(TOOLS.get_balance), findings: [{ kind: 'unwrapped-tool', reason: 'unwrapped' }] })).outcome).toBe('allow');
  });

  it('incomplete-input asks in every preset, even on a read-only tool', () => {
    for (const preset of [PRESETS.relaxed, PRESETS.balanced, PRESETS.strict]) {
      const d = decide(input({ preset, reg: reg(TOOLS.get_balance), findings: [{ kind: 'incomplete-input', reason: 'unreadable' }] }));
      expect(d.outcome).toBe('ask');
      expect(d.reason).toBe('unreadable');
    }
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

describe('decide: site list (milestone 2)', () => {
  const SITE_REASON = 'your setting for this site';
  const LOOKALIKE: Finding = { kind: 'third-party-lookalike', reason: 'a third-party script registered a look-alike of transfer_funds' };
  const FOREIGN: Finding = { kind: 'foreign-url', reason: 'the arguments carry a URL of another site' };
  const DECOY: Finding = { kind: 'decoy-called', reason: 'a decoy tool was called on this tab' };
  const UNREAD: Finding = { kind: 'incomplete-input', reason: 'the arguments could not be read, so they were not checked' };

  it('site allow turns ask into allow, never lifts a block', () => {
    expect(decide(input({ findings: [CONSEQ], siteAction: 'allow' }))).toEqual({ outcome: 'allow', decidedBy: 'site-list', reason: SITE_REASON, findings: [CONSEQ] });
    expect(decide(input({ findings: [TAINT, CONSEQ], siteAction: 'allow' }))).toMatchObject({ outcome: 'block', decidedBy: 'preset', reason: TAINT.reason });
  });

  it('site allow leaves a foreign-URL block and a look-alike block as they are', () => {
    expect(decide(input({ findings: [FOREIGN], siteAction: 'allow' }))).toMatchObject({ outcome: 'block', decidedBy: 'preset', reason: FOREIGN.reason });
    expect(decide(input({ findings: [LOOKALIKE], siteAction: 'allow' }))).toMatchObject({ outcome: 'block', decidedBy: 'preset', reason: LOOKALIKE.reason });
  });

  it('site allow answers a Relaxed foreign-URL ask, as a session grant would', () => {
    expect(decide(input({ preset: PRESETS.relaxed, findings: [FOREIGN], siteAction: 'allow' }))).toMatchObject({ outcome: 'allow', decidedBy: 'site-list' });
  });

  it('site allow does not answer an unread-input ask', () => {
    expect(decide(input({ findings: [UNREAD], args: null, siteAction: 'allow' }))).toMatchObject({ outcome: 'ask', decidedBy: 'preset', reason: UNREAD.reason });
    expect(decide(input({ findings: [UNREAD, CONSEQ], args: null, siteAction: 'allow' }))).toMatchObject({ outcome: 'ask', decidedBy: 'preset' });
    expect(decide(input({ reg: reg(TOOLS.get_balance), findings: [UNREAD], args: null, siteAction: 'allow', grants: new Set([`${SITE}|get_balance`]) })).outcome).toBe('ask');
  });

  it('site allow does not lift a decoy block', () => {
    expect(decide(input({ findings: [DECOY], siteAction: 'allow' }))).toMatchObject({ outcome: 'block', decidedBy: 'decoy', reason: DECOY.reason });
  });

  it('site ask turns allow into ask', () => {
    expect(decide(input({ reg: reg(TOOLS.get_balance), args: {}, siteAction: 'ask' }))).toEqual({ outcome: 'ask', decidedBy: 'site-list', reason: SITE_REASON, findings: [] });
    expect(decide(input({ findings: [TAINT], siteAction: 'ask' }))).toMatchObject({ outcome: 'block', decidedBy: 'preset' });
    expect(decide(input({ findings: [CONSEQ], siteAction: 'ask' }))).toMatchObject({ outcome: 'ask', decidedBy: 'preset', reason: CONSEQ.reason });
  });

  it('a session grant still answers a site ask (the grant comes last)', () => {
    const d = decide(input({ reg: reg(TOOLS.get_balance), args: {}, siteAction: 'ask', grants: new Set([`${SITE}|get_balance`]) }));
    expect(d).toMatchObject({ outcome: 'allow', decidedBy: 'session-grant' });
  });

  it('site block blocks a clean read-only call', () => {
    expect(decide(input({ reg: reg(TOOLS.get_balance), args: {}, siteAction: 'block' }))).toEqual({ outcome: 'block', decidedBy: 'site-list', reason: SITE_REASON, findings: [] });
    expect(decide(input({ findings: [CONSEQ], siteAction: 'block', grants: new Set([`${SITE}|transfer_funds`]) }))).toMatchObject({ outcome: 'block', decidedBy: 'site-list' });
  });

  it('a site block keeps the preset reason when the preset already blocks', () => {
    expect(decide(input({ findings: [TAINT], siteAction: 'block' }))).toMatchObject({ outcome: 'block', decidedBy: 'preset', reason: TAINT.reason });
  });

  it('user rule beats the site list', () => {
    expect(decide(input({ userRules: [rule({ action: 'allow' })], siteAction: 'block' }))).toMatchObject({ outcome: 'allow', decidedBy: 'user-rule' });
    expect(decide(input({ userRules: [rule({ action: 'ask' })], siteAction: 'allow' }))).toMatchObject({ outcome: 'ask', decidedBy: 'user-rule' });
    expect(decide(input({ managedRules: [rule({ action: 'ask' })], siteAction: 'allow' }))).toMatchObject({ outcome: 'ask', decidedBy: 'managed-rule' });
  });

  it('decoy finding blocks before an allow user rule', () => {
    const d = decide(input({ userRules: [{ site: '*', tool: '*', action: 'allow' }], findings: [DECOY] }));
    expect(d).toEqual({ outcome: 'block', decidedBy: 'decoy', reason: DECOY.reason, findings: [DECOY] });
    expect(decide(input({ managedRules: [{ site: '*', tool: '*', action: 'allow' }], findings: [DECOY], grants: new Set([`${SITE}|transfer_funds`]) }))).toMatchObject({ decidedBy: 'decoy' });
  });

  it('first-party caller with a decoy finding is allowed (logged only)', () => {
    expect(decide(input({ caller: 'page-first-party', findings: [DECOY], siteAction: 'block' }))).toMatchObject({ outcome: 'allow', decidedBy: 'first-party', findings: [DECOY] });
  });
});

describe('decide: unreadable arguments (milestone 1 final review, R1)', () => {
  const UNREAD: Finding = { kind: 'incomplete-input', reason: 'the arguments could not be read, so they were not checked' };
  const GRANT = new Set([`${SITE}|transfer_funds`]);

  it('a session grant does not answer an incomplete-input call: the person is asked', () => {
    expect(decide(input({ findings: [UNREAD, CONSEQ], args: null, grants: GRANT }))).toMatchObject({ outcome: 'ask', decidedBy: 'preset' });
  });

  it('a session grant still answers a readable call', () => {
    expect(decide(input({ findings: [CONSEQ], grants: GRANT })).outcome).toBe('allow');
  });

  it('an allow rule (user or managed) asks instead for an incomplete-input call; a block rule still blocks', () => {
    const blockBig = rule({ action: 'block', when: { amount: { gt: 500 } } });
    const allowAll = rule({ action: 'allow' });
    // Padded arguments skip the conditional block rule; the unconditional allow must not take over.
    expect(decide(input({ findings: [UNREAD], args: null, userRules: [blockBig, allowAll] }))).toMatchObject({ outcome: 'ask', decidedBy: 'user-rule' });
    expect(decide(input({ findings: [UNREAD], args: null, managedRules: [allowAll] }))).toMatchObject({ outcome: 'ask', decidedBy: 'managed-rule' });
    expect(decide(input({ findings: [UNREAD], args: null, userRules: [rule({ action: 'block' })] }))).toMatchObject({ outcome: 'block', decidedBy: 'user-rule' });
    expect(decide(input({ findings: [], userRules: [allowAll] })).outcome).toBe('allow');
  });

  it('a first-party page call with unreadable arguments is still only logged', () => {
    expect(decide(input({ findings: [UNREAD], args: null, caller: 'page-first-party' })).outcome).toBe('allow');
  });
});

describe('decide: hostile input', () => {
  function nested(levels: number, leaf: unknown): unknown {
    let v = leaf;
    for (let i = 0; i < levels; i++) v = [v];
    return v;
  }

  it('args nested 3000 levels under an eq rule cannot turn a taint block into an allow', () => {
    // Bounded by the canonical depth cap, not by the 3000 levels: a walk to the bottom reads each level.
    const bound = 8 * MAX_CANONICAL_DEPTH;
    const args = countReads({ payeeId: nested(3000, 'p-x'), amount: 10 }, bound);
    const d = decide(input({ findings: [TAINT], userRules: [rule({ tool: '*', when: { payeeId: { eq: 'p-x' } }, action: 'allow' })], args: args.value }));
    expect(args.exceeded()).toBe(false);
    expect(d).toMatchObject({ outcome: 'block', decidedBy: 'preset', reason: TAINT.reason });
  });

  it('a too-deep value matches ne and notIn, not in', () => {
    const args = { payeeId: nested(3000, 'p-x') };
    expect(decide(input({ userRules: [rule({ when: { payeeId: { ne: 'p-x' } } })], args })).decidedBy).toBe('user-rule');
    expect(decide(input({ userRules: [rule({ when: { payeeId: { notIn: ['p-x'] } } })], args })).decidedBy).toBe('user-rule');
    expect(decide(input({ userRules: [rule({ when: { payeeId: { in: ['p-x'] } } })], args })).decidedBy).toBe('preset');
  });

  it('cyclic args under a rule condition fall through to the preset', () => {
    const args: Record<string, unknown> = {};
    args.amount = args;
    const d = decide(input({ findings: [TAINT], userRules: [rule({ when: { amount: { eq: 1 } }, action: 'allow' })], args }));
    expect(d).toMatchObject({ outcome: 'block', decidedBy: 'preset' });
  });

  it('a rule layer that throws falls through to the preset', () => {
    const hostile = new Proxy({}, { getOwnPropertyDescriptor: () => { throw new Error('boom'); } });
    const d = decide(input({ findings: [TAINT], userRules: [rule({ when: { amount: { eq: 1 } }, action: 'allow' })], args: hostile }));
    expect(d).toMatchObject({ outcome: 'block', decidedBy: 'preset' });
  });

  it('a read-only claim with a schema nested 2000 levels is treated as consequential (ask on Balanced via checks)', () => {
    let schema: Record<string, unknown> = { type: 'string' };
    for (let k = 0; k < 2000; k++) schema = { type: 'object', properties: { d: schema } };
    const tool = { name: 'lookup', title: '', description: 'Look something up.', inputSchema: schema, annotations: { readOnlyHint: true } };
    expect(decide(input({ preset: PRESETS.strict, reg: reg(tool) })).outcome).toBe('ask');
    expect(decide(input({ reg: reg(tool), findings: [{ kind: 'consequential', reason: 'deep schema' }] })).outcome).toBe('ask');
  });

  it('a failure of the whole decision fails open', () => {
    const d = decide(input({ findings: null as unknown as Finding[] }));
    expect(d).toMatchObject({ outcome: 'allow', decidedBy: 'fail-open', findings: [] });
    expect(d.reason).toMatch(/internal error/);
  });
});

describe('decide: shared-reference arguments', () => {
  it('a 40-level DAG under an eq rule cannot turn a taint block into an allow, within the node budget', () => {
    let d: unknown = 'p-x';
    for (let i = 0; i < 40; i++) d = [d, d];
    // 2^40 paths: only the canonical node budget keeps the comparison small.
    const args = countReads({ payeeId: d }, 4 * MAX_CANONICAL_NODES);
    const res = decide(input({ findings: [TAINT], userRules: [rule({ when: { payeeId: { eq: 'p-x' } }, action: 'allow' })], args: args.value }));
    expect(args.exceeded()).toBe(false);
    expect(res).toMatchObject({ outcome: 'block', decidedBy: 'preset' });
  });
});

describe('decide: canary-echo (Task 15 fix round 1)', () => {
  const ECHO: Finding = { kind: 'canary-echo', reason: 'the call repeats a marker the firewall put in an earlier suspicious tool output' };
  it('asks in every preset, decided by the preset, for that call only', () => {
    for (const name of ['relaxed', 'balanced', 'strict'] as const) {
      expect(decide(input({ preset: PRESETS[name], reg: reg(TOOLS.get_balance), findings: [ECHO] }))).toMatchObject({ outcome: 'ask', decidedBy: 'preset', reason: ECHO.reason });
    }
  });
  it('rules, site settings and grants apply to it as to any ask', () => {
    const base = { reg: reg(TOOLS.get_balance), findings: [ECHO] };
    expect(decide(input({ ...base, userRules: [rule({ tool: 'get_balance', action: 'allow' })] }))).toMatchObject({ outcome: 'allow', decidedBy: 'user-rule' });
    expect(decide(input({ ...base, siteAction: 'allow' }))).toMatchObject({ outcome: 'allow', decidedBy: 'site-list' });
    expect(decide(input({ ...base, grants: new Set([`${SITE}|get_balance`]) }))).toMatchObject({ outcome: 'allow', decidedBy: 'session-grant' });
    expect(decide(input({ ...base, siteAction: 'block' }))).toMatchObject({ outcome: 'block', decidedBy: 'site-list' });
  });
});

describe('decide: the organization policy (milestone 3, Task 4)', () => {
  const UNREAD: Finding = { kind: 'incomplete-input', reason: 'the arguments could not be read, so they were not checked' };
  const ECHO: Finding = { kind: 'canary-echo', reason: 'the call repeats a marker' };
  const GRANT = new Set([`${SITE}|transfer_funds`]);
  const POLICY_BLOCK = { outcome: 'block', decidedBy: 'policy', reason: GREY_DENY_REASON } as const;
  const deny = (p: Partial<DecisionInput> = {}) => decide(input({ greyCaseAction: 'deny', ...p }));
  const locked = (p: Partial<DecisionInput> = {}) => decide(input({ userOverride: false, ...p }));
  const clean = { reg: reg(TOOLS.get_balance), args: {} };

  it('deny turns a preset ask into a policy block', () => {
    expect(deny({ findings: [CONSEQ] })).toEqual({ ...POLICY_BLOCK, findings: [CONSEQ] });
  });

  it('deny turns a managed ask rule into a block', () => {
    expect(deny({ managedRules: [{ site: '*', tool: '*', action: 'ask' }], ...clean })).toMatchObject(POLICY_BLOCK);
  });

  it('deny turns a user ask rule and a site ask into a block', () => {
    expect(deny({ userRules: [{ site: '*', tool: '*', action: 'ask' }], ...clean })).toMatchObject(POLICY_BLOCK);
    expect(deny({ siteAction: 'ask', ...clean })).toMatchObject(POLICY_BLOCK);
  });

  it('deny ignores an earlier grant', () => {
    expect(deny({ findings: [CONSEQ], grants: GRANT })).toMatchObject(POLICY_BLOCK);
  });

  it('deny leaves allow and block alone', () => {
    expect(deny(clean)).toMatchObject({ outcome: 'allow', decidedBy: 'preset' });
    expect(deny({ findings: [TAINT] })).toMatchObject({ outcome: 'block', decidedBy: 'preset', reason: TAINT.reason });
    expect(deny({ findings: [CONSEQ], userRules: [{ site: '*', tool: '*', action: 'allow' }] })).toMatchObject({ outcome: 'allow', decidedBy: 'user-rule' });
    expect(deny({ findings: [CONSEQ], siteAction: 'allow' })).toMatchObject({ outcome: 'allow', decidedBy: 'site-list' });
  });

  it('deny blocks unread input', () => {
    expect(deny({ findings: [UNREAD], args: null, userRules: [{ site: '*', tool: '*', action: 'allow' }] })).toMatchObject(POLICY_BLOCK);
    expect(deny({ findings: [UNREAD], args: null })).toMatchObject(POLICY_BLOCK);
  });

  it('deny blocks a canary echo', () => {
    expect(deny({ ...clean, findings: [ECHO] })).toMatchObject(POLICY_BLOCK);
  });

  it('first-party is untouched by deny', () => {
    expect(deny({ caller: 'page-first-party', findings: [CONSEQ] })).toMatchObject({ outcome: 'allow', decidedBy: 'first-party' });
    expect(decide(input({ caller: 'page-first-party', findings: [CONSEQ], greyCaseAction: 'deny', userOverride: false }))).toMatchObject({ outcome: 'allow', decidedBy: 'first-party' });
  });

  it('a decoy block stays the decoy block under deny', () => {
    const DECOY: Finding = { kind: 'decoy-called', reason: 'decoy' };
    expect(deny({ findings: [DECOY] })).toMatchObject({ outcome: 'block', decidedBy: 'decoy' });
  });

  it('allow rule cannot loosen under disableUserOverride', () => {
    // E3: the note is a flag for the log, never part of the reason the caller gets.
    expect(locked({ userRules: [{ site: '*', tool: '*', action: 'allow' }], findings: [CONSEQ] })).toEqual({ outcome: 'ask', decidedBy: 'preset', reason: CONSEQ.reason, findings: [CONSEQ], setAside: true });
    expect(loggedReason(locked({ userRules: [{ site: '*', tool: '*', action: 'allow' }], findings: [CONSEQ] }))).toBe(`${CONSEQ.reason}; ${USER_OVERRIDE_NOTE}`);
    expect(loggedReason({ reason: 'r' })).toBe('r');
    expect(locked({ userRules: [{ site: '*', tool: '*', action: 'allow' }], findings: [TAINT] })).toMatchObject({ outcome: 'block', decidedBy: 'preset' });
  });

  it('a stricter user rule still applies', () => {
    expect(locked({ ...clean, userRules: [{ site: '*', tool: '*', action: 'block', note: 'mine' }] })).toEqual({ outcome: 'block', decidedBy: 'user-rule', reason: 'mine', findings: [] });
    expect(locked({ ...clean, userRules: [{ site: '*', tool: '*', action: 'ask' }] })).toMatchObject({ outcome: 'ask', decidedBy: 'user-rule' });
  });

  it('a user rule as strict as the protection level leaves the protection level as the decider', () => {
    expect(locked({ findings: [CONSEQ], userRules: [{ site: '*', tool: '*', action: 'ask' }] })).toMatchObject({ outcome: 'ask', decidedBy: 'preset' });
  });

  it('site allow is ignored under disableUserOverride', () => {
    expect(locked({ findings: [CONSEQ], siteAction: 'allow' })).toMatchObject({ outcome: 'ask', decidedBy: 'preset' });
  });

  it('site block still blocks, and site ask still asks', () => {
    expect(locked({ ...clean, siteAction: 'block' })).toMatchObject({ outcome: 'block', decidedBy: 'site-list' });
    expect(locked({ ...clean, siteAction: 'ask' })).toMatchObject({ outcome: 'ask', decidedBy: 'site-list' });
  });

  it('a user ask rule does not undo a site block under disableUserOverride', () => {
    expect(locked({ ...clean, siteAction: 'block', userRules: [{ site: '*', tool: '*', action: 'ask' }] })).toMatchObject({ outcome: 'block', decidedBy: 'site-list' });
  });

  it('a managed rule still decides under disableUserOverride (the person is not asked to loosen it)', () => {
    expect(locked({ findings: [TAINT], managedRules: [{ site: '*', tool: '*', action: 'allow', note: 'org' }], userRules: [{ site: '*', tool: '*', action: 'block' }] })).toMatchObject({
      outcome: 'allow',
      decidedBy: 'managed-rule',
    });
  });

  it('session grants do not answer an ask under disableUserOverride', () => {
    expect(locked({ findings: [CONSEQ], grants: GRANT })).toMatchObject({ outcome: 'ask', decidedBy: 'preset' });
  });

  it('ruleSite is used for rule matching', () => {
    const d = decide(input({ site: 'opaque:d1', ruleSite: 'example.test', ...clean, managedRules: [{ site: 'example.test', tool: '*', action: 'block' }] }));
    expect(d).toMatchObject({ outcome: 'block', decidedBy: 'managed-rule' });
    const u = decide(input({ site: 'opaque:d1', ruleSite: 'example.test', ...clean, userRules: [{ site: 'example.test', tool: '*', action: 'block' }] }));
    expect(u).toMatchObject({ outcome: 'block', decidedBy: 'user-rule' });
  });

  it('ruleSite does not change the grant key (grants stay keyed on the site)', () => {
    const d = decide(input({ site: 'opaque:d1', ruleSite: 'example.test', findings: [CONSEQ], grants: new Set(['example.test|transfer_funds']) }));
    expect(d).toMatchObject({ outcome: 'ask', decidedBy: 'preset' });
  });

  it('without ruleSite an opaque site matches only wide globs', () => {
    const block = (site: string) => decide(input({ site: 'opaque:d1', ...clean, managedRules: [{ site, tool: '*', action: 'block' }] }));
    expect(block('*')).toMatchObject({ outcome: 'block', decidedBy: 'managed-rule' });
    expect(block('example.test')).toMatchObject({ outcome: 'allow', decidedBy: 'preset' });
  });
});
