/**
 * The welcome page (Task 7): opened once in a new tab on a person's own first install
 * (src/engine/install.ts), and from the dashboard's footer link. It says the protection level in
 * force, what the firewall does, what is good to know, and how to keep the icon in reach.
 *
 * Every sentence must be true in every state (spec principle): the list of what it does is stated
 * for the recommended level and followed by a note that other levels differ; the organization is
 * named only in a browser that is or was managed (`policyShown`); a level the policy sets is shown
 * with "Set by your organization" and without "you can change it". The title claims nothing about the
 * state. Settings that cannot be used are said first, under the title (the dashboard's own alert:
 * calls are not checked then); a level that cannot be read is said to be unknown, never guessed.
 * Only fixed strings are shown here; nothing from a page or a policy is rendered.
 */
import type { JSX } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import { LOCKED_TEXT } from '../../shared/locks';
import type { SettingsGetAnswer } from '../../shared/page-api';
import type { PresetName } from '../../shared/types';
import { GREY_DENY_NOTICE, SETTINGS_INVALID } from '../dashboard/shell-text';
import { AlertText } from '../shared/AlertText';
import type { FirewallApi } from '../shared/api';
import { AppMark } from '../shared/AppMark';
import { Icon } from '../shared/Icon';
import { greyDenied, policyBeingRead, policyShown } from '../shared/policy';

/** Every string the welcome page shows (checked against the jargon list and the 25-word limit). */
export const WELCOME_TEXT = Object.freeze({
  // Fix round 1, I1: not "is on", which is false while the firewall fails open.
  title: 'Welcome to WebMCP Firewall',
  intro:
    'Some web pages offer tools that AI assistants can use, such as sending a message or making a payment. The firewall checks each request an assistant makes to those tools. It lets the request through, asks you, or blocks it.',
  // Preflight P12: the list is what Balanced does; Strict asks more, Relaxed less, a policy can block instead.
  doesTitle: 'What it does at the recommended level',
  does: Object.freeze([
    'Lets ordinary requests through without asking.',
    'Asks you before a tool that could move money, change your details, or send or delete something.',
    'Blocks requests that look like an attack, and says why in the dashboard.',
    'Keeps a record of what happened, on this computer only.',
  ]),
  /** After the list in a browser that is or was managed. */
  doesNote: 'Other levels ask more or less often. Your organization can also set what happens.',
  /** After the list everywhere else (nothing about an organization). */
  doesNoteUnmanaged: 'Other levels ask more or less often.',
  // Two of its items are not about what it does not do.
  doesNotTitle: 'Good to know',
  doesNot: Object.freeze([
    'It does not send anything anywhere. There is no account and no tracking, and nothing leaves your browser.',
    'It has nothing to do on pages that offer no tools to assistants.',
    'It is tamper-evident, not tamper-proof: a hostile page can try to get around it, and the firewall tells you when it notices.',
    'It needs a version of Chrome with WebMCP turned on. Without it, pages offer no tools to check.',
  ]),
  levelTitle: 'Your protection level',
  level: (name: string): string => `${name}. You can change it at any time in the dashboard.`,
  // Fix round 1, I2: claims no level and names no organization (the page cannot tell whether one exists).
  levelUnknown: 'The level could not be read just now. You can check it in the dashboard.',
  /** The dashboard shell's `SHELL_TEXT.loading`, kept here so this page does not load the dashboard. */
  loading: 'Loading…',
  // Preflight P2: no "pin" (jargon list and wording guard); Chrome's button is the pushpin.
  pinTitle: 'Keep it in reach',
  pin: 'Keep its icon on the toolbar: open the Extensions menu, the puzzle piece next to the address bar, and click the pushpin beside WebMCP Firewall. The icon shows when a request waits for you or a page could not be checked.',
  open: 'Open the dashboard',
});

/** The level names as the welcome page says them. */
const LEVEL_NAMES: Readonly<Record<PresetName, string>> = Object.freeze({
  relaxed: 'Relaxed',
  balanced: 'Balanced (recommended)',
  strict: 'Strict',
});

type Read = { kind: 'loading' } | { kind: 'answer'; answer: SettingsGetAnswer } | { kind: 'unknown' };

export interface WelcomeProps {
  api: FirewallApi;
  /** Opens the dashboard (main.tsx: the options page, else a dashboard tab; see open.ts). */
  openDashboard(): void;
  /** Calls back when the worker says the organization's policy changed; returns the unsubscribe. */
  subscribePolicy?(onChange: () => void): () => void;
}

/**
 * The level the page can state: unknown (no answer, or a managed browser's policy not read yet),
 * unusable settings, or a level by name, set by the organization or not.
 */
type LevelShown = { kind: 'loading' } | { kind: 'unknown' } | { kind: 'invalid' } | { kind: 'known'; name: string; locked: boolean };

