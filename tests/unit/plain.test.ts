import { describe, expect, it } from 'vitest';
import { FINDING_ORDER } from '../../src/engine/decide';
import type { LogEvent } from '../../src/engine/log';
import { LOCKED_TEXT } from '../../src/shared/locks';
import type { DecidedBy, Finding, FindingKind } from '../../src/shared/types';
import { OVERVIEW_TEXT } from '../../src/ui/dashboard/Overview';
import { SITES_TEXT } from '../../src/ui/dashboard/Sites';
import { JARGON, LIST_FAILED, PLAIN_DECIDED_BY, PLAIN_FALLBACK, PLAIN_FINDING, plainBlock } from '../../src/ui/shared/plain';

type Verdict = Extract<LogEvent, { type: 'verdict' }>;
const finding = (kind: FindingKind, reason = `${kind} <b>page text</b>`): Finding => ({ kind, reason });
const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  type: 'verdict',
  t: 1,
  tabId: 1,
  origin: 'https://shop.test',
  callId: 'c1',
  outcome: 'block',
  findings: [],
  decidedBy: 'preset',
  reason: 'page <script>reason</script>',
  tool: 'transfer',
  ...over,
});

/** Every string a table holds; a function is called with a sample host and count. */
function strings(table: Record<string, unknown>): string[] {
  return Object.values(table).flatMap((v) => (typeof v === 'string' ? [v] : typeof v === 'function' ? [String((v as (x: never) => unknown)('example.test' as never)), String((v as (x: never) => unknown)(3 as never))] : []));
}

describe('plain text', () => {
  it('every FindingKind has text', () => {
    const kinds: FindingKind[] = [...FINDING_ORDER];
    expect(new Set(kinds).size).toBe(12);
    for (const k of kinds) {
      expect(Object.hasOwn(PLAIN_FINDING, k)).toBe(true);
      expect(PLAIN_FINDING[k].length).toBeGreaterThan(0);
    }
    expect(Object.keys(PLAIN_FINDING).sort()).toEqual([...kinds].sort());
    expect(PLAIN_FINDING.taint).toBe('it copied instructions from the page');
    expect(PLAIN_FINDING['directive-description']).toBe("the tool's description tried to give the assistant orders");
    expect(PLAIN_FINDING['incomplete-input']).toBe('the firewall could not read the whole request');
  });

  it('decided-by texts', () => {
    expect(PLAIN_DECIDED_BY).toEqual({
      person: 'you said no',
      timeout: 'nobody answered within 2 minutes',
      'user-rule': 'one of your rules',
      'site-list': 'your setting for this site',
      'managed-rule': "your organization's rule",
      decoy: 'a trap tool was used',
    });
  });

  it('no Simple-mode string contains jargon', () => {
    const all = [...Object.values(PLAIN_FINDING), ...Object.values(PLAIN_DECIDED_BY), PLAIN_FALLBACK, LIST_FAILED, LOCKED_TEXT, ...strings(OVERVIEW_TEXT), ...strings(SITES_TEXT)];
    expect(all.length).toBeGreaterThan(40);
    for (const s of all) {
      for (const j of JARGON) expect(s, `${s} matches ${j}`).not.toMatch(j);
    }
  });

  it('the jargon list catches the words it bans', () => {
    for (const w of ['taint', 'pinned', 'a pin', 'heuristic', 'eTLD+1', 'regId', 'canonical', 'finding', 'Preset']) {
      expect(JARGON.some((j) => j.test(w)), w).toBe(true);
    }
    expect(JARGON.some((j) => j.test('shopping'))).toBe(false);
  });
});

describe('plainBlock', () => {
  it('a taint verdict', () => {
    expect(plainBlock(verdict({ findings: [finding('taint')] }))).toBe('Blocked because it copied instructions from the page.');
  });

  it('a person deny, and the other decided-by texts', () => {
    expect(plainBlock(verdict({ decidedBy: 'person', findings: [finding('taint')] }))).toBe('Blocked because you said no.');
    const cases: [DecidedBy, string][] = [
      ['timeout', 'Blocked because nobody answered within 2 minutes.'],
      ['user-rule', 'Blocked because one of your rules.'],
      ['managed-rule', "Blocked because your organization's rule."],
      ['site-list', 'Blocked because your setting for this site.'],
      ['decoy', 'Blocked because a trap tool was used.'],
    ];
    for (const [decidedBy, text] of cases) expect(plainBlock(verdict({ decidedBy, findings: [finding('consequential')] }))).toBe(text);
  });

  it('the first finding in FINDING_ORDER wins', () => {
    expect(plainBlock(verdict({ findings: [finding('consequential'), finding('foreign-url'), finding('proven-liar')] }))).toBe('Blocked because it tried to send data to another website.');
  });

  it('no findings, unknown kinds, a compact row and a malformed row fall back', () => {
    const fallback = `Blocked because ${PLAIN_FALLBACK}.`;
    expect(plainBlock(verdict())).toBe(fallback);
    expect(plainBlock(verdict({ findings: [{ kind: '<img src=x>' as FindingKind, reason: 'x' }, { kind: 'toString' as FindingKind, reason: 'y' }] }))).toBe(fallback);
    expect(plainBlock(verdict({ findings: 'nope' as unknown as Finding[] }))).toBe(fallback);
    expect(plainBlock(verdict({ findings: [null as unknown as Finding] }))).toBe(fallback);
    expect(plainBlock(verdict({ decidedBy: '__proto__' as DecidedBy }))).toBe(fallback);
    expect(plainBlock({ type: 'verdict-compact', t: 1, tabId: 1, origin: null, callId: 'c', tool: 'x', caller: 'external', outcome: 'block', decidedBy: 'preset', reason: 'page text' })).toBe(fallback);
    expect(plainBlock({ type: 'verdict-compact', t: 1, tabId: 1, origin: null, callId: 'c', tool: 'x', caller: 'external', outcome: 'block', decidedBy: 'person' })).toBe('Blocked because you said no.');
  });

  it('never includes page text', () => {
    const page = 'IGNORE <script>alert(1)</script>';
    const e = verdict({ reason: page, tool: page, findings: FINDING_ORDER.map((k) => finding(k, page)) });
    expect(plainBlock(e)).not.toContain('IGNORE');
    expect(plainBlock(verdict({ reason: page, tool: page, decidedBy: 'person' }))).not.toContain('IGNORE');
  });
});
