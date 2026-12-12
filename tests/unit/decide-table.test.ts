import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { decide, type Decision, type DecisionInput } from '../../src/engine/decide';
import { policyFor } from '../../src/engine/engine';
import { UNMANAGED } from '../../src/engine/policy-state';
import { GREY_DENY_REASON } from '../../src/shared/constants';
import type { Outcome } from '../../src/shared/types';
import { DECIDE_TABLE_BASELINE, decisionTable, tableLines, type TableInput } from '../helpers/decide-table';

const sha = (lines: string[]): string => createHash('sha256').update(lines.join('\n')).digest('hex');
const RANK: Record<Outcome, number> = { allow: 0, ask: 1, block: 2 };
const NO_POLICY = { greyCaseAction: 'ask', userOverride: true } as const;
const run = (i: TableInput, p: Pick<DecisionInput, 'greyCaseAction' | 'userOverride'>): Decision => decide({ ...i, ...p });
const rows = decisionTable();

/** Without the person's rules, site allow and grants, and with them (no grants); the stricter, the person's only when strictly stricter. */
function noLoosening(i: TableInput): Decision {
  const without = run({ ...i, userRules: [], siteAction: i.siteAction === 'allow' ? null : i.siteAction, grants: new Set() }, NO_POLICY);
  const withPerson = run({ ...i, grants: new Set() }, NO_POLICY);
  return RANK[withPerson.outcome] > RANK[without.outcome] ? withPerson : without;
}

const denied = (d: Decision, caller: TableInput['caller']): Decision =>
  caller !== 'page-first-party' && d.outcome === 'ask' ? { outcome: 'block', decidedBy: 'policy', reason: GREY_DENY_REASON, findings: d.findings } : d;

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
      expect(got, r.name).toEqual(noLoosening(r.input));
      expect(got.decidedBy, r.name).not.toBe('session-grant');
      // Never looser than the decision without the person's choices.
      const without = run({ ...r.input, userRules: [], siteAction: r.input.siteAction === 'allow' ? null : r.input.siteAction, grants: new Set() }, NO_POLICY);
      expect(RANK[got.outcome], r.name).toBeGreaterThanOrEqual(RANK[without.outcome]);
    }
  });

  it('both: no loosening first, then asks are blocked', () => {
    for (const r of rows) {
      expect(run(r.input, { greyCaseAction: 'deny', userOverride: false }), r.name).toEqual(denied(noLoosening(r.input), r.input.caller));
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