function levelOf(read: Read): LevelShown {
  if (read.kind === 'loading') return { kind: 'loading' };
  if (read.kind === 'unknown') return { kind: 'unknown' };
  const a = read.answer;
  // Settings that cannot be used: the engine lets calls through unchecked, so no level is in force.
  if (!a.ok) return { kind: 'invalid' };
  // A managed browser whose policy has not been read yet: the level may still change.
  if (policyBeingRead(a.policy)) return { kind: 'unknown' };
  const name = LEVEL_NAMES[a.settings.preset];
  return typeof name === 'string' ? { kind: 'known', name, locked: a.locks?.preset === true } : { kind: 'unknown' };
}

function Level({ read }: { read: Read }): JSX.Element | null {
  const l = levelOf(read);
  if (l.kind === 'loading') return <p class="explain">{WELCOME_TEXT.loading}</p>;
  // Unusable settings: the alert is under the h1; here only that the level is not known.
  if (l.kind === 'unknown' || l.kind === 'invalid') return <p data-testid="welcome-level">{WELCOME_TEXT.levelUnknown}</p>;
  if (l.locked) {
    return (
      <div class="locked">
        <p data-testid="welcome-level">{l.name}</p>
        <p class="notice" data-testid="locked-note">
          <Icon name="lock" />
          {LOCKED_TEXT}
        </p>
      </div>
    );
  }
  return <p data-testid="welcome-level">{WELCOME_TEXT.level(l.name)}</p>;
}

export function Welcome({ api, openDashboard, subscribePolicy }: WelcomeProps): JSX.Element {
  const [read, setRead] = useState<Read>({ kind: 'loading' });

  useEffect(() => {
    let live = true;
    // Reads may overlap (a policy change during a read): only the latest one's answer is shown.
    let token = 0;
    const load = async (): Promise<void> => {
      const mine = ++token;
      let answer: SettingsGetAnswer | undefined;
      try {
        answer = await api.settingsGet();
      } catch {
        answer = undefined;
      }
      if (!live || mine !== token) return;
      const usable = typeof answer === 'object' && answer !== null && (answer.ok || answer.error === 'invalid');
      setRead(usable ? { kind: 'answer', answer: answer! } : { kind: 'unknown' });
    };
    void load();
    const off = subscribePolicy?.(() => void load());
    return () => {
      live = false;
      off?.();
    };
  }, []);

  const policy = read.kind === 'answer' && 'policy' in read.answer ? read.answer.policy : null;
  const managed = policyShown(policy);
  const level = levelOf(read);

  return (
    <main class="welcome" data-testid="welcome">
      <div class="welcome-head">
        <AppMark size={40} />
        <h1>{WELCOME_TEXT.title}</h1>
      </div>
      {level.kind === 'invalid' && (
        <p class="alert" role="alert" data-testid="welcome-settings-invalid">
          <AlertText text={SETTINGS_INVALID} />
        </p>
      )}
      <p class="welcome-intro">{WELCOME_TEXT.intro}</p>
      <section class="panel" aria-labelledby="welcome-level-title" data-testid="welcome-level-section">
        <h2 id="welcome-level-title">{WELCOME_TEXT.levelTitle}</h2>
        <Level read={read} />
        {/* Only with a level in force ('known'): not while loading, not when nothing could be read or a
            managed policy is still being read ('unknown'), and not with unusable settings ('invalid',
            where the engine lets calls through unchecked and the notice would be false). */}
        {level.kind === 'known' && greyDenied(policy) && (
          <p class="notice" data-testid="grey-deny-level">
            {GREY_DENY_NOTICE}
          </p>
        )}
      </section>
      <section class="panel" aria-labelledby="welcome-does-title" data-testid="welcome-does">
        <h2 id="welcome-does-title">{WELCOME_TEXT.doesTitle}</h2>
        <ul>
          {WELCOME_TEXT.does.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
        <p class="explain" data-testid="welcome-does-note">
          {managed ? WELCOME_TEXT.doesNote : WELCOME_TEXT.doesNoteUnmanaged}
        </p>
      </section>
      <section class="panel" aria-labelledby="welcome-does-not-title" data-testid="welcome-does-not">
        <h2 id="welcome-does-not-title">{WELCOME_TEXT.doesNotTitle}</h2>
        <ul>
          {WELCOME_TEXT.doesNot.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      </section>
      <section class="panel" aria-labelledby="welcome-pin-title" data-testid="welcome-pin">
        <h2 id="welcome-pin-title">{WELCOME_TEXT.pinTitle}</h2>
        <p>{WELCOME_TEXT.pin}</p>
      </section>
      <div class="row main-actions">
        <button type="button" class="primary" data-testid="welcome-open-dashboard" onClick={openDashboard}>
          {WELCOME_TEXT.open}
        </button>
      </div>
    </main>
  );
}
