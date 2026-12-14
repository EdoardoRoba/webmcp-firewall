/**
 * Rules (Advanced): the person's own allow / ask / block rules, which the engine checks before the
 * protection level (src/engine/decide.ts), and a read-only list of the organization's rules,
 * which it checks before those.
 *
 * Drafts: the list on screen is a working copy of the stored rules. Every rule enters it through
 * `ruleOf` (the engine's validator) or from the stored settings; Save rules writes the whole list
 * through the shell's `write`, where the worker validates it again. A refused save keeps the
 * working copy. When the stored rules change while there are unsaved changes or a rule is open in
 * the editor (another tab, or a write that raced this one: `conflict`), the working copy stays on
 * screen with a note that saving replaces the stored rules, and Save rules needs a second click;
 * nothing is discarded or overwritten silently. With no unsaved changes, the list follows what is
 * stored. The editor tracks the rule it edits by identity, never by index.
 *
 * The working copy lives in the shell (`SectionProps.rulesDraft`), so leaving the section or
 * switching to Simple keeps it; the shell flags it in the nav and guards unloading the page. It is
 * cleared by a save, by Discard changes, or when it equals the stored rules again. A policy lock
 * that turns on drops it, visibly.
 *
 * Rendering: every rule field, the organization's too, is shown as text through `shownInline`;
 * stored rules may be malformed (settings edited by hand), so each row's text is built by a total
 * function and the list sits in its own Boundary. 1,000 rules: each rule's row text is built once
 * per rule object (a WeakMap cache; `ROW_TEXT_STATS` counts the builds), so an edit or a move
 * builds at most one new row text and the rows themselves are a few plain elements.
 *
 * "Test a call" runs the engine's matcher (`testRule` → `firstMatchingRule`) on the working copy,
 * after the organization's rules, as the engine orders them. It tests rules only.
 */
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import { RULESET_LIMITS, validateRuleSet, type Rule } from '../../engine/rules';
import type { SettingsView } from '../../shared/page-api';
import type { Outcome } from '../../shared/types';
import { AlertText } from '../shared/AlertText';
import { Boundary, BOUNDARY_TEXT } from '../shared/Boundary';
import { Locked } from '../shared/Locked';
import { policyShown, userOverrideOff } from '../shared/policy';
import { conditionsSummary, defaultPortNote, draftOf, moveRule, RULE_EDIT_TEXT, ruleOf, rulesKey, ruleWarning, siteNeverMatches, testRule, warningForBrowser, type RuleDraft } from '../shared/rule-edit';
import { shown, shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';
import { NOT_USED_TEXT, READ_ONLY_NOTE, USER_OVERRIDE_OFF } from './shell-text';
import { StackCell } from '../shared/StackCell';
import { EMPTY_HELP, EmptyState } from '../shared/EmptyState';

const MAX_RULES = RULESET_LIMITS.maxRules;
const MAX_CHARS = RULESET_LIMITS.maxStringChars;
/** Errors listed at most under the editor. */
const MAX_ERRORS = 10;

const ACTION_LABEL: Record<Outcome, string> = { allow: 'Allow', ask: 'Ask', block: 'Block' };
const ACTIONS: readonly Outcome[] = ['allow', 'ask', 'block'];

export const RULES_TEXT = Object.freeze({
  title: 'Rules',
  help: 'First matching rule wins. Rules come before the protection level.',
  /** Shown only in a browser that is or was managed (a private person is never told about an organization). */
  managedFacts: Object.freeze(["Your organization's rules, if any, are checked first.", 'When one of them matches, your rules are not used.']) as readonly string[],
  facts: Object.freeze([
    'A rule also comes before your choice for the site on the Sites page.',
    'An Allow rule lets a call through even when the protection level would block it.',
    "When the firewall could not read all of a call's input, an Allow rule does not let it through: you are asked instead. Ask and Block rules still apply.",
    'If you chose "Allow this tool on this site" for a tool, an Ask rule for it does not ask again until the browser is closed or that choice is removed.',
    "Rules do not apply to the site's own page scripts: their calls are only logged.",
    "Once a trap tool has been called on a page, calls from assistants and other websites' scripts there are blocked, whatever a rule says.",
    'A form tool has no arguments to compare, so a rule with conditions never matches it.',
  ]) as readonly string[],
  syntax:
    'Site and Tool may use * for any characters and ? for one character; case does not matter. A site is its host, with :port when the port is not the usual one, for example localhost:5190 or *.example.test.',
  conditionsHelp:
    'Conditions are optional JSON: each argument name with its tests, for example {"amount": {"gt": 500}}. Tests: eq, ne, gt, gte, lt, lte, in, notIn, glob. A rule with conditions matches only a call that has every named argument and passes every test.',
  managedTitle: 'Rules set by your organization',
  managedNote: 'They are checked before yours and cannot be changed here.',
  yours: 'Your rules',
  columns: Object.freeze(['#', 'Site', 'Tool', 'Conditions', 'Action', 'Note', 'Change'] as const),
  empty: 'No rules yet.',
  edit: 'Edit',
  delete: 'Delete',
  up: 'Move up',
  down: 'Move down',
  add: 'Add rule',
  newRule: 'New rule',
  editRule: (n: number) => `Edit rule ${n}`,
  site: 'Site',
  tool: 'Tool',
  when: 'Conditions (JSON)',
  action: 'Action',
  note: 'Note',
  saveRule: 'Save rule',
  cancel: 'Cancel',
  apply: 'Save rules',
  discard: 'Discard changes',
  finishEditing: 'Save or cancel the rule you are editing first.',
  full: `You have ${MAX_RULES.toLocaleString('en-US')} rules, the most allowed. Delete one to add another.`,
  saved: 'Rules saved.',
  notSaved: 'Nothing was saved. Your changes are still here.',
  stale: 'The rules changed elsewhere. Your unsaved changes are still here; saving will replace the stored rules.',
  conflictOther: 'Other settings changed meanwhile, so nothing was saved. Your changes are still here; press Save rules again.',
  confirmReplace: 'Press Save rules again to replace the stored rules.',
  editGone: 'The rule you were editing is no longer in the list, so your edit was not applied.',
  lockDropped: 'Your organization now sets the rules. Unsaved changes were not saved.',
  unsavedElsewhere: 'You have unsaved rule changes. Switch to Advanced to see and save them.',
  neverMatches: "This rule's site can never match.",
  unreadableRule: 'This rule could not be read.',
  storedUnreadable: 'Your stored rules could not be read, so none are shown.',
  testTitle: 'Test a call',
  testIntro: 'This tests the rules as shown here, including unsaved changes.',
  testNotes: Object.freeze([
    'A rule open in the editor counts once you press Save rule.',
    'It tests rules only: the protection level, your choice for the site and what the firewall finds in a real call are not simulated, so a real call can end differently.',
    'Tool names are matched exactly as the site registers them. A name copied from the log may have been shortened or had hidden characters made visible.',
  ]) as readonly string[],
  testManagedIncluded: "Your organization's rules are tested first, as the firewall checks them.",
  testSite: 'Site',
  testTool: 'Tool',
  testArgs: 'Arguments (JSON)',
  testRun: 'Test',
  testSiteError: RULE_EDIT_TEXT.testSite,
  testError: (e: string) => `Could not test: ${e}`,
  matchUser: (n: number, a: string) => `Rule ${n} matches: ${a}`,
  matchManaged: (n: number, a: string) => `Your organization's rule ${n} matches: ${a}`,
  noMatch: 'No rule matches; the protection level and your choice for the site decide.',
});

// ---- row texts ---------------------------------------------------------------------------------

interface RowText {
  readable: boolean;
  site: string;
  tool: string;
  conditions: string;
  action: string;
  note: string;
  warning: string | null;
  never: boolean;
  portNote: string | null;
}

/** Row texts built so far (a test counts them: an edit or a move must not rebuild the list's texts). */
export const ROW_TEXT_STATS = { computed: 0 };
const rowTexts = new WeakMap<object, RowText>();

const UNREADABLE_ROW: RowText = { readable: false, site: '', tool: '', conditions: '', action: '', note: RULES_TEXT.unreadableRule, warning: null, never: false, portNote: null };
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isOutcome = (x: unknown): x is Outcome => (ACTIONS as readonly unknown[]).includes(x);

function buildRowText(r: unknown): RowText {
  ROW_TEXT_STATS.computed++;
  try {
    if (!isObj(r) || typeof r.site !== 'string' || typeof r.tool !== 'string' || !isOutcome(r.action)) return UNREADABLE_ROW;
    const rule = r as unknown as Rule;
    return {
      readable: true,
      site: shownInline(rule.site),
      tool: shownInline(rule.tool),
      conditions: shownInline(conditionsSummary(rule.when), RULE_EDIT_TEXT.summaryChars + 20),
      action: ACTION_LABEL[rule.action],
      note: typeof r.note === 'string' ? shownInline(r.note) : '',
      warning: ruleWarning(rule),
      never: siteNeverMatches(rule.site),
      portNote: defaultPortNote(rule.site),
    };
  } catch {
    return UNREADABLE_ROW;
  }
}

/** A rule's row text, built once per rule object. Total. */
function rowTextOf(r: unknown): RowText {
  if (typeof r !== 'object' || r === null) return buildRowText(r);
  const cached = rowTexts.get(r);
  if (cached !== undefined) return cached;
  const built = buildRowText(r);
  rowTexts.set(r, built);
  return built;
}

function storedRulesOf(view: SettingsView): { rules: Rule[]; readable: boolean } {
  try {
    const rules = view.settings.userRules.rules;
    return Array.isArray(rules) ? { rules, readable: true } : { rules: [], readable: false };
  } catch {
    return { rules: [], readable: false };
  }
}

function managedRulesOf(view: SettingsView): Rule[] {
  try {
    return Array.isArray(view.managedRules) ? view.managedRules : [];
  } catch {
    return [];
  }
}

// ---- rows --------------------------------------------------------------------------------------

function RuleCells({ t, n }: { t: RowText; n: number }) {
  return (
    <>
      <th scope="row">{n}</th>
      <StackCell label={RULES_TEXT.columns[1]} class="value">
        {t.site}
        {t.portNote !== null && (
          <p class="explain" data-testid="rule-port-note">
            {t.portNote}
          </p>
        )}
      </StackCell>
      <StackCell label={RULES_TEXT.columns[2]} class="value">
        {t.tool}
      </StackCell>
      <StackCell label={RULES_TEXT.columns[3]} class="value">
        {t.conditions}
      </StackCell>
      <StackCell label={RULES_TEXT.columns[4]}>{t.action}</StackCell>
      <StackCell label={RULES_TEXT.columns[5]} class="value">
        {t.note}
      </StackCell>
    </>
  );
}

/**
 * One rule: its row, then, when it has one, its warning as a block across the whole table (V1), so
 * a long warning is read as one paragraph and never squeezed into the Action column. Each rule is a
 * `tbody` of its own, so the warning stays with its rule.
 */
function RuleBody({ t, n, testid, children, notUsed = false, managed = true }: { t: RowText; n: number; testid: string; children: preact.ComponentChildren; notUsed?: boolean; /** The browser is or was managed (the warnings may name the organization). */ managed?: boolean }) {
  return (
    <tbody data-testid={testid}>
      <tr>
        <RuleCells t={t} n={n} />
        {children}
      </tr>
      {(t.never || t.warning !== null || notUsed) && (
        <tr class="warning-row">
          <td colSpan={RULES_TEXT.columns.length}>
            {notUsed && (
              <p class="notice" data-testid="rule-not-used">
                {NOT_USED_TEXT.rule}
              </p>
            )}
            {t.never && (
              <p class="alert" data-testid="rule-never">
                <AlertText text={RULES_TEXT.neverMatches} />
              </p>
            )}
            {t.warning !== null && (
              <p class="alert" data-testid="rule-warning">
                <AlertText text={warningForBrowser(t.warning, managed) ?? ''} />
              </p>
            )}
          </td>
        </tr>
      )}
    </tbody>
  );
}

function Head() {
  return (
    <thead>
      <tr>
        {RULES_TEXT.columns.map((c) => (
          <th key={c} scope="col">
            {c}
          </th>
        ))}
      </tr>
    </thead>
  );
}

// ---- the section -------------------------------------------------------------------------------

interface Editing {
  /** The rule being edited (by identity, in the working copy), or null for a new rule. */
  target: Rule | null;
  draft: RuleDraft;
  touched: boolean;
}

/** The unsaved state of the section, kept by the shell while the person is elsewhere. */
export interface RulesDraft {
  working: Rule[];
  /**
   * The stored rules' key the working copy was based on. Whenever the stored rules' key differs
   * (in any state: read-only, locked or away), the drafts are stale: the note shows and Save rules
   * needs a second click.
   */
  baseKey: string;
  editing: Editing | null;
  /** The stored rules' key the person agreed to replace (the first click, or a save refused with `conflict`). */
  armedFor: string | null;
  /** A save was refused with `conflict`: the stored rules the shell shows next count as agreed to replace. */
  conflictArm: boolean;
  /** The last save was refused with `conflict`. */
  conflicted: boolean;
}
export type RulesDraftUpdate = RulesDraft | null | ((prev: RulesDraft | null) => RulesDraft | null);
export interface RulesDraftSlot {
  value: RulesDraft | null;
  set(next: RulesDraftUpdate): void;
}

const EMPTY_DRAFT: RuleDraft = { site: '', tool: '', when: '', action: 'ask', note: '' };
type Status = 'saved' | 'not-saved' | 'confirm' | 'edit-gone' | null;
type Focus = { testid: 'rule-edit' | 'rule-up' | 'rule-down'; index: number } | { testid: 'rule-add' | 'rule-site' };
type Field = keyof RuleDraft;

const SITE_MESSAGES = new Set<string>([RULE_EDIT_TEXT.siteSpaces, RULE_EDIT_TEXT.siteUrl, RULE_EDIT_TEXT.siteDot, RULE_EDIT_TEXT.sitePortForm, RULE_EDIT_TEXT.siteHash, RULE_EDIT_TEXT.siteBackslash]);
/** The editor input an error is about, or null. */
function fieldOf(error: string): Field | null {
  if (SITE_MESSAGES.has(error) || error.startsWith('site') || error.startsWith('Write international')) return 'site';
  if (error.startsWith('tool')) return 'tool';
  if (error.startsWith('when') || error.startsWith('Conditions')) return 'when';
  if (error.startsWith('action')) return 'action';
  if (error.startsWith('note')) return 'note';
  return null;
}

export function Rules({ view, write, readOnly, rulesDraft, policy, lead }: Omit<SectionProps, 'view'> & { view: SettingsView }) {
  const overrideOff = userOverrideOff(view.policy ?? policy);
  const managedOnce = policyShown(view.policy ?? policy);
  const stored = storedRulesOf(view);
  const storedKey = rulesKey(stored.rules);
  const managed = managedRulesOf(view);
  const locked = view.locks?.userRules === true;

  // Without a shell slot (a section rendered alone), the draft lives here.
  const [localDraft, setLocalDraft] = useState<RulesDraft | null>(null);
  const slot: RulesDraftSlot = rulesDraft ?? { value: localDraft, set: setLocalDraft };
  const fresh: RulesDraft = { working: stored.rules, baseKey: storedKey, editing: null, armedFor: null, conflictArm: false, conflicted: false };
  // Read-only and locked show what is stored, never the drafts.
  const d: RulesDraft = readOnly || locked || slot.value === null ? fresh : slot.value;
  const { working, editing } = d;

  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const [saveErrors, setSaveErrors] = useState<string[]>([]);
  const [lockDropped, setLockDropped] = useState(false);
  const [test, setTest] = useState({ site: '', tool: '', args: '' });
  /** The test's answer; `failed`: the test could not run (it then looks like an alert). */
  const [testResult, setTestResult] = useState<{ text: string; failed: boolean }>({ text: '', failed: false });
  const sectionRef = useRef<HTMLElement>(null);
  const focusNext = useRef<Focus | null>(null);

  const workingKey = useMemo(() => rulesKey(working), [working]);
  const dirty = workingKey !== storedKey;
  const listCheck = useMemo(() => validateRuleSet({ format: 'webmcp-firewall.rules', version: 1, rules: working }), [working]);
  const check = useMemo(() => (editing === null ? null : ruleOf(editing.draft)), [editing]);

  /** The next draft state; none (null) once it holds nothing unsaved. */
  const update = (next: RulesDraft): void => {
    slot.set(next.editing === null && rulesKey(next.working) === storedKey ? null : next);
  };

  // Drafts that equal the stored rules again are no drafts. A save refused with `conflict` counts
  // as the first click for the stored rules the shell read after it. Neither depends on read-only
  // or locked: staleness itself is computed on every render from `baseKey`.
  const conflictArm = slot.value?.conflictArm === true;
  useEffect(() => {
    const v = slot.value;
    if (v === null) return;
    if (v.editing === null && rulesKey(v.working) === storedKey) return slot.set(null);
    if (v.conflictArm) slot.set({ ...v, conflictArm: false, armedFor: storedKey });
  }, [storedKey, conflictArm]);

  // Without the shell (a section rendered alone), a lock that turns on drops the drafts here, and
  // says so; with it, the shell does (the drafts may be dropped while the section is not shown).
  useEffect(() => {
    if (rulesDraft !== undefined || !locked || slot.value === null) return;
    slot.set(null);
    setLockDropped(true);
  }, [locked]);

  // Focus after a move, a delete or the editor opening or closing.
  useEffect(() => {
    const f = focusNext.current;
    focusNext.current = null;
    const root = sectionRef.current;
    if (f === null || root === null) return;
    const byTestId = (el: ParentNode | undefined, id: string) => el?.querySelector<HTMLElement>(`[data-testid="${id}"]`) ?? null;
    const usable = (el: HTMLElement | null) => el !== null && !(el as HTMLButtonElement).disabled;
    let el: HTMLElement | null;
    if (!('index' in f)) el = byTestId(root, f.testid);
    else {
      const row = root.querySelectorAll<HTMLElement>('[data-testid="rule-row"]')[f.index];
      el = byTestId(row, f.testid);
      if (!usable(el) && f.testid !== 'rule-edit') el = byTestId(row, f.testid === 'rule-up' ? 'rule-down' : 'rule-up');
      if (!usable(el)) el = byTestId(row, 'rule-edit');
    }
    if (!usable(el) && f.testid === 'rule-add') {
      const rows = root.querySelectorAll<HTMLElement>('[data-testid="rule-row"]');
      el = byTestId(rows[rows.length - 1], 'rule-edit');
    }
    el?.focus();
  });

  const stale = slot.value !== null && slot.value.baseKey !== storedKey;
  const blocked = readOnly || locked || busy;
  const rowsLocked = blocked || editing !== null;
  const edited = (): void => {
    setStatus(null);
    setSaveErrors([]);
  };
  /** A change of the list: refused while blocked or while a rule is open in the editor. */
  const change = (next: Rule[], focus: Focus): void => {
    if (rowsLocked) return;
    focusNext.current = focus;
    update({ ...d, working: next });
    edited();
  };

  const startEdit = (target: Rule | null): void => {
    if (rowsLocked) return;
    if (target === null && working.length >= MAX_RULES) return;
    focusNext.current = { testid: 'rule-site' };
    slot.set({ ...d, editing: { target, draft: target === null ? EMPTY_DRAFT : draftOf(target), touched: target !== null } });
  };
  const setDraft = (k: Field) => (e: Event) => {
    if (blocked) return;
    const v = (e.currentTarget as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value;
    slot.set((prev) => {
      const ed = prev?.editing;
      if (prev === null || ed === null || ed === undefined) return prev;
      return { ...prev, editing: { ...ed, touched: true, draft: { ...ed.draft, [k]: k === 'action' ? (isOutcome(v) ? v : ed.draft.action) : v } } };
    });
  };
  /** Back to the row's Edit button (by identity), or Add rule for a new rule. */
  const focusAfterEdit = (list: Rule[], rule: Rule | null, isNew: boolean): void => {
    const at = rule === null ? -1 : list.indexOf(rule);
    focusNext.current = isNew || at < 0 ? { testid: 'rule-add' } : { testid: 'rule-edit', index: at };
  };
  const saveRule = (): void => {
    if (blocked || editing === null || check === null || !check.ok) return;
    const { target } = editing;
    if (target === null) {
      const next = [...working, check.rule];
      focusAfterEdit(next, check.rule, true);
      update({ ...d, working: next, editing: null });
      edited();
      return;
    }
    const at = working.indexOf(target);
    if (at < 0) {
      // Never written over another rule: the edit is dropped, visibly.
      focusAfterEdit(working, null, true);
      update({ ...d, editing: null });
      setStatus('edit-gone');
      return;
    }
    const next = working.map((r, i) => (i === at ? check.rule : r));
    focusAfterEdit(next, check.rule, false);
    update({ ...d, working: next, editing: null });
    edited();
  };
  const cancelEdit = (): void => {
    if (editing === null) return;
    focusAfterEdit(working, editing.target, editing.target === null);
    update({ ...d, editing: null });
  };

  const apply = async (): Promise<void> => {
    if (blocked || editing !== null || !dirty || !listCheck.ok) return;
    if (stale && d.armedFor !== storedKey) {
      update({ ...d, armedFor: storedKey });
      setStatus('confirm');
      return;
    }
    setBusy(true);
    edited();
    const r = await write({ userRules: { format: 'webmcp-firewall.rules', version: 1, rules: working } }, { handled: ['invalid', 'conflict'] });
    setBusy(false);
    if (r.ok) {
      slot.set(null);
      setStatus('saved');
      return;
    }
    setStatus('not-saved');
    if (r.error === 'conflict') {
      slot.set((prev) => (prev === null ? prev : { ...prev, conflicted: true, conflictArm: true }));
    }
    if (r.error === 'invalid') setSaveErrors(Array.isArray(r.errors) ? r.errors.filter((e): e is string => typeof e === 'string') : []);
  };

  const discard = (): void => {
    if (blocked || (!dirty && editing === null)) return;
    slot.set(null);
    edited();
  };

  const runTest = (): void => {
    const site = test.site.trim();
    const tool = test.tool;
    if (managed.length > 0) {
      const m = testRule(managed, site, tool, test.args);
      if (!m.ok) return setTestResult({ text: RULES_TEXT.testError(m.error), failed: true });
      if (m.match >= 0) return setTestResult({ text: RULES_TEXT.matchManaged(m.match + 1, ACTION_LABEL[m.action!]), failed: false });
    }
    const u = testRule(working, site, tool, test.args);
    if (!u.ok) return setTestResult({ text: RULES_TEXT.testError(u.error), failed: true });
    setTestResult({ text: u.match < 0 ? RULES_TEXT.noMatch : RULES_TEXT.matchUser(u.match + 1, ACTION_LABEL[u.action!]), failed: false });
  };

  const draftErrors = editing !== null && editing.touched && check !== null && !check.ok ? check.errors : [];
  // The open rule's own errors, in the editor next to its fields; the whole list's (save errors, the
  // list check) under the list, where they stay while the editor opens and closes (never re-announced).
  const draftShown = draftErrors.slice(0, MAX_ERRORS);
  const listShown = [...saveErrors, ...(listCheck.ok ? [] : listCheck.errors)].slice(0, MAX_ERRORS);
  const invalid = new Set(draftErrors.map(fieldOf));
  /** aria attributes of an editor input: invalid and described by the errors when an error is about it. */
  const aria = (f: Field) => (invalid.has(f) ? { 'aria-invalid': 'true' as const, 'aria-describedby': f === 'when' ? 'rule-errors rule-when-help' : 'rule-errors' } : f === 'when' ? { 'aria-describedby': 'rule-when-help' } : {});

  const draftWarning = check?.ok === true ? warningForBrowser(ruleWarning(check.rule), managedOnce) : null;
  const full = working.length >= MAX_RULES;
  const editingAt = editing?.target == null ? -1 : working.indexOf(editing.target);
  const statusText = status === 'saved' ? RULES_TEXT.saved : status === 'not-saved' ? RULES_TEXT.notSaved : status === 'confirm' ? RULES_TEXT.confirmReplace : status === 'edit-gone' ? RULES_TEXT.editGone : '';
  const statusFailed = status === 'not-saved' || status === 'edit-gone';
  const errorList = (id: 'rule-errors' | 'rule-list-errors', errors: readonly string[]) =>
    errors.length > 0 ? (
      <ul class="alert" role="alert" id={id} data-testid={id}>
        {errors.map((e, i) => (
          <li key={i}>{shown(e)}</li>
        ))}
      </ul>
    ) : null;

  return (
    <section aria-labelledby="section-title" data-testid="rules" ref={sectionRef}>
      <h2 id="section-title">{RULES_TEXT.title}</h2>
      {lead}
      {readOnly && (
        <p class="notice" data-testid="read-only">
          {READ_ONLY_NOTE}
        </p>
      )}
      {readOnly && slot.value !== null && (
        <p class="notice" data-testid="rules-unsaved-elsewhere">
          {RULES_TEXT.unsavedElsewhere}
        </p>
      )}
      <p data-testid="rules-help">{RULES_TEXT.help}</p>
      <ul class="explain" data-testid="rules-facts">
        {[...(managedOnce ? RULES_TEXT.managedFacts : []), ...RULES_TEXT.facts].map((f) => (
          <li key={f}>{f}</li>
        ))}
      </ul>

      {managed.length > 0 && (
        <section aria-labelledby="managed-title" data-testid="managed-rules">
          <h3 id="managed-title">{RULES_TEXT.managedTitle}</h3>
          <p class="notice">{RULES_TEXT.managedNote}</p>
          <Boundary failedText={BOUNDARY_TEXT.rules}>
            <table class="log stack rules">
              <Head />
              {managed.map((r, i) => (
                <RuleBody key={i} t={rowTextOf(r)} n={i + 1} testid="managed-rule-row">
                  <td />
                </RuleBody>
              ))}
            </table>
          </Boundary>
        </section>
      )}

      <h3 id="rules-yours">{RULES_TEXT.yours}</h3>
      {overrideOff && (
        <p class="notice" id="rules-user-override-off" data-testid="user-override-off">
          {USER_OVERRIDE_OFF}
        </p>
      )}
      <p class="explain">{RULES_TEXT.syntax}</p>
      {!stored.readable && (
        <p class="alert" role="alert" data-testid="rules-unreadable">
          <AlertText text={RULES_TEXT.storedUnreadable} />
        </p>
      )}
      {lockDropped && locked && (
        <p class="alert" role="alert" data-testid="rules-lock-dropped">
          <AlertText text={RULES_TEXT.lockDropped} />
        </p>
      )}
      <Locked locked={locked} describedBy={overrideOff ? 'rules-user-override-off' : undefined}>
        <fieldset class="plain" disabled={readOnly || busy}>
          {working.length === 0 ? (
            <EmptyState testid="rules-empty" title={RULES_TEXT.empty}>
              {EMPTY_HELP.rules}
            </EmptyState>
          ) : (
            <Boundary failedText={BOUNDARY_TEXT.rules}>
              <table class="log stack rules" aria-labelledby="rules-yours" data-testid="rules-list">
                <Head />
                {working.map((r, i) => (
                  <RuleBody key={i} t={rowTextOf(r)} n={i + 1} testid="rule-row" notUsed={overrideOff && isObj(r) && r.action === 'allow'} managed={managedOnce}>
                    <StackCell label={RULES_TEXT.columns[6]} class="actions">
                      {/* Two compact rows at wide widths: Edit and Delete, then the moves; one wrapped row in the cards. */}
                      <div class="rule-actions">
                        <button type="button" data-testid="rule-edit" aria-label={`${RULES_TEXT.edit} rule ${i + 1}`} disabled={rowsLocked} onClick={() => startEdit(r)}>
                          {RULES_TEXT.edit}
                        </button>{' '}
                        <button
                          type="button"
                          class="danger"
                          data-testid="rule-delete"
                          aria-label={`${RULES_TEXT.delete} rule ${i + 1}`}
                          disabled={rowsLocked}
                          // Focus goes to an Edit button, never to the next Delete: holding Enter deletes one rule.
                          onClick={() => change(working.filter((_, j) => j !== i), working.length === 1 ? { testid: 'rule-add' } : { testid: 'rule-edit', index: Math.min(i, working.length - 2) })}
                        >
                          {RULES_TEXT.delete}
                        </button>{' '}
                        <button
                          type="button"
                          data-testid="rule-up"
                          aria-label={`${RULES_TEXT.up}: rule ${i + 1}`}
                          disabled={rowsLocked || i === 0}
                          onClick={() => change(moveRule(working, i, i - 1), { testid: 'rule-up', index: i - 1 })}
                        >
                          {RULES_TEXT.up}
                        </button>{' '}
                        <button
                          type="button"
                          data-testid="rule-down"
                          aria-label={`${RULES_TEXT.down}: rule ${i + 1}`}
                          disabled={rowsLocked || i === working.length - 1}
                          onClick={() => change(moveRule(working, i, i + 1), { testid: 'rule-down', index: i + 1 })}
                        >
                          {RULES_TEXT.down}
                        </button>
                      </div>
                    </StackCell>
                  </RuleBody>
                ))}
              </table>
            </Boundary>
          )}
          <div class="row">
            <button type="button" data-testid="rule-add" disabled={rowsLocked || full} onClick={() => startEdit(null)}>
              {RULES_TEXT.add}
            </button>
            {full && (
              <p class="notice" data-testid="rules-full">
                {RULES_TEXT.full}
              </p>
            )}
          </div>

          {editing !== null && (
            <form
              class="rule-editor fields"
              aria-labelledby="rule-editor-title"
              data-testid="rule-editor"
              onSubmit={(e) => {
                e.preventDefault();
                saveRule();
              }}
            >
              <h4 id="rule-editor-title">{editingAt < 0 ? RULES_TEXT.newRule : RULES_TEXT.editRule(editingAt + 1)}</h4>
              <label>
                {RULES_TEXT.site} <input type="text" data-testid="rule-site" maxLength={MAX_CHARS} value={editing.draft.site} onInput={setDraft('site')} {...aria('site')} />
              </label>
              {check?.ok === true && defaultPortNote(check.rule.site) !== null && (
                <p class="explain" data-testid="rule-draft-port">
                  {defaultPortNote(check.rule.site)}
                </p>
              )}
              <label>
                {RULES_TEXT.tool} <input type="text" data-testid="rule-tool" maxLength={MAX_CHARS} value={editing.draft.tool} onInput={setDraft('tool')} {...aria('tool')} />
              </label>
              <label>
                {RULES_TEXT.when} <textarea data-testid="rule-when" maxLength={RULE_EDIT_TEXT.whenMaxChars} rows={4} value={editing.draft.when} onInput={setDraft('when')} {...aria('when')} />
              </label>
              <p id="rule-when-help" class="explain">
                {RULES_TEXT.conditionsHelp}
              </p>
              <label>
                {RULES_TEXT.action}{' '}
                <select data-testid="rule-action" value={editing.draft.action} onChange={setDraft('action')} {...aria('action')}>
                  {ACTIONS.map((a) => (
                    <option key={a} value={a}>
                      {ACTION_LABEL[a]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {RULES_TEXT.note} <input type="text" data-testid="rule-note" maxLength={MAX_CHARS} value={editing.draft.note} onInput={setDraft('note')} {...aria('note')} />
              </label>
              {errorList('rule-errors', draftShown)}
              <div role="status" aria-live="polite" data-testid="rule-draft-live">
                {draftWarning !== null && (
                  <p class="alert" data-testid="rule-draft-warning">
                    <AlertText text={draftWarning} />
                  </p>
                )}
              </div>
              <div class="row">
                <button type="submit" class="primary" data-testid="rule-save" disabled={blocked || check === null || !check.ok}>
                  {RULES_TEXT.saveRule}
                </button>
                <button type="button" data-testid="rule-cancel" onClick={cancelEdit}>
                  {RULES_TEXT.cancel}
                </button>
              </div>
            </form>
          )}

          {errorList('rule-list-errors', listShown)}
          {stale && !readOnly && !locked && (
            <p class="alert" role="alert" data-testid="rules-stale">
              <AlertText text={RULES_TEXT.stale} />
            </p>
          )}
          {!stale && d.conflicted && (
            <p class="alert" role="alert" data-testid="rules-conflict">
              <AlertText text={RULES_TEXT.conflictOther} />
            </p>
          )}
          {editing !== null && (
            <p class="notice" data-testid="rules-editing">
              {RULES_TEXT.finishEditing}
            </p>
          )}
          <div class="row main-actions">
            <button type="button" class="primary" data-testid="rules-apply" disabled={blocked || editing !== null || !dirty || !listCheck.ok} onClick={() => void apply()}>
              {RULES_TEXT.apply}
            </button>
            <button type="button" data-testid="rules-discard" disabled={blocked || (!dirty && editing === null)} onClick={discard}>
              {RULES_TEXT.discard}
            </button>
          </div>
        </fieldset>
      </Locked>
      {/* One live region for every outcome: a failure (nothing saved, an edit dropped) looks like an alert. */}
      <p class={statusFailed ? 'alert' : 'notice'} role="status" aria-live="polite" data-testid="rules-status">
        {statusFailed ? <AlertText text={statusText} /> : statusText}
      </p>

      <section aria-labelledby="rule-test-title" data-testid="rule-test">
        <h3 id="rule-test-title">{RULES_TEXT.testTitle}</h3>
        <p>{RULES_TEXT.testIntro}</p>
        <ul class="explain">
          {RULES_TEXT.testNotes.map((n) => (
            <li key={n}>{n}</li>
          ))}
          {managed.length > 0 && <li>{RULES_TEXT.testManagedIncluded}</li>}
        </ul>
        <form
          class="fields"
          aria-labelledby="rule-test-title"
          onSubmit={(e) => {
            e.preventDefault();
            runTest();
          }}
        >
          <label>
            {RULES_TEXT.testSite} <input type="text" data-testid="test-site" maxLength={MAX_CHARS} value={test.site} onInput={(e) => setTest((t) => ({ ...t, site: e.currentTarget.value }))} />
          </label>
          <label>
            {RULES_TEXT.testTool} <input type="text" data-testid="test-tool" maxLength={MAX_CHARS} value={test.tool} onInput={(e) => setTest((t) => ({ ...t, tool: e.currentTarget.value }))} />
          </label>
          <label>
            {RULES_TEXT.testArgs}{' '}
            <textarea data-testid="test-args" rows={2} maxLength={RULE_EDIT_TEXT.argsMaxChars} value={test.args} onInput={(e) => setTest((t) => ({ ...t, args: e.currentTarget.value }))} />
          </label>
          <button type="submit" data-testid="test-run">
            {RULES_TEXT.testRun}
          </button>
        </form>
        <p class={testResult.failed ? 'alert' : 'notice'} role="status" aria-live="polite" data-testid="test-result">
          {testResult.failed ? <AlertText text={testResult.text} /> : testResult.text}
        </p>
      </section>
    </section>
  );
}
