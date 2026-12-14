/**
 * Overview (Simple and Advanced): the protection level and the latest blocked calls in plain
 * language. The level is written through the shell's `write`; a refused write leaves the stored
 * level on screen (the shell shows why). Log rows come from pages: the site and tool name are
 * shown as text through `shownInline`, and the reason only as fixed plain text (`plainBlock`).
 *
 * Recent blocks reads two pages, full verdicts and compact ones (each query reads one type's index),
 * and merges them newest first. A read that stopped at the scan cap (`scanCapped`) has looked only
 * at the log down to its cursor (its frontier): rows of the other query older than that are not
 * shown, since blocks between them were never read. While any query is capped the list says there
 * may be more (never that nothing was blocked), and "Check further back" continues each capped
 * query from its cursor, which moves the frontier back.
 */
import { useEffect, useState } from 'preact/hooks';
import type { LogCursor, LogEvent, LogPage, LogPageQuery } from '../../engine/log';
import { siteKey } from '../../engine/rules';
import type { SettingsView } from '../../shared/page-api';
import type { PresetName } from '../../shared/types';
import { AlertText } from '../shared/AlertText';
import { Locked } from '../shared/Locked';
import { greyDenied } from '../shared/policy';
import { LIST_FAILED, plainBlock } from '../shared/plain';
import { shownInline } from '../shared/text';
import type { SectionProps } from './Dashboard';
import { GREY_DENY_NOTICE } from './shell-text';
import { EMPTY_HELP, EmptyState } from '../shared/EmptyState';

