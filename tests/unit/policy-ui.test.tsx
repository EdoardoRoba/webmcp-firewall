import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { POLICY_FIELD_LABELS, POLICY_FIELDS, POLICY_READ_TEXT } from '../../src/engine/policy';
import { UNMANAGED } from '../../src/engine/policy-state';
import { MAX_HOSTS_SHOWN, POLICY_TEXT, PolicySimple, PolicyView } from '../../src/ui/dashboard/PolicyView';
import { fieldIssues, killSwitchNotApplied, policyBeingRead, policyHasProblem, policyNoneSet, policyNotSaved, policyShown, wholeProblem } from '../../src/ui/shared/policy';
import { JARGON } from '../../src/ui/shared/plain';
import { BEING_READ, BEING_READ_KEPT, BROKEN, EMPTY_KILL_LIST, EMPTY_UNCONFIRMED, KILL_BROKEN_KEPT, KILL_NOT_APPLIED, MANAGED, NEVER_MANAGED_WITH_ISSUE, ONCE_MANAGED, ONLY_FIELD_BROKEN, policyState, READ_FAILED, READ_FAILED_NONE } from '../helpers/policy-states';

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const text = () => root.textContent ?? '';
const field = (f: string) => byId(`policy-field-${f}`)?.querySelector('dd')?.textContent ?? null;

async function mount(node: preact.ComponentChildren) {
  await act(async () => {
    render(<>{node}</>, root);
  });
}

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});
afterEach(() => {
  render(null, root);
  root.remove();
});

