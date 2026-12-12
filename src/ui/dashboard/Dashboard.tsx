/**
 * The dashboard (the extension's options page): a header, the Simple/Advanced switch, a section
 * nav and the current section. Sections reach the engine only through the page API, and write
 * settings only through `write(patch)`, which names the revision the view was read at: a write
 * that raced another one is refused whole (`conflict`), never half-applied.
 *
 * Fails open, visibly: a worker that does not answer gets a plain notice and Try again; nothing
 * here blocks a site. Safety notices (unreadable settings, unreadable policy, no answer) show in
 * both modes, above everything else. The stored value of unreadable settings is never rendered:
 * it is only written to a backup file as JSON text.
 *
 * The location (`dashboard.html?scan=<tabId>#<section>`) is untrusted: anyone can open it.
 * `parseLocation` accepts only a known section and a tab id, and opening one only shows a section.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { SettingsPatch, WriteResult } from '../../engine/settings';
import { LOCKED_TEXT } from '../../shared/locks';
import type { SettingsGetAnswer, SettingsView } from '../../shared/page-api';
import type { FirewallApi } from '../shared/api';
import { FOOTER_TEXT } from '../shared/text';

export type Section = 'overview' | 'sites' | 'log' | 'rules' | 'scan' | 'import-export' | 'settings';
export const SIMPLE_SECTIONS: readonly Section[] = Object.freeze(['overview', 'sites', 'settings'] as const);
export const ADVANCED_SECTIONS: readonly Section[] = Object.freeze(['overview', 'sites', 'log', 'rules', 'scan', 'import-export', 'settings'] as const);
export const SECTION_LABELS: Record<Section, string> = Object.freeze({
  overview: 'Overview',
  sites: 'Sites',
  log: 'Log',
  rules: 'Rules',
  scan: 'Scan',
  'import-export': 'Import and export',
  settings: 'Settings',
});

export const DASHBOARD_ERROR = 'The firewall is not responding. Your sites keep working; try again in a moment.';
export const CONFLICT_NOTICE = 'Settings changed elsewhere; showing the latest. Try again.';
export const SETTINGS_INVALID = 'The firewall could not read your settings, so it is not checking tool calls right now.';
export const POLICY_ERROR = "Your organization's settings could not be read, so changes are paused. Your sites keep working.";
export const WRITE_ERROR = 'The change could not be saved. Your sites keep working; try again in a moment.';
export const RESET_ERROR = 'The settings could not be reset. Your sites keep working; try again in a moment.';
export const READ_ONLY_NOTE = 'This section is part of Advanced mode, so it is shown here to look at only. Switch to Advanced to use it.';
export const BACKUP_FILE = 'webmcp-firewall-settings-backup.json';

export interface DashboardProps {
  api: FirewallApi;
  initial: { section: Section | null; scanTab: number | null };
  download(name: string, parts: BlobPart[], type: string): void;
}

/** What every section receives. */
export interface SectionProps {
  api: FirewallApi;
  view: SettingsView;
  refresh(): Promise<void>;
  write(patch: SettingsPatch): Promise<WriteResult>;
  /** Shown outside its mode (a deep link in Simple): look, do not change. */
  readOnly: boolean;
  /** The tab a scan deep link named, or null. */
  scanTab: number | null;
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
type State = { kind: 'loading' } | { kind: 'not-responding' } | { kind: 'policy' } | { kind: 'invalid'; answer: Invalid } | { kind: 'ready'; view: SettingsView };
/** A notice after a write: shown above the sections until the next write or reload. */
type Notice = 'conflict' | 'locked' | 'policy' | 'write-failed' | 'not-responding' | null;

const NO_ANSWER: WriteResult = { ok: false, error: 'storage', errors: ['The firewall did not answer.'] };

async function ask<T>(f: () => Promise<T | undefined>): Promise<T | undefined> {
  try {
    return await f();
  } catch {
    return undefined;
  }
}

function stateOf(a: SettingsGetAnswer | undefined): State {
  if (typeof a !== 'object' || a === null) return { kind: 'not-responding' };
  if (a.ok === true) return { kind: 'ready', view: { settings: a.settings, locks: a.locks, managedRules: a.managedRules } };
  if (a.error === 'invalid') return { kind: 'invalid', answer: a };
  if (a.error === 'policy') return { kind: 'policy' };
  return { kind: 'not-responding' };
}

function NotResponding({ retry }: { retry(): void }) {
  return (
    <div class="alert" role="alert" data-testid="dashboard-error">
      <p>{DASHBOARD_ERROR}</p>
      <button type="button" onClick={retry}>
        Try again
      </button>
    </div>
  );
}

const PolicyError = () => (
  <p class="alert" role="alert" data-testid="policy-error">
    {POLICY_ERROR}
  </p>
);

const LockedNote = () => (
  <p class="notice" role="status" data-testid="locked-note">
    {LOCKED_TEXT}
  </p>
);

/** The stored settings fail validation: say so, offer a backup of the old value and a reset. */
function SettingsInvalid({ answer, api, download, reload }: { answer: Invalid; api: FirewallApi; download: DashboardProps['download']; reload(): void }) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<'locked' | 'policy' | 'failed' | null>(null);
  const hasRaw = Object.hasOwn(answer, 'raw') && answer.raw !== undefined;