/** Every string Overview shows (checked against the jargon list). */
export const OVERVIEW_TEXT = Object.freeze({
  title: 'Overview',
  intro: "WebMCP Firewall checks what AI assistants and other websites' scripts ask the tools of web pages to do. There is nothing to do until a call is blocked or you are asked.",
  level: 'Protection level',
  relaxed: 'Relaxed',
  relaxedHelp: 'Fewer questions, and asks instead of blocking some risky requests.',
  balanced: 'Balanced',
  balancedHelp: 'Recommended.',
  strict: 'Strict',
  strictHelp: 'Asks before tools that may change something.',
  recent: 'Recent blocks',
  empty: 'Nothing was blocked recently.',
  partial: 'Only the latest part of the log was checked; there may be more blocks.',
  more: 'Check further back',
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
/** The two block queries, each on one type (so each reads the type index). */
const QUERIES: readonly LogPageQuery[] = [
  { types: ['verdict'], outcome: 'block', pageSize: RECENT_BLOCKS },
  { types: ['verdict-compact'], outcome: 'block', pageSize: RECENT_BLOCKS },
];
/** Where a query stands: the cursor to continue from (null: nothing older), and whether its last read hit the scan cap. */
interface Source {
  next: LogCursor | null;
  capped: boolean;
}
type Recent = { kind: 'loading' } | { kind: 'failed' } | { kind: 'ready'; rows: BlockRow[]; sources: Source[]; busy: boolean; moreFailed: boolean };

const isBlock = (e: LogPage['events'][number]): e is BlockRow => (e.type === 'verdict' || e.type === 'verdict-compact') && e.outcome === 'block';
const isPage = (p: unknown): p is LogPage => typeof p === 'object' && p !== null && Array.isArray((p as LogPage).events);
const newestFirst = (a: BlockRow, b: BlockRow): number => b.t - a.t || b.seq - a.seq;

/** Rows merged newest first by (t, seq), each row once, the newest RECENT_BLOCKS kept. */
export function mergeBlocks(...lists: BlockRow[][]): BlockRow[] {
  const rows = new Map<string, BlockRow>();
  for (const l of lists) for (const e of l) rows.set(`${e.type}|${e.seq}`, e);
  return [...rows.values()].sort(newestFirst).slice(0, RECENT_BLOCKS);
}

async function read(api: SectionProps['api'], q: LogPageQuery): Promise<LogPage | null> {
  try {
    const p = await api.logPage(q);
    return isPage(p) ? p : null;
  } catch {
    return null;
  }
}

const sourceOf = (p: LogPage): Source => ({ next: p.next ?? null, capped: p.scanCapped === true });
const continues = (s: Source): s is Source & { next: LogCursor } => s.capped && s.next !== null;
const atOrNewer = (e: { t: number; seq: number }, c: LogCursor): boolean => e.t > c.t || (e.t === c.t && e.seq >= c.seq);

/** How far back every query has read: the newest cursor of the capped queries, or null when none is capped. */
export function frontier(sources: readonly Source[]): LogCursor | null {
  let f: LogCursor | null = null;
  for (const s of sources) if (continues(s) && (f === null || atOrNewer(s.next, f))) f = s.next;
  return f;
}

/** The rows that are surely the newest: none older than the frontier. */
const shownRows = (r: Extract<Recent, { kind: 'ready' }>): BlockRow[] => {
  const f = frontier(r.sources);
  return f === null ? r.rows : r.rows.filter((e) => atOrNewer(e, f));
};

function when(t: unknown): { text: string; iso: string | undefined } {
  if (typeof t !== 'number' || !Number.isFinite(t)) return { text: '', iso: undefined };
  try {
    const d = new Date(t);
    return { text: d.toLocaleString(), iso: d.toISOString() };
  } catch {
    return { text: '', iso: undefined };
  }
}

const siteOf = (origin: unknown): string => (typeof origin === 'string' && origin !== '' && origin !== 'null' ? shownInline(siteKey(origin)) : OVERVIEW_TEXT.unknownSite);
const toolOf = (tool: unknown): string => (typeof tool === 'string' && tool !== '' ? shownInline(tool) : OVERVIEW_TEXT.aTool);

function ProtectionLevel({ view, write, readOnly, policy }: { view: SettingsView } & Pick<SectionProps, 'write' | 'readOnly' | 'policy'>) {
  const [busy, setBusy] = useState(false);
  // Under greyCaseAction 'deny' the levels' "asks" become blocks: said once, inside the box.
  const denied = greyDenied(view.policy ?? policy);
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
      <fieldset class="levels" data-testid="preset" disabled={readOnly || busy}>
        <legend>{OVERVIEW_TEXT.level}</legend>
        {LEVELS.map((p) => (
          <label key={p} class="choice">
            <input type="radio" name="preset" data-testid={`preset-${p}`} checked={view.settings.preset === p} onChange={() => void choose(p)} />
            <span>
              <span class="name">{OVERVIEW_TEXT[p]}</span>
              <span class="sub">{OVERVIEW_TEXT[`${p}Help`]}</span>
            </span>
          </label>
        ))}
        {denied && (
          <p class="notice" data-testid="grey-deny-level">
            {GREY_DENY_NOTICE}
          </p>
        )}
      </fieldset>
    </Locked>
  );
}

function RecentBlocks({ api }: Pick<SectionProps, 'api'>) {
  const [recent, setRecent] = useState<Recent>({ kind: 'loading' });
  const load = async (): Promise<void> => {
    setRecent({ kind: 'loading' });
    const pages = await Promise.all(QUERIES.map((q) => read(api, q)));
    if (pages.some((p) => p === null)) return setRecent({ kind: 'failed' });
    const ok = pages as LogPage[];
    setRecent({ kind: 'ready', rows: mergeBlocks(...ok.map((p) => p.events.filter(isBlock))), sources: ok.map(sourceOf), busy: false, moreFailed: false });
  };
  const more = async (): Promise<void> => {
    if (recent.kind !== 'ready' || recent.busy) return;
    const was = recent;
    setRecent({ ...was, busy: true });
    // Only the capped queries go on, each from its own cursor (a query that filled its page needs no more).
    const pages = await Promise.all(was.sources.map((s, i) => (continues(s) ? read(api, { ...QUERIES[i]!, before: s.next }) : Promise.resolve(undefined))));
    if (pages.some((p) => p === null)) return setRecent({ ...was, busy: false, moreFailed: true });
    const found = pages.flatMap((p) => (p === undefined || p === null ? [] : p.events.filter(isBlock)));
    const sources = was.sources.map((s, i) => {
      const p = pages[i];
      return p === undefined || p === null ? s : sourceOf(p);
    });
    setRecent({ kind: 'ready', rows: mergeBlocks(was.rows, found), sources, busy: false, moreFailed: false });
  };
  useEffect(() => {
    void load();
  }, []);

  const partial = recent.kind === 'ready' && frontier(recent.sources) !== null;
  const rows = recent.kind === 'ready' ? shownRows(recent) : [];
  return (
    <div>
      <h3 id="recent-title">{OVERVIEW_TEXT.recent}</h3>
      {recent.kind === 'loading' && <p class="explain">{OVERVIEW_TEXT.loading}</p>}
      {recent.kind === 'failed' && (
        <div class="row">
          <p class="alert" role="alert" data-testid="recent-error">
            <AlertText text={OVERVIEW_TEXT.failed} />
          </p>
          <button type="button" data-testid="recent-retry" onClick={() => void load()}>
            {OVERVIEW_TEXT.retry}
          </button>
        </div>
      )}
      {recent.kind === 'ready' && rows.length === 0 && !partial && (
        <EmptyState testid="recent-blocks-empty" title={OVERVIEW_TEXT.empty}>
          {EMPTY_HELP.recentBlocks}
        </EmptyState>
      )}
      <ul class="recent" aria-labelledby="recent-title" data-testid="recent-blocks">
        {rows.map((e) => {
          const t = when(e.t);
          return (
            <li key={`${e.type}|${e.seq}`} data-testid="recent-block">
              <time dateTime={t.iso}>{t.text}</time>: <span data-testid="recent-tool">{toolOf(e.tool)}</span> {OVERVIEW_TEXT.on} <span data-testid="recent-site">{siteOf(e.origin)}</span>.{' '}
              {plainBlock(e)}
            </li>
          );
        })}
      </ul>
      {recent.kind === 'ready' && recent.moreFailed && (
        <p class="alert" role="alert" data-testid="recent-error">
          <AlertText text={OVERVIEW_TEXT.failed} />
        </p>
      )}
      {/* Always in the page, so the note is announced when a read stops short. */}
      <div role="status">
        {partial && (
          <p class="notice" data-testid="recent-partial">
            {OVERVIEW_TEXT.partial}
          </p>
        )}
      </div>
      {partial && (
        <div class="row">
          <button type="button" data-testid="recent-more" disabled={recent.busy} onClick={() => void more()}>
            {OVERVIEW_TEXT.more}
          </button>
        </div>
      )}
    </div>
  );
}

export function Overview({ api, view, write, readOnly, policy, lead }: Omit<SectionProps, 'view'> & { view: SettingsView }) {
  return (
    <section aria-labelledby="section-title">
      <h2 id="section-title">{OVERVIEW_TEXT.title}</h2>
      {lead}
      <p data-testid="intro">{OVERVIEW_TEXT.intro}</p>
      <ProtectionLevel view={view} write={write} readOnly={readOnly} policy={policy} />
      <RecentBlocks api={api} />
    </section>
  );
}
