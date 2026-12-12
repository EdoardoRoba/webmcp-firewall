import { render } from 'preact';
import { api } from '../shared/api';
import { subscribePolicyChanges } from '../shared/policy';
import '../shared/ui.css';
import { openDashboardWith } from './open';
import { Welcome } from './Welcome';

const openDashboard = openDashboardWith(chrome.runtime, chrome.tabs);

render(<Welcome api={api} openDashboard={() => void openDashboard()} subscribePolicy={subscribePolicyChanges} />, document.getElementById('app')!);
