/**
 * The welcome page on a person's own first install (Task 7). Pure: the worker passes the two
 * chrome.* calls in (sw.ts).
 *
 * Opens WELCOME_PAGE only when Chrome reports `onInstalled` with reason `install` (never on an
 * update, a Chrome update or a shared-module update) and the extension was not force-installed by
 * an administrator (`management.getSelf().installType === 'admin'`, which needs no permission). An
 * install type that cannot be read counts as the person's own install. Chrome fires `install` once
 * per install and never again on a worker restart; the handler keeps no state, so nothing in
 * memory decides whether it opens. It never throws: a tab that cannot be opened is ignored, and
 * nothing here waits on or touches the engine.
 */
export const WELCOME_PAGE = 'welcome.html';

export interface InstallDeps {
  /** Opens an extension page (a path relative to the extension root) in a new tab. */
  openTab(url: string): Promise<void>;
  /** `chrome.management.getSelf().installType`, or null when it cannot be read. */
  installType(): Promise<string | null>;
}

export function onInstalledHandler(deps: InstallDeps): (d: { reason: string }) => Promise<void> {
  return async (d) => {
    try {
      if (d?.reason !== 'install') return;
      let type: string | null;
      try {
        type = await deps.installType();
      } catch {
        type = null;
      }
      if (type === 'admin') return;
      await deps.openTab(WELCOME_PAGE);
    } catch {
      // The welcome page is a courtesy: a failure to open it changes nothing else.
    }
  };
}
