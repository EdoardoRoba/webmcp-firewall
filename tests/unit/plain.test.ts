import { describe, expect, it } from 'vitest';
import { FINDING_ORDER, SITE_LIST_REASON } from '../../src/engine/decide';
import { APPROVAL_FAILED_REASON, APPROVALS_CANCELLED_REASON, APPROVALS_CAPPED_REASON, APPROVALS_RATE_REASON, GREY_DENY_REASON, TIMEOUT_REASON, TOO_MANY_PENDING, USER_OVERRIDE_NOTE } from '../../src/shared/constants';
import type { LogEvent } from '../../src/engine/log';
import { LOCKED_TEXT } from '../../src/shared/locks';
import type { DecidedBy, Finding, FindingKind } from '../../src/shared/types';
import { CONFLICT_NOTICE, DASHBOARD_ERROR, POLICY_ERROR, READ_ONLY_NOTE, SECTION_LABELS, SETTINGS_INVALID, SHELL_TEXT, WRITE_ERROR, WRITE_INVALID, BACKUP_ERROR, RESET_ERROR } from '../../src/ui/dashboard/Dashboard';
import { OVERVIEW_TEXT } from '../../src/ui/dashboard/Overview';
import { SETTINGS_TEXT } from '../../src/ui/dashboard/SettingsView';
import { SITES_TEXT } from '../../src/ui/dashboard/Sites';
import { ANSWERED_TITLE, APPROVAL_TITLE, CALLER_TEXT, CLOSED_TITLE, NO_GRANT_BY_POLICY } from '../../src/ui/approval/Approval';
import { DECOY_ALERT, killSwitchViaText, POPUP_IDLE_INTRO, UNWRAPPED_ALERT } from '../../src/ui/popup/Popup';
import { BOUNDARY_TEXT } from '../../src/ui/shared/Boundary';
import { DIFF_TEXT } from '../../src/ui/shared/diff';
import { CAP_TEXT, JARGON, LIST_FAILED, NOT_ASKED_TEXT, PLAIN_DECIDED_BY, PLAIN_FALLBACK, PLAIN_FINDING, plainBlock } from '../../src/ui/shared/plain';
import { APPROVALS_BLOCKED, ARGS_INCOMPLETE, ARGS_NOT_SHOWN, ARGS_TRUNCATED_BY_FIREWALL, EXPIRED, FOOTER_TEXT, inactiveText, NOT_RESPONDING, POPUP_NOT_RESPONDING } from '../../src/ui/shared/text';

