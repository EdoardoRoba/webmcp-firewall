import { render } from 'preact';
import { api } from '../shared/api';
import { download } from '../shared/download';
import { subscribePolicyChanges } from '../shared/policy';
import '../shared/ui.css';
import { Dashboard, parseLocation } from './Dashboard';

render(<Dashboard api={api} initial={parseLocation(location.search, location.hash)} download={download} subscribePolicy={subscribePolicyChanges} />, document.getElementById('app')!);
