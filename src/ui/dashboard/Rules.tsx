/**
 * Rules (Advanced): the person's own allow / ask / block rules, which the engine checks before the
 * protection level (src/engine/decide.ts), and a read-only list of the organization's rules,
 * which it checks before those.
 *
 * Drafts: the list on screen is a working copy of the stored rules. Every rule enters it through
 * `ruleOf` (the engine's validator) or from the stored settings; Save rules writes the whole list
 * through the shell's `write`, where the worker validates it again. A refused save keeps the
 * working copy. When the stored rules change while there are unsaved changes (another tab, or a
 * write that raced this one: `conflict`), the working copy stays on screen with a note that saving
 * replaces the stored rules; nothing is discarded or overwritten without a click on Save rules.
 * With no unsaved changes, the list follows what is stored.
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
import { useEffect, useMemo, useState } from 'preact/hooks';
import { RULESET_LIMITS, validateRuleSet, type Rule } from '../../engine/rules';
import type { SettingsView } from '../../shared/page-api';
import type { Outcome } from '../../shared/types';
import { Boundary, BOUNDARY_TEXT } from '../shared/Boundary';
import { Locked } from '../shared/Locked';
import { allowsEverything, conditionsSummary, draftOf, everySite, moveRule, RULE_EDIT_TEXT, ruleOf, testRule, type RuleDraft } from '../shared/rule-edit';
import { shown, shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';
import { READ_ONLY_NOTE } from './shell-text';

const MAX_RULES = RULESET_LIMITS.maxRules;
const MAX_CHARS = RULESET_LIMITS.maxStringChars;
/** Errors listed at most under the editor. */
const MAX_ERRORS = 10;

const ACTION_LABEL: Record<Outcome, string> = { allow: 'Allow', ask: 'Ask', block: 'Block' };
const ACTIONS: readonly Outcome[] = ['allow', 'ask', 'block'];

