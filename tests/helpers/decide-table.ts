/**
 * The full decision table for `decide` (milestone 3, Task 4): caller kinds x protection levels x
 * tool kinds x finding sets x rule kinds x the person's site setting x a session grant. Every
 * combination, in a fixed order. `tests/unit/decide-table.test.ts` checks that with no policy field
 * set the decisions are exactly those recorded before the policy entered decisions
 * (`DECIDE_TABLE_BASELINE`), and that each policy field changes them only as stated.
 */
import { decide, type Decision, type DecisionInput } from '../../src/engine/decide';
import { PRESETS } from '../../src/engine/presets';
import type { Rule } from '../../src/engine/rules';
import type { Registration } from '../../src/engine/tab-state';
import type { CallerKind, Finding, PresetName, ToolSnapshot } from '../../src/shared/types';
import type { SiteAction } from '../../src/engine/settings';
import { TOOLS } from '../fixtures/sample-site-strings';

export const TABLE_SITE = 'localhost:5180';

const CONSEQ: Finding = { kind: 'consequential', reason: 'it moves money' };
const TAINT: Finding = { kind: 'taint', reason: 'arguments copied from instructions in a tool output' };
const ECHO: Finding = { kind: 'canary-echo', reason: 'the call repeats a marker from an earlier suspicious output' };
const UNREAD: Finding = { kind: 'incomplete-input', reason: 'the arguments could not be read, so they were not checked' };
const DECOY: Finding = { kind: 'decoy-called', reason: 'a trap tool was called on this tab' };

export const TABLE_CALLERS: readonly CallerKind[] = ['external', 'page-third-party', 'page-first-party'];
export const TABLE_PRESETS: readonly PresetName[] = ['relaxed', 'balanced', 'strict'];
const TOOL_KINDS: Record<string, ToolSnapshot> = { 'read-only': TOOLS.get_balance, write: TOOLS.add_payee, consequential: TOOLS.transfer_funds };
const FINDING_SETS: Record<string, Finding[]> = {
  none: [],
  consequential: [CONSEQ],
  taint: [TAINT],
  'canary-echo': [ECHO],
  unread: [UNREAD],
  'unread+consequential': [UNREAD, CONSEQ],
  decoy: [DECOY],
};
const any = (action: Rule['action'], note?: string): Rule => ({ site: TABLE_SITE, tool: '*', action, ...(note === undefined ? {} : { note }) });
const RULE_KINDS: Record<string, { managedRules: Rule[]; userRules: Rule[] }> = {
  none: { managedRules: [], userRules: [] },
  'managed allow': { managedRules: [any('allow', 'org allow')], userRules: [] },
  'managed ask': { managedRules: [any('ask', 'org ask')], userRules: [] },
  'managed block': { managedRules: [any('block', 'org block')], userRules: [] },
  'user allow': { managedRules: [], userRules: [any('allow', 'my allow')] },
  'user ask': { managedRules: [], userRules: [any('ask', 'my ask')] },
  'user block': { managedRules: [], userRules: [any('block', 'my block')] },
  'managed allow + user block': { managedRules: [any('allow', 'org allow')], userRules: [any('block', 'my block')] },
  'user rule for another site': { managedRules: [], userRules: [{ site: 'other.test', tool: '*', action: 'allow' }] },
};
const SITE_ACTIONS: readonly (SiteAction | null)[] = [null, 'allow', 'ask', 'block'];

function reg(tool: ToolSnapshot): Registration {
  return { regId: 'r1', tool, documentOrigin: 'http://localhost:5180', documentId: 'doc-top', frameId: 0, script: null, thirdParty: false, ok: true, at: 0, directive: false };
}

/** The inputs the person and the page give; the policy's own inputs are added by the caller. */
export type TableInput = Omit<DecisionInput, 'greyCaseAction' | 'userOverride' | 'ruleSite'>;
export interface TableRow {
  name: string;
  input: TableInput;
}

export function decisionTable(): TableRow[] {
  const rows: TableRow[] = [];
  for (const caller of TABLE_CALLERS)
    for (const preset of TABLE_PRESETS)
      for (const [toolKind, tool] of Object.entries(TOOL_KINDS))
        for (const [findingsName, findings] of Object.entries(FINDING_SETS))
          for (const [ruleKind, rules] of Object.entries(RULE_KINDS))
            for (const siteAction of SITE_ACTIONS)
              for (const granted of [false, true]) {
                const unread = findings.some((f) => f.kind === 'incomplete-input');
                rows.push({
                  name: `${caller} / ${preset} / ${toolKind} / ${findingsName} / ${ruleKind} / site ${siteAction ?? 'none'} / ${granted ? 'granted' : 'no grant'}`,
                  input: {
                    findings: [...findings],
                    preset: PRESETS[preset],
                    reg: reg(tool),
                    site: TABLE_SITE,
                    args: unread ? null : { amount: 10 },
                    caller,
                    ...rules,
                    grants: new Set(granted ? [`${TABLE_SITE}|${tool.name}`] : []),
                    siteAction,
                  },
                });
              }
  return rows;
}

/**
 * SHA-256 of `tableLines({})` joined by newlines, recorded at 2e50ab4 (before the policy entered
 * decisions): 13,608 rows. With no policy field set, decisions must be exactly these.
 */
export const DECIDE_TABLE_BASELINE = { rows: 13_608, sha256: '820d7fec2572bbcd71d402e31833bd5aa6436d9e9b4faf60d2833cfa2ac7628e' };

/** One decision as a short, stable line: outcome, decider, reason. */
export const line = (d: Decision): string => `${d.outcome}|${d.decidedBy}|${d.reason}`;

/** The decisions of the whole table for the given policy inputs, as lines. */
export function tableLines(policy: Partial<Pick<DecisionInput, 'greyCaseAction' | 'userOverride'>>): string[] {
  return decisionTable().map((r) => line(decide({ ...r.input, ...policy } as DecisionInput)));
}
