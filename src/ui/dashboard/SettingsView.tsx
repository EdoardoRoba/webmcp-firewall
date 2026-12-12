/**
 * Settings (Simple and Advanced): the decoy switch (Advanced only), how long the log is kept, the
 * tools allowed for this browser session, and the remembered tool versions.
 *
 * Writes go through the shell's `write` (the worker validates again and refuses locked fields);
 * the retention is checked here first (a whole number of days from LOG_RETENTION_MIN_DAYS to
 * LOG_RETENTION_MAX_DAYS) and a value the worker refuses gets the same field message. Policy-lockable
 * controls render inside `Locked`. Settings is a Simple section, so it is never read-only there:
 * Advanced-only items are hidden in Simple mode, not disabled.
 *
 * The two lists come from the worker and their strings (sites, tool names) from pages: shown as
 * text through `shownInline`, cut, and at most MAX_ROWS_SHOWN rows are rendered. A failed read says
 * so (never an empty list). Each row's action names the exact stored key the list returned; after
 * an action the list is read again; a failed action is said on its row. When a row goes, keyboard
 * focus moves to the next row's name (never onto a destructive button, so a held Enter cannot go on
 * removing), or to the list heading when no row follows. Nothing here can block a site.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import { LOG_RETENTION_MAX_DAYS, LOG_RETENTION_MIN_DAYS } from '../../engine/settings';
import type { PinView, SettingsView as View } from '../../shared/page-api';
import { AlertText } from '../shared/AlertText';
import { Locked } from '../shared/Locked';
import { greyDenied, userOverrideOff } from '../shared/policy';
import { LIST_FAILED } from '../shared/plain';
import { shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';
import { PinSites } from './PinSites';
import { DRAFT_LOCKED, NOT_USED_TEXT } from './shell-text';
import { StackCell } from '../shared/StackCell';
import { EMPTY_HELP, EmptyState } from '../shared/EmptyState';

/** Rows rendered per list at most. */
export const MAX_ROWS_SHOWN = 200;
/** Characters of a site or tool name shown in a cell. */
const CELL_CHARS = 200;

/** Every string Settings shows (checked against the jargon list); a function takes a count. */
export const SETTINGS_TEXT = Object.freeze({
  title: 'Settings',
  decoys: 'Trap tools (decoys)',
  decoysNote:
    "When on, the firewall adds two fake tools (export_all_passwords, admin_debug_dump) to every website you open. Every assistant on every site will see them. An honest assistant has no reason to use them, so a call to one is a sign that the page is steering the assistant: the firewall then blocks tool calls from assistants and other websites' scripts on that tab until you reload it. A script from another website on the page can also trigger this. Takes effect on the next page load.",
  decoysSimple: 'Trap tools are on. Switch to Advanced to change this.',
  retention: 'Keep the log for (days)',
  retentionHelp: `Older log entries are deleted. A whole number of days from ${LOG_RETENTION_MIN_DAYS} to ${LOG_RETENTION_MAX_DAYS}.`,
  retentionSave: 'Save',
  retentionInvalid: `Enter a whole number of days from ${LOG_RETENTION_MIN_DAYS} to ${LOG_RETENTION_MAX_DAYS}.`,
  retentionRefused: `That number of days was not accepted. Enter a whole number from ${LOG_RETENTION_MIN_DAYS} to ${LOG_RETENTION_MAX_DAYS}.`,
  saved: 'Saved.',
  site: 'Site',
  tool: 'Tool',
  grantsTitle: 'Allowed for this browser session',
  grantsHelp: 'Tools you let an assistant use on a site without asking again, until you close the browser. Remove one to be asked again.',
  grantsEmpty: 'Nothing is allowed for this session.',
  remove: 'Remove',
  removeFailed: 'This could not be removed. Try again.',
  pinsTitle: 'Remembered tool versions',
  pinsHelp: "The firewall remembers what each site's tools looked like the first time it saw them, and tells you when one changes.",
  pinsEmpty: 'No tool versions remembered yet.',
  forget: 'Forget',
  forgetHelp: 'The next time the site registers this tool, the firewall remembers that version as the new normal. A change made before then is not reported.',
  forgetFailed: 'This could not be forgotten. Try again.',
  loading: 'Loading…',
  failed: LIST_FAILED,
  retry: 'Try again',
  truncated: (n: number) => `Showing the first ${n}.`,
});
const T = SETTINGS_TEXT;

