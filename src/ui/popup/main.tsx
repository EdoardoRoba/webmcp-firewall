import { render } from 'preact';
import { api } from '../shared/api';
import { subscribePolicyChanges } from '../shared/policy';
import '../shared/ui.css';
import { findTabId, Popup } from './Popup';

const reload = (tabId: number): void => {
  chrome.tabs.reload(tabId).catch(() => undefined);
};

const openDashboard = (): void => {
  chrome.runtime.openOptionsPage().catch(() => undefined);
};

const openScan = (tabId: number): void => {
  chrome.tabs.create({ url: chrome.runtime.getURL(`dashboard.html?scan=${tabId}#scan`) }).catch(() => undefined);
};

void findTabId(location.search, (q) => chrome.tabs.query(q)).then((tabId) => {
  render(<Popup api={api} tabId={tabId} reload={reload} openDashboard={openDashboard} openScan={openScan} subscribePolicy={subscribePolicyChanges} />, document.getElementById('app')!);
});
