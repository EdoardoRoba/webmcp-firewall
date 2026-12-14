/**
 * The dashboard (the extension's options page): a header (the app's mark, the title and the
 * Simple/Advanced switch), the safety notices, the section tabs and the current section. Sections
 * reach the engine only through the page API, and write settings only through `write(patch)`, which
 * names the revision the view was read at: a write that raced another one is refused whole
 * (`conflict`), never half-applied.
 *
 * Fails open, visibly: a worker that does not answer gets a plain notice and Try again; nothing
 * here blocks a site. Safety notices (unreadable settings, unreadable policy, no answer) show in
 * both modes, right under the header, above the tabs and every section. While the settings are not
 * ready, the mode switch is hidden and only the sections that need no settings (`NEEDS_SETTINGS`) are offered, so the log stays
 * reachable exactly when the firewall is not checking calls; unless the URL named the section,
 * the log is shown then, never an empty page. The stored value of unreadable settings is never rendered:
 * it is only written to a backup file as JSON text.
 *
 * The location (`dashboard.html?scan=<tabId>#<section>`) is untrusted: anyone can open it.
 * `parseLocation` accepts only a known section and a tab id, and opening one only shows a section.
 */
import type { ComponentChildren } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { LogFilter } from '../../engine/log';
import type { SettingsPatch, WriteResult } from '../../engine/settings';
import type { PolicyState } from '../../engine/policy-state';
import { LOCKABLE_FIELDS, LOCKED_TEXT, lockedFields, type LockableField, type Locks } from '../../shared/locks';
import type { SettingsGetAnswer, SettingsView } from '../../shared/page-api';
import type { FirewallApi } from '../shared/api';
import type { download as saveFile } from '../shared/download';
import { AlertText } from '../shared/AlertText';
import { AppMark } from '../shared/AppMark';
import { Boundary, BOUNDARY_TEXT } from '../shared/Boundary';
import { policyBeingRead, policyHasProblem, policyShown } from '../shared/policy';
import { FOOTER_TEXT } from '../shared/text';
import { ImportExport } from './ImportExport';
import { LogView } from './LogView';
import { Overview } from './Overview';
import { PolicySimple, PolicyView } from './PolicyView';
import { Rules, RULES_TEXT, type RulesDraft, type RulesDraftSlot } from './Rules';
import { ScanView } from './ScanView';
import { DRAFT_LOCKED, NOT_USED_TEXT, POLICY_NOTICE, POLICY_NOTICE_SEE, READ_ONLY_NOTE, SETTINGS_INVALID, USER_OVERRIDE_OFF } from './shell-text';
import { SettingsView as SettingsSection } from './SettingsView';
import { Sites } from './Sites';

export { DRAFT_LOCKED, NOT_USED_TEXT, POLICY_NOTICE, POLICY_NOTICE_SEE, READ_ONLY_NOTE, USER_OVERRIDE_OFF };

/** `policy`: Advanced only, and offered only in a browser that is or was managed (`policyShown`). */
export type Section = 'overview' | 'sites' | 'log' | 'rules' | 'scan' | 'import-export' | 'settings' | 'policy';
export const SIMPLE_SECTIONS: readonly Section[] = Object.freeze(['overview', 'sites', 'settings'] as const);
export const ADVANCED_SECTIONS: readonly Section[] = Object.freeze(['overview', 'sites', 'log', 'rules', 'scan', 'import-export', 'settings', 'policy'] as const);
export const SECTION_LABELS: Record<Section, string> = Object.freeze({
  overview: 'Overview',
  sites: 'Sites',
  log: 'Log',
  rules: 'Rules',
  scan: 'Scan',
  'import-export': 'Import and export',
  settings: 'Settings',
  policy: 'Policy',
});

/** Whether a section needs readable settings. The rest work (with `view: null`) when they are not. */
export const NEEDS_SETTINGS: Record<Section, boolean> = Object.freeze({
  overview: true,
  sites: true,
  log: false,
  rules: true,
  scan: true,
  'import-export': false,
  settings: true,
  policy: false,
});
/** Without settings the mode is not known: only the sections every mode has that need none (not Policy, which is Advanced). */
const NO_SETTINGS_SECTIONS: readonly Section[] = ADVANCED_SECTIONS.filter((s) => !NEEDS_SETTINGS[s] && s !== 'policy');

