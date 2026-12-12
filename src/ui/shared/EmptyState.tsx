/**
 * A list with nothing in it (Task 7): the outlined `.empty-state` block, with the list's own
 * sentence as its title and, under it, what will appear there and when. Fixed strings only.
 */
import type { ComponentChildren, JSX } from 'preact';

/** What will appear in each empty list, shown under its title (plain words: Simple mode shows them). */
export const EMPTY_HELP = Object.freeze({
  recentBlocks: 'When the firewall blocks a request, it is listed here with the reason.',
  sites: 'A site appears here after one of its pages offers tools to assistants.',
  logFiltered: 'Try a wider time range, or clear the filters.',
  rules: 'A rule allows, asks about or blocks the tools you name on the sites you name.',
  scanNoTab: 'Open the firewall from the toolbar on a page with tools, then choose Scan this site.',
  grants: 'When you choose "Allow this tool on this site" in an approval window, it is listed here until you close the browser.',
  pinSites: 'The firewall remembers each tool the first time it sees it, so it can notice a later change.',
} as const) satisfies Readonly<Record<'recentBlocks' | 'sites' | 'logFiltered' | 'rules' | 'scanNoTab' | 'grants' | 'pinSites', string>>;

export function EmptyState(p: { testid?: string; title: string; children?: ComponentChildren }): JSX.Element {
  const help = p.children !== undefined && p.children !== null && p.children !== '';
  return (
    <div class="empty-state" data-testid={p.testid}>
      <p class="empty-title">{p.title}</p>
      {help && <p class="explain">{p.children}</p>}
    </div>
  );
}
