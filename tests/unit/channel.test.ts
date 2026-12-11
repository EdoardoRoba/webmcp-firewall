import { afterEach, describe, expect, it } from 'vitest';
import { CHANNEL_LIMITS, P, fromWire, newPromise, toWire } from '../../src/hook/pristine';
import { MAX_INPUT_DEPTH, MAX_INPUT_NODES } from '../../src/shared/constants';
import { HOOK_READY, openHookSide, openRelaySide, type Channel } from '../../src/shared/channel';

/*
 * Each test gets its own EventTarget standing in for `window`, so listeners
 * left by one test (a relay still waiting for a request) cannot answer
 * another. The test about page listeners on `document` uses a real
 * window/document pair from an iframe: vitest's global `window` is Node's
 * globalThis, which jsdom's EventTarget methods reject.
 */
const freshWin = () => new EventTarget() as unknown as Window;

function frameRealm(): { win: Window; doc: Document } {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  return { win: frame.contentWindow!, doc: frame.contentDocument! };
}

/**
 * Messages a side received, in order. Collected in a Map, not with
 * Array.prototype.push: some tests put setters on Object.prototype, which
 * push would run into.
 */
function received(ch: Channel): () => unknown[] {
  const got = new Map<number, unknown>();
  ch.onMessage((m) => got.set(got.size, m));
  return () => [...got.values()];
}

/** Records every node a page listener could get from a handshake event. */
function pageSpy(target: EventTarget, capture: boolean) {
  const nodes: unknown[] = [];
  const fn = (e: Event) => nodes.push((e as MouseEvent).relatedTarget);
  target.addEventListener('webmcp-fw-hs', fn, capture);
  return { nodes, remove: () => target.removeEventListener('webmcp-fw-hs', fn, capture) };
}

/** Lets queued microtasks (hook-side delivery) run. */
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

const plain = (x: unknown) => JSON.parse(JSON.stringify(x)) as unknown;

describe('handshake, relay first (the manifest order)', () => {
  it('connects and round-trips both directions', async () => {
    const win = freshWin();
    const relay = openRelaySide(win, document);
    const atRelay = received(relay);
    const hook = openHookSide(win, document);
    expect(hook).not.toBeNull();
    const atHook = received(hook!);

    hook!.send({ kind: 'unregister', regId: 'r-1' });
    relay.send({ kind: 'pending', callId: 'c-1' });

    expect(atRelay().map(plain)).toEqual([HOOK_READY, { kind: 'unregister', regId: 'r-1' }]);
    await flush();
    expect(atHook().map(plain)).toEqual([{ kind: 'pending', callId: 'c-1' }]);
  });

  it('hook side announces hook-ready after connecting', () => {
    const win = freshWin();
    const relay = openRelaySide(win, document);
    const atRelay = received(relay);
    openHookSide(win, document);
    expect(atRelay()).toHaveLength(1);
    expect(plain(atRelay()[0])).toEqual(HOOK_READY);
  });

  it('messages the hook receives have no prototype, so a poisoned Object.prototype cannot add fields', async () => {
    const win = freshWin();
    const relay = openRelaySide(win, document);
    const atHook = received(openHookSide(win, document)!);
    relay.send({ kind: 'verdict', callId: 'c-1', verdict: { outcome: 'allow', decidedBy: 'preset' } });
    await flush();
    const m = atHook()[0] as Record<string, Record<string, unknown>>;
    expect(Object.getPrototypeOf(m)).toBeNull();
    expect(Object.getPrototypeOf(m.verdict)).toBeNull();
  });
});