export const DASHBOARD_ERROR = 'The firewall is not responding. Tool calls may run without its checks until it answers. Your sites keep working; try again in a moment.';
export const CONFLICT_NOTICE = 'Settings changed elsewhere; showing the latest. Try again.';
// Kept in shell-text.ts so the welcome page shows it without loading the dashboard.
export { SETTINGS_INVALID } from './shell-text';
export const POLICY_ERROR = 'Some settings could not be read, so changes are paused. Your sites keep working; try again in a moment.';
export const WRITE_ERROR = 'The change could not be saved. Your sites keep working; try again in a moment.';
export const WRITE_INVALID = 'That change was not accepted.';
export const BACKUP_ERROR = 'The copy could not be saved. Nothing was changed.';
export const RESET_ERROR = 'The settings could not be reset. Your sites keep working; try again in a moment.';
export const BACKUP_FILE = 'webmcp-firewall-settings-backup.json';
/** The shell's other visible strings (checked against the Simple-mode jargon list). */
export const SHELL_TEXT = Object.freeze({
  title: 'WebMCP Firewall',
  loading: 'Loading…',
  tryAgain: 'Try again',
  mode: 'Dashboard mode',
  simple: 'Simple',
  advanced: 'Advanced',
  sections: 'Dashboard sections',
  backupHint: 'Save a copy of the old settings if you want to keep them, then reset the settings to the defaults.',
  backup: 'Save a copy of the old settings',
  backupUnavailable: 'The old settings cannot be saved as a file.',
  reset: 'Reset settings',
  resetConfirm: 'Reset all settings to the defaults? This cannot be undone.',
  /** Under any policy lock (P17c): what the reset leaves as it is, by name. */
  resetConfirmLocked: (kept: string) => `Reset your settings to the defaults? Settings your organization sets stay as they are: ${kept}. This cannot be undone.`,
  resetYes: 'Yes, reset',
  unsavedRules: 'Unsaved rule changes',
  unsavedRulesSimple: 'Unsaved rule changes: switch to Advanced to see and save them.',
  unsavedRulesKept: 'Unsaved rule changes are kept here until settings can be read again.',
  cancel: 'Cancel',
  dismiss: 'Dismiss',
});

/** The names of the settings a reset keeps because a lock holds them. */
export const RESET_KEPT_NAMES: Readonly<Record<LockableField, string>> = Object.freeze({
  preset: 'Protection level',
  userRules: 'your rules',
  siteActions: 'your choices for sites',
  decoys: 'Trap tools',
  logRetentionDays: 'how long the log is kept',
});

/** The reset confirmation: under locks it says which settings stay as they are. */
export function resetConfirmText(locks: Locks | undefined): string {
  let held: LockableField[] = [];
  try {
    held = locks === undefined ? [] : lockedFields(locks);
  } catch {
    held = [];
  }
  return held.length === 0 ? SHELL_TEXT.resetConfirm : SHELL_TEXT.resetConfirmLocked(held.map((k) => RESET_KEPT_NAMES[k]).join(', '));
}

export interface DashboardProps {
  api: FirewallApi;
  initial: { section: Section | null; scanTab: number | null };
  download: typeof saveFile;
  /** Calls back when the worker says the organization's policy changed; returns the unsubscribe (main.tsx: `subscribePolicyChanges`). */
  subscribePolicy(onChange: () => void): () => void;
}

/** A write's refusals the calling section tells the person about itself: the shell shows no notice for them. */
export interface WriteOptions {
  handled?: readonly Exclude<WriteResult, { ok: true }>['error'][];
}

