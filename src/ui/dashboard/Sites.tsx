/**
 * Sites (Simple and Advanced): every site the firewall knows, with its tools on or off (the kill
 * switch, per host: every port, and every subdomain) and the person's choice for it (site actions,
 * per site key).
 *
 * Site names come from the worker's `sites-list` and originally from pages: they are shown as
 * text through `shownInline`, and a write names exactly the `site` / `host` value the list
 * returned, never text typed or read from a page. Site actions are written whole through the
 * shell's `write` (the worker validates them); the select shows what the settings view holds, so a
 * refused write leaves the stored choice on screen. Kill-switch changes go to `killSwitchHost`; the
 * list is read again after each one. A row switched off through a parent host (`killSwitchVia`)
 * shows off and cannot be turned on here; nor can a row the organization keeps off
 * (`killSwitchLocked`: "Set by your organization"; the worker refuses it anyway). Fails open, visibly: a failed read says so (never "No
 * sites yet"), and nothing here can block a site.
 */
import { useEffect, useState } from 'preact/hooks';
import { coveringHost } from '../../engine/killswitch';
import { MAX_SITE_ACTIONS, type SiteAction, type SiteSetting } from '../../engine/settings';
import { headUnits } from '../../shared/args-text';
import { LOCKED_TEXT } from '../../shared/locks';
import type { PageResponses, SettingsView, SiteSummary } from '../../shared/page-api';
import { AlertText } from '../shared/AlertText';
import { Locked } from '../shared/Locked';
import { greyDenied, killSwitchNotApplied, userOverrideOff } from '../shared/policy';
import { LIST_FAILED } from '../shared/plain';
import { shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';
import { GREY_DENY_NOTICE, NOT_USED_TEXT, USER_OVERRIDE_OFF } from './shell-text';
import { EMPTY_HELP, EmptyState } from '../shared/EmptyState';

/** `data-site` holds at most this many characters of the site key. */
const DATA_SITE_CHARS = 300;

/** Every string Sites shows (checked against the jargon list); functions take a host or a count. */
export const SITES_TEXT = Object.freeze({
  title: 'Sites',
  site: 'Site',
  toolsOn: 'Tools on',
  forThisSite: 'For this site',
  normal: 'Normal',
  allow: "Don't ask me",
  ask: 'Always ask',
  block: 'Block assistants',
  normalHelp: 'Follows your protection level.',
  allowHelp:
    "An assistant can use this site's tools without asking you, even tools that look like they move money or change accounts. Anything your protection level blocks stays blocked. You are still asked when the firewall could not read a request in full or does not know the tool.",
  askHelp:
    "You are usually asked before an assistant uses a tool here. You are not asked when the firewall blocks it, one of your rules allows it, or you allowed it for this browser session. The site's own page is not asked about.",
  blockHelp:
    "Blocks every request to this site's tools from an assistant or from another website's script, unless one of your own rules allows it. The site's own scripts can still use its tools; to switch them off completely, turn off Tools on.",
  killHelp:
    'Tools on is the same control as the kill switch in the toolbar popup. Turning it off switches off every tool on that site and its subdomains, on every port, for every assistant and for the site itself. It takes effect when you reload the page.',
  inherited: (parent: string) => `Off because ${parent} is off.`,
  empty: 'No sites yet.',
  loading: 'Loading…',
  failed: LIST_FAILED,
  retry: 'Try again',
  truncated: (n: number) => `Showing the first ${n} sites.`,
  full: (n: number) => `You have chosen a setting for ${n} sites, the most allowed. Set one back to Normal to add another.`,
  choiceInvalid: 'That choice could not be saved.',
  saved: 'Saved.',
  killLocked: LOCKED_TEXT,
  killInvalid: 'This site name could not be used, so nothing was changed.',
  killStorage: 'The change could not be saved. Your sites keep working; try again in a moment.',
  killFull: 'You have reached the most sites you can switch tools off for. Switch tools back on for a site that no longer needs them switched off, then try again.',
  /** Added to the Block help when the organization has rules: they are checked before the person's. */
  blockHelpManaged: "Your organization's rules come first.",
  alsoYours: 'You switched it off yourself too.',
  killPolicy: 'Some settings could not be read, so changes are paused. Your sites keep working; try again in a moment.',
  killNoAnswer: 'The firewall is not responding. Your sites keep working; try again in a moment.',
  /** The organization's list names the host, but its rule is not installed (it could not be applied): tools are not off by it. */
  orgNotApplied: 'Your organization switches tools off here, but this could not be applied. You can switch them off yourself.',
  orgNotAppliedOff: 'Your organization switches tools off here, but this could not be applied. They are off because you switched them off.',
});

type ActionChoice = SiteAction | '';
const CHOICES: readonly ActionChoice[] = ['', 'allow', 'ask', 'block'];
const CHOICE_TEXT: Record<ActionChoice, string> = { '': SITES_TEXT.normal, allow: SITES_TEXT.allow, ask: SITES_TEXT.ask, block: SITES_TEXT.block };
const CHOICE_HELP: Record<ActionChoice, string> = { '': SITES_TEXT.normalHelp, allow: SITES_TEXT.allowHelp, ask: SITES_TEXT.askHelp, block: SITES_TEXT.blockHelp };
const isChoice = (v: string): v is ActionChoice => (CHOICES as readonly string[]).includes(v);

type List = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; items: SiteSummary[]; truncated: boolean };
type KillAnswer = PageResponses['kill-switch-host'] | undefined;

