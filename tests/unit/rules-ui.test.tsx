import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNMANAGED } from '../../src/engine/policy-state';
import type { Rule, RuleSet } from '../../src/engine/rules';
import { DEFAULT_SETTINGS, type Settings, type SettingsPatch, type WriteResult } from '../../src/engine/settings';
import { ALL_UNLOCKED, LOCKED_TEXT, type Locks } from '../../src/shared/locks';
import type { SettingsGetAnswer, SettingsView } from '../../src/shared/page-api';
import { CONFLICT_NOTICE, Dashboard, READ_ONLY_NOTE, SectionView } from '../../src/ui/dashboard/Dashboard';
import { ROW_TEXT_STATS, RULES_TEXT, type RulesDraft } from '../../src/ui/dashboard/Rules';
import { useState } from 'preact/hooks';
import type { FirewallApi } from '../../src/ui/shared/api';
import { Boundary, BOUNDARY_TEXT } from '../../src/ui/shared/Boundary';
import { draftOf, RULE_EDIT_TEXT, rulesKey, warningForBrowser } from '../../src/ui/shared/rule-edit';
import { fakeApi } from '../helpers/fake-api';
import { MANAGED, OVERRIDE_OFF } from '../helpers/policy-states';
import { NOT_USED_TEXT, USER_OVERRIDE_OFF } from '../../src/ui/dashboard/shell-text';
import { EMPTY_HELP } from '../../src/ui/shared/EmptyState';

/** The warnings as a browser never managed shows them (no clause about an organization's rules). */
const W = Object.fromEntries(Object.entries(RULE_EDIT_TEXT.warnings).map(([k, v]) => [k, warningForBrowser(v, false)!])) as Record<keyof typeof RULE_EDIT_TEXT.warnings, string>;

const RLO = String.fromCodePoint(0x202e);
const ruleSet = (rules: Rule[]): RuleSet => ({ format: 'webmcp-firewall.rules', version: 1, rules });
const settings = (rules: Rule[] = [], over: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), advanced: true, rev: 7, userRules: ruleSet(rules), ...over });
const viewOf = (rules: Rule[] = [], over: { locks?: Locks; managedRules?: Rule[]; rev?: number } = {}): SettingsView => ({
  settings: settings(rules, over.rev === undefined ? {} : { rev: over.rev }),
  locks: over.locks ?? ALL_UNLOCKED,
  managedRules: over.managedRules ?? [],
  policy: UNMANAGED,
});

const cap: Rule = { site: 'localhost:5190', tool: 'transfer_test', when: { amount: { gt: 500 } }, action: 'block', note: 'Amount cap 500' };
const reads: Rule = { site: 'localhost:5190', tool: 'get_*', action: 'allow' };

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const all = (id: string) => [...root.querySelectorAll<HTMLElement>(`[data-testid="${id}"]`)];
const text = () => root.textContent ?? '';
const rowText = (i: number) => all('rule-row')[i]!.textContent ?? '';
const inRow = (i: number, id: string) => all('rule-row')[i]!.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;

async function flush() {
  for (let round = 0; round < 3; round++) {
    await act(async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
  }
}

async function click(el: HTMLElement | null) {
  expect(el).not.toBeNull();
  await act(async () => {
    el!.click();
  });
  await flush();
}

async function type(id: string, value: string) {
  const el = byId(id) as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  expect(el).not.toBeNull();
  await act(async () => {
    el.value = value;
    el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input', { bubbles: true }));
  });
  await flush();
}

const disabled = (id: string) => {
  const el = byId(id) as HTMLButtonElement | HTMLInputElement;
  return el.disabled || el.closest('fieldset:disabled') !== null;
};

type Write = (patch: SettingsPatch, opts?: unknown) => Promise<WriteResult>;
/** The Rules section alone, with `write` answering ok (the patch applied) unless given. */
async function mount(view: SettingsView, opts: { write?: Write; readOnly?: boolean } = {}) {
  const write = vi.fn<Write>(opts.write ?? ((patch) => Promise.resolve({ ok: true, settings: { ...view.settings, ...patch, rev: view.settings.rev + 1 } as Settings })));
  const props = { api: fakeApi({}) as FirewallApi, refresh: vi.fn(() => Promise.resolve()), write, readOnly: opts.readOnly === true, scanTab: null, policy: null };
  await act(async () => {
    render(<SectionView section="rules" view={view} {...props} />, root);
  });
  await flush();
  const rerender = async (next: SettingsView) => {
    await act(async () => {
      render(<SectionView section="rules" view={next} {...props} />, root);
    });
    await flush();
  };
  return { write, rerender };
}

async function fillRule(d: { site?: string; tool?: string; when?: string; action?: string; note?: string }) {
  if (d.site !== undefined) await type('rule-site', d.site);
  if (d.tool !== undefined) await type('rule-tool', d.tool);
  if (d.when !== undefined) await type('rule-when', d.when);
  if (d.action !== undefined) await type('rule-action', d.action);
  if (d.note !== undefined) await type('rule-note', d.note);
}


beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
});

