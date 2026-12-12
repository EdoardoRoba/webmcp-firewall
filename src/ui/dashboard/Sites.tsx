/**
 * Sites (Simple and Advanced): every site the firewall knows, with its tools on or off (the kill
 * switch, per host: every port) and the person's choice for it (site actions, per site key).
 *
 * Site names come from the worker's `sites-list` and originally from pages: they are shown as
 * text through `shownInline`, and a write names exactly the `site` / `host` value the list
 * returned, never text typed or read from a page. Site actions are written whole through the
 * shell's `write` (the worker validates them); the select shows what the settings view holds, so a
 * refused write leaves the stored choice on screen. Kill-switch changes go to `killSwitchHost`; the
 * list is read again after each one. Fails open, visibly: a failed read says so (never "No sites
 * yet"), and nothing here can block a site.
 */
import { useEffect, useState } from 'preact/hooks';
import type { SiteAction, SiteSetting } from '../../engine/settings';
import { LOCKED_TEXT } from '../../shared/locks';
import type { PageResponses, SettingsView, SiteSummary } from '../../shared/page-api';
import { Locked } from '../shared/Locked';
import { LIST_FAILED } from '../shared/plain';
import { shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';

/** Every string Sites shows (checked against the jargon list); functions take a host or a count. */
export const SITES_TEXT = Object.freeze({
  title: 'Sites',
  site: 'Site',
  toolsOn: 'Tools on',
  forThisSite: 'For this site',
  normal: 'Normal',
  allow: "Don't ask me",
  ask: 'Always ask',
  block: 'Block all tools',
  actionHelp:
    "For this site: Normal follows your protection level. Don't ask me lets an assistant use this site's tools without asking you, but it never lets through what the firewall blocks, and you are still asked when the firewall could not read a request in full. Always ask asks you before an assistant uses a tool here, unless the firewall blocks it. Block all tools blocks every assistant request to this site's tools.",
  killHelp: (host: string) => `Turning this off hides every tool on ${host} from all agents after a reload; it applies to every port of ${host}.`,
  empty: 'No sites yet.',
  loading: 'Loading…',
  failed: LIST_FAILED,
  retry: 'Try again',
  truncated: (n: number) => `Showing the first ${n} sites.`,
  saved: 'Saved.',
  killLocked: LOCKED_TEXT,
  killInvalid: 'This site name could not be used, so nothing was changed.',
  killStorage: 'The change could not be saved. Your sites keep working; try again in a moment.',
  killPolicy: 'Some settings could not be read, so changes are paused. Your sites keep working; try again in a moment.',
  killNoAnswer: 'The firewall is not responding. Your sites keep working; try again in a moment.',
});

type ActionChoice = SiteAction | '';
const CHOICES: readonly ActionChoice[] = ['', 'allow', 'ask', 'block'];
const CHOICE_TEXT: Record<ActionChoice, string> = { '': SITES_TEXT.normal, allow: SITES_TEXT.allow, ask: SITES_TEXT.ask, block: SITES_TEXT.block };
const isChoice = (v: string): v is ActionChoice => (CHOICES as readonly string[]).includes(v);

type List = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; items: SiteSummary[]; truncated: boolean };
type KillAnswer = PageResponses['kill-switch-host'] | undefined;