/** What the status line says, and whether it reports a failure (then it looks like an alert). */
interface Message {
  text: string;
  failed: boolean;
}
const NO_MESSAGE: Message = { text: '', failed: false };

function killMessage(host: string, r: KillAnswer): Message {
  const shown = shownInline(host);
  if (typeof r !== 'object' || r === null) return { text: `${shown}: ${SITES_TEXT.killNoAnswer}`, failed: true };
  if (r.ok === true) return { text: `${shown}: ${SITES_TEXT.saved}`, failed: false };
  const text =
    r.error === 'locked'
      ? SITES_TEXT.killLocked
      : r.error === 'invalid'
        ? SITES_TEXT.killInvalid
        : r.error === 'policy'
          ? SITES_TEXT.killPolicy
          : r.error === 'full'
            ? SITES_TEXT.killFull
            : SITES_TEXT.killStorage;
  // The organization's lock is not a failure: its sentence has one style everywhere (a note).
  return { text: `${shown}: ${text}`, failed: r.error !== 'locked' };
}

/** The new site-action list: the site's entry replaced in place, added at the end, or removed (Normal). */
export function withSiteAction(current: readonly SiteSetting[], site: string, action: SiteAction | null): SiteSetting[] {
  const rest = current.filter((a) => a.site !== site);
  if (action === null) return rest;
  const at = current.findIndex((a) => a.site === site);
  if (at < 0) return [...rest, { site, action }];
  // The `at` entries before the site's first one are all in `rest`: the new entry takes the old one's place.
  return [...rest.slice(0, at), { site, action }, ...rest.slice(at)];
}