describe('rule editor', () => {
  it('shows the help line and the facts the engine follows', async () => {
    await mount(viewOf());
    expect(byId('rules')).not.toBeNull();
    expect(text()).toContain('First matching rule wins. Rules come before the protection level.');
    for (const fact of RULES_TEXT.facts) expect(text()).toContain(fact);
    // A browser never managed is not told about an organization.
    for (const fact of RULES_TEXT.managedFacts) expect(text()).not.toContain(fact);
    expect(text()).not.toMatch(/organization/i);
    expect(RULES_TEXT.managedFacts).toContain("Your organization's rules, if any, are checked first.");
    expect(RULES_TEXT.facts).toContain('An Allow rule lets a call through even when the protection level would block it.');
    // The empty state: the list's sentence as its title, then what a rule does (Task 7).
    expect(byId('rules-empty')!.querySelector('.empty-title')!.textContent).toBe(RULES_TEXT.empty);
    expect(byId('rules-empty')!.querySelector('.explain')!.textContent).toBe(EMPTY_HELP.rules);
    expect(byId('managed-rules')).toBeNull();
  });

  it('add, edit, reorder and delete then Save rules writes the list in order', async () => {
    const { write } = await mount(viewOf([cap]));
    expect(all('rule-row')).toHaveLength(1);
    expect(disabled('rules-apply')).toBe(true);

    await click(byId('rule-add'));
    await fillRule({ site: 'localhost:5190', tool: 'get_*', action: 'allow', note: 'reads' });
    expect(disabled('rules-apply')).toBe(true);
    await click(byId('rule-save'));
    expect(all('rule-row')).toHaveLength(2);
    expect(rowText(1)).toContain('get_*');

    await click(byId('rule-add'));
    await fillRule({ site: '*.test', tool: 'delete_*', action: 'block' });
    await click(byId('rule-save'));

    // Edit the first rule's note.
    await click(inRow(0, 'rule-edit'));
    expect((byId('rule-when') as HTMLTextAreaElement).value).toBe(JSON.stringify(cap.when, null, 2));
    await fillRule({ note: 'cap' });
    await click(byId('rule-save'));
    expect(rowText(0)).toContain('cap');

    // Move the last rule to the top, then delete the reads rule (now third).
    await click(inRow(2, 'rule-up'));
    await click(inRow(1, 'rule-up'));
    expect(rowText(0)).toContain('delete_*');
    expect(inRow(0, 'rule-up').disabled).toBe(true);
    expect(inRow(2, 'rule-down').disabled).toBe(true);
    await click(inRow(2, 'rule-delete'));
    expect(all('rule-row')).toHaveLength(2);

    expect(disabled('rules-apply')).toBe(false);
    await click(byId('rules-apply'));
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![0]).toEqual({ userRules: ruleSet([{ site: '*.test', tool: 'delete_*', action: 'block' }, { ...cap, note: 'cap' }]) });
    expect(write.mock.calls[0]![1]).toEqual({ handled: ['invalid', 'conflict'] });
    const status = byId('rules-status')!;
    expect(status.getAttribute('role')).toBe('status');
    expect(status.textContent).toBe('Rules saved.');
    expect(status.className).toBe('notice');
  });

  it('invalid draft shows errors and Save rule is disabled', async () => {
    await mount(viewOf());
    await click(byId('rule-add'));
    await fillRule({ site: 'localhost:5190', tool: 'transfer_test', when: '{"amount":{"gt":"500"}}' });
    const errors = byId('rule-errors')!;
    expect(errors.getAttribute('role')).toBe('alert');
    expect(errors.textContent).toContain('when.amount.gt: must be a number');
    expect(disabled('rule-save')).toBe(true);
    expect(disabled('rules-apply')).toBe(true);
    await fillRule({ when: '{' });
    expect(byId('rule-errors')!.textContent).toContain('Conditions: not valid JSON');
    await fillRule({ when: '{"amount":{"gt":500}}' });
    expect(byId('rule-errors')).toBeNull();
    expect(disabled('rule-save')).toBe(false);
    // Clicking a disabled Save rule does nothing; Cancel closes the editor without a change.
    await click(byId('rule-cancel'));
    expect(byId('rule-site')).toBeNull();
    expect(all('rule-row')).toHaveLength(0);
  });

  it('inputs are limited to the rules limits', async () => {
    await mount(viewOf());
    await click(byId('rule-add'));
    for (const id of ['rule-site', 'rule-tool', 'rule-note']) expect((byId(id) as HTMLInputElement).maxLength).toBe(1000);
    expect((byId('rule-when') as HTMLTextAreaElement).maxLength).toBe(200_000);
    expect((byId('test-args') as HTMLTextAreaElement).maxLength).toBe(100_000);
  });

  it('locked userRules disables the editor and shows the note', async () => {
    const { write } = await mount(viewOf([cap], { locks: { ...ALL_UNLOCKED, userRules: true } }));
    expect(byId('locked-note')!.textContent).toBe(LOCKED_TEXT);
    for (const id of ['rule-add', 'rules-apply']) expect(disabled(id)).toBe(true);
    for (const id of ['rule-edit', 'rule-delete', 'rule-up', 'rule-down']) expect(inRow(0, id).closest('fieldset:disabled')).not.toBeNull();
    await click(byId('rule-add'));
    await click(inRow(0, 'rule-delete'));
    expect(byId('rule-site')).toBeNull();
    expect(all('rule-row')).toHaveLength(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('read-only (Simple mode) shows the rules but nothing can change or write', async () => {
    const { write } = await mount(viewOf([cap]), { readOnly: true });
    expect(byId('read-only')!.textContent).toBe(READ_ONLY_NOTE);
    expect(all('rule-row')).toHaveLength(1);
    expect(disabled('rule-add')).toBe(true);
    await click(byId('rule-add'));
    await click(inRow(0, 'rule-delete'));
    expect(all('rule-row')).toHaveLength(1);
    expect(write).not.toHaveBeenCalled();
  });

  it('managed rules listed read-only', async () => {
    const managed: Rule[] = [{ site: '*', tool: 'wire_*', action: 'block', note: `Org ${RLO}<b>x</b>` }];
    await mount(viewOf([cap], { managedRules: managed }));
    const list = byId('managed-rules')!;
    expect(list.textContent).toContain('Rules set by your organization');
    expect(list.textContent).toContain('wire_*');
    expect(list.textContent).toContain('Org ⟨U+202E⟩<b>x</b>');
    expect(list.querySelector('b')).toBeNull();
    expect(list.querySelector('button, input, select, textarea')).toBeNull();
    expect(all('rule-row')).toHaveLength(1);
  });

  it('rule texts render as text', async () => {
    const odd: Rule = { site: `a${RLO}.test`, tool: '<img src=x>', when: { '<i>k</i>': { eq: '<script>y</script>' } }, action: 'ask', note: '<script>x</script>' };
    await mount(viewOf([odd]));
    const row = all('rule-row')[0]!;
    expect(row.textContent).toContain('<script>x</script>');
    expect(row.textContent).toContain('<img src=x>');
    expect(row.textContent).toContain('a⟨U+202E⟩.test');
    expect(row.textContent).toContain('<i>k</i> is "<script>y</script>"');
    expect(row.querySelector('script, img, i')).toBeNull();
    expect(row.textContent).not.toContain(RLO);
  });

  it('an allow rule for every tool without conditions is warned about in the list and the editor', async () => {
    await mount(viewOf([{ site: 'localhost:5190', tool: '*', action: 'allow' }, reads]));
    expect(all('rule-row')[0]!.querySelector('[data-testid="rule-warning"]')!.textContent).toBe(W.everyToolOnSite);
    expect(all('rule-row')[1]!.querySelector('[data-testid="rule-warning"]')).toBeNull();
    await click(inRow(1, 'rule-edit'));
    expect(byId('rule-draft-warning')).toBeNull();
    await fillRule({ tool: '*' });
    expect(byId('rule-draft-warning')!.textContent).toBe(W.everyToolOnSite);
    expect(byId('rule-draft-warning')!.closest('[role="status"]')).not.toBeNull();
    await fillRule({ when: '{"amount":{"lt":10}}' });
    expect(byId('rule-draft-warning')).toBeNull();
  });

  it('every-site patterns ?* ** *? and a one-tool rule for every site are warned about', async () => {
    await mount(viewOf([
      { site: '?*', tool: '*', action: 'allow' },
      { site: '**', tool: '*', action: 'allow' },
      { site: '*?', tool: '*', action: 'allow' },
      { site: '*', tool: 'transfer_funds', action: 'allow' },
    ]));
    const warning = (i: number) => all('rule-row')[i]!.querySelector('[data-testid="rule-warning"]')!.textContent;
    expect([0, 1, 2].map(warning)).toEqual([W.everyToolEverySite, W.everyToolEverySite, W.everyToolEverySite]);
    expect(warning(3)).toBe(W.oneToolEverySite);
    await click(inRow(3, 'rule-edit'));
    expect(byId('rule-draft-warning')!.textContent).toBe(W.oneToolEverySite);
  });

  it('an allow-everything rule for every site says so', async () => {
    await mount(viewOf([{ site: '*', tool: '*', action: 'allow' }]));
    expect(all('rule-row')[0]!.querySelector('[data-testid="rule-warning"]')!.textContent).toBe(W.everyToolEverySite);
  });

  it('Save rules is disabled while unchanged, and while a rule is open in the editor', async () => {
    await mount(viewOf([cap, reads]));
    expect(disabled('rules-apply')).toBe(true);
    await click(inRow(0, 'rule-down'));
    expect(disabled('rules-apply')).toBe(false);
    await click(inRow(0, 'rule-down'));
    // Back to the stored order: unchanged.
    expect(disabled('rules-apply')).toBe(true);
    await click(inRow(0, 'rule-delete'));
    await click(byId('rule-add'));
    expect(disabled('rules-apply')).toBe(true);
    expect(byId('rules-editing')!.textContent).toBe(RULES_TEXT.finishEditing);
  });

  it("a refused save keeps the drafts, says nothing was saved and shows the worker's errors", async () => {
    const write: Write = () => Promise.resolve({ ok: false, error: 'invalid', errors: ['user rules: rules[1].site: <b>bad</b>'] });
    await mount(viewOf([cap]), { write });
    await click(inRow(0, 'rule-delete'));
    await click(byId('rules-apply'));
    expect(byId('rule-list-errors')!.textContent).toContain('user rules: rules[1].site: <b>bad</b>');
    expect(byId('rule-list-errors')!.querySelector('b')).toBeNull();
    expect(byId('rules-status')!.textContent).toBe(RULES_TEXT.notSaved);
    expect(byId('rules-status')!.className).toBe('alert');
    expect(byId('rules-status')!.querySelector('strong > svg')).not.toBeNull();
    expect(all('rule-row')).toHaveLength(0);
    expect(disabled('rules-apply')).toBe(false);
  });

  it('a storage failure keeps the drafts and says nothing was saved', async () => {
    const write: Write = () => Promise.resolve({ ok: false, error: 'storage' });
    await mount(viewOf([cap]), { write });
    await click(inRow(0, 'rule-delete'));
    await click(byId('rules-apply'));
    expect(byId('rules-status')!.textContent).toBe(RULES_TEXT.notSaved);
    expect(byId('rules-status')!.className).toBe('alert');
    expect(all('rule-row')).toHaveLength(0);
  });

  it('Discard changes puts back the stored rules', async () => {
    await mount(viewOf([cap]));
    expect(disabled('rules-discard')).toBe(true);
    await click(inRow(0, 'rule-delete'));
    await click(byId('rules-discard'));
    expect(all('rule-row')).toHaveLength(1);
    expect(disabled('rules-apply')).toBe(true);
  });

  it('stored rules that change while nothing is edited are shown as they are now', async () => {
    const { rerender } = await mount(viewOf([cap]));
    await rerender(viewOf([reads], { rev: 8 }));
    expect(all('rule-row')).toHaveLength(1);
    expect(rowText(0)).toContain('get_*');
    expect(byId('rules-stale')).toBeNull();
  });

  it('a malformed stored rule does not crash the list', async () => {
    const bad = [null, 5, { site: {}, tool: ['x'], action: 'nope', when: 'junk' }, cap] as unknown as Rule[];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await mount(viewOf(bad));
    errors.mockRestore();
    expect(byId('boundary')).toBeNull();
    expect(all('rule-row')).toHaveLength(4);
    expect(rowText(0)).toContain(RULES_TEXT.unreadableRule);
    expect(rowText(3)).toContain('transfer_test');
    // The list cannot be saved as it is: the validator's errors say why.
    expect(byId('rule-list-errors')!.textContent).toContain('rules[0]: must be an object');
    // Task 6 fix 1: the editor shows only its own rule's errors; the list's stay under the list, the same node.
    const listErrors = byId('rule-list-errors');
    await click(byId('rule-add'));
    expect(byId('rule-editor')).not.toBeNull();
    expect(byId('rule-errors')).toBeNull();
    expect(byId('rule-list-errors')).toBe(listErrors);
    await click(byId('rule-cancel'));
    expect(byId('rule-list-errors')).toBe(listErrors);
    await click(inRow(0, 'rule-delete'));
    await click(inRow(0, 'rule-delete'));
    await click(inRow(0, 'rule-delete'));
    expect(byId('rule-list-errors')).toBeNull();
    expect(disabled('rules-apply')).toBe(false);
  });

  it('1,000 rules render with one row text each, and an edit makes one more', async () => {
    const many: Rule[] = Array.from({ length: 1000 }, (_, i) => ({ site: `s${i}.test`, tool: `t${i}`, when: { amount: { gt: i } }, action: 'block', note: `n${i}` }));
    const before = ROW_TEXT_STATS.computed;
    await mount(viewOf(many));
    expect(all('rule-row')).toHaveLength(1000);
    expect(ROW_TEXT_STATS.computed - before).toBe(1000);
    // Bounded DOM per row.
    expect(byId('rules-list')!.querySelectorAll('*').length).toBeLessThanOrEqual(1000 * 20 + 20);
    const mid = ROW_TEXT_STATS.computed;
    await click(inRow(500, 'rule-edit'));
    await fillRule({ note: 'changed' });
    await click(byId('rule-save'));
    await click(inRow(0, 'rule-down'));
    expect(ROW_TEXT_STATS.computed - mid).toBe(1);
    expect(rowText(500)).toContain('changed');
    // At the limit, Add rule is disabled and says why.
    expect(disabled('rule-add')).toBe(true);
    expect(byId('rules-full')!.textContent).toBe(RULES_TEXT.full);
  });
});

describe('fix round 1', () => {
  const A: Rule = { site: 'a.test', tool: 'a', action: 'block' };
  const B: Rule = { site: 'b.test', tool: 'b', action: 'block', note: 'B' };
  const X: Rule = { site: 'x.test', tool: 'x', action: 'allow' };
  const C: Rule = { site: 'c.test', tool: 'c', action: 'ask' };

  it('a site that can never match is refused in the editor, and its input is marked', async () => {
    await mount(viewOf());
    await click(byId('rule-add'));
    await fillRule({ site: 'https://bank.test', tool: 'x' });
    expect(byId('rule-errors')!.textContent).toContain(RULE_EDIT_TEXT.siteUrl);
    expect(byId('rule-errors')!.id).toBe('rule-errors');
    expect(byId('rule-site')!.getAttribute('aria-invalid')).toBe('true');
    expect(byId('rule-site')!.getAttribute('aria-describedby')).toContain('rule-errors');
    expect(byId('rule-tool')!.getAttribute('aria-invalid')).toBeNull();
    await fillRule({ site: 'bank.test', when: '{' });
    expect(byId('rule-site')!.getAttribute('aria-invalid')).toBeNull();
    expect(byId('rule-when')!.getAttribute('aria-invalid')).toBe('true');
  });

  it('a stored rule whose site can never match is listed with a note', async () => {
    await mount(viewOf([{ site: 'https://bank.test', tool: 'x', action: 'block' }, A]));
    expect(all('rule-row')[0]!.querySelector('[data-testid="rule-never"]')!.textContent).toBe("This rule's site can never match.");
    expect(all('rule-row')[1]!.querySelector('[data-testid="rule-never"]')).toBeNull();
  });

  it('an edit open while the stored list changes is kept by rule, never written over another rule', async () => {
    const { write, rerender } = await mount(viewOf([A, B]));
    await click(inRow(1, 'rule-edit'));
    await rerender(viewOf([X, A, B], { rev: 8 }));
    await fillRule({ note: 'B2' });
    await click(byId('rule-save'));
    expect(byId('rules-stale')!.textContent).toBe(RULES_TEXT.stale);
    expect(all('rule-row').map((r) => r.querySelector('td')!.textContent)).toEqual(['Site: a.test', 'Site: b.test']);
    expect(rowText(1)).toContain('B2');
    await click(byId('rules-apply'));
    expect(write).not.toHaveBeenCalled();
    expect(byId('rules-status')!.textContent).toBe(RULES_TEXT.confirmReplace);
    expect(byId('rules-status')!.className).toBe('notice');
    await click(byId('rules-apply'));
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]![0]).toEqual({ userRules: ruleSet([A, { ...B, note: 'B2' }]) });
  });

  it('after a move, focus stays on the moved rule', async () => {
    await mount(viewOf([A, B, C]));
    await click(inRow(0, 'rule-down'));
    expect(document.activeElement).toBe(inRow(1, 'rule-down'));
    await click(inRow(1, 'rule-down'));
    // Now last: its Move down is disabled, so its Move up has the focus.
    expect(document.activeElement).toBe(inRow(2, 'rule-up'));
    await click(inRow(2, 'rule-up'));
    expect(document.activeElement).toBe(inRow(1, 'rule-up'));
  });

  it("after a delete, focus goes to the next row's Edit, the previous one for the last row, and Add rule when none is left", async () => {
    await mount(viewOf([A, B, C]));
    await click(inRow(0, 'rule-delete'));
    expect(document.activeElement).toBe(inRow(0, 'rule-edit'));
    await click(inRow(1, 'rule-delete'));
    expect(document.activeElement).toBe(inRow(0, 'rule-edit'));
    await click(inRow(0, 'rule-delete'));
    expect(document.activeElement).toBe(byId('rule-add'));
  });

  it('the editor takes focus on Site; Save rule and Cancel give it back to Edit or Add rule', async () => {
    await mount(viewOf([A, B]));
    await click(inRow(1, 'rule-edit'));
    expect(document.activeElement).toBe(byId('rule-site'));
    await click(byId('rule-cancel'));
    expect(document.activeElement).toBe(inRow(1, 'rule-edit'));
    await click(inRow(0, 'rule-edit'));
    await fillRule({ note: 'n' });
    await click(byId('rule-save'));
    expect(document.activeElement).toBe(inRow(0, 'rule-edit'));
    await click(byId('rule-add'));
    expect(document.activeElement).toBe(byId('rule-site'));
    await click(byId('rule-cancel'));
    expect(document.activeElement).toBe(byId('rule-add'));
    await click(byId('rule-add'));
    await fillRule({ site: 'd.test', tool: 'd' });
    await click(byId('rule-save'));
    expect(document.activeElement).toBe(byId('rule-add'));
  });

  it('changing only a note is a change Save rules writes', async () => {
    const { write } = await mount(viewOf([B]));
    await click(inRow(0, 'rule-edit'));
    await fillRule({ note: 'other' });
    await click(byId('rule-save'));
    expect(disabled('rules-apply')).toBe(false);
    await click(byId('rules-apply'));
    expect(write.mock.calls[0]![0]).toEqual({ userRules: ruleSet([{ ...B, note: 'other' }]) });
  });

  it('a stored empty note opened and saved unchanged is no change', async () => {
    await mount(viewOf([{ ...A, note: '' }]));
    await click(inRow(0, 'rule-edit'));
    await click(byId('rule-save'));
    expect(disabled('rules-apply')).toBe(true);
  });

  it('a change is refused while locked even when its button is reached', async () => {
    const { write } = await mount(viewOf([A], { locks: { ...ALL_UNLOCKED, userRules: true } }));
    for (const el of root.querySelectorAll('fieldset, button')) el.removeAttribute('disabled');
    await click(inRow(0, 'rule-delete'));
    await click(inRow(0, 'rule-edit'));
    await click(byId('rule-add'));
    expect(all('rule-row')).toHaveLength(1);
    expect(byId('rule-site')).toBeNull();
    expect(write).not.toHaveBeenCalled();
  });

  it('a lock that turns on mid-edit closes the editor, drops the drafts and says so', async () => {
    const { rerender } = await mount(viewOf([A, B]));
    await click(inRow(0, 'rule-delete'));
    await click(inRow(0, 'rule-edit'));
    await rerender(viewOf([A, B], { locks: { ...ALL_UNLOCKED, userRules: true }, rev: 8 }));
    expect(byId('rule-site')).toBeNull();
    expect(all('rule-row')).toHaveLength(2);
    expect(byId('rules-lock-dropped')!.textContent).toBe('Your organization now sets the rules. Unsaved changes were not saved.');
  });

  it('the conflict note goes once the drafts equal the stored rules again', async () => {
    const write: Write = () => Promise.resolve({ ok: false, error: 'conflict' });
    await mount(viewOf([A, B]), { write });
    await click(inRow(0, 'rule-down'));
    await click(byId('rules-apply'));
    expect(byId('rules-conflict')).not.toBeNull();
    await click(inRow(1, 'rule-up'));
    expect(byId('rules-conflict')).toBeNull();
  });

  it('the tester says tool names are matched exactly as registered', async () => {
    await mount(viewOf());
    expect(RULES_TEXT.testNotes).toContain('Tool names are matched exactly as the site registers them. A name copied from the log may have been shortened or had hidden characters made visible.');
    expect(text()).toContain('Tool names are matched exactly as the site registers them.');
  });
});

