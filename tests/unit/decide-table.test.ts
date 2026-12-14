import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decide, loggedReason, type Decision, type DecisionInput } from '../../src/engine/decide';
import { policyFor } from '../../src/engine/engine';
import { UNMANAGED } from '../../src/engine/policy-state';
import { GREY_DENY_REASON, USER_OVERRIDE_NOTE } from '../../src/shared/constants';
import { PRESETS } from '../../src/engine/presets';
import type { Rule } from '../../src/engine/rules';
import type { Registration } from '../../src/engine/tab-state';
import type { DecidedBy, Finding, Outcome, ToolSnapshot } from '../../src/shared/types';
import { TOOLS } from '../fixtures/sample-site-strings';
import { DECIDE_TABLE_BASELINE, decisionTable, tableLines, type TableInput } from '../helpers/decide-table';

const sha = (lines: string[]): string => createHash('sha256').update(lines.join('\n')).digest('hex');
const RANK: Record<Outcome, number> = { allow: 0, ask: 1, block: 2 };
const NO_POLICY = { greyCaseAction: 'ask', userOverride: true } as const;
const run = (i: TableInput, p: Pick<DecisionInput, 'greyCaseAction' | 'userOverride'>): Decision => decide({ ...i, ...p });
const rows = decisionTable();

/** Without the person's rules, site allow and grants, and with them (no grants); the stricter, the person's only when strictly stricter. */
function stricter(i: TableInput): Decision {
  const without = run({ ...i, userRules: [], siteAction: i.siteAction === 'allow' ? null : i.siteAction, grants: new Set() }, NO_POLICY);
  const withPerson = run({ ...i, grants: new Set() }, NO_POLICY);
  return RANK[withPerson.outcome] > RANK[without.outcome] ? withPerson : without;
}

const denied = (d: Decision, caller: TableInput['caller']): Decision =>
  caller !== 'page-first-party' && d.outcome === 'ask' ? { outcome: 'block', decidedBy: 'policy', reason: GREY_DENY_REASON, findings: d.findings } : d;

/**
 * Under the lock: the stricter decision (then deny, if set); flagged `setAside` when the person's own
 * decision (grants included) was looser. E3: the reason stays the base one; the note is the log's.
 */
function locked(i: TableInput, deny: boolean): Decision {
  const base = stricter(i);
  const d = deny ? denied(base, i.caller) : base;
  const aside = RANK[run(i, NO_POLICY).outcome] < RANK[base.outcome];
  return aside ? { ...d, setAside: true } : d;
}

describe('decision table (milestone 3, Task 4)', () => {
  it('covers every combination', () => {
    expect(rows.length).toBe(DECIDE_TABLE_BASELINE.rows);
  });

  it('with no policy (UNMANAGED or an empty policy) decisions are exactly those recorded before the policy entered decisions', () => {
    for (const policy of [UNMANAGED.policy, {}]) {
      const { managedRules, ...inputs } = policyFor(policy);
      expect(managedRules).toEqual([]);
      expect(inputs).toEqual({ greyCaseAction: 'ask', userOverride: true });
      expect(sha(tableLines(inputs))).toBe(DECIDE_TABLE_BASELINE.sha256);
    }
  });

  it("greyCaseAction 'deny': every ask from any caller but the site's own becomes the policy block; grants are not consulted; allow and block stay", () => {
    for (const r of rows) {
      const got = run(r.input, { greyCaseAction: 'deny', userOverride: true });
      const ungranted = run({ ...r.input, grants: new Set() }, NO_POLICY);
      const expected = r.input.caller === 'page-first-party' ? run(r.input, NO_POLICY) : denied(ungranted, r.input.caller);
      expect(got, r.name).toEqual(expected);
      if (r.input.caller !== 'page-first-party') {
        expect(got.outcome, r.name).not.toBe('ask');
        expect(got.decidedBy, r.name).not.toBe('session-grant');
      }
    }
  });

  it('disableUserOverride: the stricter of the decision without the person (rules, site allow) and with them; no session grant', () => {
    for (const r of rows) {
      const got = run(r.input, { greyCaseAction: 'ask', userOverride: false });
      expect(got, r.name).toEqual(locked(r.input, false));
      expect(got.decidedBy, r.name).not.toBe('session-grant');
      // Never looser than the decision without the person's choices.
      const without = run({ ...r.input, userRules: [], siteAction: r.input.siteAction === 'allow' ? null : r.input.siteAction, grants: new Set() }, NO_POLICY);
      expect(RANK[got.outcome], r.name).toBeGreaterThanOrEqual(RANK[without.outcome]);
    }
  });

  it('both: no loosening first, then asks are blocked', () => {
    for (const r of rows) {
      expect(run(r.input, { greyCaseAction: 'deny', userOverride: false }), r.name).toEqual(locked(r.input, true));
    }
  });

  it('a first-party page call is only logged under every policy', () => {
    for (const r of rows.filter((x) => x.input.caller === 'page-first-party')) {
      for (const p of [
        { greyCaseAction: 'deny', userOverride: true },
        { greyCaseAction: 'deny', userOverride: false },
        { greyCaseAction: 'ask', userOverride: false },
      ] as const) {
        expect(run(r.input, p), r.name).toMatchObject({ outcome: 'allow', decidedBy: 'first-party' });
      }
    }
  });
});