describe('PolicyView', () => {
  it('unmanaged shows none (in a browser that was managed); a browser never managed shows nothing at all', async () => {
    await mount(<PolicyView policy={ONCE_MANAGED} />);
    expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.none);
    expect(byId('policy-fields')).toBeNull();
    expect(byId('policy-whole')).toBeNull();
    render(null, root);
    await mount(<PolicyView policy={UNMANAGED} />);
    expect(text()).toBe('');
    render(null, root);
    await mount(<PolicyView policy={NEVER_MANAGED_WITH_ISSUE} />);
    expect(text()).toBe('');
    render(null, root);
    await mount(<PolicyView policy={null} />);
    expect(text()).toBe('');
  });

  it('managed shows each set field', async () => {
    await mount(<PolicyView policy={MANAGED} />);
    expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.managed);
    expect(field('preset')).toBe('Strict');
    expect(field('greyCaseAction')).toBe(POLICY_TEXT.greyDeny);
    expect(field('killSwitchSites')).toBe('example.test');
    for (const f of ['rules', 'decoys', 'logRetentionDays', 'disableUserOverride']) expect(field(f)).toBe('Not set');
    expect(byId('policy-read')!.textContent).toMatch(/^Last read: .+/);
    expect([...root.querySelectorAll('dt')].map((d) => d.textContent)).toEqual(POLICY_FIELDS.map((f) => POLICY_FIELD_LABELS[f]));
    expect(byId('policy-personal-kept')!.textContent).toBe(POLICY_TEXT.personalKept);
    expect(all('policy-issue')).toEqual([]);
  });

  it('the other values in words, and a policy never read says so', async () => {
    const rules = { format: 'webmcp-firewall.rules' as const, version: 1 as const, rules: [{ site: 'a.test', tool: '*', action: 'block' as const }] };
    await mount(<PolicyView policy={policyState({ rules, decoys: true, logRetentionDays: 30, disableUserOverride: false, greyCaseAction: 'ask' }, { readAt: null })} />);
    expect(field('rules')).toBe('1 rule, listed under Rules');
    expect(field('decoys')).toBe('On');
    expect(field('logRetentionDays')).toBe('30');
    expect(field('disableUserOverride')).toBe(POLICY_TEXT.overrideOn);
    expect(field('greyCaseAction')).toBe(POLICY_TEXT.greyAsk);
    expect(byId('policy-read')!.textContent).toBe(POLICY_TEXT.neverRead);
    expect(POLICY_TEXT.rulesCount(3)).toBe('3 rules, listed under Rules');
  });

  it('issues list the kept value, under the field they concern', async () => {
    await mount(<PolicyView policy={BROKEN} />);
    const issues = all('policy-issue');
    expect(issues.map((i) => i.textContent)).toEqual([
      'Could not be used: unknown protection level. The last valid value from this browser session is used instead.',
      'Could not be used: must be a whole number of days from 1 to 365. No earlier valid value is known, so this is not set.',
    ]);
    expect(issues[0]!.closest('[data-testid="policy-field-preset"]')).not.toBeNull();
    expect(issues[1]!.closest('[data-testid="policy-field-logRetentionDays"]')).not.toBeNull();
    expect(byId('policy-whole')).toBeNull();
  });

  it('a whole-policy error is said once, with what it means, and not repeated per field', async () => {
    await mount(<PolicyView policy={READ_FAILED} />);
    const whole = byId('policy-whole')!;
    expect(whole.textContent).toContain(POLICY_TEXT.readError);
    expect(whole.textContent).toContain(POLICY_TEXT.wholeKeptLast);
    expect(byId('policy-whole-reason')!.textContent).toBe('Reason: the policy could not be read: Error: boom');
    expect(all('policy-issue')).toEqual([]);
    expect(field('preset')).toBe('Strict');
    expect(text().split('the policy could not be read').length - 1).toBe(1);
  });

  it('a whole-policy error with nothing kept says the person\'s own settings apply', async () => {
    const p = policyState({}, { managed: false, issues: POLICY_FIELDS.map((f) => ({ field: f, error: 'the policy must be a set of named values (a JSON object)', kept: 'unset' as const })) });
    await mount(<PolicyView policy={p} />);
    expect(byId('policy-whole')!.textContent).toContain(POLICY_TEXT.wholeUnusable);
    expect(byId('policy-whole')!.textContent).toContain(POLICY_TEXT.wholeKeptNone);
    expect(all('policy-issue')).toEqual([]);
  });

  it('the kill-switch list that could not be applied gets its notice', async () => {
    await mount(<PolicyView policy={KILL_NOT_APPLIED} />);
    expect(byId('policy-kill-switch-failed')!.textContent).toBe(`${POLICY_TEXT.killSwitchNotApplied} ${POLICY_TEXT.killSwitchNone}`);
    render(null, root);
    await mount(<PolicyView policy={{ ...KILL_NOT_APPLIED, issues: [{ ...KILL_NOT_APPLIED.issues[0]!, kept: 'last-valid' }] }} />);
    expect(byId('policy-kill-switch-failed')!.textContent).toBe(`${POLICY_TEXT.killSwitchNotApplied} ${POLICY_TEXT.killSwitchKept}`);
  });

  it('a hostile issue text renders as text', async () => {
    const rlo = String.fromCodePoint(0x202e);
    const p = policyState({ preset: 'strict' }, { issues: [{ field: 'preset', error: `<img src=x onerror=alert(1)>${rlo}gnp.exe`, kept: 'last-valid' }] });
    await mount(<PolicyView policy={p} />);
    expect(root.querySelector('img')).toBeNull();
    const issue = byId('policy-issue')!.textContent!;
    expect(issue).toContain('<img src=x onerror=alert(1)>');
    expect(issue).toContain('⟨U+202E⟩');
    expect(issue).not.toContain(rlo);
  });

  it('a long issue text is cut', async () => {
    const p = policyState({ preset: 'strict' }, { issues: [{ field: 'preset', error: 'x'.repeat(5000), kept: 'last-valid' }] });
    await mount(<PolicyView policy={p} />);
    expect(byId('policy-issue')!.textContent!.length).toBeLessThan(400);
  });

  it('150 hosts show 100 and "and 50 more"', async () => {
    const hosts = Array.from({ length: 150 }, (_, i) => `h${i}.example.test`);
    await mount(<PolicyView policy={policyState({ killSwitchSites: hosts })} />);
    expect(byId('policy-hosts')!.querySelectorAll('li').length).toBe(MAX_HOSTS_SHOWN);
    expect(byId('policy-hosts-more')!.textContent).toBe('and 50 more');
  });
});

describe('PolicySimple', () => {
  it('one short block of what is set, plain words; a calm line once managed; nothing never managed', async () => {
    await mount(<PolicySimple policy={MANAGED} />);
    const block = byId('policy-simple')!;
    expect([...block.querySelectorAll('li')].map((l) => l.textContent)).toEqual(['Protection level: Strict', `Calls that need approval: ${POLICY_TEXT.greyDeny}`, 'Kill switch on for: 1 site']);
    for (const j of JARGON) expect(block.textContent).not.toMatch(j);
    render(null, root);
    await mount(<PolicySimple policy={ONCE_MANAGED} />);
    expect(byId('policy-simple')!.textContent).toBe(POLICY_TEXT.none);
    render(null, root);
    await mount(<PolicySimple policy={UNMANAGED} />);
    expect(text()).toBe('');
  });
});