  const backup = (): void => {
    let json: string;
    try {
      json = JSON.stringify(answer.raw, null, 2);
    } catch {
      return setResult('failed');
    }
    download(BACKUP_FILE, [json], 'application/json');
  };

  const reset = async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    const r = await ask(() => api.settingsReset());
    setBusy(false);
    setConfirming(false);
    if (r?.ok === true) return reload();
    setResult(r?.ok === false && r.error === 'locked' ? 'locked' : r?.ok === false && r.error === 'policy' ? 'policy' : 'failed');
  };

  return (
    <div class="alert" role="alert" data-testid="settings-invalid">
      <p>{SETTINGS_INVALID}</p>
      <p>Save a copy of the old settings if you want to keep them, then reset the settings to the defaults.</p>
      <div class="row">
        {hasRaw ? (
          <button type="button" data-testid="settings-backup" onClick={backup}>
            Save a copy of the old settings
          </button>
        ) : (
          <p class="notice" data-testid="backup-unavailable">
            The old settings cannot be saved as a file.
          </p>
        )}
        {!confirming && (
          <button type="button" data-testid="settings-reset" disabled={busy} onClick={() => setConfirming(true)}>
            Reset settings
          </button>
        )}
      </div>
      {confirming && (
        <div class="row" data-testid="reset-confirmation">
          <p>Reset all settings to the defaults? This cannot be undone.</p>
          <button type="button" data-testid="settings-reset-confirm" disabled={busy} onClick={() => void reset()}>
            Yes, reset
          </button>
          <button type="button" disabled={busy} onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </div>
      )}
      {result === 'locked' && <LockedNote />}
      {result === 'policy' && <PolicyError />}
      {result === 'failed' && (
        <p class="notice" data-testid="reset-error">
          {RESET_ERROR}
        </p>
      )}
    </div>
  );
}

/** Until each section's task lands. */
function Placeholder({ section, readOnly }: { section: Section } & Pick<SectionProps, 'readOnly'>) {
  return (
    <section aria-labelledby="section-title">
      <h2 id="section-title">{SECTION_LABELS[section]}</h2>
      {readOnly && (
        <p class="notice" data-testid="read-only">
          {READ_ONLY_NOTE}
        </p>
      )}
      <p>Coming in this milestone</p>
    </section>
  );
}

const Footer = () => <footer data-testid="footer">{FOOTER_TEXT}</footer>;