function killMessage(host: string, r: KillAnswer): string {
  const shown = shownInline(host);
  if (typeof r !== 'object' || r === null) return `${shown}: ${SITES_TEXT.killNoAnswer}`;
  if (r.ok === true) return `${shown}: ${SITES_TEXT.saved}`;
  const text = r.error === 'locked' ? SITES_TEXT.killLocked : r.error === 'invalid' ? SITES_TEXT.killInvalid : r.error === 'policy' ? SITES_TEXT.killPolicy : SITES_TEXT.killStorage;
  return `${shown}: ${text}`;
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

export function Sites({ api, view, write, readOnly }: Omit<SectionProps, 'view'> & { view: SettingsView }) {
  const [list, setList] = useState<List>({ kind: 'loading' });
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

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

  const hostLocked = (s: SiteSummary): boolean => s.killSwitchLocked === true || view.locks.killSwitchHosts.includes(s.host);
  const actionOf = (site: string): ActionChoice => view.settings.siteActions.find((a) => a.site === site)?.action ?? '';

  const setTools = async (s: SiteSummary, toolsOn: boolean): Promise<void> => {
    if (readOnly || busy !== null || hostLocked(s)) return;
    setBusy(s.site);
    let r: KillAnswer;
    try {
      r = await api.killSwitchHost(s.host, !toolsOn);
    } catch {
      r = undefined;
    }
    setMessage(killMessage(s.host, r));
    // The answer is ok even when nothing changed: the list says what holds now.
    if (r?.ok === true) await load();
    setBusy(null);
  };

  const setAction = async (s: SiteSummary, value: string): Promise<void> => {
    if (readOnly || busy !== null || view.locks.siteActions === true || !isChoice(value) || value === actionOf(s.site)) return;
    setBusy(s.site);
    setMessage('');
    await write({ siteActions: withSiteAction(view.settings.siteActions, s.site, value === '' ? null : value) });
    // Re-rendering puts the select back to the stored choice when the write was refused.
    setBusy(null);
  };

  return (
    <section aria-labelledby="section-title" data-testid="sites">
      <h2 id="section-title">{SITES_TEXT.title}</h2>
      <p id="site-action-help" class="explain">
        {SITES_TEXT.actionHelp}
      </p>
      <p role="status" class="notice" data-testid="sites-message">
        {message}
      </p>
      {list.kind === 'loading' && <p class="notice">{SITES_TEXT.loading}</p>}
      {list.kind === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid="sites-error">
            {SITES_TEXT.failed}
          </p>
          <button type="button" data-testid="sites-retry" onClick={() => void load()}>
            {SITES_TEXT.retry}
          </button>
        </div>
      )}
      {list.kind === 'ready' && list.items.length === 0 && <p>{SITES_TEXT.empty}</p>}
      {list.kind === 'ready' && list.truncated && (
        <p class="notice" data-testid="sites-truncated">
          {SITES_TEXT.truncated(list.items.length)}
        </p>
      )}
      {list.kind === 'ready' && list.items.length > 0 && (
        <table class="sites">
          <thead>
            <tr>
              <th scope="col">{SITES_TEXT.site}</th>
              <th scope="col">{SITES_TEXT.toolsOn}</th>
              <th scope="col">{SITES_TEXT.forThisSite}</th>
            </tr>
          </thead>
          <tbody>
            {list.items.map((s, i) => {
              const host = shownInline(s.host);
              const disabled = readOnly || busy !== null;
              return (
                <tr key={s.site} data-testid="site-row" data-site={s.site}>
                  <th scope="row">{shownInline(s.site)}</th>
                  <td>
                    <Locked locked={hostLocked(s)}>
                      <label>
                        <input
                          type="checkbox"
                          data-testid="site-tools-on"
                          checked={s.killSwitch !== true}
                          disabled={disabled}
                          aria-describedby={`kill-help-${i}`}
                          onChange={(e) => void setTools(s, e.currentTarget.checked)}
                        />{' '}
                        {SITES_TEXT.toolsOn}
                      </label>
                      <p id={`kill-help-${i}`} class="explain">
                        {SITES_TEXT.killHelp(host)}
                      </p>
                    </Locked>
                  </td>
                  <td>
                    <Locked locked={view.locks.siteActions === true}>
                      <label for={`site-action-${i}`}>{SITES_TEXT.forThisSite}</label>{' '}
                      <select
                        id={`site-action-${i}`}
                        data-testid="site-action"
                        value={actionOf(s.site)}
                        disabled={disabled}
                        aria-describedby="site-action-help"
                        onChange={(e) => void setAction(s, e.currentTarget.value)}
                      >
                        {CHOICES.map((c) => (
                          <option key={c} value={c}>
                            {CHOICE_TEXT[c]}
                          </option>
                        ))}
                      </select>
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