describe('policy helpers', () => {
  it('nothing about a policy in a browser never managed, whatever the state says', () => {
    expect(policyShown(UNMANAGED)).toBe(false);
    expect(policyShown(NEVER_MANAGED_WITH_ISSUE)).toBe(false);
    expect(policyHasProblem(NEVER_MANAGED_WITH_ISSUE)).toBe(false);
    expect(wholeProblem(NEVER_MANAGED_WITH_ISSUE)).toBeNull();
    expect(fieldIssues(NEVER_MANAGED_WITH_ISSUE).size).toBe(0);
    expect(policyShown(ONCE_MANAGED)).toBe(true);
    expect(policyHasProblem(ONCE_MANAGED)).toBe(false);
    expect(policyHasProblem(BROKEN)).toBe(true);
    expect(policyHasProblem(READ_FAILED)).toBe(true);
    expect(killSwitchNotApplied(KILL_NOT_APPLIED)).toBe(true);
    expect(killSwitchNotApplied(MANAGED)).toBe(false);
    expect(policyShown({ junk: true } as never)).toBe(false);
  });
});

describe('every sentence true in the state it shows in (fix round 1)', () => {
  it('"No organization policy is set" only when nothing is set and nothing failed (I1)', async () => {
    for (const p of [ONLY_FIELD_BROKEN, READ_FAILED_NONE]) {
      await mount(<PolicyView policy={p} />);
      expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.notUsable);
      expect(text()).not.toContain(POLICY_TEXT.none);
      render(null, root);
      await mount(<PolicySimple policy={p} />);
      expect(byId('policy-simple')!.textContent).toBe(`${POLICY_TEXT.notUsableSimple} ${POLICY_TEXT.simpleSee}`);
      render(null, root);
      await mount(<PolicySimple policy={p} reachable={false} />);
      expect(byId('policy-simple')!.textContent).toBe(POLICY_TEXT.notUsableSimple);
      render(null, root);
    }
    expect(policyNoneSet(ONCE_MANAGED)).toBe(true);
    expect(policyNoneSet(ONLY_FIELD_BROKEN)).toBe(false);
    expect(policyNoneSet(READ_FAILED_NONE)).toBe(false);
    expect(policyNoneSet(BEING_READ)).toBe(false);
  });

  it('a field that could not be used, with no earlier value, says so under the field', async () => {
    await mount(<PolicyView policy={ONLY_FIELD_BROKEN} />);
    expect(byId('policy-issue')!.textContent).toBe('Could not be used: must be a whole number of days from 1 to 365. No earlier valid value is known, so this is not set.');
    expect(byId('policy-personal-kept')).toBeNull();
  });

  it('still being read: one true sentence, no failure, no reason (I2)', async () => {
    await mount(<PolicyView policy={BEING_READ} />);
    expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.beingRead);
    expect(byId('policy-whole')).toBeNull();
    expect(byId('policy-read')).toBeNull();
    expect(text()).not.toContain(POLICY_TEXT.readError);
    expect(text()).not.toContain('Reason');
    expect(text()).not.toContain(POLICY_TEXT.neverRead);
    render(null, root);
    await mount(<PolicyView policy={BEING_READ_KEPT} />);
    expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.beingRead);
    expect(byId('policy-whole')!.textContent).toBe(POLICY_TEXT.beingReadKept);
    expect(text()).not.toContain('Reason');
    expect(field('preset')).toBe('Strict');
    render(null, root);
    await mount(<PolicySimple policy={BEING_READ} />);
    expect(byId('policy-simple')!.textContent).toBe(POLICY_TEXT.beingRead);
    expect(policyBeingRead(BEING_READ)).toBe(true);
    expect(policyHasProblem(BEING_READ)).toBe(false);
    expect(policyHasProblem(BEING_READ_KEPT)).toBe(false);
  });

  it('the header says only fields with a value are set by the organization (I3)', async () => {
    await mount(<PolicyView policy={MANAGED} />);
    expect(byId('policy-summary')!.textContent).toBe('Your organization sets the settings below that show a value. Those cannot be changed here. Settings shown as Not set are yours to choose.');
    expect(byId('policy-personal-kept')!.textContent).toBe('Your own choices for the settings your organization sets are kept. They apply again if it stops setting them.');
  });

  it('administrator hint is marked so; a failed read says "Last read successfully" (M13, M14)', async () => {
    await mount(<PolicyView policy={READ_FAILED} />);
    expect(byId('policy-read')!.textContent).toMatch(/^Last read successfully: .+/);
    expect(byId('policy-admin-hint')!.textContent).toMatch(/^For administrators: /);
    render(null, root);
    await mount(<PolicyView policy={MANAGED} />);
    expect(byId('policy-read')!.textContent).toMatch(/^Last read: .+/);
  });

  it('Simple mode with nothing to list shows a calm line, not an empty list (M10)', async () => {
    await mount(<PolicySimple policy={EMPTY_KILL_LIST} />);
    expect(byId('policy-simple')!.textContent).toBe(POLICY_TEXT.simpleNothing);
    expect(root.querySelector('ul')).toBeNull();
  });
});