describe('hook-side delivery runs after the dispatch has returned', () => {
  it('the handler sees no current event: window.event is not tied to the private node', async () => {
    const { win, doc } = frameRealm();
    const relay = openRelaySide(win, doc);
    const hook = openHookSide(win, doc)!;
    const seen: unknown[] = [];
    hook.onMessage(() => {
      // Page code run from here (the original execute, on allow) could read these.
      seen.push((win as unknown as { event?: unknown }).event, (globalThis as unknown as { event?: unknown }).event);
    });
    relay.send({ kind: 'pending', callId: 'c-1' });
    expect(seen).toEqual([]);
    await flush();
    expect(seen).toEqual([undefined, undefined]);
  });

  it('keeps message order, including messages sent while earlier ones are queued', async () => {
    const win = freshWin();
    const relay = openRelaySide(win, document);
    const hook = openHookSide(win, document)!;
    const order: string[] = [];
    hook.onMessage((m) => {
      const id = (m as { callId: string }).callId;
      order.push(id);
      if (id === 'c-1') relay.send({ kind: 'pending', callId: 'c-4' });
    });
    relay.send({ kind: 'pending', callId: 'c-1' });
    relay.send({ kind: 'pending', callId: 'c-2' });
    relay.send({ kind: 'pending', callId: 'c-3' });
    await flush();
    expect(order).toEqual(['c-1', 'c-2', 'c-3', 'c-4']);
  });
});

describe('handshake, hook first (not the manifest order)', () => {
  it('the hook gets no channel and stops listening; the relay opened later hands its node to nobody', () => {
    const win = freshWin();
    expect(openHookSide(win, document)).toBeNull();
    const spy = pageSpy(win, true);
    const relay = openRelaySide(win, document);
    const atRelay = received(relay);
    // The relay does not announce itself; nothing was dispatched on the window.
    expect(spy.nodes).toEqual([]);
    // A hook that ran first does not adopt anything later, and a fresh request is the only way in.
    win.dispatchEvent(new MouseEvent('webmcp-fw-hs', { relatedTarget: document.createElement('span') }));
    expect(atRelay()).toEqual([]);
  });
});