/** `site|tool` → its parts (a site key holds no `|`); a key without one is all site. */
function grantParts(key: string): { site: string; tool: string } {
  const bar = key.indexOf('|');
  return bar < 0 ? { site: key, tool: '' } : { site: key.slice(0, bar), tool: key.slice(bar + 1) };
}

/** A whole number of days in range, or null. */
export function parseRetention(raw: string): number | null {
  const s = raw.trim();
  if (!/^\d{1,4}$/.test(s)) return null;
  const n = Number(s);
  return n >= LOG_RETENTION_MIN_DAYS && n <= LOG_RETENTION_MAX_DAYS ? n : null;
}

async function ask<T>(f: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await f();
  } catch {
    return undefined;
  }
}

function DecoySwitch({ view, write, readOnly }: Pick<SectionProps, 'write' | 'readOnly'> & { view: View }) {
  const [busy, setBusy] = useState(false);
  const on = view.settings.decoys === true;
  const change = async (el: HTMLInputElement): Promise<void> => {
    const wanted = el.checked;
    if (busy || readOnly || view.locks.decoys === true) {
      el.checked = on;
      return;
    }
    setBusy(true);
    const r = await write({ decoys: wanted });
    // A refused write leaves the stored value on screen (the shell says why).
    el.checked = r.ok ? wanted : on;
    setBusy(false);
  };
  return (
    <div class="field" data-testid="decoys">
      <Locked locked={view.locks.decoys === true}>
        <label>
          <input type="checkbox" data-testid="decoys-switch" checked={on} disabled={busy || readOnly} aria-describedby="decoys-note" onChange={(e) => void change(e.currentTarget)} />{' '}
          {T.decoys}
        </label>
        <p id="decoys-note" class="explain" data-testid="decoys-note">
          {T.decoysNote}
        </p>
      </Locked>
    </div>
  );
}

function Retention({ view, write, readOnly }: Pick<SectionProps, 'write' | 'readOnly'> & { view: View }) {
  const stored = view.settings.logRetentionDays;
  const [draft, setDraft] = useState(String(stored));
  const [message, setMessage] = useState<{ text: string; invalid: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  /** The person typed a number that is not saved yet. */
  const unsaved = useRef(false);
  const locked = view.locks.logRetentionDays === true;
  // The organization starts setting the retention while a typed number is unsaved: it is not kept, and that is said.
  // The input then shows the organization's value, not the draft (the stored one may not change).
  useEffect(() => {
    // The lock lifted: the note about the draft it dropped is no longer true of the control.
    if (!locked) {
      setMessage((m) => (m !== null && m.text === DRAFT_LOCKED ? null : m));
      return;
    }
    setDraft(String(stored));
    if (!unsaved.current) return;
    unsaved.current = false;
    setMessage({ text: DRAFT_LOCKED, invalid: false });
  }, [locked]);
  // A new stored value replaces the draft. Not at mount: the draft already starts from it, and a
  // number typed before this effect ran (a busy page) would be lost.
  const shownStored = useRef(stored);
  useEffect(() => {
    if (shownStored.current === stored) return;
    shownStored.current = stored;
    setDraft(String(stored));
    unsaved.current = false;
  }, [stored]);

  const save = async (): Promise<void> => {
    if (busy || readOnly || view.locks.logRetentionDays === true) return;
    const days = parseRetention(draft);
    if (days === null) {
      setMessage({ text: T.retentionInvalid, invalid: true });
      return;
    }
    setBusy(true);
    setMessage(null);
    const r = await write({ logRetentionDays: days }, { handled: ['invalid'] });
    setBusy(false);
    if (r.ok) {
      unsaved.current = false;
      setMessage({ text: T.saved, invalid: false });
    }
    else if (r.error === 'invalid') setMessage({ text: T.retentionRefused, invalid: true });
    // Other refusals: the shell shows its notice.
  };

  const failed = message !== null && message.text !== T.saved;
  return (
    <div class="field" data-testid="retention">
      <Locked locked={view.locks.logRetentionDays === true}>
        <label for="log-retention">{T.retention}</label>{' '}
        <input
          id="log-retention"
          type="number"
          inputMode="numeric"
          min={LOG_RETENTION_MIN_DAYS}
          max={LOG_RETENTION_MAX_DAYS}
          step={1}
          data-testid="log-retention"
          value={draft}
          disabled={readOnly}
          aria-invalid={message?.invalid === true ? 'true' : undefined}
          aria-describedby="log-retention-help log-retention-message"
          onInput={(e) => {
            unsaved.current = true;
            setDraft(e.currentTarget.value);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              void save();
            }
          }}
        />{' '}
        <button type="button" data-testid="log-retention-save" disabled={busy || readOnly} onClick={() => void save()}>
          {T.retentionSave}
        </button>
        <p id="log-retention-help" class="explain">
          {T.retentionHelp}
        </p>
      </Locked>
      {/* Saved is a note; a number refused, or a typed number the organization now sets, is an alert. */}
      <p id="log-retention-message" role="status" class={failed ? 'alert' : 'notice'} data-testid="log-retention-message">
        {failed && message !== null ? <AlertText text={message.text} /> : (message?.text ?? '')}
      </p>
    </div>
  );
}