/** What every section receives. */
export interface SectionProps {
  api: FirewallApi;
  /** Null while the settings are not ready: only sections with `NEEDS_SETTINGS` false are shown then. */
  view: SettingsView | null;
  refresh(): Promise<void>;
  write(patch: SettingsPatch, opts?: WriteOptions): Promise<WriteResult>;
  /** Shown outside its mode (a deep link in Simple): look, do not change. */
  readOnly: boolean;
  /** The tab a scan deep link named, or null. */
  scanTab: number | null;
  /** The Rules section's unsaved working copy, kept here so leaving the section keeps it. */
  rulesDraft?: RulesDraftSlot;
  /** The filter the Log section shows now (the log export uses it); `{}` is the whole log. */
  logFilter?: LogFilter;
  /** The Log section reports the filter it shows. */
  setLogFilter?(filter: LogFilter): void;
  /** Saves a file (the shell's `download`). */
  download?: typeof saveFile;
  /** The organization's policy as the last settings answer gave it; null when none did. Shown only when `policyShown`. */
  policy: PolicyState | null;
  /** The policy is still being read and the page has stopped reading it again (a reload checks again). */
  policyChecksDone?: boolean;
  /** Shown under the section's heading: in Simple mode, the organization's short policy block (PolicySimple). */
  lead?: ComponentChildren;
}

const isSection = (x: string): x is Section => (ADVANCED_SECTIONS as readonly string[]).includes(x);

/** `?scan=<tab id>` and `#<section>`; anything that is not exactly one of those is null. */
export function parseLocation(search: string, hash: string): { section: Section | null; scanTab: number | null } {
  const name = hash.startsWith('#') ? hash.slice(1) : '';
  const section = isSection(name) ? name : null;
  let scanTab: number | null = null;
  try {
    const param = new URLSearchParams(search).get('scan');
    const n = Number(param);
    if (param !== null && /^\d+$/.test(param) && Number.isSafeInteger(n)) scanTab = n;
  } catch {
    scanTab = null;
  }
  return { section, scanTab };
}

type Invalid = Extract<SettingsGetAnswer, { error: 'invalid' }>;
export type State = { kind: 'loading' } | { kind: 'not-responding' } | { kind: 'policy' } | { kind: 'invalid'; answer: Invalid } | { kind: 'ready'; view: SettingsView };
/** A notice after a write: shown above the sections until the next write or reload. */
type Notice = 'conflict' | 'locked' | 'policy' | 'write-failed' | 'write-invalid' | 'not-responding' | null;

const NO_ANSWER: WriteResult = { ok: false, error: 'storage', errors: ['The firewall did not answer.'] };
const NOT_READY: WriteResult = { ok: false, error: 'storage', errors: ['The settings are not loaded.'] };

/**
 * The settings fields a policy sets over the stored ones, locked while it does (the protection
 * level, trap tools, log retention): the view shows the policy's value, a write answers the stored one.
 */
const POLICY_SET_FIELDS = LOCKABLE_FIELDS.filter((k) => k !== 'userRules' && k !== 'siteActions');

/**
 * A write's settings merged into the state as it is now (a refresh may have landed meanwhile). A
 * write answers the stored settings: a field the policy sets keeps the value shown, the policy's.
 */
export function withWritten(state: State, settings: SettingsView['settings']): State {
  if (state.kind !== 'ready') return state;
  const merged: Record<string, unknown> = { ...settings };
  for (const k of POLICY_SET_FIELDS) if (state.view.locks[k] === true) merged[k] = state.view.settings[k];
  return { kind: 'ready', view: { ...state.view, settings: merged as unknown as SettingsView['settings'] } };
}

async function ask<T>(f: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await f();
  } catch {
    return undefined;
  }
}

/** While the worker's policy read is still out: read the settings again after this long, at most this many times. */
export const BEING_READ_RECHECK_MS = 2000;
export const BEING_READ_CHECKS = 5;

/** The settings revision a state shows: null without settings, or when the stored one is unreadable. */
function revOf(s: State): number | null {
  if (s.kind === 'ready') return s.view.settings.rev;
  if (s.kind === 'invalid') return s.answer.rev;
  return null;
}

function stateOf(a: SettingsGetAnswer | undefined): State {
  if (typeof a !== 'object' || a === null) return { kind: 'not-responding' };
  if (a.ok === true) return { kind: 'ready', view: { settings: a.settings, locks: a.locks, managedRules: a.managedRules, policy: a.policy } };
  if (a.error === 'invalid') return { kind: 'invalid', answer: a };
  if (a.error === 'policy') return { kind: 'policy' };
  return { kind: 'not-responding' };
}

