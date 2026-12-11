import { CHANNEL_LIMITS, P, bare, fromWire, toWire } from '../hook/pristine';

/*
 * Private channel between the ISOLATED-world relay and the MAIN-world hook.
 *
 * Mechanism (spike Q6): the relay creates a detached <span> that is never
 * attached to the document. Only the two content scripts ever hold a
 * reference to it. Messages are CustomEvents with a JSON string `detail`
 * dispatched on that node; a string crosses the world boundary intact, and
 * a page cannot listen on a node it cannot reach. Events dispatched on a
 * detached node have the path [node] only.
 *
 * Handshake (the manifest lists ISOLATED before MAIN; both run at
 * document_start, before the first page script):
 *   1. openRelaySide creates the node and adds a window capture listener for
 *      'webmcp-fw-hs-req'. It dispatches nothing on its own.
 *   2. openHookSide adds a window capture listener for 'webmcp-fw-hs',
 *      dispatches 'webmcp-fw-hs-req' on window and removes its listener as
 *      soon as that dispatch returns.
 *   3. The relay answers the request synchronously, once: it removes its
 *      request listener, then dispatches MouseEvent('webmcp-fw-hs',
 *      { relatedTarget: node }) on window.
 *   4. The hook's listener takes relatedTarget, calls stopImmediatePropagation
 *      and adopts that node. It then sends HOOK_READY as its first message.
 *
 * What is guaranteed:
 *   - On a normal load (relay, then hook, then page) both handshake listeners
 *     are gone before any page script runs. Later forged 'webmcp-fw-hs' or
 *     'webmcp-fw-hs-req' events reach no listener: the page never gets the
 *     node and neither side adopts a page-made node. First handshake wins.
 *   - Events go to window only, so listeners on document or below never see
 *     them. The hook's window capture listener runs before any window
 *     listener registered after it and stops the event.
 *   - Messages are accepted only from events on the private node. Both sides
 *     build and read events with built-ins captured at module evaluation
 *     (./pristine), and the hook reads messages as prototype-less objects.
 *   - The hook adopts at most one node and only while its own request is
 *     being dispatched; the relay answers at most one request, ever, and
 *     stops answering at closeHandshake() (DOMContentLoaded or HOOK_READY).
 *   - No page code runs inside a channel listener (contract for Tasks 11-13).
 *     While an event is dispatched on the node, MAIN-world `window.event` is
 *     that event and its target is the node, so page code run from inside a
 *     listener could read `window.event.target` and own the channel. The hook
 *     side therefore only reads `detail` in its listener and runs its handler
 *     in a captured queueMicrotask, after the dispatch has returned.
 *     The relay side runs its handler synchronously. That is safe: the current
 *     event is per world (the ISOLATED world's window.event, never the
 *     MAIN world's), and the relay handler runs no page code; it validates
 *     and posts to the port.
 *
 * What is not guaranteed. Requests carry no secret, so the relay cannot tell
 * the hook's request from a page's. Anything that lets page script run
 * before the hook in a document defeats first-handshake-wins:
 *   - If the hook never runs in this document, a page that dispatches
 *     'webmcp-fw-hs-req' before DOMContentLoaded gets the node. It can then
 *     pose as the hook: send HookMessages (the relay still validates them)
 *     and HOOK_READY, which hides the relay's 'inactive' report.
 *   - A page listener on window registered before the hook can see the node
 *     the relay hands over, or answer the hook's request with its own node.
 *     The hook then talks to the page, which can forge verdicts; the hook's
 *     fail-open timer is the only bound.
 *   - If the hook runs before the relay (not the manifest order) the hook
 *     gets no channel and fails open; the relay reports 'inactive'.
 *   - Unverified (spike Q2): realms where page script runs and no content
 *     script ran first. Known cases: `srcdoc` frames before their document
 *     commits, sandboxed frames without `allow-scripts` (no content script
 *     at all; `allow-same-origin` lets the parent script them), and either
 *     of these reached through `window[n]` from the parent, which no getter
 *     wrap can intercept. Whether a relay or hook later runs in such a
 *     realm, after the parent has installed listeners on its window, has not
 *     been measured. Recommended e2e check: a parent that registers
 *     'webmcp-fw-hs' / 'webmcp-fw-hs-req' listeners on such a frame's window
 *     through `window[n]` before it commits, then asserts it never receives a
 *     node and that the frame's badge shows inactive.
 */