export function Dashboard({ api, initial, download }: DashboardProps) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);
  // The deep-linked section shows even outside the mode; the nav only ever picks visible ones.
  const [section, setSection] = useState<Section>(initial.section ?? 'overview');
  const viewRef = useRef<SettingsView | null>(null);
  viewRef.current = state.kind === 'ready' ? state.view : null;

  const refresh = async (): Promise<void> => {
    setState(stateOf(await ask(() => api.settingsGet())));
  };

  const load = async (): Promise<void> => {
    setNotice(null);
    setState({ kind: 'loading' });
    await refresh();
  };

  useEffect(() => {
    void load();
  }, []);

  const write = async (patch: SettingsPatch): Promise<WriteResult> => {
    const view = viewRef.current;
    if (view === null) return NO_ANSWER;
    const r = await ask(() => api.settingsWrite(view.settings.rev, patch));
    if (typeof r !== 'object' || r === null) {
      setNotice('not-responding');
      return NO_ANSWER;
    }
    if (r.ok) {
      setNotice(null);
      setState({ kind: 'ready', view: { ...view, settings: r.settings } });
      return r;
    }
    if (r.error === 'conflict' || r.error === 'locked') await refresh();
    setNotice(r.error === 'conflict' ? 'conflict' : r.error === 'locked' ? 'locked' : r.error === 'policy' ? 'policy' : 'write-failed');
    return r;
  };

  const setMode = async (advanced: boolean): Promise<void> => {
    const view = viewRef.current;
    if (busy || view === null || view.settings.advanced === advanced) return;
    setBusy(true);
    const r = await write({ advanced });
    setBusy(false);
    if (r.ok && !advanced && !SIMPLE_SECTIONS.includes(section)) setSection('overview');
  };

  const header = <h1>WebMCP Firewall</h1>;

  if (state.kind !== 'ready') {
    return (
      <main class="dashboard">
        {header}
        {state.kind === 'loading' && <p class="notice">Loading…</p>}
        {state.kind === 'not-responding' && <NotResponding retry={() => void load()} />}
        {state.kind === 'policy' && (
          <div data-testid="policy-block">
            <PolicyError />
            <button type="button" onClick={() => void load()}>
              Try again
            </button>
          </div>
        )}
        {state.kind === 'invalid' && <SettingsInvalid answer={state.answer} api={api} download={download} reload={() => void load()} />}
        <Footer />
      </main>
    );
  }

  const view = state.view;
  const advanced = view.settings.advanced === true;
  const sections = advanced ? ADVANCED_SECTIONS : SIMPLE_SECTIONS;
  const readOnly = !sections.includes(section);
  const props: SectionProps = { api, view, refresh, write, readOnly, scanTab: initial.scanTab };

  return (
    <main class="dashboard">
      {header}
      {notice === 'not-responding' && <NotResponding retry={() => void load()} />}
      {notice === 'policy' && <PolicyError />}
      {notice === 'locked' && <LockedNote />}
      {notice === 'conflict' && (
        <p class="notice" role="status" data-testid="conflict-notice">
          {CONFLICT_NOTICE}
        </p>
      )}
      {notice === 'write-failed' && (
        <p class="alert" role="alert" data-testid="write-error">
          {WRITE_ERROR}
        </p>
      )}
      <fieldset class="mode" disabled={busy}>
        <legend>Dashboard mode</legend>
        <label>
          <input type="radio" name="mode" data-testid="mode-simple" checked={!advanced} onChange={() => void setMode(false)} /> Simple
        </label>
        <label>
          <input type="radio" name="mode" data-testid="mode-advanced" checked={advanced} onChange={() => void setMode(true)} /> Advanced
        </label>
      </fieldset>
      <nav aria-label="Dashboard sections">
        <ul>
          {sections.map((s) => (
            <li key={s}>
              <a
                href={`#${s}`}
                data-testid={`nav-${s}`}
                aria-current={s === section ? 'page' : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  setSection(s);
                }}
              >
                {SECTION_LABELS[s]}
              </a>
            </li>
          ))}
        </ul>
      </nav>
      <SectionView section={section} {...props} />
      <Footer />
    </main>
  );
}

/** One section by name. Each later task replaces its placeholder here. */
function SectionView({ section, readOnly }: { section: Section } & SectionProps) {
  return <Placeholder section={section} readOnly={readOnly} />;
}