export const RULES_TEXT = Object.freeze({
  title: 'Rules',
  help: 'First matching rule wins. Rules come before the protection level.',
  facts: Object.freeze([
    "Your organization's rules, if any, are checked first.",
    'When one of them matches, your rules are not used.',
    'A rule also comes before your choice for the site on the Sites page.',
    'An Allow rule lets a call through even when the protection level would block it.',
    "When the firewall could not read all of a call's input, an Allow rule does not let it through: you are asked instead. Ask and Block rules still apply.",
    'If you chose "Allow this tool on this site" for a tool, an Ask rule for it does not ask again until the browser is closed or that choice is removed.',
    "Rules do not apply to the site's own page scripts: their calls are only logged.",
    'Once a decoy tool has been called on a page, every call there is blocked, whatever a rule says.',
    'A form tool has no arguments to compare, so a rule with conditions never matches it.',
  ]) as readonly string[],
  syntax:
    'Site and Tool may use * for any characters and ? for one character; case does not matter. A site is its host, with :port when the port is not the usual one, for example localhost:5190 or *.example.test.',
  conditionsHelp:
    'Conditions are optional JSON: each argument name with its tests, for example {"amount": {"gt": 500}}. Tests: eq, ne, gt, gte, lt, lte, in, notIn, glob. A rule with conditions matches only a call that has every named argument and passes every test.',
  managedTitle: 'Rules set by your organization',
  managedNote: 'They are checked before yours and cannot be changed here.',
  yours: 'Your rules',
  columns: Object.freeze(['#', 'Site', 'Tool', 'Conditions', 'Action', 'Note', 'Change']) as readonly string[],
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
  allowsEverything: 'This rule allows every tool on this site without checks.',
  allowsEverywhere: 'This rule allows every tool on every site without checks.',
  unreadableRule: 'This rule could not be read.',
  storedUnreadable: 'Your stored rules could not be read, so none are shown.',
  testTitle: 'Test a call',
  testIntro: 'This tests the rules as shown here, including unsaved changes.',
  testNotes: Object.freeze([
    'A rule open in the editor counts once you press Save rule.',
    'It tests rules only: the protection level, your choice for the site and what the firewall finds in a real call are not simulated, so a real call can end differently.',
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
  noMatch: 'No rule matches; the protection level decides.',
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
}

/** Row texts built so far (a test counts them: an edit or a move must not rebuild the list's texts). */
export const ROW_TEXT_STATS = { computed: 0 };
const rowTexts = new WeakMap<object, RowText>();

const UNREADABLE_ROW: RowText = { readable: false, site: '', tool: '', conditions: '', action: '', note: RULES_TEXT.unreadableRule, warning: null };
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isOutcome = (x: unknown): x is Outcome => (ACTIONS as readonly unknown[]).includes(x);

function buildRowText(r: unknown): RowText {
  ROW_TEXT_STATS.computed++;
  try {
    if (!isObj(r) || typeof r.site !== 'string' || typeof r.tool !== 'string' || !isOutcome(r.action)) return UNREADABLE_ROW;
    const rule = r as unknown as Rule;
    const warning = allowsEverything(rule) ? (everySite(rule.site) ? RULES_TEXT.allowsEverywhere : RULES_TEXT.allowsEverything) : null;
    return {
      readable: true,
      site: shownInline(rule.site),
      tool: shownInline(rule.tool),
      conditions: shownInline(conditionsSummary(rule.when), RULE_EDIT_TEXT.summaryChars + 20),
      action: ACTION_LABEL[rule.action],
      note: typeof r.note === 'string' ? shownInline(r.note) : '',
      warning,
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

/** A comparable key of a rule list (field order fixed); a list that cannot be read gets a key of its own. */
let unreadableKeys = 0;
function listKey(rules: readonly unknown[]): string {
  try {
    return JSON.stringify(rules.map((r) => (isObj(r) ? [r.site, r.tool, r.when, r.action, r.note] : r)));
  } catch {
    return `\u0000${++unreadableKeys}`;
  }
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
      <td class="value">{t.site}</td>
      <td class="value">{t.tool}</td>
      <td class="value">{t.conditions}</td>
      <td>
        {t.action}
        {t.warning !== null && (
          <p class="alert" data-testid="rule-warning">
            {t.warning}
          </p>
        )}
      </td>
      <td class="value">{t.note}</td>
    </>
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
  /** The rule's index in the working list, or null for a new rule. */
  index: number | null;
  draft: RuleDraft;
  touched: boolean;
}

const EMPTY_DRAFT: RuleDraft = { site: '', tool: '', when: '', action: 'ask', note: '' };
type Status = 'saved' | 'not-saved' | null;

export function Rules({ view, write, readOnly }: Omit<SectionProps, 'view'> & { view: SettingsView }) {
  const stored = storedRulesOf(view);
  const storedKey = listKey(stored.rules);
  const managed = managedRulesOf(view);
  const locked = view.locks?.userRules === true;

  const [working, setWorking] = useState<Rule[]>(stored.rules);
  const [base, setBase] = useState<{ key: string }>({ key: storedKey });
  const [stale, setStale] = useState(false);
  const [conflicted, setConflicted] = useState(false);
  const [editing, setEditing] = useState<Editing | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<Status>(null);
  const [saveErrors, setSaveErrors] = useState<string[]>([]);
  const [test, setTest] = useState({ site: '', tool: '', args: '' });
  const [testResult, setTestResult] = useState('');

  const workingKey = useMemo(() => listKey(working), [working]);
  const dirty = workingKey !== storedKey;
  const listCheck = useMemo(() => validateRuleSet({ format: 'webmcp-firewall.rules', version: 1, rules: working }), [working]);
  const check = useMemo(() => (editing === null ? null : ruleOf(editing.draft)), [editing]);

  // The stored rules changed (a save, a refresh after a conflict, another tab): follow them unless
  // there are unsaved changes, which stay on screen with the stale note.
  useEffect(() => {
    if (workingKey === storedKey) {
      setStale(false);
    } else if (workingKey === base.key) {
      setWorking(stored.rules);
      setStale(false);
    } else {
      setStale(true);
    }
    setBase({ key: storedKey });
  }, [storedKey]);

  const blocked = readOnly || locked || busy;
  const edited = (): void => {
    setStatus(null);
    setSaveErrors([]);
  };
  const change = (next: Rule[]): void => {
    if (blocked) return;
    setWorking(next);
    edited();
  };

  const startEdit = (index: number | null): void => {
    if (blocked || editing !== null) return;
    if (index === null && working.length >= MAX_RULES) return;
    setEditing({ index, draft: index === null ? EMPTY_DRAFT : draftOf(working[index]!), touched: index !== null });
  };
  const setDraft = (k: keyof RuleDraft) => (e: Event) => {
    const v = (e.currentTarget as HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement).value;
    setEditing((ed) => (ed === null ? ed : { ...ed, touched: true, draft: { ...ed.draft, [k]: k === 'action' ? (isOutcome(v) ? v : ed.draft.action) : v } }));
  };
  const saveRule = (): void => {
    if (blocked || editing === null || check === null || !check.ok) return;
    const { index } = editing;
    change(index === null ? [...working, check.rule] : working.map((r, i) => (i === index ? check.rule : r)));
    setEditing(null);
  };

  const apply = async (): Promise<void> => {
    if (blocked || editing !== null || !dirty || !listCheck.ok) return;
    setBusy(true);
    edited();
    const r = await write({ userRules: { format: 'webmcp-firewall.rules', version: 1, rules: working } }, { handled: ['invalid', 'conflict'] });
    setBusy(false);
    if (r.ok) {
      setStatus('saved');
      setStale(false);
      setConflicted(false);
      return;
    }
    setStatus('not-saved');
    setConflicted(r.error === 'conflict');
    if (r.error === 'invalid') setSaveErrors(Array.isArray(r.errors) ? r.errors.filter((e): e is string => typeof e === 'string') : []);
  };

  const discard = (): void => {
    if (blocked || !dirty) return;
    setWorking(stored.rules);
    setEditing(null);
    setStale(false);
    setConflicted(false);
    edited();
  };

  const runTest = (): void => {
    const site = test.site.trim();
    const tool = test.tool;
    if (managed.length > 0) {
      const m = testRule(managed, site, tool, test.args);
      if (!m.ok) return setTestResult(RULES_TEXT.testError(m.error));
      if (m.match >= 0) return setTestResult(RULES_TEXT.matchManaged(m.match + 1, ACTION_LABEL[m.action!]));
    }
    const u = testRule(working, site, tool, test.args);
    if (!u.ok) return setTestResult(RULES_TEXT.testError(u.error));
    setTestResult(u.match < 0 ? RULES_TEXT.noMatch : RULES_TEXT.matchUser(u.match + 1, ACTION_LABEL[u.action!]));
  };

  const errors: string[] = [];
  if (editing !== null && editing.touched && check !== null && !check.ok) errors.push(...check.errors);
  errors.push(...saveErrors);
  if (!listCheck.ok) errors.push(...listCheck.errors);
  const shownErrors = errors.slice(0, MAX_ERRORS);

  const draftRule = check?.ok === true ? check.rule : null;
  const draftWarning = draftRule !== null && allowsEverything(draftRule) ? (everySite(draftRule.site) ? RULES_TEXT.allowsEverywhere : RULES_TEXT.allowsEverything) : null;
  const rowsLocked = blocked || editing !== null;
  const full = working.length >= MAX_RULES;

  return (
    <section aria-labelledby="section-title" data-testid="rules">
      <h2 id="section-title">{RULES_TEXT.title}</h2>
      {readOnly && (
        <p class="notice" data-testid="read-only">
          {READ_ONLY_NOTE}
        </p>
      )}
      <p data-testid="rules-help">{RULES_TEXT.help}</p>
      <ul class="explain" data-testid="rules-facts">
        {RULES_TEXT.facts.map((f) => (
          <li key={f}>{f}</li>
        ))}
      </ul>

      {managed.length > 0 && (
        <section aria-labelledby="managed-title" data-testid="managed-rules">
          <h3 id="managed-title">{RULES_TEXT.managedTitle}</h3>
          <p class="notice">{RULES_TEXT.managedNote}</p>
          <Boundary failedText={BOUNDARY_TEXT.rules}>
            <table class="log">
              <Head />
              <tbody>
                {managed.map((r, i) => (
                  <tr key={i} data-testid="managed-rule-row">
                    <RuleCells t={rowTextOf(r)} n={i + 1} />
                    <td />
                  </tr>
                ))}
              </tbody>
            </table>
          </Boundary>
        </section>
      )}

      <h3 id="rules-yours">{RULES_TEXT.yours}</h3>
      <p class="explain">{RULES_TEXT.syntax}</p>
      {!stored.readable && (
        <p class="alert" role="alert" data-testid="rules-unreadable">
          {RULES_TEXT.storedUnreadable}
        </p>
      )}
      <Locked locked={locked}>
        <fieldset class="plain" disabled={readOnly || busy}>
          {working.length === 0 ? (
            <p data-testid="rules-empty">{RULES_TEXT.empty}</p>
          ) : (
            <Boundary failedText={BOUNDARY_TEXT.rules}>
              <table class="log" aria-labelledby="rules-yours" data-testid="rules-list">
                <Head />
                <tbody>
                  {working.map((r, i) => (
                    <tr key={i} data-testid="rule-row">
                      <RuleCells t={rowTextOf(r)} n={i + 1} />
                      <td>
                        <button type="button" data-testid="rule-edit" aria-label={`${RULES_TEXT.edit} rule ${i + 1}`} disabled={rowsLocked} onClick={() => startEdit(i)}>
                          {RULES_TEXT.edit}
                        </button>{' '}
                        <button type="button" data-testid="rule-delete" aria-label={`${RULES_TEXT.delete} rule ${i + 1}`} disabled={rowsLocked} onClick={() => !rowsLocked && change(working.filter((_, j) => j !== i))}>
                          {RULES_TEXT.delete}
                        </button>{' '}
                        <button type="button" data-testid="rule-up" aria-label={`${RULES_TEXT.up}: rule ${i + 1}`} disabled={rowsLocked || i === 0} onClick={() => !rowsLocked && change(moveRule(working, i, i - 1))}>
                          {RULES_TEXT.up}
                        </button>{' '}
                        <button
                          type="button"
                          data-testid="rule-down"
                          aria-label={`${RULES_TEXT.down}: rule ${i + 1}`}
                          disabled={rowsLocked || i === working.length - 1}
                          onClick={() => !rowsLocked && change(moveRule(working, i, i + 1))}
                        >
                          {RULES_TEXT.down}
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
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
              class="rule-editor"
              aria-labelledby="rule-editor-title"
              data-testid="rule-editor"
              onSubmit={(e) => {
                e.preventDefault();
                saveRule();
              }}
            >
              <h4 id="rule-editor-title">{editing.index === null ? RULES_TEXT.newRule : RULES_TEXT.editRule(editing.index + 1)}</h4>
              <label>
                {RULES_TEXT.site} <input type="text" data-testid="rule-site" maxLength={MAX_CHARS} value={editing.draft.site} onInput={setDraft('site')} />
              </label>
              <label>
                {RULES_TEXT.tool} <input type="text" data-testid="rule-tool" maxLength={MAX_CHARS} value={editing.draft.tool} onInput={setDraft('tool')} />
              </label>
              <label>
                {RULES_TEXT.when}{' '}
                <textarea data-testid="rule-when" maxLength={RULE_EDIT_TEXT.whenMaxChars} rows={4} aria-describedby="rule-when-help" value={editing.draft.when} onInput={setDraft('when')} />
              </label>
              <p id="rule-when-help" class="explain">
                {RULES_TEXT.conditionsHelp}
              </p>
              <label>
                {RULES_TEXT.action}{' '}
                <select data-testid="rule-action" value={editing.draft.action} onChange={setDraft('action')}>
                  {ACTIONS.map((a) => (
                    <option key={a} value={a}>
                      {ACTION_LABEL[a]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {RULES_TEXT.note} <input type="text" data-testid="rule-note" maxLength={MAX_CHARS} value={editing.draft.note} onInput={setDraft('note')} />
              </label>
              {draftWarning !== null && (
                <p class="alert" data-testid="rule-draft-warning">
                  {draftWarning}
                </p>
              )}
              <div class="row">
                <button type="submit" data-testid="rule-save" disabled={blocked || check === null || !check.ok}>
                  {RULES_TEXT.saveRule}
                </button>
                <button type="button" data-testid="rule-cancel" onClick={() => setEditing(null)}>
                  {RULES_TEXT.cancel}
                </button>
              </div>
            </form>
          )}

          {shownErrors.length > 0 && (
            <ul class="alert" role="alert" data-testid="rule-errors">
              {shownErrors.map((e, i) => (
                <li key={i}>{shown(e)}</li>
              ))}
            </ul>
          )}
          {stale && (
            <p class="alert" role="alert" data-testid="rules-stale">
              {RULES_TEXT.stale}
            </p>
          )}
          {!stale && conflicted && (
            <p class="alert" role="alert" data-testid="rules-conflict">
              {RULES_TEXT.conflictOther}
            </p>
          )}
          {editing !== null && (
            <p class="notice" data-testid="rules-editing">
              {RULES_TEXT.finishEditing}
            </p>
          )}
          <div class="row">
            <button type="button" data-testid="rules-apply" disabled={blocked || editing !== null || !dirty || !listCheck.ok} onClick={() => void apply()}>
              {RULES_TEXT.apply}
            </button>
            <button type="button" data-testid="rules-discard" disabled={blocked || !dirty} onClick={discard}>
              {RULES_TEXT.discard}
            </button>
          </div>
        </fieldset>
      </Locked>
      <p class="notice" role="status" aria-live="polite" data-testid="rules-status">
        {status === 'saved' ? RULES_TEXT.saved : status === 'not-saved' ? RULES_TEXT.notSaved : ''}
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
          class="row"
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
        <p class="notice" role="status" aria-live="polite" data-testid="test-result">
          {testResult}
        </p>
      </section>
    </section>
  );
}