export function Sites({ api, view, write, readOnly, policy, lead }: Omit<SectionProps, 'view'> & { view: SettingsView }) {
  const overrideOff = userOverrideOff(view.policy ?? policy);
  /** The worker reports that the organization's rule could not be installed (the only time "could not be applied" is said). */
  const applyFailed = killSwitchNotApplied(view.policy ?? policy);
  const denied = greyDenied(view.policy ?? policy);
  const orgRules = Array.isArray(view.managedRules) && view.managedRules.length > 0;
  const [list, setList] = useState<List>({ kind: 'loading' });
  const [message, setMessage] = useState<Message>(NO_MESSAGE);
  const [busy, setBusy] = useState(false);

  const load = async (): Promise<void> => {
    let r: PageResponses['sites-list'] | undefined;
    try {
      r = await api.sitesList();
    } catch {
      r = undefined;
    }
    setList(typeof r === 'object' && r !== null && r.ok === true && Array.isArray(r.items) ? { kind: 'ready', items: r.items, truncated: r.truncated === true } : { kind: 'failed' });
  };
  useEffect(() => {
    void load();
  }, []);

  /** The organization's list names the host (or a parent host), as its policy sets it or its rule holds it; compared in the plain host form. */
  const orgListed = (s: SiteSummary): boolean => s.killSwitchLocked === true || coveringHost(s.host, view.locks.killSwitchHosts) !== null;
  /** The organization's installed rule switches the host off. */
  const orgInForce = (s: SiteSummary): boolean => s.killSwitchBy === 'organization' || s.killSwitchBy === 'both';
  /**
   * Listed but its rule is not installed: tools are not off by the organization. The person may
   * still switch them off; once off (by them), the worker refuses turning them on, so it locks.
   */
  const orgNotApplied = (s: SiteSummary): boolean => orgListed(s) && !orgInForce(s);
  const hostLocked = (s: SiteSummary): boolean => orgListed(s) && (orgInForce(s) || s.killSwitch === true);
  const inherited = (s: SiteSummary): string | null => (typeof s.killSwitchVia === 'string' && s.killSwitchVia !== '' ? s.killSwitchVia : null);
  const actionOf = (site: string): ActionChoice => view.settings.siteActions.find((a) => a.site === site)?.action ?? '';

  // One change at a time: `busy` covers the change and the list read after it.
  const setTools = async (s: SiteSummary, toolsOn: boolean): Promise<void> => {
    if (readOnly || busy || hostLocked(s) || inherited(s) !== null) return;
    setBusy(true);
    let r: KillAnswer;
    try {
      r = await api.killSwitchHost(s.host, !toolsOn);
    } catch {
      r = undefined;
    }
    setMessage(killMessage(s.host, r));
    // The answer is ok even when nothing changed: the list says what holds now.
    if (r?.ok === true) await load();
    setBusy(false);
  };

  const setAction = async (s: SiteSummary, value: string): Promise<void> => {
    if (readOnly || busy || view.locks.siteActions === true || !isChoice(value) || value === actionOf(s.site)) return;
    const current = view.settings.siteActions;
    const adding = value !== '' && !current.some((a) => a.site === s.site);
    setBusy(true);
    if (adding && current.length >= MAX_SITE_ACTIONS) {
      setMessage({ text: SITES_TEXT.full(MAX_SITE_ACTIONS), failed: true });
      // Re-rendering puts the select back to Normal.
      setBusy(false);
      return;
    }
    setMessage(NO_MESSAGE);
    const r = await write({ siteActions: withSiteAction(current, s.site, value === '' ? null : value) }, { handled: ['invalid'] });
    if (!r.ok && r.error === 'invalid') setMessage({ text: SITES_TEXT.choiceInvalid, failed: true });
    // Re-rendering puts the select back to the stored choice when the write was refused.
    setBusy(false);
  };

  return (
    <section aria-labelledby="section-title" data-testid="sites">
      <h2 id="section-title">{SITES_TEXT.title}</h2>
      {lead}
      {overrideOff && (
        <p class="notice" id="sites-user-override-off" data-testid="user-override-off">
          {USER_OVERRIDE_OFF}
        </p>
      )}
      <dl id="site-action-help" class="explain">
        {CHOICES.map((c) => (
          <div key={c}>
            <dt>{CHOICE_TEXT[c]}</dt>
            <dd>{c === 'block' && orgRules ? `${CHOICE_HELP[c]} ${SITES_TEXT.blockHelpManaged}` : CHOICE_HELP[c]}</dd>
          </div>
        ))}
      </dl>
      {denied && (
        <p class="notice" data-testid="grey-deny-sites">
          {GREY_DENY_NOTICE}
        </p>
      )}
      {/* One live region: a refusal or failure looks like an alert, a saved change like a note. */}
      <p role="status" class={message.failed ? 'alert' : 'notice'} data-testid="sites-message">
        {message.failed ? <AlertText text={message.text} /> : message.text}
      </p>
      {list.kind === 'loading' && <p class="explain">{SITES_TEXT.loading}</p>}
      {list.kind === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid="sites-error">
            <AlertText text={SITES_TEXT.failed} />
          </p>
          <button type="button" data-testid="sites-retry" onClick={() => void load()}>
            {SITES_TEXT.retry}
          </button>
        </div>
      )}
      {list.kind === 'ready' && list.items.length === 0 && (
        <EmptyState testid="sites-empty" title={SITES_TEXT.empty}>
          {EMPTY_HELP.sites}
        </EmptyState>
      )}
      {list.kind === 'ready' && list.truncated && (
        <p class="notice" data-testid="sites-truncated">
          {SITES_TEXT.truncated(list.items.length)}
        </p>
      )}
      {list.kind === 'ready' && list.items.length > 0 && (
        <p id="kill-help" class="explain" data-testid="kill-help">
          {SITES_TEXT.killHelp}
        </p>
      )}
      {list.kind === 'ready' && list.items.length > 0 && (
        <table class="sites stack">
          <thead>
            <tr>
              <th scope="col">{SITES_TEXT.site}</th>
              <th scope="col">{SITES_TEXT.toolsOn}</th>
              <th scope="col">{SITES_TEXT.forThisSite}</th>
            </tr>
          </thead>
          <tbody>
            {list.items.map((s, i) => {
              const via = inherited(s);
              const disabled = readOnly || busy;
              const notApplied = applyFailed && orgNotApplied(s);
              const notUsed = overrideOff && actionOf(s.site) === 'allow';
              const killDescribed = ['kill-help', ...(via === null ? [] : [`kill-via-${i}`]), ...(notApplied ? [`kill-not-applied-${i}`] : [])].join(' ');
              return (
                <tr key={s.site} data-testid="site-row" data-site={headUnits(s.site, DATA_SITE_CHARS)}>
                  <th scope="row" id={`site-name-${i}`}>
                    {shownInline(s.site)}
                  </th>
                  <td>
                    <Locked locked={hostLocked(s)}>
                      <label>
                        <input
                          type="checkbox"
                          data-testid="site-tools-on"
                          checked={s.killSwitch !== true && via === null}
                          disabled={disabled || via !== null}
                          aria-labelledby={`tools-label-${i} site-name-${i}`}
                          aria-describedby={killDescribed}
                          onChange={(e) => void setTools(s, e.currentTarget.checked)}
                        />{' '}
                        <span id={`tools-label-${i}`}>{SITES_TEXT.toolsOn}</span>
                      </label>
                      {via !== null && (
                        <p id={`kill-via-${i}`} class="explain" data-testid="site-inherited">
                          {SITES_TEXT.inherited(shownInline(via))}
                        </p>
                      )}
                      {notApplied && (
                        <p id={`kill-not-applied-${i}`} class="alert" data-testid="site-org-not-applied">
                          <AlertText text={s.killSwitch === true ? SITES_TEXT.orgNotAppliedOff : SITES_TEXT.orgNotApplied} />
                        </p>
                      )}
                      {s.killSwitchBy === 'both' && (
                        <p class="explain" data-testid="site-also-yours">
                          {SITES_TEXT.alsoYours}
                        </p>
                      )}
                    </Locked>
                  </td>
                  <td>
                    <Locked locked={view.locks.siteActions === true} describedBy={overrideOff ? 'sites-user-override-off' : undefined}>
                      <label id={`action-label-${i}`} for={`site-action-${i}`}>
                        {SITES_TEXT.forThisSite}
                      </label>{' '}
                      <select
                        id={`site-action-${i}`}
                        data-testid="site-action"
                        value={actionOf(s.site)}
                        disabled={disabled}
                        aria-labelledby={`action-label-${i} site-name-${i}`}
                        aria-describedby={notUsed ? `site-action-help site-not-used-${i}` : 'site-action-help'}
                        onChange={(e) => void setAction(s, e.currentTarget.value)}
                      >
                        {CHOICES.map((c) => (
                          <option key={c} value={c}>
                            {CHOICE_TEXT[c]}
                          </option>
                        ))}
                      </select>
                      {notUsed && (
                        <p id={`site-not-used-${i}`} class="notice" data-testid="site-not-used">
                          {NOT_USED_TEXT.site}
                        </p>
                      )}
                    </Locked>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