/** The worker did not answer: the state the popup shows grey (tool calls fail open), so the grey box here too. */
function NotResponding({ retry }: { retry(): void }) {
  return (
    <div class="grey-box" role="alert" data-testid="dashboard-error">
      <p>{DASHBOARD_ERROR}</p>
      <button type="button" onClick={retry}>
        {SHELL_TEXT.tryAgain}
      </button>
    </div>
  );
}

const PolicyError = () => (
  <p class="alert" role="alert" data-testid="policy-error">
    <AlertText text={POLICY_ERROR} />
  </p>
);

/** A write or reset refused by a policy lock (the `Locked` wrapper has its own `locked-note`); shown in a persistent status region. */
const WriteLocked = () => (
  <p class="notice" data-testid="write-locked">
    {LOCKED_TEXT}
  </p>
);

type ResetResult = 'policy' | 'reset-failed' | 'backup-failed' | null;

/** The stored settings fail validation: say so, offer a backup of the old value and a reset. */
function SettingsInvalid({ answer, api, download, reload }: { answer: Invalid; api: FirewallApi; download: DashboardProps['download']; reload(): void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ResetResult>(null);
  const resetRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(false);
  const hasRaw = Object.hasOwn(answer, 'raw') && answer.raw !== undefined;

  // Focus follows the confirmation: to Cancel when it opens, back to Reset settings when it closes.
  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
    else if (wasConfirming.current) resetRef.current?.focus();
    wasConfirming.current = confirming;
  }, [confirming]);

  const backup = (): void => {
    try {
      download(BACKUP_FILE, [JSON.stringify(answer.raw, null, 2)], 'application/json');
      setResult(null);
    } catch {
      setResult('backup-failed');
    }
  };

  const reset = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    const r = await ask(() => api.settingsReset());
    setBusy(false);
    setConfirming(false);
    if (r?.ok === true) return reload();
    // A reset under locks keeps the locked fields (it is never refused for them).
    setResult(r?.ok === false && r.error === 'policy' ? 'policy' : 'reset-failed');
  };

  return (
    <div class="alert" data-testid="settings-invalid">
      <p role="alert">
        <AlertText text={SETTINGS_INVALID} />
      </p>
      <p>{SHELL_TEXT.backupHint}</p>
      <div class="row">
        {hasRaw ? (
          <button type="button" data-testid="settings-backup" onClick={backup}>
            {SHELL_TEXT.backup}
          </button>
        ) : (
          <p class="explain" data-testid="backup-unavailable">
            {SHELL_TEXT.backupUnavailable}
          </p>
        )}
        {!confirming && (
          <button type="button" class="danger" ref={resetRef} data-testid="settings-reset" disabled={busy} onClick={() => setConfirming(true)}>
            {SHELL_TEXT.reset}
          </button>
        )}
      </div>
      {confirming && (
        <div class="row" data-testid="reset-confirmation">
          <p data-testid="reset-confirm-text">{resetConfirmText(answer.locks)}</p>
          <button type="button" class="danger strong" data-testid="settings-reset-confirm" disabled={busy} onClick={() => void reset()}>
            {SHELL_TEXT.resetYes}
          </button>
          <button type="button" ref={cancelRef} data-testid="settings-reset-cancel" disabled={busy} onClick={() => setConfirming(false)}>
            {SHELL_TEXT.cancel}
          </button>
        </div>
      )}
      {result === 'policy' && <PolicyError />}
      {result === 'backup-failed' && (
        <p class="alert" role="alert" data-testid="backup-error">
          <AlertText text={BACKUP_ERROR} />
        </p>
      )}
      {result === 'reset-failed' && (
        <p class="alert" role="alert" data-testid="reset-error">
          <AlertText text={RESET_ERROR} />
        </p>
      )}
    </div>
  );
}

/** The tamper line, then the welcome page (Task 7): a fixed link to an extension page, opened in a new tab. */
const Footer = () => (
  <footer data-testid="footer">
    {FOOTER_TEXT}{' '}
    <a href="welcome.html" target="_blank" rel="noopener" data-testid="open-welcome">
      What the firewall does
    </a>
  </footer>
);

/** The policy an answer carries (ready or invalid settings); null when it carries none. */
function policyOf(state: State): PolicyState | null {
  if (state.kind === 'ready') return state.view.policy ?? null;
  if (state.kind === 'invalid') return state.answer.policy ?? null;
  return null;
}