describe('fix round 2', () => {
  const A: Rule = { site: 'a.test', tool: 'a', action: 'block' };
  const B: Rule = { site: 'b.test', tool: 'b', action: 'block' };

  it('a wildcard below a registrable name warns for every site matching the pattern', async () => {
    await mount(viewOf([{ site: '*.bank.test', tool: '*', action: 'allow' }, { site: '*', tool: 'transfer_*', action: 'allow' }]));
    expect(all('rule-row')[0]!.querySelector('[data-testid="rule-warning"]')!.textContent).toBe(W.everyToolPattern);
    expect(all('rule-row')[1]!.querySelector('[data-testid="rule-warning"]')!.textContent).toBe(W.toolPatternEverySite);
  });

  it('a default port is accepted with a note in the list and the editor', async () => {
    const { write } = await mount(viewOf([{ site: 'bank.test:443', tool: 't', action: 'block' }]));
    expect(all('rule-row')[0]!.querySelector('[data-testid="rule-port-note"]')!.textContent).toBe('This matches only http://bank.test:443. For https://bank.test write bank.test.');
    expect(all('rule-row')[0]!.querySelector('[data-testid="rule-never"]')).toBeNull();
    await click(byId('rule-add'));
    await fillRule({ site: 'shop.test:80', tool: 'x' });
    expect(byId('rule-draft-port')!.textContent).toBe('This matches only https://shop.test:80. For http://shop.test write shop.test.');
    await click(byId('rule-save'));
    await click(byId('rules-apply'));
    expect((write.mock.calls[0]![0].userRules as RuleSet).rules[1]).toEqual({ site: 'shop.test:80', tool: 'x', action: 'ask' });
  });

  it('an edit whose rule is gone from the list is dropped visibly, never written over another rule', async () => {
    const initial: RulesDraft = { working: [A], baseKey: rulesKey([A, B]), editing: { target: B, draft: { ...draftOf(B), note: 'B2' }, touched: true }, armedFor: null, conflictArm: false, conflicted: false };
    const set = vi.fn();
    function Driven() {
      const [v, setV] = useState<RulesDraft | null>(initial);
      return (
        <SectionView
          section="rules"
          view={viewOf([A, B])}
          api={fakeApi({}) as FirewallApi}
          refresh={vi.fn(() => Promise.resolve())}
          write={vi.fn()}
          readOnly={false}
          scanTab={null}
          policy={null}
          rulesDraft={{
            value: v,
            set: (n) => {
              set(n);
              setV(n);
            },
          }}
        />
      );
    }
    await act(async () => {
      render(<Driven />, root);
    });
    await flush();
    await click(byId('rule-save'));
    expect(byId('rules-status')!.textContent).toBe(RULES_TEXT.editGone);
    expect(byId('rules-status')!.className).toBe('alert');
    expect(byId('rule-site')).toBeNull();
    expect(all('rule-row')).toHaveLength(1);
    expect(rowText(0)).toContain('a.test');
    expect(rowText(0)).not.toContain('B2');
  });
});