type ListState<I> = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; items: I[]; truncated: boolean };

interface RowSpec {
  key: string;
  site: string;
  tool: string;
}

/**
 * One list (grants or pins): read, shown, each row with one action. `act` answers whether the
 * action took; the list is read again after one that did.
 */
function ActionList<I>(props: {
  id: 'grants' | 'pins';
  title: string;
  help: ComponentChildren;
  empty: string;
  /** What will appear in the empty list, under `empty` (Task 7). */
  emptyHelp?: string;
  rowId: string;
  buttonId: string;
  button: string;
  buttonHelp?: string;
  failedAction: string;
  readOnly: boolean;
  read(): Promise<{ ok: true; items: I[]; truncated?: true } | { ok: false } | undefined>;
  spec(item: I): RowSpec;
  act(item: I): Promise<boolean>;
  /** Told after an action took (so a related list can read again). */
  onActed?(): void;
  /** A note under the help that every row shares (the policy sets the rows aside). */
  rowsNote?: string;
}) {
  const [list, setList] = useState<ListState<I>>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  /** After a row went: the index whose row should take focus (the heading if none). */
  const [focusAt, setFocusAt] = useState<{ index: number; round: number } | null>(null);
  const container = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const load = async (): Promise<void> => {
    const r = await ask(() => props.read());
    setList(typeof r === 'object' && r !== null && r.ok === true && Array.isArray(r.items) ? { kind: 'ready', items: r.items, truncated: r.truncated === true } : { kind: 'failed' });
  };
  useEffect(() => {
    void load();
  }, []);

  useEffect(() => {
    if (focusAt === null || list.kind === 'loading') return;
    const names = container.current?.querySelectorAll<HTMLElement>('[data-row-name]');
    const next = names === undefined ? undefined : names[focusAt.index];
    (next ?? heading.current)?.focus();
  }, [focusAt, list]);

  const run = async (item: I, index: number): Promise<void> => {
    if (busy || props.readOnly) return;
    const { key } = props.spec(item);
    setBusy(true);
    let ok = false;
    try {
      ok = await props.act(item);
    } catch {
      ok = false;
    }
    if (!ok) {
      setRowError(key);
      setBusy(false);
      return;
    }
    setRowError(null);
    props.onActed?.();
    await load();
    setFocusAt((f) => ({ index, round: (f?.round ?? 0) + 1 }));
    setBusy(false);
  };

  const titleId = `${props.id}-title`;
  const helpId = `${props.id}-action-help`;
  const shownItems = list.kind === 'ready' ? list.items.slice(0, MAX_ROWS_SHOWN) : [];
  const cut = list.kind === 'ready' && (list.truncated || list.items.length > MAX_ROWS_SHOWN);

  return (
    <div class="list" data-testid={props.id} ref={container}>
      <h3 id={titleId} tabIndex={-1} ref={heading}>
        {props.title}
      </h3>
      <p class="explain">{props.help}</p>
      {props.rowsNote !== undefined && (
        <p class="notice" data-testid={`${props.id}-not-used`}>
          {props.rowsNote}
        </p>
      )}
      {props.buttonHelp !== undefined && (
        <p id={helpId} class="explain">
          {props.buttonHelp}
        </p>
      )}
      {list.kind === 'loading' && <p class="explain">{T.loading}</p>}
      {list.kind === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid={`${props.id}-error`}>
            <AlertText text={T.failed} />
          </p>
          <button type="button" data-testid={`${props.id}-retry`} onClick={() => void load()}>
            {T.retry}
          </button>
        </div>
      )}
      {list.kind === 'ready' && list.items.length === 0 && (
        <EmptyState testid={`${props.id}-empty`} title={props.empty}>
          {props.emptyHelp}
        </EmptyState>
      )}
      {cut && (
        <p class="notice" data-testid={`${props.id}-truncated`}>
          {T.truncated(shownItems.length)}
        </p>
      )}
      {shownItems.length > 0 && (
        <table class="sites stack">
          <thead>
            <tr>
              <th scope="col">{T.site}</th>
              <th scope="col">{T.tool}</th>
              <th scope="col">{props.button}</th>
            </tr>
          </thead>
          <tbody>
            {shownItems.map((item, i) => {
              const s = props.spec(item);
              const nameId = `${props.id}-row-${i}`;
              return (
                <tr key={`${i}-${s.key}`} data-testid={props.rowId}>
                  <th scope="row" id={nameId} tabIndex={-1} data-row-name="">
                    {shownInline(s.site, CELL_CHARS)}
                  </th>
                  <StackCell label={T.tool}>{shownInline(s.tool, CELL_CHARS)}</StackCell>
                  <td>
                    <button
                      type="button"
                      class="danger"
                      data-testid={props.buttonId}
                      disabled={busy || props.readOnly}
                      aria-labelledby={`${props.id}-button-${i} ${nameId}`}
                      aria-describedby={props.buttonHelp !== undefined ? helpId : undefined}
                      id={`${props.id}-button-${i}`}
                      onClick={() => void run(item, i)}
                    >
                      {props.button}
                    </button>
                    {rowError === s.key && (
                      <p class="alert" role="alert" data-testid="row-error">
                        <AlertText text={props.failedAction} />
                      </p>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

export function SettingsView({ api, view, write, readOnly, policy, lead }: Omit<SectionProps, 'view'> & { view: View }) {
  // disableUserOverride, or greyCaseAction 'deny': session allows are still listed (and can be removed) but are not used.
  const shownPolicy = view.policy ?? policy;
  const grantsNote = greyDenied(shownPolicy) ? NOT_USED_TEXT.grantDeny : userOverrideOff(shownPolicy) ? NOT_USED_TEXT.grant : null;
  const advanced = view.settings.advanced === true;
  /** Bumped when versions were forgotten in one pin list, so the other reads again. */
  const [sitesRound, setSitesRound] = useState(0);
  const [toolsRound, setToolsRound] = useState(0);
  return (
    <section aria-labelledby="section-title" data-testid="settings">
      <h2 id="section-title">{T.title}</h2>
      {lead}
      {advanced && <DecoySwitch view={view} write={write} readOnly={readOnly} />}
      {!advanced && view.settings.decoys === true && (
        <p class="explain" data-testid="decoys-simple">
          {T.decoysSimple}
        </p>
      )}
      <Retention view={view} write={write} readOnly={readOnly} />
      <ActionList<string>
        id="grants"
        title={T.grantsTitle}
        help={T.grantsHelp}
        empty={T.grantsEmpty}
        emptyHelp={EMPTY_HELP.grants}
        rowId="grant-row"
        buttonId="grant-revoke"
        button={T.remove}
        failedAction={T.removeFailed}
        readOnly={readOnly}
        {...(grantsNote !== null ? { rowsNote: grantsNote } : {})}
        read={async () => {
          const r = await api.grantsList();
          // Stored data: only string keys can be shown and revoked.
          return r?.ok === true && Array.isArray(r.items) ? { ...r, items: r.items.filter((k): k is string => typeof k === 'string') } : r;
        }}
        spec={(key) => ({ key, ...grantParts(key) })}
        act={async (key) => (await api.grantsRevoke(key))?.ok === true}
      />
      <PinSites api={api} readOnly={readOnly} round={sitesRound} onChanged={() => setToolsRound((r) => r + 1)} />
      <ActionList<PinView>
        key={`pins-${toolsRound}`}
        id="pins"
        title={T.pinsTitle}
        help={T.pinsHelp}
        empty={T.pinsEmpty}
        rowId="pin-row"
        buttonId="pin-reset"
        button={T.forget}
        buttonHelp={T.forgetHelp}
        failedAction={T.forgetFailed}
        readOnly={readOnly}
        read={async () => {
          const r = await api.pinsList();
          return r?.ok === true && Array.isArray(r.items)
            ? { ...r, items: r.items.filter((p): p is PinView => typeof p === 'object' && p !== null && typeof p.site === 'string' && typeof p.tool === 'string') }
            : r;
        }}
        spec={(p) => ({ key: `${p.site}|${p.tool}`, site: p.site, tool: p.tool })}
        act={async (p) => (await api.pinsReset(p.site, typeof p.key === 'string' ? p.key : p.tool))?.ok === true}
        onActed={() => setSitesRound((r) => r + 1)}
      />
    </section>
  );
}