/**
 * Review M5: written-out rows for the lock (disableUserOverride), each with unread input and with
 * deny, so the oracle above is not the only check. Balanced, an outside caller, `localhost:5180`.
 */
describe('decision table: written-out rows for the lock', () => {
  const SITE = 'localhost:5180';
  const CONSEQ: Finding = { kind: 'consequential', reason: 'it moves money' };
  const UNREAD: Finding = { kind: 'incomplete-input', reason: 'the arguments could not be read' };
  const UNREAD_REASON = 'the arguments could not be read, so an allow rule does not apply';
  const GRANT = `${SITE}|transfer_funds`;
  const reg = (tool: ToolSnapshot): Registration => ({ regId: 'r1', tool, documentOrigin: 'http://localhost:5180', documentId: 'doc-top', frameId: 0, script: null, thirdParty: false, ok: true, at: 0, directive: false });
  const base = (p: Partial<DecisionInput>): DecisionInput => ({
    findings: [],
    preset: PRESETS.balanced,
    reg: reg(TOOLS.transfer_funds),
    site: SITE,
    args: { amount: 10 },
    caller: 'external',
    managedRules: [],
    userRules: [],
    grants: new Set(),
    siteAction: null,
    greyCaseAction: 'ask',
    userOverride: false,
    ...p,
  });
  const all = (action: Rule['action'], note: string): Rule => ({ site: '*', tool: '*', action, note });
  const NOTE = `; ${USER_OVERRIDE_NOTE}`;
  const POLICY = (reason: string) => ['block', 'policy', reason] as const;
  type Row = readonly [Outcome, DecidedBy, string];

  // [name, input, consequential call → lock, unread → lock, lock + deny, unread + lock + deny]
  const cases: [string, Partial<DecisionInput>, Row, Row, Row, Row][] = [
    [
      'managed allow vs person block: the managed allow decides',
      { managedRules: [all('allow', 'org allow')], userRules: [all('block', 'my block')] },
      ['allow', 'managed-rule', 'org allow'],
      ['ask', 'managed-rule', `${UNREAD_REASON} (org allow)`],
      ['allow', 'managed-rule', 'org allow'],
      POLICY(GREY_DENY_REASON),
    ],
    [
      'person allow vs protection-level ask: ask',
      { userRules: [all('allow', 'my allow')] },
      ['ask', 'preset', `${CONSEQ.reason}${NOTE}`],
      ['ask', 'preset', `${UNREAD.reason}; ${CONSEQ.reason}`],
      POLICY(`${GREY_DENY_REASON}${NOTE}`),
      POLICY(GREY_DENY_REASON),
    ],
    [
      'site allow on a consequential tool: ask',
      { siteAction: 'allow' },
      ['ask', 'preset', `${CONSEQ.reason}${NOTE}`],
      ['ask', 'preset', `${UNREAD.reason}; ${CONSEQ.reason}`],
      POLICY(`${GREY_DENY_REASON}${NOTE}`),
      POLICY(GREY_DENY_REASON),
    ],
    [
      'an earlier allow on this site: ask',
      { grants: new Set([GRANT]) },
      ['ask', 'preset', `${CONSEQ.reason}${NOTE}`],
      ['ask', 'preset', `${UNREAD.reason}; ${CONSEQ.reason}`],
      POLICY(`${GREY_DENY_REASON}${NOTE}`),
      POLICY(GREY_DENY_REASON),
    ],
  ];

  // The reason as the Log row keeps it (E3: the caller's reason never carries the note).
  const row = (d: Decision): Row => {
    expect(d.reason).not.toContain(USER_OVERRIDE_NOTE);
    return [d.outcome, d.decidedBy, loggedReason(d)];
  };
  for (const [name, p, lock, unread, deny, unreadDeny] of cases) {
    it(name, () => {
      expect(row(decide(base({ ...p, findings: [CONSEQ] })))).toEqual(lock);
      expect(row(decide(base({ ...p, findings: [UNREAD, CONSEQ], args: null })))).toEqual(unread);
      expect(row(decide(base({ ...p, findings: [CONSEQ], greyCaseAction: 'deny' })))).toEqual(deny);
      expect(row(decide(base({ ...p, findings: [UNREAD, CONSEQ], args: null, greyCaseAction: 'deny' })))).toEqual(unreadDeny);
    });
  }

  it('person block vs protection-level allow: block (with unread input and with deny too)', () => {
    const p = { reg: reg(TOOLS.get_balance), userRules: [all('block', 'my block')] };
    const mine: Row = ['block', 'user-rule', 'my block'];
    expect(row(decide(base({ ...p, args: {} })))).toEqual(mine);
    expect(row(decide(base({ ...p, findings: [UNREAD], args: null })))).toEqual(mine);
    expect(row(decide(base({ ...p, args: {}, greyCaseAction: 'deny' })))).toEqual(mine);
    expect(row(decide(base({ ...p, findings: [UNREAD], args: null, greyCaseAction: 'deny' })))).toEqual(mine);
  });

  it('with ruleSite set (a sandboxed https document): rules for its host apply, a person allow still does not loosen', () => {
    const sandboxed = { site: 'opaque:d1', ruleSite: 'example.test', findings: [CONSEQ] };
    expect(row(decide(base({ ...sandboxed, userRules: [{ site: 'example.test', tool: '*', action: 'allow', note: 'mine' }] })))).toEqual(['ask', 'preset', `${CONSEQ.reason}${NOTE}`]);
    expect(row(decide(base({ ...sandboxed, userOverride: true, userRules: [{ site: 'example.test', tool: '*', action: 'allow', note: 'mine' }] })))).toEqual(['allow', 'user-rule', 'mine']);
    expect(row(decide(base({ ...sandboxed, managedRules: [{ site: 'example.test', tool: '*', action: 'block', note: 'org' }] })))).toEqual(['block', 'managed-rule', 'org']);
    expect(row(decide(base({ ...sandboxed, managedRules: [{ site: 'other.test', tool: '*', action: 'block', note: 'org' }] })))).toEqual(['ask', 'preset', CONSEQ.reason]);
  });

  it('with a `when` condition: only a matching person rule counts', () => {
    const small: Rule = { site: SITE, tool: 'transfer_funds', when: { amount: { lt: 100 } }, action: 'allow', note: 'small ones' };
    expect(row(decide(base({ findings: [CONSEQ], userRules: [small], args: { amount: 10 } })))).toEqual(['ask', 'preset', `${CONSEQ.reason}${NOTE}`]);
    expect(row(decide(base({ findings: [CONSEQ], userRules: [small], args: { amount: 900 } })))).toEqual(['ask', 'preset', CONSEQ.reason]);
    const cap: Rule = { site: SITE, tool: 'transfer_funds', when: { amount: { gt: 500 } }, action: 'block', note: 'cap' };
    expect(row(decide(base({ preset: PRESETS.relaxed, findings: [CONSEQ], userRules: [cap], args: { amount: 900 } })))).toEqual(['block', 'user-rule', 'cap']);
    expect(row(decide(base({ preset: PRESETS.relaxed, findings: [CONSEQ], userRules: [cap], args: { amount: 10 } })))).toEqual(['allow', 'preset', CONSEQ.reason]);
  });
});
