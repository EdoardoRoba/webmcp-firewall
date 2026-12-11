import { render } from 'preact';

function Popup() {
  return <h1>WebMCP Firewall</h1>;
}

render(<Popup />, document.getElementById('app')!);