describe('rule tester', () => {
  it('tests the rules as shown, including unsaved changes, by the first match', async () => {
    await mount(viewOf([reads]));
    expect(text()).toContain('This tests the rules as shown here, including unsaved changes.');
    for (const note of RULES_TEXT.testNotes) expect(text()).toContain(note);
    await click(byId('rule-add'));
    await fillRule({ site: 'localhost:5190', tool: 'transfer_test', when: '{"amount":{"gt":500}}', action: 'block' });
    await click(byId('rule-save'));
    await type('test-site', 'localhost:5190');
    await type('test-tool', 'transfer_test');
    await type('test-args', '{"amount":900}');
    await click(byId('test-run'));
    const result = byId('test-result')!;
    expect(result.getAttribute('role')).toBe('status');
    expect(result.textContent).toBe('Rule 2 matches: Block');
    await type('test-args', '{"amount":100}');
    await click(byId('test-run'));
    expect(byId('test-result')!.textContent).toBe('No rule matches; the protection level and your choice for the site decide.');
    await type('test-tool', 'get_balance');
    await click(byId('test-run'));
    expect(byId('test-result')!.textContent).toBe('Rule 1 matches: Allow');
  });

  it('bad arguments or site: the error, not a result', async () => {
    await mount(viewOf([reads]));
    await type('test-site', 'https://localhost:5190');
    await type('test-tool', 'get_balance');
    await click(byId('test-run'));
    expect(byId('test-result')!.textContent).toBe(RULES_TEXT.testError(RULES_TEXT.testSiteError));
    // Could not test: an alert with its icon in a bold headline.
    expect(byId('test-result')!.className).toBe('alert');
    expect(byId('test-result')!.querySelector('strong > svg')).not.toBeNull();
    await type('test-site', 'localhost:5190');
    await type('test-args', '{');
    await click(byId('test-run'));
    expect(byId('test-result')!.textContent).toContain('Arguments: not valid JSON');
  });

  it("your organization's rules are tested first, in the engine's order, and named", async () => {
    const managed: Rule[] = [{ site: '*', tool: 'get_secret', action: 'block' }];
    await mount(viewOf([reads], { managedRules: managed }));
    expect(text()).toContain(RULES_TEXT.testManagedIncluded);
    await type('test-site', 'localhost:5190');
    await type('test-tool', 'get_secret');
    await click(byId('test-run'));
    expect(byId('test-result')!.textContent).toBe("Your organization's rule 1 matches: Block");
    await type('test-tool', 'get_balance');
    await click(byId('test-run'));
    expect(byId('test-result')!.textContent).toBe('Rule 1 matches: Allow');
  });

  it('works while the rules are locked or read-only (it changes nothing)', async () => {
    await mount(viewOf([reads], { locks: { ...ALL_UNLOCKED, userRules: true } }), { readOnly: true });
    expect(disabled('test-run')).toBe(false);
    await type('test-site', 'localhost:5190');
    await type('test-tool', 'get_balance');
    await click(byId('test-run'));
    expect(byId('test-result')!.textContent).toBe('Rule 1 matches: Allow');
  });
});

