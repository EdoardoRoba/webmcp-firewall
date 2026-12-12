/**
 * Overview (Simple and Advanced): the protection level and the latest blocked calls in plain
 * language. The level is written through the shell's `write`; a refused write leaves the stored
 * level on screen (the shell shows why). Log rows come from pages: the site and tool name are
 * shown as text through `shownInline`, and the reason only as fixed plain text (`plainBlock`).
 */
import { useEffect, useState } from 'preact/hooks';
import type { LogEvent, LogPage } from '../../engine/log';
import { siteKey } from '../../engine/rules';
import type { SettingsView } from '../../shared/page-api';
import type { PresetName } from '../../shared/types';
import { Locked } from '../shared/Locked';
import { LIST_FAILED, plainBlock } from '../shared/plain';
import { shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';

/** Every string Overview shows (checked against the jargon list). */
export const OVERVIEW_TEXT = Object.freeze({
  title: 'Overview',
  level: 'Protection level',
  relaxed: 'Relaxed: fewer questions',
  balanced: 'Balanced: recommended',
  strict: 'Strict: asks before any change',
  recent: 'Recent blocks',
  empty: 'Nothing was blocked recently.',
  loading: 'Loading…',
  failed: LIST_FAILED,
  retry: 'Try again',
  aTool: 'a tool',
  unknownSite: 'an unknown site',
  on: 'on',
});

const LEVELS: readonly PresetName[] = ['relaxed', 'balanced', 'strict'];
/** One page of the newest blocks. */
export const RECENT_BLOCKS = 20;

type BlockRow = Extract<LogEvent, { type: 'verdict' | 'verdict-compact' }> & { seq: number };
type Recent = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; rows: BlockRow[] };

const isBlock = (e: LogPage['events'][number]): e is BlockRow => (e.type === 'verdict' || e.type === 'verdict-compact') && e.outcome === 'block';

function when(t: unknown): string {
  if (typeof t !== 'number' || !Number.isFinite(t)) return '';
  try {
    return new Date(t).toLocaleString();
  } catch {
    return '';
  }
}

const siteOf = (origin: unknown): string => (typeof origin === 'string' && origin !== '' ? shownInline(siteKey(origin)) : OVERVIEW_TEXT.unknownSite);
const toolOf = (tool: unknown): string => (typeof tool === 'string' && tool !== '' ? shownInline(tool) : OVERVIEW_TEXT.aTool);

function ProtectionLevel({ view, write, readOnly }: { view: SettingsView } & Pick<SectionProps, 'write' | 'readOnly'>) {
  const [busy, setBusy] = useState(false);
  const locked = view.locks.preset === true;
  const choose = async (preset: PresetName): Promise<void> => {
    if (busy || locked || readOnly || view.settings.preset === preset) return;
    setBusy(true);
    await write({ preset });
    // Re-rendering puts the radios back to the stored level when the write was refused.
    setBusy(false);
  };
  return (
    <Locked locked={locked}>
      <fieldset data-testid="preset" disabled={readOnly || busy}>
        <legend>{OVERVIEW_TEXT.level}</legend>
        {LEVELS.map((p) => (
          <label key={p}>
            <input type="radio" name="preset" data-testid={`preset-${p}`} checked={view.settings.preset === p} onChange={() => void choose(p)} /> {OVERVIEW_TEXT[p]}
          </label>
        ))}
      </fieldset>
    </Locked>
  );
}

function RecentBlocks({ api }: Pick<SectionProps, 'api'>) {
  const [recent, setRecent] = useState<Recent>({ kind: 'loading' });
  const load = async (): Promise<void> => {
    setRecent({ kind: 'loading' });
    let page: LogPage | null | undefined;
    try {
      page = await api.logPage({ outcome: 'block', pageSize: RECENT_BLOCKS });
    } catch {
      page = undefined;
    }
    setRecent(typeof page === 'object' && page !== null && Array.isArray(page.events) ? { kind: 'ready', rows: page.events.filter(isBlock) } : { kind: 'failed' });
  };
  useEffect(() => {
    void load();
  }, []);

  return (
    <div>
      <h3 id="recent-title">{OVERVIEW_TEXT.recent}</h3>
      {recent.kind === 'loading' && <p class="notice">{OVERVIEW_TEXT.loading}</p>}
      {recent.kind === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid="recent-error">
            {OVERVIEW_TEXT.failed}
          </p>
          <button type="button" data-testid="recent-retry" onClick={() => void load()}>
            {OVERVIEW_TEXT.retry}
          </button>
        </div>
      )}
      {recent.kind === 'ready' && recent.rows.length === 0 && <p>{OVERVIEW_TEXT.empty}</p>}
      <ul aria-labelledby="recent-title" data-testid="recent-blocks">
        {recent.kind === 'ready' &&
          recent.rows.map((e) => (
            <li key={`${e.t}-${e.seq}`} data-testid="recent-block">
              <time>{when(e.t)}</time>: <span data-testid="recent-tool">{toolOf(e.tool)}</span> {OVERVIEW_TEXT.on} <span data-testid="recent-site">{siteOf(e.origin)}</span>. {plainBlock(e)}
            </li>
          ))}
      </ul>
    </div>
  );
}

export function Overview({ api, view, write, readOnly }: Omit<SectionProps, 'view'> & { view: SettingsView }) {
  return (
    <section aria-labelledby="section-title">
      <h2 id="section-title">{OVERVIEW_TEXT.title}</h2>
      <ProtectionLevel view={view} write={write} readOnly={readOnly} />
      <RecentBlocks api={api} />
    </section>
  );
}