export function Dashboard({ api, initial, download, subscribePolicy }: DashboardProps) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  const [reloading, setReloading] = useState(false);
  // The deep-linked section shows even outside the mode; the nav only ever picks offered ones.
  const [section, setSection] = useState<Section>(initial.section ?? 'overview');
  // The section came from the URL (until the nav picks one): without settings, such a section that needs them shows nothing but the notices.
  const [fromUrl, setFromUrl] = useState(initial.section !== null);
  const viewRef = useRef<SettingsView | null>(null);
  viewRef.current = state.kind === 'ready' ? state.view : null;
  const [rulesDraft, setRulesDraft] = useState<RulesDraft | null>(null);
  const [rulesLockDropped, setRulesLockDropped] = useState(false);
  const [logFilter, setLogFilter] = useState<LogFilter>({});
  const unsavedRules = rulesDraft !== null;
  const rulesLocked = state.kind === 'ready' && state.view.locks?.userRules === true;

  // Rules that the organization now sets: unsaved rule changes are dropped, wherever the person is, and that is said once.
  // The notice is about that one drop: it is cleared when the lock turns off, so a later lock with nothing unsaved says nothing.
  useEffect(() => {
    if (!rulesLocked) {
      setRulesLockDropped(false);
      return;
    }
    if (rulesDraft === null) return;
    setRulesDraft(null);
    setRulesLockDropped(true);
  }, [rulesLocked, rulesDraft]);

  // Unsaved rule changes: leaving the page asks first.
  useEffect(() => {
    if (!unsavedRules) return;
    const guard = (e: BeforeUnloadEvent): void => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [unsavedRules]);

  // Settings reads can answer out of order (a live refresh, Try again, a refresh after a refused
  // write). An answer is shown only if no later request's answer has been shown, and, when both
  // revisions are numbers, only if its revision is not older than the one shown (a write's answer
  // included). An equal revision is shown: a policy change does not change it.
  const reads = useRef<{ sent: number; applied: number; rev: number | null }>({ sent: 0, applied: 0, rev: null });
  const readSettings = async (): Promise<{ seq: number; next: State }> => {
    const seq = ++reads.current.sent;
    return { seq, next: stateOf(await ask(() => api.settingsGet())) };
  };
  /** Whether the answer of request `seq` may be shown; if so, it is now the one shown. */
  const take = (seq: number, next: State): boolean => {
    const r = reads.current;
    const rev = revOf(next);
    if (seq < r.applied || (rev !== null && r.rev !== null && rev < r.rev)) return false;
    r.applied = seq;
    r.rev = rev;
    return true;
  };

  const refresh = async (): Promise<void> => {
    const { seq, next } = await readSettings();
    if (take(seq, next)) setState(next);
  };

  const load = async (): Promise<void> => {
    setNotice(null);
    setState({ kind: 'loading' });
    await refresh();
  };

  /**
   * M2: Try again. With settings shown, they stay shown (and every section keeps its local work)
   * while they are read again: a read that fails says so again over the same view; settings that
   * now fail validation replace it, as they must. Without settings, a full load.
   */
  const reload = async (): Promise<void> => {
    if (viewRef.current === null) return load();
    setReloading(true);
    const { seq, next } = await readSettings();
    setReloading(false);
    if (next.kind === 'ready' || next.kind === 'invalid') {
      if (!take(seq, next)) return;
      setNotice(null);
      setState(next);
      return;
    }
    if (seq < reads.current.applied) return;
    setNotice(next.kind === 'policy' ? 'policy' : 'not-responding');
  };

  useEffect(() => {
    void load();
  }, []);

  // The organization's policy changed: read the settings again, keeping what is shown (and every
  // section's local work) when that read fails. One read at a time; a change during it reads once
  // more after it, so answers never land out of order and nothing loops. Focus is not touched.
  const policyReading = useRef<'idle' | 'reading' | 'again'>('idle');
  const noticeAnnounced = useRef(false);
  const noticeMounted = useRef(false);
  const noticeRole = useRef<'alert' | undefined>('alert');
  const rereadRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    let live = true;
    const reread = async (): Promise<void> => {
      if (policyReading.current !== 'idle') {
        policyReading.current = 'again';
        return;
      }
      do {
        policyReading.current = 'reading';
        const { seq, next } = await readSettings();
        if (!live) return;
        if ((next.kind === 'ready' || next.kind === 'invalid') && take(seq, next)) setState(next);
      } while ((policyReading.current as string) === 'again');
      policyReading.current = 'idle';
    };
    rereadRef.current = () => void reread();
    let off: () => void = () => undefined;
    try {
      off = subscribePolicy(() => void reread());
    } catch {
      // no live refresh; Try again and a reload still read the policy
    }
    return () => {
      live = false;
      rereadRef.current = () => undefined;
      off();
    };
  }, []);

  // The worker's policy read had not answered when these settings were read. The worker does not
  // always say when it has (no broadcast when what it then finds is what it found before), so the
  // page reads again a little later: at most BEING_READ_CHECKS times while it stays so.
  const beingRead = policyBeingRead(policyOf(state));
  const beingReadChecks = useRef(0);
  /** The re-reads ran out while the read was still out: the page says a reload checks again. */
  const [checksDone, setChecksDone] = useState(false);
  useEffect(() => {
    if (!beingRead) {
      beingReadChecks.current = 0;
      setChecksDone(false);
      return;
    }
    if (beingReadChecks.current >= BEING_READ_CHECKS) {
      setChecksDone(true);
      return;
    }
    beingReadChecks.current++;
    const t = setTimeout(() => rereadRef.current(), BEING_READ_RECHECK_MS);
    return () => clearTimeout(t);
  }, [beingRead, state]);

  const write = async (patch: SettingsPatch, opts: WriteOptions = {}): Promise<WriteResult> => {
    const view = viewRef.current;
    if (view === null) return NOT_READY;
    const r = await ask(() => api.settingsWrite(view.settings.rev, patch));
    if (typeof r !== 'object' || r === null) {
      setNotice('not-responding');
      return NO_ANSWER;
    }
    if (r.ok) {
      setNotice(null);
      reads.current.rev = typeof r.settings.rev === 'number' ? r.settings.rev : null;
      setState((current) => withWritten(current, r.settings));
      return r;
    }
    // A conflict means the stored settings are not the ones shown: their revision may even have gone
    // down (a reset elsewhere), so the refresh after it is shown whatever revision it reads.
    if (r.error === 'conflict') reads.current.rev = null;
    if (r.error === 'conflict' || r.error === 'locked') await refresh();
    const notices: Record<typeof r.error, Notice> = { conflict: 'conflict', locked: 'locked', policy: 'policy', invalid: 'write-invalid', storage: 'write-failed' };
    setNotice(opts.handled?.includes(r.error) === true ? null : Object.hasOwn(notices, r.error) ? notices[r.error] : 'write-failed');
    return r;
  };

  const setMode = async (advanced: boolean): Promise<void> => {
    const view = viewRef.current;
    if (busy || view === null || view.settings.advanced === advanced) return;
    setBusy(true);
    const r = await write({ advanced });
    setBusy(false);
    if (r.ok && !advanced && !SIMPLE_SECTIONS.includes(section)) {
      // The shell chose this one, not the URL.
      setSection('overview');
      setFromUrl(false);
    }
  };

  const go = (s: Section): void => {
    setSection(s);
    setFromUrl(false);
    // M3: a notice is about the section it was raised in (the rules-lock one too).
    setNotice(null);
    setRulesLockDropped(false);
    // A reload stays on the shown section; replaceState neither navigates nor adds history.
    try {
      history.replaceState(null, '', `#${s}`);
    } catch {
      // the section still shows
    }
  };

  const retry = (): void => void reload();
  const view = state.kind === 'ready' ? state.view : null;
  const advanced = view?.settings.advanced === true;
  const policy = policyOf(state);
  const managedOnce = policyShown(policy);
  // The Policy section exists only for a browser that is or was managed.
  const offered = (view === null ? NO_SETTINGS_SECTIONS : advanced ? ADVANCED_SECTIONS : SIMPLE_SECTIONS).filter((s) => s !== 'policy' || managedOnce);
  // Without settings, a section that needs them and that the URL did not name gives way to the first one that needs none (the log): never an empty page.
  // The Policy section in a browser never managed (a deep link) is not there: the overview, or the log without settings.
  const asked: Section = section === 'policy' && !managedOnce ? (view === null ? NO_SETTINGS_SECTIONS[0]! : 'overview') : section;
  // The policy went away live (the worker found it confirmed gone and now counts the browser as never
  // managed): the Policy section goes with it. The person is moved to the section shown in its place,
  // and the address says so; focus is left where it is (no announcement).
  const wasManaged = useRef(false);
  useEffect(() => {
    const was = wasManaged.current;
    wasManaged.current = managedOnce;
    if (!was || managedOnce || section !== 'policy' || (state.kind !== 'ready' && state.kind !== 'invalid')) return;
    setSection(asked);
    setFromUrl(false);
    try {
      history.replaceState(null, '', `#${asked}`);
    } catch {
      // the section still shows
    }
  }, [managedOnce]);
  const shown: Section = view === null && (!fromUrl || asked === 'policy') && (NEEDS_SETTINGS[asked] || asked === 'policy') ? NO_SETTINGS_SECTIONS[0]! : asked;
  // Without settings, a section that needs them is not shown at all; with them, one outside the mode is read-only.
  const showSection = view !== null || !NEEDS_SETTINGS[shown];
  const readOnly = view !== null && !offered.includes(shown);
  // Simple mode: the organization's short policy block, under the section's heading (not above it).
  const lead = view !== null && !advanced ? <PolicySimple policy={policy} reachable checksDone={checksDone} /> : undefined;
  const props: SectionProps = { api, view, refresh, write, readOnly, scanTab: initial.scanTab, rulesDraft: { value: rulesDraft, set: setRulesDraft }, logFilter, setLogFilter, download, policy, policyChecksDone: checksDone, lead };
  // One notice, in both modes, wherever the person is; the Policy section says the details itself.
  const policyNotice = policyHasProblem(policy) && !(showSection && shown === 'policy');
  // M11: the notice alerts when a problem first shows; shown again after navigation (a remount),
  // it is plain text, not a new alert. A problem that went away and came back alerts again.
  if (!policyHasProblem(policy)) noticeAnnounced.current = false;
  if (policyNotice && !noticeMounted.current) {
    noticeRole.current = noticeAnnounced.current ? undefined : 'alert';
    noticeAnnounced.current = true;
  }
  noticeMounted.current = policyNotice;

  return (
    <main class="dashboard">
      {/* The header: the app's mark, the title and, once the settings are read, the mode switch (a segmented control). */}
      <header class="dash-head">
        <AppMark size={24} />
        <h1>{SHELL_TEXT.title}</h1>
        {view !== null && (
          <fieldset class="mode" disabled={busy}>
            <legend>{SHELL_TEXT.mode}</legend>
            <label>
              <input type="radio" name="mode" data-testid="mode-simple" checked={!advanced} onChange={() => void setMode(false)} /> {SHELL_TEXT.simple}
            </label>
            <label>
              <input type="radio" name="mode" data-testid="mode-advanced" checked={advanced} onChange={() => void setMode(true)} /> {SHELL_TEXT.advanced}
            </label>
          </fieldset>
        )}
      </header>
      {(state.kind === 'loading' || reloading) && <p class="explain">{SHELL_TEXT.loading}</p>}
      {!reloading && (state.kind === 'not-responding' || notice === 'not-responding') && <NotResponding retry={retry} />}
      {state.kind === 'policy' && (
        <div data-testid="policy-block">
          <PolicyError />
          <button type="button" onClick={retry}>
            {SHELL_TEXT.tryAgain}
          </button>
        </div>
      )}
      {state.kind === 'invalid' && <SettingsInvalid answer={state.answer} api={api} download={download} reload={retry} />}
      {view !== null && notice === 'policy' && <PolicyError />}
      {policyNotice && (
        <p class="alert" role={noticeRole.current} data-testid="policy-notice">
          <AlertText text={view !== null ? `${POLICY_NOTICE} ${POLICY_NOTICE_SEE}` : POLICY_NOTICE} />
        </p>
      )}
      {/* Always in the page, so a notice put in it is announced. */}
      <div role="status" data-testid="shell-status">
        {view !== null && notice === 'locked' && <WriteLocked />}
        {view !== null && notice === 'conflict' && (
          <p class="alert" data-testid="conflict-notice">
            <AlertText text={CONFLICT_NOTICE} />
          </p>
        )}
      </div>
      {view !== null && notice === 'write-invalid' && (
        <p class="alert" role="alert" data-testid="write-invalid">
          <AlertText text={WRITE_INVALID} />
        </p>
      )}
      {view !== null && notice === 'write-failed' && (
        <p class="alert" role="alert" data-testid="write-error">
          <AlertText text={WRITE_ERROR} />
        </p>
      )}
      {state.kind !== 'loading' && (
        <nav class="tabs" aria-label={SHELL_TEXT.sections}>
          <ul>
            {offered.map((s) => (
              <li key={s}>
                <a
                  href={`#${s}`}
                  data-testid={`nav-${s}`}
                  aria-current={showSection && s === shown ? 'page' : undefined}
                  onClick={(e) => {
                    e.preventDefault();
                    go(s);
                  }}
                >
                  {SECTION_LABELS[s]}
                </a>
                {s === 'rules' && unsavedRules && (
                  <span class="badge" data-testid="rules-unsaved">
                    {SHELL_TEXT.unsavedRules}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </nav>
      )}
      {unsavedRules && !offered.includes('rules') && (
        <p class="notice" data-testid="rules-unsaved">
          {view === null ? SHELL_TEXT.unsavedRulesKept : SHELL_TEXT.unsavedRulesSimple}
        </p>
      )}
      {rulesLockDropped && rulesLocked && (
        <div class="alert" role="alert" data-testid="rules-lock-dropped">
          <p>
            <AlertText text={RULES_TEXT.lockDropped} />
          </p>
          <button type="button" data-testid="rules-lock-dropped-dismiss" onClick={() => setRulesLockDropped(false)}>
            {SHELL_TEXT.dismiss}
          </button>
        </div>
      )}
      {state.kind !== 'loading' && showSection && <SectionView section={shown} {...props} />}
      <Footer />
    </main>
  );
}

/** One section by name. */
export function SectionView({ section, ...props }: { section: Section } & SectionProps) {
  const { view } = props;
  // Overview and Sites need settings (NEEDS_SETTINGS): the shell renders them only with a view.
  if (section === 'overview') return view === null ? null : <Overview {...props} view={view} />;
  if (section === 'sites') return view === null ? null : <Sites {...props} view={view} />;
  // The log needs no settings: it reads nothing from `view`.
  if (section === 'log') return <LogView {...props} />;
  // Rules render stored rules, which may be malformed: a failure shows a notice, not a blank page.
  if (section === 'rules')
    return view === null ? null : (
      <Boundary failedText={BOUNDARY_TEXT.rules} lead={props.lead}>
        <Rules {...props} view={view} />
      </Boundary>
    );
  // Import and export needs no settings: with `view: null` only the log exports are offered.
  if (section === 'import-export')
    return (
      <Boundary failedText={BOUNDARY_TEXT.section} lead={props.lead}>
        <ImportExport {...props} />
      </Boundary>
    );
  // Scan needs settings (NEEDS_SETTINGS); a report is page-shaped data, so a failure shows a notice.
  if (section === 'scan')
    return view === null ? null : (
      <Boundary failedText={BOUNDARY_TEXT.section} lead={props.lead}>
        <ScanView {...props} />
      </Boundary>
    );
  // Policy needs no settings; it renders only the policy (nothing in a browser never managed).
  if (section === 'policy')
    return (
      <Boundary failedText={BOUNDARY_TEXT.section} lead={props.lead}>
        <PolicyView policy={props.policy ?? null} checksDone={props.policyChecksDone === true} lead={props.lead} />
      </Boundary>
    );
  // Settings needs settings (NEEDS_SETTINGS); its lists are worker data, so a failure shows a notice.
  if (section === 'settings')
    return view === null ? null : (
      <Boundary failedText={BOUNDARY_TEXT.section} lead={props.lead}>
        <SettingsSection {...props} view={view} />
      </Boundary>
    );
  return null;
}