describe('a hostile page', () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
  });

  it('cannot steal the node with listeners on document (capture and bubble) or a window bubble listener', () => {
    const { win, doc } = frameRealm();
    const onDocCapture = pageSpy(doc, true);
    const onDocBubble = pageSpy(doc, false);
    const onWinBubble = pageSpy(win, false);
    cleanups.push(onDocCapture.remove, onDocBubble.remove, onWinBubble.remove);

    const relay = openRelaySide(win, doc);
    const atRelay = received(relay);
    const hook = openHookSide(win, doc);

    expect(hook).not.toBeNull();
    expect(onDocCapture.nodes).toEqual([]);
    expect(onDocBubble.nodes).toEqual([]);
    // The hook's window capture listener runs first at target and stops the event.
    expect(onWinBubble.nodes).toEqual([]);
    expect(atRelay().map(plain)).toEqual([HOOK_READY]);
  });

  it('a forged webmcp-fw-hs with a page-made node after connection is ignored', async () => {
    const win = freshWin();
    const relay = openRelaySide(win, document);
    const atRelay = received(relay);
    const hook = openHookSide(win, document)!;
    const atHook = received(hook);

    const pageNode = document.createElement('span');
    const onPageNode: unknown[] = [];
    pageNode.addEventListener('webmcp-fw-msg-out', (e) => onPageNode.push((e as CustomEvent).detail));
    win.dispatchEvent(new MouseEvent('webmcp-fw-hs', { relatedTarget: pageNode }));
    // A forged message on the page's own node reaches nobody.
    pageNode.dispatchEvent(new CustomEvent('webmcp-fw-msg-in', { detail: JSON.stringify({ kind: 'pending', callId: 'x' }) }));

    hook.send({ kind: 'unregister', regId: 'r-1' });
    relay.send({ kind: 'pending', callId: 'c-1' });
    expect(onPageNode).toEqual([]);
    expect(atRelay().map(plain)).toEqual([HOOK_READY, { kind: 'unregister', regId: 'r-1' }]);
    await flush();
    expect(atHook().map(plain)).toEqual([{ kind: 'pending', callId: 'c-1' }]);
  });

  it('second hs-req after the ack gets no answer', () => {
    const win = freshWin();
    openRelaySide(win, document);
    expect(openHookSide(win, document)).not.toBeNull();
    const spy = pageSpy(win, true);
    win.dispatchEvent(new CustomEvent('webmcp-fw-hs-req'));
    expect(spy.nodes).toEqual([]);
  });

  it('a forged webmcp-fw-hs before the relay or the hook exists is adopted by neither', () => {
    const win = freshWin();
    const pageNode = document.createElement('span');
    win.dispatchEvent(new MouseEvent('webmcp-fw-hs', { relatedTarget: pageNode }));
    const onPageNode: unknown[] = [];
    pageNode.addEventListener('webmcp-fw-msg-out', (e) => onPageNode.push((e as CustomEvent).detail));

    const atRelay = received(openRelaySide(win, document));
    const hook = openHookSide(win, document)!;
    hook.send({ kind: 'unregister', regId: 'r-1' });
    expect(onPageNode).toEqual([]);
    expect(atRelay().map(plain)).toEqual([HOOK_READY, { kind: 'unregister', regId: 'r-1' }]);
  });

  it('a page listener that answers the hook request itself, after the relay already did, is ignored (first handshake wins)', () => {
    const win = freshWin();
    const atRelay = received(openRelaySide(win, document));
    const pageNode = document.createElement('span');
    // Registered after the relay's listener, so it runs after the relay answered.
    win.addEventListener('webmcp-fw-hs-req', () => win.dispatchEvent(new MouseEvent('webmcp-fw-hs', { relatedTarget: pageNode })), true);
    const onPageNode: unknown[] = [];
    pageNode.addEventListener('webmcp-fw-msg-out', (e) => onPageNode.push((e as CustomEvent).detail));

    const hook = openHookSide(win, document)!;
    hook.send({ kind: 'unregister', regId: 'r-1' });
    expect(onPageNode).toEqual([]);
    expect(atRelay().map(plain)).toEqual([HOOK_READY, { kind: 'unregister', regId: 'r-1' }]);
  });

  /*
   * Residuals: these need page script to run before the hook, which a normal
   * load does not allow (content scripts run at document_start, before the
   * first page script). They document what the design cannot prevent.
   */
  it('RESIDUAL: a page that sends webmcp-fw-hs-req before the hook gets the node, and the hook then gets no channel', () => {
    const win = freshWin();
    const atRelay = received(openRelaySide(win, document));
    const spy = pageSpy(win, true);
    win.dispatchEvent(new CustomEvent('webmcp-fw-hs-req'));
    expect(spy.nodes).toHaveLength(1);
    spy.remove();
    // The relay answers once only: the real hook arriving later is refused, so it fails open.
    expect(openHookSide(win, document)).toBeNull();
    expect(atRelay()).toEqual([]);
  });

  it('RESIDUAL: a window capture listener registered before the hook sees the node the relay hands over', () => {
    const win = freshWin();
    openRelaySide(win, document);
    const spy = pageSpy(win, true);
    const hook = openHookSide(win, document);
    expect(spy.nodes).toHaveLength(1);
    expect(hook).not.toBeNull();
  });

  it('RESIDUAL: a page listener registered before the hook can answer the request with its own node first', () => {
    const win = freshWin();
    const pageNode = document.createElement('span');
    const onPageNode: unknown[] = [];
    pageNode.addEventListener('webmcp-fw-msg-out', (e) => onPageNode.push(JSON.parse((e as CustomEvent).detail as string)));
    win.addEventListener(
      'webmcp-fw-hs-req',
      (e) => {
        e.stopImmediatePropagation();
        win.dispatchEvent(new MouseEvent('webmcp-fw-hs', { relatedTarget: pageNode }));
      },
      true,
    );
    const atRelay = received(openRelaySide(win, document));
    expect(openHookSide(win, document)).not.toBeNull();
    expect(onPageNode).toEqual([HOOK_READY]);
    expect(atRelay()).toEqual([]);
  });
});