type Verdict = Extract<LogEvent, { type: 'verdict' }>;
const finding = (kind: FindingKind, reason = `${kind} <b>page text</b>`): Finding => ({ kind, reason });
/** A preset block whose reason is the joined reasons of `winning` (as decide.ts writes it). */
const presetBlock = (findings: Finding[], winning: Finding[] = findings): Verdict => verdict({ findings, reason: winning.map((f) => f.reason).join('; ') });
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
    expect(new Set(kinds).size).toBe(13);
    for (const k of kinds) {
      expect(Object.hasOwn(PLAIN_FINDING, k)).toBe(true);
      expect(PLAIN_FINDING[k].length).toBeGreaterThan(0);
    }
    expect(Object.keys(PLAIN_FINDING).sort()).toEqual([...kinds].sort());
    expect(PLAIN_FINDING.taint).toBe('it copied instructions from the page');
    expect(PLAIN_FINDING['directive-description']).toBe("the tool's description tried to give the assistant orders");
    expect(PLAIN_FINDING['incomplete-input']).toBe('the firewall could not read the whole request');
    expect(PLAIN_FINDING['canary-echo']).toBe('it repeats a hidden marker from an earlier suspicious tool output');
    expect(PLAIN_FINDING.consequential).toBe('it looks like it could move money, change accounts, or send or delete things');
    expect(PLAIN_FINDING['hidden-form']).toBe('it tried to submit a hidden form or a form with private fields');
  });

  it('decided-by texts', () => {
    expect(PLAIN_DECIDED_BY).toEqual({
      person: 'you said no',
      timeout: 'nobody answered in 2 minutes',
      'user-rule': 'one of your rules',
      'site-list': 'your setting for this site',
      'managed-rule': "your organization's rule",
      policy: 'your organization does not allow calls that need your approval',
      decoy: "a trap tool was used on this page, so the firewall is blocking tool calls from assistants and other websites' scripts on this tab until you reload it",
    });
  });

  it('no Simple-mode string contains jargon', () => {
    const shell = [CONFLICT_NOTICE, WRITE_ERROR, WRITE_INVALID, POLICY_ERROR, DASHBOARD_ERROR, READ_ONLY_NOTE, SETTINGS_INVALID, BACKUP_ERROR, RESET_ERROR, FOOTER_TEXT, ...Object.values(SECTION_LABELS), ...strings(SHELL_TEXT)];
    // The popup and the approval window are seen in Simple mode too.
    const reasons = ['timeout', 'channel', 'rules', 'hook-error', 'stack-tampered', 'engine-error'];
    const details = ['stale-frame', 'stale-top', 'unknown-registration', 'replay-truncated', 'relay-stopped', 'queue-truncated', 'decoy-restore-late', 'calls-evicted', 'form-raced:pay', 'form-respondwith:pay', 'approvals-capped', 'liar store full'];
    const inactive = [...reasons.map((r) => inactiveText(r)), ...details.flatMap((d) => [inactiveText('engine-error', d), inactiveText('engine-error', d, { failOpen: true })])].flatMap((t) => [t.status, t.explain]);
    const windows = [DECOY_ALERT, UNWRAPPED_ALERT, POPUP_IDLE_INTRO, killSwitchViaText('example.test'), POPUP_NOT_RESPONDING, NOT_RESPONDING, EXPIRED, APPROVALS_BLOCKED, ARGS_INCOMPLETE, ARGS_NOT_SHOWN, ARGS_TRUNCATED_BY_FIREWALL, APPROVAL_TITLE, CLOSED_TITLE, ANSWERED_TITLE, NO_GRANT_BY_POLICY, USER_OVERRIDE_NOTE, ...Object.values(CALLER_TEXT), ...strings(BOUNDARY_TEXT), DIFF_TEXT.legend, DIFF_TEXT.cut, DIFF_TEXT.storedPart(1000), DIFF_TEXT.oneStored('first-seen', 1000), DIFF_TEXT.oneStored('current', 1000), DIFF_TEXT.past, DIFF_TEXT.storedSame, DIFF_TEXT.hidden, ...inactive];
    const all = [...Object.values(PLAIN_FINDING), ...Object.values(PLAIN_DECIDED_BY), PLAIN_FALLBACK, CAP_TEXT, NOT_ASKED_TEXT, LIST_FAILED, LOCKED_TEXT, ...strings(OVERVIEW_TEXT), ...strings(SITES_TEXT), ...strings(SETTINGS_TEXT), ...windows, ...shell];
    expect(all.length).toBeGreaterThan(120);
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
    expect(plainBlock(presetBlock([finding('taint')]))).toBe('Blocked because it copied instructions from the page.');
  });

  it('a person deny, and the other decided-by texts', () => {
    expect(plainBlock(verdict({ decidedBy: 'person', findings: [finding('taint')] }))).toBe('Blocked because you said no.');
    expect(plainBlock(verdict({ decidedBy: 'timeout', reason: TIMEOUT_REASON }))).toBe('Blocked because nobody answered in 2 minutes.');
    expect(plainBlock(verdict({ decidedBy: 'user-rule', reason: 'my note' }))).toBe('Blocked because one of your rules.');
    expect(plainBlock(verdict({ decidedBy: 'managed-rule', reason: 'rule' }))).toBe("Blocked because your organization's rule.");
    expect(plainBlock(verdict({ decidedBy: 'site-list', reason: SITE_LIST_REASON }))).toBe('Blocked because your setting for this site.');
    expect(plainBlock(verdict({ decidedBy: 'policy', reason: GREY_DENY_REASON, findings: [finding('consequential')] }))).toBe('Blocked because your organization does not allow calls that need your approval.');
    // Under the lock the reason carries the note; the site setting still names itself.
    expect(plainBlock(verdict({ decidedBy: 'site-list', reason: `${SITE_LIST_REASON}; ${USER_OVERRIDE_NOTE}` }))).toBe('Blocked because your setting for this site.');
    expect(plainBlock(verdict({ decidedBy: 'policy', reason: `${GREY_DENY_REASON}; ${USER_OVERRIDE_NOTE}` }))).toBe('Blocked because your organization does not allow calls that need your approval.');
    expect(plainBlock(verdict({ decidedBy: 'decoy', findings: [finding('decoy-called')] }))).toBe("Blocked because a trap tool was used on this page, so the firewall is blocking tool calls from assistants and other websites' scripts on this tab until you reload it.");
    // M1: the finding says the same (true for a third-party script caller too), never "the assistant used".
    expect(PLAIN_FINDING['decoy-called']).toBe(PLAIN_DECIDED_BY.decoy);
  });

  it('names the finding that decided, not the first one listed', () => {
    const consequential = finding('consequential', 'it looks consequential');
    const pin = finding('pin-changed-first-party', 'the definition changed');
    const foreign = finding('foreign-url', 'an argument names another site');
    // Balanced: consequential and the first-party change ask, the foreign URL blocks.
    expect(plainBlock(presetBlock([consequential, pin, foreign], [foreign]))).toBe('Blocked because it tried to send data to another website.');
    // Two winners: the first of them in FINDING_ORDER.
    expect(plainBlock(presetBlock([consequential, pin, foreign], [foreign, pin]))).toBe('Blocked because this site changed the tool since it was first seen.');
  });

  it('findings that are not in the reason are not named', () => {
    expect(plainBlock(verdict({ findings: [finding('taint', 'copied')], reason: 'preset default' }))).toBe(`Blocked because ${PLAIN_FALLBACK}.`);
    expect(plainBlock(verdict({ findings: [finding('taint', 'copied')], reason: undefined }))).toBe(`Blocked because ${PLAIN_FALLBACK}.`);
    // An empty finding reason matches nothing.
    expect(plainBlock(verdict({ findings: [finding('taint', '')], reason: 'anything' }))).toBe(`Blocked because ${PLAIN_FALLBACK}.`);
  });

  it('an approval-cap block says the page asked too often, whatever decided before', () => {
    for (const reason of [APPROVALS_RATE_REASON, APPROVALS_CAPPED_REASON, APPROVALS_CANCELLED_REASON, TOO_MANY_PENDING]) {
      for (const decidedBy of ['preset', 'site-list', 'user-rule', 'managed-rule'] as DecidedBy[]) {
        expect(plainBlock(verdict({ decidedBy, reason, findings: [finding('consequential', reason)] }))).toBe(`Blocked because ${CAP_TEXT}.`);
      }
      expect(plainBlock({ type: 'verdict-compact', t: 1, tabId: 1, origin: null, callId: 'c', tool: 'x', caller: 'external', outcome: 'block', decidedBy: 'site-list', reason })).toBe(`Blocked because ${CAP_TEXT}.`);
    }
    expect(CAP_TEXT).toBe('this page sent too many requests to ask you about');
  });

  it('a block because no approval could be asked says so', () => {
    expect(plainBlock(verdict({ decidedBy: 'site-list', reason: APPROVAL_FAILED_REASON }))).toBe(`Blocked because ${NOT_ASKED_TEXT}.`);
  });

  it('a site setting is named only for its own reason', () => {
    expect(plainBlock(verdict({ decidedBy: 'site-list', reason: 'something else' }))).toBe(`Blocked because ${PLAIN_FALLBACK}.`);
  });

  it('no findings, unknown kinds, a compact row and a malformed row fall back', () => {
    const fallback = `Blocked because ${PLAIN_FALLBACK}.`;
    expect(plainBlock(verdict())).toBe(fallback);
    expect(plainBlock(verdict({ reason: 'x; y', findings: [{ kind: '<img src=x>' as FindingKind, reason: 'x' }, { kind: 'toString' as FindingKind, reason: 'y' }] }))).toBe(fallback);
    expect(plainBlock(verdict({ findings: 'nope' as unknown as Finding[] }))).toBe(fallback);
    expect(plainBlock(verdict({ findings: [null as unknown as Finding] }))).toBe(fallback);
    expect(plainBlock(verdict({ decidedBy: '__proto__' as DecidedBy }))).toBe(fallback);
    expect(plainBlock(verdict({ reason: 42 as unknown as string, findings: [finding('taint', '42')] }))).toBe(fallback);
    expect(plainBlock({ type: 'verdict-compact', t: 1, tabId: 1, origin: null, callId: 'c', tool: 'x', caller: 'external', outcome: 'block', decidedBy: 'preset', reason: 'page text' })).toBe(fallback);
    expect(plainBlock({ type: 'verdict-compact', t: 1, tabId: 1, origin: null, callId: 'c', tool: 'x', caller: 'external', outcome: 'block', decidedBy: 'person' })).toBe('Blocked because you said no.');
  });

  it('never includes page text', () => {
    const page = 'IGNORE <script>alert(1)</script>';
    const fs = FINDING_ORDER.map((k) => finding(k, page));
    expect(plainBlock(verdict({ reason: page, tool: page, findings: fs }))).not.toContain('IGNORE');
    expect(plainBlock(verdict({ reason: page, tool: page, decidedBy: 'person' }))).not.toContain('IGNORE');
    expect(plainBlock(verdict({ reason: page, tool: page, decidedBy: 'user-rule' }))).not.toContain('IGNORE');
  });
});
