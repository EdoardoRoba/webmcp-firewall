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

/** Most messages kept for re-sending; the oldest is dropped beyond this. */
export const MAX_OUTSTANDING = 500;
/** Most live registrations kept for replay; the oldest is dropped beyond this (and the replay says so). */
export const MAX_REPLAY_REGISTRATIONS = 1000;
/** Sent after a replay that lost registrations past MAX_REPLAY_REGISTRATIONS. */
export const REPLAY_TRUNCATED_DETAIL = 'replay-truncated';
/** Delay before reconnect attempt n (1-based) within one failure run; the first is immediate. */
const RECONNECT_DELAYS_MS = [0, 250, 1000];
/** This many disconnects within FAILURE_WINDOW_MS, with no port message in between, stop the relay. */
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 10_000;

export function startRelay(win: Window, doc: Document, runtime: RelayRuntime): void {
  const channel = openRelaySide(win, doc);
  /** Calls and form submits awaiting a final verdict, results awaiting an output; re-sent after a reconnect. */
  const outstanding = new Map<string, HookMessage>();
  /**
   * Replay state (a restarted worker, or a bfcache restore, knows nothing of this frame): the live
   * registrations (last `register` per regId) and the last `reconcile`.
   */
  const registrations = new Map<string, Extract<HookMessage, { kind: 'register' }>>();
  let registrationsDropped = false;
  let lastReconcile: Extract<HookMessage, { kind: 'reconcile' }> | null = null;
  let port: Port | null = null;
  let hookReady = false;
  let reported = false;
  /** Disconnects since the last port message, and when the first of them happened. */
  let failures = 0;
  let firstFailureAt = 0;
  let stopped = false;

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
      failures = 0;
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
      const now = Date.now();
      if (failures === 0 || now - firstFailureAt > FAILURE_WINDOW_MS) {
        failures = 0;
        firstFailureAt = now;
      }
      failures += 1;
      if (failures >= MAX_FAILURES) {
        stopped = true; // the hook fails open by its timer
        return;
      }
      const delay = RECONNECT_DELAYS_MS[Math.min(failures, RECONNECT_DELAYS_MS.length) - 1]!;
      if (delay === 0) reconnect();
      else setTimeout(reconnect, delay);
    } catch {
      // never throw out of a port callback
    }
  }

  function reconnect(): void {
    try {
      if (stopped || port !== null) return;
      if (!connect()) {
        stopped = true;
        return;
      }
      replay();
    } catch {
      // never throw out of a timer or port callback
    }
  }

  /** In this order: the registrations, the last reconcile, then the outstanding calls. */
  function replay(): void {
    for (const m of registrations.values()) post({ ...m, replayed: true });
    if (registrationsDropped) post({ kind: 'inactive', reason: 'hook-error', detail: REPLAY_TRUNCATED_DETAIL });
    if (lastReconcile !== null) post({ ...lastReconcile, replayed: true });
    for (const m of outstanding.values()) post(m);
  }

  function remember(m: HookMessage): void {
    if (m.kind === 'register') {
      registrations.delete(m.regId);
      if (!m.ok) return;
      registrations.set(m.regId, m); // re-added as the newest
      if (registrations.size > MAX_REPLAY_REGISTRATIONS) {
        const oldest = registrations.keys().next();
        if (!oldest.done) registrations.delete(oldest.value);
        registrationsDropped = true;
      }
    } else if (m.kind === 'unregister') registrations.delete(m.regId);
    else if (m.kind === 'reconcile') lastReconcile = m;
  }

  /** Spike item 9: a worker restart loses in-flight calls, so they are kept until answered. */
  function track(m: HookMessage): void {
    remember(m);
    if (m.kind === 'cancel') {
      outstanding.delete(m.callId);
      return;
    }
    if (!(m.kind === 'call' || m.kind === 'form-submit' || (m.kind === 'result' && !m.threw))) return;
    outstanding.delete(m.callId); // re-added as the newest
    outstanding.set(m.callId, m);
    if (outstanding.size > MAX_OUTSTANDING) {
      const oldest = outstanding.keys().next();
      if (!oldest.done) outstanding.delete(oldest.value);
    }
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

  // A document restored from the back/forward cache: the engine may have reset the tab meanwhile.
  win.addEventListener('pageshow', (e) => {
    try {
      if (!(e as PageTransitionEvent).persisted || stopped) return;
      if (port === null) reconnect();
      else replay();
    } catch {
      // never throw out of an event handler
    }
  });

  connect();
  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', checkHook, { once: true });
  } else {
    // Past DOMContentLoaded already (e.g. an initial about:blank). The hook
    // runs right after this script, so check on the next task, not now.
    setTimeout(checkHook, 0);
  }
}