export interface Channel {
  send(msg: unknown): void;
  onMessage(fn: (msg: unknown) => void): void;
}

export interface RelayChannel extends Channel {
  /** Stops answering handshake requests. Idempotent. */
  closeHandshake(): void;
}

/** The hook's first message on a new channel. The relay consumes it and never forwards it. */
export const HOOK_READY = bare({ kind: 'hook-ready' as const });

const HS = 'webmcp-fw-hs';
const HS_REQ = 'webmcp-fw-hs-req';
/** relay → hook */
const MSG_IN = 'webmcp-fw-msg-in';
/** hook → relay */
const MSG_OUT = 'webmcp-fw-msg-out';

/**
 * One end of the channel on `node`. Malformed events and handler exceptions
 * are swallowed: nothing reaches the page's error handlers. The listener
 * only reads `detail` through the captured getter; the event object goes
 * nowhere else.
 *
 * With `defer` (the hook side) the handler runs in a microtask, after the
 * dispatch on the node has returned. During a dispatch the MAIN world's
 * `window.event` is that event and its target is the private node, so any
 * page code run synchronously from inside the listener (the page's own
 * execute, on allow) could read `window.event.target` and own the channel.
 * Contract: no page code ever runs inside a channel listener. Microtasks
 * run in FIFO order, so message order is kept.
 */
function endpoint(node: EventTarget, inType: string, outType: string, parse: (s: string) => unknown, defer: boolean): Channel {
  let handler: ((msg: unknown) => void) | null = null;
  const deliver = (msg: unknown): void => {
    if (handler === null) return;
    try {
      handler(msg);
    } catch {
      // contained: a page must not observe hook or relay errors
    }
  };
  P.addEventListener(
    node,
    inType,
    (e) => {
      if (handler === null) return;
      let msg: unknown;
      try {
        const detail = P.detail(e);
        if (typeof detail !== 'string') return;
        msg = parse(detail);
      } catch {
        return;
      }
      if (defer) P.queueMicrotask(() => deliver(msg));
      else deliver(msg);
    },
    false,
  );
  return bare({
    send(msg: unknown): void {
      const event = new P.CustomEvent(outType, bare({ detail: toWire(msg, CHANNEL_LIMITS) }));
      P.dispatchEvent(node, event);
    },
    onMessage(fn: (msg: unknown) => void): void {
      handler = fn;
    },
  });
}

/** ISOLATED world. Never throws from its listeners. */
export function openRelaySide(win: Window, doc: Document): RelayChannel {
  const node = P.createElement(doc, 'span');
  const channel = endpoint(node, MSG_OUT, MSG_IN, P.JSON_parse, false);
  let answering = true;
  const closeHandshake = (): void => {
    if (!answering) return;
    answering = false;
    P.removeEventListener(win, HS_REQ, onRequest, true);
  };
  function onRequest(): void {
    if (!answering) return;
    try {
      closeHandshake();
      P.dispatchEvent(win, new P.MouseEvent(HS, bare({ relatedTarget: node })));
    } catch {
      // nothing to do: the hook fails open and the relay reports 'inactive'
    }
  }
  P.addEventListener(win, HS_REQ, onRequest, true);
  return bare({ send: channel.send, onMessage: channel.onMessage, closeHandshake });
}

/**
 * MAIN world. Returns null when no relay answered synchronously; the caller
 * then fails open. Uses only captured built-ins (see ./pristine).
 */
export function openHookSide(win: Window, doc: Document): Channel | null {
  void doc; // part of the shared signature; the hook needs no document
  let node: EventTarget | null = null;
  const onHandshake = (e: Event): void => {
    if (node !== null) return;
    let target: unknown;
    try {
      target = P.relatedTarget(e);
    } catch {
      return;
    }
    if (typeof target !== 'object' || target === null) return;
    P.stopImmediatePropagation(e);
    node = target as EventTarget;
  };
  P.addEventListener(win, HS, onHandshake, true);
  try {
    P.dispatchEvent(win, new P.CustomEvent(HS_REQ, bare({})));
  } catch {
    // treated as no answer
  } finally {
    P.removeEventListener(win, HS, onHandshake, true);
  }
  if (node === null) return null;
  const channel = endpoint(node, MSG_IN, MSG_OUT, fromWire, true);
  try {
    channel.send(HOOK_READY);
  } catch {
    return null;
  }
  return channel;
}
