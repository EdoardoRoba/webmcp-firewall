import { render } from 'preact';
import { api } from '../shared/api';
import { subscribePolicyChanges } from '../shared/policy';
import '../shared/ui.css';
import { Approval } from './Approval';

const id = new URLSearchParams(location.search).get('id') ?? '';
render(<Approval id={id} api={api} now={() => Date.now()} subscribePolicy={subscribePolicyChanges} />, document.getElementById('app')!);