describe('built-ins poisoned after open do not affect the channel', () => {
  const restore: (() => void)[] = [];
  afterEach(() => {
    while (restore.length) restore.pop()!();
  });

  function poison<T extends object, K extends keyof T>(obj: T, key: K, value: unknown) {
    const desc = Object.getOwnPropertyDescriptor(obj, key);
    Object.defineProperty(obj, key, { value, configurable: true, writable: true });
    restore.push(() => {
      if (desc) Object.defineProperty(obj, key, desc);
      else delete obj[key];
    });
  }

  function open() {
    const win = freshWin();
    const relay = openRelaySide(win, document);
    const atRelay = received(relay);
    const hook = openHookSide(win, document)!;
    const atHook = received(hook);
    return { relay, hook, atRelay, atHook };
  }

  it('JSON.stringify poisoned after open does not affect the channel', async () => {
    const { relay, hook, atRelay, atHook } = open();
    poison(JSON, 'stringify', () => '{"kind":"forged"}');
    poison(JSON, 'parse', () => ({ kind: 'forged' }));
    hook.send({ kind: 'unregister', regId: 'r-1' });
    relay.send({ kind: 'pending', callId: 'c-1' });
    restore.pop()!();
    restore.pop()!();
    expect(atRelay().map(plain)).toEqual([HOOK_READY, { kind: 'unregister', regId: 'r-1' }]);
    await flush();
    expect(atHook().map(plain)).toEqual([{ kind: 'pending', callId: 'c-1' }]);
  });

  it('Object.prototype.toJSON, Array.prototype.toJSON and an Object.prototype setter do not change what is sent', () => {
    const { hook, atRelay } = open();
    poison(Object.prototype, 'toJSON' as never, () => 'forged');
    poison(Array.prototype, 'toJSON' as never, () => 'forged');
    Object.defineProperty(Object.prototype, 'regId', { set() {}, configurable: true });
    restore.push(() => delete (Object.prototype as Record<string, unknown>).regId);
    hook.send({ kind: 'reconcile', ownToolNames: ['a', 'b'], ownToolCount: 2, guardedFormToolNames: [], guardedTruncated: false, truncated: false });
    hook.send({ kind: 'unregister', regId: 'r-1' });
    while (restore.length) restore.pop()!();
    expect(atRelay().map(plain)).toEqual([HOOK_READY, { kind: 'reconcile', ownToolNames: ['a', 'b'], ownToolCount: 2, guardedFormToolNames: [], guardedTruncated: false, truncated: false }, { kind: 'unregister', regId: 'r-1' }]);
  });

  // Function.prototype.call/apply are not patched here: jsdom itself invokes listeners with .call.
  it('patched dispatchEvent, addEventListener, CustomEvent and event getters do not affect the channel', async () => {
    const { relay, hook, atRelay, atHook } = open();
    poison(EventTarget.prototype, 'dispatchEvent', () => true);
    poison(EventTarget.prototype, 'addEventListener', () => undefined);
    poison(globalThis, 'CustomEvent', function Fake() {});
    poison(CustomEvent.prototype, 'detail' as never, '{"kind":"forged"}');
    hook.send({ kind: 'unregister', regId: 'r-1' });
    relay.send({ kind: 'pending', callId: 'c-1' });
    while (restore.length) restore.pop()!();
    expect(atRelay().map(plain)).toEqual([HOOK_READY, { kind: 'unregister', regId: 'r-1' }]);
    await flush();
    expect(atHook().map(plain)).toEqual([{ kind: 'pending', callId: 'c-1' }]);
  });

  it('a throwing message handler is contained: no error reaches the page', async () => {
    const win = freshWin();
    const relay = openRelaySide(win, document);
    const hook = openHookSide(win, document)!;
    hook.onMessage(() => {
      throw new Error('handler bug');
    });
    const errors: unknown[] = [];
    const onError = (e: Event) => errors.push(e);
    window.addEventListener('error', onError);
    restore.push(() => window.removeEventListener('error', onError));
    expect(() => relay.send({ kind: 'pending', callId: 'c-1' })).not.toThrow();
    await flush();
    expect(errors).toEqual([]);
  });
});