describe('rules in the dashboard', () => {
  const ok = (rules: Rule[], rev: number): SettingsGetAnswer => ({ ok: true, settings: settings(rules, { rev }), locks: ALL_UNLOCKED, managedRules: [], policy: UNMANAGED });

  async function mountDashboard(api: FirewallApi) {
    await act(async () => {
      render(<Dashboard api={api} initial={{ section: 'rules', scanTab: null }} download={vi.fn()} subscribePolicy={() => () => undefined} />, root);
    });
    await flush();
  }

  it('after a conflict the drafts stay, say the stored rules changed, and a second click replaces them', async () => {
    const answers = [ok([cap], 7), ok([cap, reads], 9)];
    let reads_ = 0;
    const settingsGet = vi.fn<FirewallApi['settingsGet']>(() => Promise.resolve(answers[Math.min(reads_++, answers.length - 1)]));
    const settingsWrite = vi
      .fn<FirewallApi['settingsWrite']>()
      .mockResolvedValueOnce({ ok: false, error: 'conflict' })
      .mockImplementation((rev, patch) => Promise.resolve({ ok: true, settings: { ...settings(), ...patch, rev: rev + 1 } as Settings }));
    await mountDashboard(fakeApi({ settingsGet, settingsWrite }));
    expect(all('rule-row')).toHaveLength(1);
    await click(inRow(0, 'rule-delete'));
    await click(byId('rules-apply'));
    expect(settingsWrite).toHaveBeenCalledTimes(1);
    // The shell read the settings again; the drafts (no rules) are still on screen.
    expect(settingsGet).toHaveBeenCalledTimes(2);
    expect(all('rule-row')).toHaveLength(0);
    expect(byId('rules-stale')!.textContent).toBe('The rules changed elsewhere. Your unsaved changes are still here; saving will replace the stored rules.');
    expect(byId('rules-status')!.textContent).toBe(RULES_TEXT.notSaved);
    expect(byId('rules-status')!.className).toBe('alert');
    expect(byId('conflict-notice')).toBeNull();
    expect(text()).not.toContain(CONFLICT_NOTICE);
    await click(byId('rules-apply'));
    expect(settingsWrite).toHaveBeenCalledTimes(2);
    expect(settingsWrite).toHaveBeenLastCalledWith(9, { userRules: ruleSet([]) });
    expect(byId('rules-status')!.textContent).toBe('Rules saved.');
    expect(byId('rules-stale')).toBeNull();
  });

  it('a conflict over other settings only says nothing was saved and lets the next click save', async () => {
    const answers = [ok([cap], 7), ok([cap], 9)];
    let n = 0;
    const settingsGet = vi.fn<FirewallApi['settingsGet']>(() => Promise.resolve(answers[Math.min(n++, answers.length - 1)]));
    const settingsWrite = vi
      .fn<FirewallApi['settingsWrite']>()
      .mockResolvedValueOnce({ ok: false, error: 'conflict' })
      .mockImplementation((rev, patch) => Promise.resolve({ ok: true, settings: { ...settings(), ...patch, rev: rev + 1 } as Settings }));
    await mountDashboard(fakeApi({ settingsGet, settingsWrite }));
    await click(inRow(0, 'rule-delete'));
    await click(byId('rules-apply'));
    expect(byId('rules-stale')).toBeNull();
    expect(byId('rules-conflict')!.textContent).toBe(RULES_TEXT.conflictOther);
    expect(all('rule-row')).toHaveLength(0);
    await click(byId('rules-apply'));
    expect(settingsWrite).toHaveBeenLastCalledWith(9, { userRules: ruleSet([]) });
  });

  it('unsaved drafts stay when leaving the section, are flagged in the nav and guard unloading', async () => {
    const settingsGet = vi.fn<FirewallApi['settingsGet']>(() => Promise.resolve(ok([cap, reads], 7)));
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>((rev, patch) => Promise.resolve({ ok: true, settings: { ...settings(), ...patch, rev: rev + 1 } as Settings }));
    await mountDashboard(fakeApi({ settingsGet, settingsWrite }));
    const unload = () => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    };
    expect(byId('rules-unsaved')).toBeNull();
    expect(unload()).toBe(false);
    await click(inRow(0, 'rule-delete'));
    expect(byId('nav-rules')!.closest('li')!.querySelector('[data-testid="rules-unsaved"]')!.textContent).toBe('Unsaved rule changes');
    expect(unload()).toBe(true);
    await click(byId('nav-log'));
    await click(byId('nav-rules'));
    expect(all('rule-row')).toHaveLength(1);
    expect(rowText(0)).toContain('get_*');
    await click(byId('rules-apply'));
    expect(byId('rules-unsaved')).toBeNull();
    expect(unload()).toBe(false);
  });

  it('switching to Simple keeps the drafts and says they exist', async () => {
    const settingsGet = vi.fn<FirewallApi['settingsGet']>(() => Promise.resolve(ok([cap, reads], 7)));
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>((rev, patch) => Promise.resolve({ ok: true, settings: { ...settings([cap, reads]), ...patch, rev: rev + 1 } as Settings }));
    await mountDashboard(fakeApi({ settingsGet, settingsWrite }));
    await click(inRow(0, 'rule-delete'));
    await click(byId('mode-simple'));
    expect(byId('rules-unsaved')!.textContent).toBe('Unsaved rule changes: switch to Advanced to see and save them.');
    await click(byId('mode-advanced'));
    await click(byId('nav-rules'));
    expect(all('rule-row')).toHaveLength(1);
  });

  /** Settings in "storage", as another tab sees them: writes based on an old revision conflict. */
  function store(initial: Settings) {
    const db = { settings: initial, locks: ALL_UNLOCKED as Locks, invalid: false };
    const settingsGet = vi.fn<FirewallApi['settingsGet']>(() =>
      Promise.resolve(db.invalid ? { ok: false, error: 'invalid', errors: ['x'], rev: db.settings.rev, locks: db.locks, managedRules: [], policy: UNMANAGED } : { ok: true, settings: structuredClone(db.settings), locks: db.locks, managedRules: [], policy: UNMANAGED }),
    );
    const settingsWrite = vi.fn<FirewallApi['settingsWrite']>((rev, patch) => {
      if (rev !== db.settings.rev) return Promise.resolve({ ok: false, error: 'conflict' });
      db.settings = { ...db.settings, ...structuredClone(patch), rev: rev + 1 };
      return Promise.resolve({ ok: true, settings: structuredClone(db.settings) });
    });
    return { db, api: fakeApi({ settingsGet, settingsWrite }), settingsWrite };
  }
  const unloadPrevented = () => {
    const e = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };

  it('rules saved in another tab while this one was read-only are not replaced with one click', async () => {
    const X: Rule = { site: 'x.test', tool: 'x', action: 'block' };
    const { db, api, settingsWrite } = store(settings([cap, reads]));
    await mountDashboard(api);
    await click(inRow(0, 'rule-delete'));
    // Another tab: Simple mode, and one more rule.
    db.settings = { ...db.settings, advanced: false, userRules: ruleSet([cap, reads, X]), rev: 8 };
    await click(byId('mode-simple'));
    expect(byId('read-only')).not.toBeNull();
    await click(byId('mode-advanced'));
    expect(byId('read-only')).toBeNull();
    expect(all('rule-row')).toHaveLength(1);
    expect(byId('rules-stale')!.textContent).toBe(RULES_TEXT.stale);
    const writes = settingsWrite.mock.calls.length;
    await click(byId('rules-apply'));
    expect(settingsWrite.mock.calls.length).toBe(writes);
    expect(byId('rules-status')!.textContent).toBe(RULES_TEXT.confirmReplace);
    expect(byId('rules-status')!.className).toBe('notice');
    await click(byId('rules-apply'));
    expect(settingsWrite).toHaveBeenLastCalledWith(9, { userRules: ruleSet([reads]) });
  });

  it('unreadable settings: the shell says the drafts are kept, and still guards unloading', async () => {
    const { db, api } = store(settings([cap, reads]));
    await mountDashboard(api);
    await click(inRow(0, 'rule-delete'));
    db.invalid = true;
    db.settings = { ...db.settings, rev: 8 };
    await click(byId('mode-simple'));
    expect(byId('rules-unsaved')!.textContent).toBe('Unsaved rule changes are kept here until settings can be read again.');
    expect(unloadPrevented()).toBe(true);
  });

  it('rules locked while elsewhere: the drafts and the badge go, the shell says so once', async () => {
    const { db, api } = store(settings([cap, reads]));
    await mountDashboard(api);
    await click(inRow(0, 'rule-delete'));
    await click(byId('nav-log'));
    db.locks = { ...ALL_UNLOCKED, userRules: true };
    db.settings = { ...db.settings, rev: 8 };
    await click(byId('mode-simple'));
    expect(byId('rules-unsaved')).toBeNull();
    expect(all('rules-lock-dropped')).toHaveLength(1);
    expect(byId('rules-lock-dropped')!.querySelector('p')!.textContent).toBe(RULES_TEXT.lockDropped);
    expect(unloadPrevented()).toBe(false);
  });

  it('rules lock notice can be dismissed and clears on navigation', async () => {
    const { db, api } = store(settings([cap, reads]));
    await mountDashboard(api);
    await click(inRow(0, 'rule-delete'));
    db.locks = { ...ALL_UNLOCKED, userRules: true };
    db.settings = { ...db.settings, rev: 8 };
    await click(byId('mode-simple'));
    expect(all('rules-lock-dropped')).toHaveLength(1);
    await click(byId('rules-lock-dropped-dismiss'));
    expect(byId('rules-lock-dropped')).toBeNull();
    // Still locked, settings read again: the dismissed notice stays gone.
    db.settings = { ...db.settings, rev: 9 };
    await click(byId('mode-simple'));
    expect(byId('rules-lock-dropped')).toBeNull();

    // A second drop, then a move to another section: the notice is about the drop, and goes.
    db.locks = ALL_UNLOCKED;
    db.settings = { ...db.settings, rev: 10 };
    await click(byId('mode-simple'));
    await click(inRow(0, 'rule-delete'));
    db.locks = { ...ALL_UNLOCKED, userRules: true };
    db.settings = { ...db.settings, rev: 11 };
    await click(byId('mode-simple'));
    expect(all('rules-lock-dropped')).toHaveLength(1);
    await click(byId('nav-overview'));
    expect(byId('rules-lock-dropped')).toBeNull();
    db.settings = { ...db.settings, rev: 12 };
    await click(byId('mode-simple'));
    expect(byId('rules-lock-dropped')).toBeNull();
  });

  it('after the notice is dismissed, a second lock without drafts says nothing', async () => {
    const { db, api } = store(settings([cap, reads]));
    await mountDashboard(api);
    await click(inRow(0, 'rule-delete'));
    db.locks = { ...ALL_UNLOCKED, userRules: true };
    db.settings = { ...db.settings, rev: 8 };
    await click(byId('mode-simple'));
    await click(byId('rules-lock-dropped-dismiss'));
    db.locks = ALL_UNLOCKED;
    db.settings = { ...db.settings, rev: 9 };
    await click(byId('mode-simple'));
    db.locks = { ...ALL_UNLOCKED, userRules: true };
    db.settings = { ...db.settings, rev: 10 };
    await click(byId('mode-simple'));
    expect(byId('rules-lock-dropped')).toBeNull();
  });

  it('rules locked, unlocked, then locked again with no drafts: the drop notice is not repeated', async () => {
    const { db, api } = store(settings([cap, reads]));
    await mountDashboard(api);
    await click(inRow(0, 'rule-delete'));
    db.locks = { ...ALL_UNLOCKED, userRules: true };
    db.settings = { ...db.settings, rev: 8 };
    await click(byId('mode-simple'));
    expect(all('rules-lock-dropped')).toHaveLength(1);
    // Unlocked: the notice goes.
    db.locks = ALL_UNLOCKED;
    db.settings = { ...db.settings, rev: 9 };
    await click(byId('mode-simple'));
    expect(byId('rules-lock-dropped')).toBeNull();
    // Locked again with nothing unsaved: nothing was dropped, so nothing is said.
    db.locks = { ...ALL_UNLOCKED, userRules: true };
    db.settings = { ...db.settings, rev: 10 };
    await click(byId('mode-simple'));
    expect(byId('rules-lock-dropped')).toBeNull();
  });

  it('a part that throws is caught by a boundary that names the rules', async () => {
    expect(BOUNDARY_TEXT.rules).toBe('This part of the rules could not be shown. Try again.');
    const Thrower = (): null => {
      throw new Error('boom');
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await act(async () => {
      render(
        <Boundary failedText={BOUNDARY_TEXT.rules}>
          <Thrower />
        </Boundary>,
        root,
      );
    });
    errors.mockRestore();
    expect(byId('boundary')!.textContent).toContain(BOUNDARY_TEXT.rules);
  });

  it('a lead that throws too does not blank the section: the lead fails in its own boundary (final wave A1)', async () => {
    const Thrower = (): null => {
      throw new Error('boom');
    };
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await act(async () => {
      render(
        <div data-testid="section">
          <Boundary failedText={BOUNDARY_TEXT.rules} lead={<Thrower />}>
            <Thrower />
          </Boundary>
        </div>,
        root,
      );
    });
    errors.mockRestore();
    const notices = all('boundary').map((b) => b.textContent ?? '');
    expect(notices.some((t) => t.includes(BOUNDARY_TEXT.rules))).toBe(true);
    expect(notices.some((t) => t.includes(BOUNDARY_TEXT.section))).toBe(true);
    expect(byId('section')).not.toBeNull();
  });
});

