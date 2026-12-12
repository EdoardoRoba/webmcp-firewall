import { render } from 'preact';
import { api } from '../shared/api';
import { subscribePolicyChanges } from '../shared/policy';
import '../shared/ui.css';
import { Welcome } from './Welcome';

const openDashboard = (): void => {
  chrome.runtime.openOptionsPage().catch(() => undefined);
};

render(<Welcome api={api} openDashboard={openDashboard} subscribePolicy={subscribePolicyChanges} />, document.getElementById('app')!);