describe('pristine', () => {
  // Checked on toWire directly: an index setter on Object.prototype also breaks jsdom's own dispatch.
  it('toWire is unaffected by an index setter on Object.prototype', () => {
    Object.defineProperty(Object.prototype, '0', { set() {}, configurable: true });
    let text: string;
    try {
      text = toWire({ names: ['a', ['b']] });
    } finally {
      delete (Object.prototype as Record<string, unknown>)['0'];
    }
    expect(text).toBe('{"names":["a",["b"]]}');
  });

  it('toWire drops functions and bigints as JSON does, and fromWire returns prototype-less values', () => {
    expect(toWire({ f: () => 1, n: 10n, a: [() => 1], s: 'x' })).toBe('{"a":[null],"s":"x"}');
    const v = fromWire('{"a":[{"b":1}]}') as { a: { b: number }[] };
    expect(Object.getPrototypeOf(v)).toBeNull();
    expect(Object.getPrototypeOf(v.a)).toBeNull();
    expect(Object.getPrototypeOf(v.a[0])).toBeNull();
    expect(() => toWire(undefined)).toThrow();
  });

  it('toWire refuses values nested deeper than MAX_INPUT_DEPTH or with more than MAX_INPUT_NODES values, without overflowing', () => {
    const nest = (n: number): unknown => {
      let v: unknown = 'leaf';
      for (let i = 0; i < n; i++) v = { pad: v };
      return v;
    };
    expect(() => toWire(nest(MAX_INPUT_DEPTH))).not.toThrow();
    expect(() => toWire(nest(MAX_INPUT_DEPTH + 1))).toThrow('not serialisable');
    expect(() => toWire(nest(3000))).toThrow('not serialisable');
    const arrays = (n: number): unknown => {
      let v: unknown = [];
      for (let i = 0; i < n; i++) v = [v];
      return v;
    };
    expect(() => toWire(arrays(2500))).toThrow('not serialisable');
    expect(() => toWire(new Array(MAX_INPUT_NODES + 1).fill(0))).toThrow('not serialisable');
    expect(() => toWire(new Array(MAX_INPUT_NODES - 1).fill(0))).not.toThrow();
    // The channel envelope fits around a value at the limit.
    expect(() => toWire({ kind: 'call', args: nest(MAX_INPUT_DEPTH) }, CHANNEL_LIMITS)).not.toThrow();
  });

  it('promiseThen works with Promise.prototype.then, constructor and Symbol.species patched', async () => {
    const { promise, resolve } = newPromise<number>();
    const thenDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'then')!;
    const ctorDesc = Object.getOwnPropertyDescriptor(Promise.prototype, 'constructor')!;
    const speciesDesc = Object.getOwnPropertyDescriptor(Promise, Symbol.species)!;
    const seen: number[] = [];
    const done = newPromise<void>();
    try {
      Object.defineProperty(Promise.prototype, 'then', { value: () => 'hijacked', configurable: true, writable: true });
      Object.defineProperty(Promise.prototype, 'constructor', { value: function Evil() {}, configurable: true, writable: true });
      Object.defineProperty(Promise, Symbol.species, { get: () => function Evil() {}, configurable: true });
      P.promiseThen(promise, (v: number) => {
        seen.push(v);
        done.resolve();
      });
      resolve(7);
    } finally {
      Object.defineProperty(Promise.prototype, 'then', thenDesc);
      Object.defineProperty(Promise.prototype, 'constructor', ctorDesc);
      Object.defineProperty(Promise, Symbol.species, speciesDesc);
    }
    await done.promise;
    expect(seen).toEqual([7]);
  });
});