describe('milestone 4: truthful policy states', () => {
  it('an empty unconfirmed read on a once-managed profile shows the being-read text, not "No organization policy is set"', async () => {
    expect(policyBeingRead(EMPTY_UNCONFIRMED)).toBe(true);
    expect(policyNoneSet(EMPTY_UNCONFIRMED)).toBe(false);
    expect(policyHasProblem(EMPTY_UNCONFIRMED)).toBe(false);
    await mount(<PolicyView policy={EMPTY_UNCONFIRMED} />);
    expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.beingRead);
    expect(text()).not.toContain(POLICY_TEXT.none);
    expect(byId('policy-whole')).toBeNull();
    // The read answered empty, but it is not the policy yet: no "Last read" beside "still being read".
    expect(byId('policy-read')).toBeNull();
    render(null, root);
    // Still being read with the last valid policy in use: when it was read is still said.
    await mount(<PolicyView policy={BEING_READ_KEPT} />);
    expect(byId('policy-read')!.textContent).toMatch(/^Last read( successfully)?: .+/);
    render(null, root);
    await mount(<PolicySimple policy={EMPTY_UNCONFIRMED} />);
    expect(byId('policy-simple')!.textContent).toBe(POLICY_TEXT.beingRead);
    render(null, root);
    // Confirmed, the same empty read is the calm line.
    await mount(<PolicyView policy={ONCE_MANAGED} />);
    expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.none);
    expect(policyBeingRead(ONCE_MANAGED)).toBe(false);
  });

  it('an empty unconfirmed read with a real problem still shows the problem', async () => {
    const p = policyState({}, { confirmed: false, issues: [{ field: 'policy', error: `${POLICY_READ_TEXT.lastValidUnreadable}: timed out`, kept: 'unset' }] });
    expect(policyBeingRead(p)).toBe(false);
    expect(policyHasProblem(p)).toBe(true);
    await mount(<PolicyView policy={p} />);
    expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.notUsable);
    expect(byId('policy-whole')!.className).toBe('alert');
  });

  it('a broken kill-switch list with hosts still listed says they stay off', async () => {
    await mount(<PolicyView policy={KILL_BROKEN_KEPT} />);
    expect(field('killSwitchSites')).toContain('example.test');
    expect(byId('policy-kill-switch-earlier')).not.toBeNull();
    const issue = byId('policy-issue')!.textContent!;
    expect(issue).toContain(POLICY_TEXT.keptInstalled);
    expect(issue).not.toContain(POLICY_TEXT.keptNone);
    expect(POLICY_TEXT.keptInstalled).toBe('The sites listed above stay switched off from an earlier policy until a valid list arrives or the policy is removed.');
    render(null, root);
    // The list could not be installed (nothing was before): the hosts listed are the policy's, not kept ones.
    await mount(<PolicyView policy={KILL_NOT_APPLIED} />);
    expect(text()).not.toContain(POLICY_TEXT.keptInstalled);
  });
});