describe('under the organization policy (Task 6)', () => {
  const overrideLocks: Locks = { ...ALL_UNLOCKED, userRules: true, siteActions: true };
  it('an allow-all warning names the organization only in a browser that is or was managed (fix round 1, M15)', async () => {
    const allowAll = { site: 'localhost:5190', tool: '*', action: 'allow' as const };
    await mount({ ...viewOf([allowAll]), policy: MANAGED });
    expect(all('rule-row')[0]!.querySelector('[data-testid="rule-warning"]')!.textContent).toBe(RULE_EDIT_TEXT.warnings.everyToolOnSite);
    render(null, root);
    await mount(viewOf([allowAll]));
    const shownText = all('rule-row')[0]!.querySelector('[data-testid="rule-warning"]')!.textContent!;
    expect(shownText).toBe('This rule lets every call to any tool on this site through without asking, even calls the protection level would ask about or block. Only a trap tool being called on the tab blocks it, and a call whose input could not be read in full still asks you first.');
    expect(shownText).not.toContain('organization');
  });

  it('USER_OVERRIDE_OFF under disableUserOverride, not otherwise; allow rules marked as not used, still listed', async () => {
    await mount({ ...viewOf([cap, reads], { locks: overrideLocks }), policy: OVERRIDE_OFF });
    expect(byId('user-override-off')!.textContent).toBe(USER_OVERRIDE_OFF);
    expect(all('rule-row')).toHaveLength(2);
    const marks = all('rule-not-used');
    expect(marks).toHaveLength(1);
    expect(marks[0]!.textContent).toBe(NOT_USED_TEXT.rule);
    expect(marks[0]!.closest('[data-testid="rule-row"]')).toBe(all('rule-row')[1]);
    // The disabled list says why, by its description.
    const fieldset = root.querySelector('.locked > fieldset')!;
    const ids = fieldset.getAttribute('aria-describedby')!.split(' ');
    expect(ids.map((id) => root.querySelector(`[id="${id}"]`)?.textContent)).toEqual(['Set by your organization', USER_OVERRIDE_OFF]);
    // The facts about the organization's rules show in a managed browser.
    for (const fact of RULES_TEXT.managedFacts) expect(text()).toContain(fact);
    render(null, root);
    await mount(viewOf([cap, reads]));
    expect(byId('user-override-off')).toBeNull();
    expect(byId('rule-not-used')).toBeNull();
  });
});
