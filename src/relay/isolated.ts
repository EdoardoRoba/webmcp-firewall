import { PORT_NAME } from '../shared/constants';
import { openRelaySide } from '../shared/channel';
import { isEngineMessage, isHookMessage, type EngineMessage, type HookMessage } from '../shared/protocol';

/*
 * ISOLATED-world relay between the MAIN-world hook (private node channel, see
 * ../shared/channel) and the engine (one runtime port per frame).
 *
 * Both directions are validated: only isHookMessage shapes go to the port,
 * only isEngineMessage shapes go to the hook. No listener or port callback
 * ever throws, and nothing is logged (a content script has no log).
 */

/** The part of chrome.runtime the relay uses. */
export interface RelayRuntime {
  connect(connectInfo: { name: string }): chrome.runtime.Port;
  readonly lastError?: unknown;
}

type Port = chrome.runtime.Port;

export function startRelay(win: Window, doc: Document, runtime: RelayRuntime): void {
  const channel = openRelaySide(win, doc);
  /** Calls and form submits awaiting a final verdict, results awaiting an output; re-sent after a reconnect. */
  const outstanding = new Map<string, HookMessage>();
  let port: Port | null = null;
  let hookReady = false;
  let reported = false;

  const post = (m: HookMessage): void => {
    if (port === null) return;
    try {
      port.postMessage(m);
    } catch {
      // disconnected: outstanding messages are re-sent by onDisconnect
    }
  };

  function connect(): boolean {
    try {
      const p = runtime.connect({ name: PORT_NAME });
      port = p;
      p.onMessage.addListener(onPortMessage);
      p.onDisconnect.addListener(onDisconnect);
      return true;
    } catch {
      // extension context invalidated: stop; the hook fails open by its timer
      port = null;
      return false;
    }
  }

  function onPortMessage(msg: unknown, from: Port): void {
    try {
      if (from !== port || !isEngineMessage(msg)) return;
      settle(msg);
      channel.send(msg);
    } catch {
      // never throw out of a port callback
    }
  }

  function onDisconnect(from: Port): void {
    try {
      void runtime.lastError; // read, so Chrome does not report it as unchecked
    } catch {
      // ignore
    }
    try {
      if (from !== port) return;
      port = null;
      if (!connect()) return;
      for (const m of outstanding.values()) post(m);
    } catch {
      // never throw out of a port callback
    }
  }

  /** Spike item 9: a worker restart loses in-flight calls, so they are kept until answered. */
  function track(m: HookMessage): void {
    if (m.kind === 'call' || m.kind === 'form-submit' || (m.kind === 'result' && !m.threw)) outstanding.set(m.callId, m);
  }

  function settle(m: EngineMessage): void {
    const kept = outstanding.get(m.callId);
    if (kept === undefined) return;
    const final = m.kind === 'verdict' && m.verdict.outcome !== 'ask';
    if ((final && kept.kind !== 'result') || (m.kind === 'output' && kept.kind === 'result')) outstanding.delete(m.callId);
  }

  channel.onMessage((msg) => {
    try {
      if (!hookReady) {
        // The hook's first message is always HOOK_READY; nothing is forwarded before it.
        if (typeof msg === 'object' && msg !== null && (msg as { kind?: unknown }).kind === 'hook-ready') {
          hookReady = true;
          channel.closeHandshake();
        }
        return;
      }
      if (!isHookMessage(msg)) return;
      track(msg);
      post(msg);
    } catch {
      // never throw out of an event handler
    }
  });

  // Global constraint "frame without a channel": no HOOK_READY by DOMContentLoaded → inactive.
  const checkHook = (): void => {
    try {
      if (hookReady || reported) return;
      reported = true;
      channel.closeHandshake();
      post({ kind: 'inactive', reason: 'channel' });
    } catch {
      // never throw out of an event handler
    }
  };

  connect();
  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', checkHook, { once: true });
  } else {
    // Past DOMContentLoaded already (e.g. an initial about:blank). The hook
    // runs right after this script, so check on the next task, not now.
    setTimeout(checkHook, 0);
  }
}

if (typeof chrome !== 'undefined' && typeof chrome.runtime?.connect === 'function') {
  try {
    startRelay(window, document, chrome.runtime);
  } catch {
    // fail open: the hook gets no channel and lets calls through
  }
}