describe('final fix wave: every sentence true', () => {
  const notSavedIssue = { field: 'policy' as const, error: POLICY_READ_TEXT.notSaved, kept: 'unset' as const };

  it('B-I1: a copy that could not be saved is no problem: no alarm anywhere, a quiet line in the Policy section only while a policy is in force', async () => {
    const inForce = policyState({ preset: 'strict' }, { issues: [notSavedIssue] });
    expect(policyHasProblem(inForce)).toBe(false);
    expect(wholeProblem(inForce)).toBeNull();
    expect(policyNotSaved(inForce)).toBe(true);
    await mount(<PolicyView policy={inForce} />);
    expect(byId('policy-whole')).toBeNull();
    expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.managed);
    expect(byId('policy-not-saved')!.textContent).toBe(POLICY_TEXT.notSaved);
    // Task 6 fix 1: the policy is in force; only the session copy could not be stored: a quiet line, not red.
    expect(byId('policy-not-saved')!.className).toBe('explain');
    expect(byId('policy-not-saved')!.querySelector('svg')).toBeNull();
    render(null, root);
    // No policy in force: nothing is said about it, and the calm line stays.
    const none = policyState({}, { issues: [notSavedIssue] });
    expect(policyHasProblem(none)).toBe(false);
    expect(policyNoneSet(none)).toBe(true);
    await mount(<PolicyView policy={none} />);
    expect(byId('policy-summary')!.textContent).toBe(POLICY_TEXT.none);
    expect(byId('policy-not-saved')).toBeNull();
    render(null, root);
    // Still being read and not saved: no problem anywhere.
    const reading = policyState({}, { readAt: null, readError: POLICY_READ_TEXT.notReadYet, issues: [{ field: 'policy', error: POLICY_READ_TEXT.notReadYet, kept: 'unset' }, notSavedIssue], confirmed: false });
    expect(policyHasProblem(reading)).toBe(false);
    await mount(<PolicyView policy={reading} />);
    expect(byId('policy-whole')).toBeNull();
    expect(byId('policy-not-saved')).toBeNull();
  });

  it('B-I2: the last valid policy could not be read and one field is broken: no claim that earlier settings are used', async () => {
    const p = policyState(
      { preset: 'strict' },
      {
        issues: [
          { field: 'logRetentionDays', error: 'must be a whole number of days from 1 to 365', kept: 'unset' },
          { field: 'policy', error: `${POLICY_READ_TEXT.lastValidUnreadable}: timed out`, kept: 'unset' },
        ],
      },
    );
    expect(wholeProblem(p)).toMatchObject({ keptLast: false, someApplied: true });
    await mount(<PolicyView policy={p} />);
    expect(byId('policy-whole')!.textContent).toContain(POLICY_TEXT.wholeSomeApplied);
    expect(POLICY_TEXT.wholeSomeApplied).toBe('The settings that could be used are applied. For the others, no earlier value is known, so your own settings apply.');
    expect(text()).not.toContain(POLICY_TEXT.wholeKeptLast);
  });

  it('D1: sites kept from an earlier policy are listed and say how to switch them back on', async () => {
    const p = { ...policyState({ preset: 'strict', killSwitchSites: ['kept.test'] }), killSwitchFromEarlier: true as const };
    await mount(<PolicyView policy={p} />);
    expect(field('killSwitchSites')).toContain('kept.test');
    expect(byId('policy-kill-switch-earlier')!.textContent).toBe('These sites are still switched off from an earlier policy. To switch them back on, set killSwitchSites to an empty list.');
    render(null, root);
    await mount(<PolicyView policy={MANAGED} />);
    expect(byId('policy-kill-switch-earlier')).toBeNull();
  });

  it('B-M9: an empty kill-switch list shows "No sites"; a failed first read says "not been read successfully yet"', async () => {
    await mount(<PolicyView policy={EMPTY_KILL_LIST} />);
    expect(field('killSwitchSites')).toBe(POLICY_TEXT.noSites);
    expect(POLICY_TEXT.noSites).toBe('No sites');
    render(null, root);
    await mount(<PolicyView policy={READ_FAILED_NONE} />);
    expect(byId('policy-read')!.textContent).toBe('The policy has not been read successfully yet.');
  });

  it('B-M10: Simple mode does not say "These cannot be changed here" when nothing listed is locked', async () => {
    await mount(<PolicySimple policy={policyState({ disableUserOverride: false })} />);
    expect(text()).not.toContain(POLICY_TEXT.simpleNote);
    render(null, root);
    await mount(<PolicySimple policy={MANAGED} />);
    expect(text()).toContain(POLICY_TEXT.simpleNote);
  });
});
