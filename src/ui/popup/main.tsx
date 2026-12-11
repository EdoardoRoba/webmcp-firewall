import { render } from 'preact';
import { api } from '../shared/api';
import '../shared/ui.css';
import { findTabId, Popup } from './Popup';

const reload = (tabId: number): void => {
  chrome.tabs.reload(tabId).catch(() => undefined);
};

void findTabId(location.search, (q) => chrome.tabs.query(q)).then((tabId) => {
  render(<Popup api={api} tabId={tabId} reload={reload} />, document.getElementById('app')!);
});
