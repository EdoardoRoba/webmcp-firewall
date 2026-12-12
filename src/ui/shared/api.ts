/**
 * The extension pages' only channel to the engine: the page API (src/shared/page-api.ts), one
 * method per request kind. A restarted, busy or refusing worker answers undefined; the methods
 * never reject, and callers handle undefined (and, for fakes in tests, a rejection) as "not responding".
 */
import type { ApprovalRequest, Choice } from '../../engine/approvals';
import type { StatusView } from '../../engine/engine';
import type { LogPageQuery } from '../../engine/log';
import type { SettingsPatch } from '../../engine/settings';
import { sendPage, type PageResponses } from '../../shared/page-api';

type Answer<K extends keyof PageResponses> = Promise<PageResponses[K] | undefined>;

export interface FirewallApi {
  status(tabId: number): Promise<StatusView | null | undefined>;
  approvalGet(id: string): Promise<ApprovalRequest | null | undefined>;
  approvalAnswer(id: string, choice: Choice): Promise<boolean | undefined>;
  /** sw.ts finds the tab's origin itself. */
  killSwitch(tabId: number, on: boolean): Promise<void>;
  killSwitchHost(host: string, on: boolean): Answer<'kill-switch-host'>;
  settingsGet(): Answer<'settings-get'>;
  settingsWrite(baseRev: number, patch: SettingsPatch): Answer<'settings-write'>;
  settingsReset(): Answer<'settings-reset'>;
  sitesList(): Answer<'sites-list'>;
  pinsList(site?: string): Answer<'pins-list'>;
  pinsReset(site: string, tool?: string): Answer<'pins-reset'>;
  pinsSites(match?: string): Answer<'pins-sites'>;
  pinsResetAll(): Answer<'pins-reset-all'>;
  grantsList(): Answer<'grants-list'>;
  grantsRevoke(key: string): Answer<'grants-revoke'>;
  logPage(query: LogPageQuery): Answer<'log-page'>;
  logTrace(tid: string, tabId: number | null): Answer<'log-trace'>;
  failOpenHistory(since: number): Answer<'fail-open-history'>;
  scanNow(tabId: number): Answer<'scan-now'>;
  scanHistory(site: string): Answer<'scan-history'>;
  scanSites(): Answer<'scan-sites'>;
}

export const api: FirewallApi = {
  status: (tabId) => sendPage({ kind: 'status', tabId }),
  approvalGet: (id) => sendPage({ kind: 'approval-get', id }),
  approvalAnswer: (id, choice) => sendPage({ kind: 'approval-answer', id, choice }),
  killSwitch: async (tabId, on) => void (await sendPage({ kind: 'kill-switch', tabId, on })),
  killSwitchHost: (host, on) => sendPage({ kind: 'kill-switch-host', host, on }),
  settingsGet: () => sendPage({ kind: 'settings-get' }),
  settingsWrite: (baseRev, patch) => sendPage({ kind: 'settings-write', baseRev, patch }),
  settingsReset: () => sendPage({ kind: 'settings-reset' }),
  sitesList: () => sendPage({ kind: 'sites-list' }),
  // An absent optional field is left out: the worker refuses a request with an undefined-valued key.
  pinsList: (site) => sendPage(site === undefined ? { kind: 'pins-list' } : { kind: 'pins-list', site }),
  pinsReset: (site, tool) => sendPage(tool === undefined ? { kind: 'pins-reset', site } : { kind: 'pins-reset', site, tool }),
  pinsSites: (match) => sendPage(match === undefined || match === '' ? { kind: 'pins-sites' } : { kind: 'pins-sites', match }),
  pinsResetAll: () => sendPage({ kind: 'pins-reset-all' }),
  grantsList: () => sendPage({ kind: 'grants-list' }),
  grantsRevoke: (key) => sendPage({ kind: 'grants-revoke', key }),
  logPage: (query) => sendPage({ kind: 'log-page', query }),
  logTrace: (tid, tabId) => sendPage({ kind: 'log-trace', tid, tabId }),
  failOpenHistory: (since) => sendPage({ kind: 'fail-open-history', since }),
  scanNow: (tabId) => sendPage({ kind: 'scan-now', tabId }),
  scanHistory: (site) => sendPage({ kind: 'scan-history', site }),
  scanSites: () => sendPage({ kind: 'scan-sites' }),
};
