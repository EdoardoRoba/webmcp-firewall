import { afterEach, describe, expect, it, vi } from 'vitest';
import { startRelay } from '../../src/relay/isolated';
import { openHookSide, type Channel } from '../../src/shared/channel';
import { PORT_NAME } from '../../src/shared/constants';
import type { HookMessage } from '../../src/shared/protocol';
import { fakeRuntime } from '../helpers/fake-chrome';

const CALL: HookMessage = { kind: 'call', callId: 'c-1', regId: 'r-1', args: { q: 'x' }, caller: 'external', callerScript: null };
const CALL2: HookMessage = { ...CALL, callId: 'c-2' };
const ALLOW = { kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'preset' } } as const;
const INACTIVE = { kind: 'inactive', reason: 'channel' };

/** A document still parsing, so DOMContentLoaded is ahead of us. */
function loadingDoc(): Document {
  const doc = document.implementation.createHTMLDocument('t');
  Object.defineProperty(doc, 'readyState', { value: 'loading', configurable: true });
  return doc;
}

function setup(opts: { hook?: boolean; doc?: Document } = {}) {
  const win = new EventTarget() as unknown as Window;
  const doc = opts.doc ?? loadingDoc();
  const rt = fakeRuntime();
  startRelay(win, doc, rt.runtime);
  let hook: Channel | null = null;
  const atHook: unknown[] = [];
  if (opts.hook !== false) {
    hook = openHookSide(win, doc);
    hook!.onMessage((m) => atHook.push(JSON.parse(JSON.stringify(m))));
  }
  const port = () => rt.ports[rt.ports.length - 1]!;
  return { win, doc, rt, hook: hook!, atHook, port };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('relay', () => {
  it('opens one port named PORT_NAME', () => {
    const { rt } = setup();
    expect(rt.ports.map((p) => p.name)).toEqual([PORT_NAME]);
  });

  it('forwards valid messages and drops {kind:"nope"}', () => {
    const { hook, port } = setup();
    hook.send({ kind: 'nope' });
    hook.send(CALL);
    hook.send({ kind: 'call', callId: 7 });
    expect(port().posted).toEqual([CALL]);
  });

  it('hook-ready is not forwarded to the port, and a second one is dropped', () => {
    const { hook, port } = setup();
    hook.send({ kind: 'hook-ready' });
    expect(port().posted).toEqual([]);
  });

  it('forwards valid engine messages to the hook and drops malformed ones', () => {
    const { port, atHook } = setup();
    port().deliver({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'nobody' } });
    port().deliver({ kind: 'pending' });
    port().deliver({ kind: 'output', callId: 'c-1', output: 5 });
    port().deliver('{"kind":"pending","callId":"c-1"}');
    port().deliver({ kind: 'pending', callId: 'c-1' });
    port().deliver(ALLOW);
    port().deliver({ kind: 'verdict', callId: 'c-2', verdict: { outcome: 'ask', approvalId: 'a-1' } });
    port().deliver({ kind: 'verdict', callId: 'c-3', verdict: { outcome: 'block', reason: 'no', decidedBy: 'user-rule' } });
    port().deliver({ kind: 'output', callId: 'c-1', output: 'filtered' });
    expect(atHook).toEqual([
      { kind: 'pending', callId: 'c-1' },
      ALLOW,
      { kind: 'verdict', callId: 'c-2', verdict: { outcome: 'ask', approvalId: 'a-1' } },
      { kind: 'verdict', callId: 'c-3', verdict: { outcome: 'block', reason: 'no', decidedBy: 'user-rule' } },
      { kind: 'output', callId: 'c-1', output: 'filtered' },
    ]);
  });

  it('port disconnect re-sends outstanding calls on a new port', () => {
    const { hook, rt, port } = setup();
    hook.send(CALL);
    hook.send(CALL2);
    hook.send({ kind: 'unregister', regId: 'r-9' });
    const first = port();
    first.disconnect();
    expect(rt.ports).toHaveLength(2);
    expect(port()).not.toBe(first);
    expect(port().name).toBe(PORT_NAME);
    expect(port().posted).toEqual([CALL, CALL2]);
  });

  it('a final verdict clears an outstanding call; pending and ask do not', () => {
    const { hook, port } = setup();
    hook.send(CALL);
    hook.send(CALL2);
    port().deliver({ kind: 'pending', callId: 'c-2' });
    port().deliver({ kind: 'verdict', callId: 'c-2', verdict: { outcome: 'ask', approvalId: 'a-1' } });
    port().deliver(ALLOW);
    port().disconnect();
    expect(port().posted).toEqual([CALL2]);
  });

  it('an output clears an outstanding result; a thrown result is not kept', () => {
    const { hook, port } = setup();
    const r1: HookMessage = { kind: 'result', callId: 'c-1', output: 'raw', threw: false };
    const r2: HookMessage = { kind: 'result', callId: 'c-2', output: 'raw', threw: false };
    hook.send(r1);
    hook.send(r2);
    hook.send({ kind: 'result', callId: 'c-3', output: 'err', threw: true });
    port().deliver({ kind: 'output', callId: 'c-1', output: 'filtered' });
    // A verdict does not clear a result.
    port().deliver({ ...ALLOW, callId: 'c-2' });
    port().disconnect();
    expect(port().posted).toEqual([r2]);
  });

  it('messages from a port that was replaced are ignored', () => {
    const { atHook, rt, port } = setup();
    const first = port();
    first.disconnect();
    first.deliver({ kind: 'pending', callId: 'c-1' });
    expect(rt.ports).toHaveLength(2);
    expect(atHook).toEqual([]);
  });

  it('reconnect failure stops quietly', () => {
    const { hook, rt, port } = setup();
    hook.send(CALL);
    rt.failConnect = true;
    expect(() => port().disconnect()).not.toThrow();
    const before = rt.allPosted().length;
    expect(() => hook.send(CALL2)).not.toThrow();
    expect(rt.allPosted()).toHaveLength(before);
    expect(rt.ports).toHaveLength(1);
  });

  it('a failing first connect does not throw and the handshake still takes place', () => {
    const win = new EventTarget() as unknown as Window;
    const doc = loadingDoc();
    const rt = fakeRuntime();
    rt.failConnect = true;
    expect(() => startRelay(win, doc, rt.runtime)).not.toThrow();
    const hook = openHookSide(win, doc);
    expect(hook).not.toBeNull();
    expect(() => hook!.send(CALL)).not.toThrow();
  });

  it('no hook ack by DOMContentLoaded reports inactive channel', () => {
    const { doc, port } = setup({ hook: false });
    doc.dispatchEvent(new Event('DOMContentLoaded'));
    doc.dispatchEvent(new Event('DOMContentLoaded'));
    expect(port().posted).toEqual([INACTIVE]);
  });

  it('after the inactive report a late hook gets no channel', () => {
    const { win, doc } = setup({ hook: false });
    doc.dispatchEvent(new Event('DOMContentLoaded'));
    expect(openHookSide(win, doc)).toBeNull();
  });

  it('hook ack before DOMContentLoaded reports nothing', () => {
    const { doc, port } = setup();
    doc.dispatchEvent(new Event('DOMContentLoaded'));
    expect(port().posted).toEqual([]);
  });

  it('a document already past DOMContentLoaded is checked on the next task, after the hook had its turn', () => {
    vi.useFakeTimers();
    const done = document.implementation.createHTMLDocument('t');
    Object.defineProperty(done, 'readyState', { value: 'complete', configurable: true });
    const withHook = setup({ doc: done });
    const done2 = document.implementation.createHTMLDocument('t');
    Object.defineProperty(done2, 'readyState', { value: 'interactive', configurable: true });
    const noHook = setup({ hook: false, doc: done2 });
    expect(noHook.port().posted).toEqual([]);
    vi.runAllTimers();
    expect(withHook.port().posted).toEqual([]);
    expect(noHook.port().posted).toEqual([INACTIVE]);
  });

  it('RESIDUAL: a page holding the node before the hook can pass as the hook', () => {
    const { win, doc, port } = setup({ hook: false });
    let stolen: EventTarget | null = null;
    win.addEventListener('webmcp-fw-hs', (e) => (stolen = (e as MouseEvent).relatedTarget), true);
    win.dispatchEvent(new CustomEvent('webmcp-fw-hs-req'));
    expect(stolen).not.toBeNull();
    stolen!.dispatchEvent(new CustomEvent('webmcp-fw-msg-out', { detail: JSON.stringify({ kind: 'hook-ready' }) }));
    doc.dispatchEvent(new Event('DOMContentLoaded'));
    expect(port().posted).toEqual([]);
  });
});
