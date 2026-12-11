import { PORT_NAME, REPLAY_TRUNCATED_DETAIL } from '../shared/constants';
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
/** Most failed registrations kept for replay (separately, so failures cannot evict live ones). */
export const MAX_REPLAY_FAILED = 200;
/** Most distinct `inactive` details kept for replay per reason (each reason has its own slots). */
export const MAX_REPLAY_INACTIVE_PER_REASON = 5;
export { REPLAY_TRUNCATED_DETAIL };
/** Delay before reconnect attempt n (1-based) within one failure run; the first is immediate. */
const RECONNECT_DELAYS_MS = [0, 250, 1000];
/** This many disconnects within FAILURE_WINDOW_MS, with no port message in between, stop the relay. */
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 10_000;
/** After the relay stopped, it tries once more after this long (once per document). */
export const RELAY_FINAL_RETRY_MS = 30_000;
/** Most `unregister`/`side-effect` messages queued while the port is down; the oldest is dropped beyond this. */
export const MAX_QUEUED_WHILE_DOWN = 200;
/** Detail of the `inactive: channel` report the final retry sends when it reconnects. */
export const RELAY_STOPPED_DETAIL = 'relay-stopped';
/**
 * At most one fresh-port reconnect for a bfcache restore or a prerender activation per this many ms;
 * a second one inside it only replays on the current port. Defensive: only trusted (browser) events
 * trigger one.
 */
export const RESTORE_RECONNECT_MS = 1000;
/** Detail of the `inactive: channel` report kept (and replayed) once the down-queue first dropped a message. */
export const QUEUE_TRUNCATED_DETAIL = 'queue-truncated';

export function startRelay(win: Window, doc: Document, runtime: RelayRuntime): void {
  const channel = openRelaySide(win, doc);
  /** Calls and form submits awaiting a final verdict, results awaiting an output; re-sent after a reconnect. */
  const outstanding = new Map<string, HookMessage>();
  /**
   * Replay state (a restarted worker, or a bfcache restore, knows nothing of this frame): the live
   * registrations (last `register` per regId) and the last `reconcile`.
   */
  type Register = Extract<HookMessage, { kind: 'register' }>;
  type Inactive = Extract<HookMessage, { kind: 'inactive' }>;
  /** regId → [arrival order, message]; live and failed ones apart, merged back in arrival order on replay. */
  const registrations = new Map<string, [number, Register]>();
  const failedRegistrations = new Map<string, [number, Register]>();
  let registerSeq = 0;
  let registrationsDropped = false;
  let lastReconcile: Extract<HookMessage, { kind: 'reconcile' }> | null = null;
  /** reason → the frame's distinct inactive reports of that reason (a restarted worker must grey the tab again). */
  const inactiveReports = new Map<Inactive['reason'], Inactive[]>();
  let port: Port | null = null;
  let hookReady = false;
  let reported = false;
  /** Disconnects since the last port message, and when the first of them happened. */
  let failures = 0;
  let firstFailureAt = 0;
  let stopped = false;
  let finalRetryUsed = false;
  let lastRestoreAt = -Infinity;
  /**
   * `unregister`, `cancel` and `side-effect` messages the hook sent while there was no port, in
   * arrival order, sent once after the next replay. Nothing else needs it: registrations, the
   * reconcile and inactive reports are replayed from memory, calls and results from `outstanding`.
   * Each message is queued at most once (an exact repeat changes nothing in the engine). A queued
   * `cancel` closes a stale approval window on reconnect; the engine ignores one for a call it
   * already settled. Side effects of a call cancelled while down are not queued (the engine never
   * decided that call, so it would drop them) and would only push out real ones. The first time the
   * queue drops a message, an `inactive` QUEUE_TRUNCATED_DETAIL report is kept for replay.
   */
  type Queued = Extract<HookMessage, { kind: 'unregister' | 'cancel' | 'side-effect' }>;
  let downQueue: Queued[] = [];
  /** callIds cancelled while the port was down (cleared on flush; the oldest dropped beyond the cap). */
  const cancelledWhileDown = new Set<string>();
  let queueTruncated = false;

  const queueKey = (m: Queued): string =>
    m.kind === 'unregister' ? `u|${m.regId}` : m.kind === 'cancel' ? `c|${m.callId}` : `s|${m.regId}|${m.callId}|${m.effect}|${m.ambiguous ? 1 : 0}`;

  function enqueue(m: Queued): void {
    if (m.kind === 'side-effect' && cancelledWhileDown.has(m.callId)) return;
    if (m.kind === 'cancel') {
      cancelledWhileDown.add(m.callId);
      if (cancelledWhileDown.size > MAX_QUEUED_WHILE_DOWN) {
        const oldest = cancelledWhileDown.values().next();
        if (!oldest.done) cancelledWhileDown.delete(oldest.value);
      }
      const callId = m.callId;
      downQueue = downQueue.filter((q) => !(q.kind === 'side-effect' && q.callId === callId));
    }
    const key = queueKey(m);
    if (downQueue.some((q) => queueKey(q) === key)) return;
    downQueue.push(m);
    if (downQueue.length > MAX_QUEUED_WHILE_DOWN) {
      downQueue.shift();
      if (!queueTruncated) {
        queueTruncated = true;
        remember({ kind: 'inactive', reason: 'channel', detail: QUEUE_TRUNCATED_DETAIL });
      }
    }
  }

  function flushQueue(): void {
    const queued = downQueue;
    downQueue = [];
    cancelledWhileDown.clear();
    for (const m of queued) post(m);
  }

  const post = (m: HookMessage): void => {
    if (port === null) {
      if (m.kind === 'unregister' || m.kind === 'cancel' || m.kind === 'side-effect') enqueue(m);
      return;
    }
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
        if (!finalRetryUsed) {
          finalRetryUsed = true;
          setTimeout(finalRetry, RELAY_FINAL_RETRY_MS);
        }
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

  /**
   * The one retry after the relay stopped. On a new port it reports `inactive: channel` with
   * RELAY_STOPPED_DETAIL (the frame was without the firewall meanwhile), replays, and starts the
   * failure count again. The report is then kept for later replays.
   */
  function finalRetry(): void {
    try {
      if (!stopped || port !== null) return;
      if (!connect()) return; // still stopped
      resume();
    } catch {
      // never throw out of a timer
    }
  }

  /** A stopped relay that got a new port: relay-stopped, the replay, a fresh failure count. */
  function resume(): void {
    stopped = false;
    const report: HookMessage = { kind: 'inactive', reason: 'channel', detail: RELAY_STOPPED_DETAIL };
    post(report);
    replay();
    remember(report);
    failures = 0;
  }

  /**
   * A trusted bfcache restore or prerender activation. Chrome closed a cached page's port without
   * an onDisconnect here (seen in Chrome for Testing 158, e2e/bfcache.spec.ts), so a post on it
   * would be lost and the hook would fail open unseen; an activated prerender must reach the
   * engine as an active top document. So: a fresh port, then the replay on it. A stopped relay
   * gets one connect attempt (protection comes back when the person returns). At most one per
   * RESTORE_RECONNECT_MS; a second one inside it only replays on the current port.
   */
  function restore(): void {
    const now = Date.now();
    if (now - lastRestoreAt < RESTORE_RECONNECT_MS) {
      if (port !== null) replay();
      return;
    }
    lastRestoreAt = now;
    const old = port;
    port = null; // a late onDisconnect of the old port is then ignored (`from !== port`)
    try {
      old?.disconnect();
    } catch {
      // already gone
    }
    const wasStopped = stopped;
    if (!connect()) {
      stopped = true;
      return;
    }
    if (wasStopped) resume();
    else replay();
  }

  /**
   * In this order: the inactive reports (a stack-tampered report must precede the registrations it
   * concerns), a `replay-truncated` report if registrations were dropped, the registrations (live
   * and failed, in arrival order), the last reconcile, the outstanding calls and form submits, the
   * messages queued while the port was down, then the outstanding results. A call's side effects
   * happen before its result, and the engine only counts a side effect while the call runs, so a
   * queued side effect must reach it before the result that ends the call.
   */
  function replay(): void {
    for (const list of inactiveReports.values()) for (const m of list) post({ ...m, replayed: true });
    if (registrationsDropped) post({ kind: 'inactive', reason: 'hook-error', detail: REPLAY_TRUNCATED_DETAIL, replayed: true });
    const regs = [...registrations.values(), ...failedRegistrations.values()].sort((a, b) => a[0] - b[0]);
    for (const [, m] of regs) post({ ...m, replayed: true });
    if (lastReconcile !== null) post({ ...lastReconcile, replayed: true });
    for (const m of outstanding.values()) if (m.kind !== 'result') post(m);
    flushQueue();
    for (const m of outstanding.values()) if (m.kind === 'result') post(m);
  }

  function keep(map: Map<string, [number, Register]>, m: Register, cap: number): void {
    map.set(m.regId, [++registerSeq, m]);
    if (map.size > cap) {
      const oldest = map.keys().next();
      if (!oldest.done) map.delete(oldest.value);
      registrationsDropped = true;
    }
  }

  function remember(m: HookMessage): void {
    if (m.kind === 'register') {
      registrations.delete(m.regId);
      failedRegistrations.delete(m.regId);
      // Failed ones count too: a site's own tool that lost its name to a squatter (LV-05).
      if (m.ok) keep(registrations, m, MAX_REPLAY_REGISTRATIONS);
      else keep(failedRegistrations, m, MAX_REPLAY_FAILED);
    } else if (m.kind === 'unregister') {
      registrations.delete(m.regId);
      failedRegistrations.delete(m.regId);
    }
    else if (m.kind === 'reconcile') lastReconcile = m;
    else if (m.kind === 'inactive') {
      const list = inactiveReports.get(m.reason) ?? [];
      if (list.length < MAX_REPLAY_INACTIVE_PER_REASON && !list.some((o) => o.detail === m.detail)) list.push(m);
      inactiveReports.set(m.reason, list);
    }
  }

  /** Only the relay marks a message as replayed: a `replayed` field from the hook is dropped. */
  function unmarked(m: HookMessage): HookMessage {
    if (!('replayed' in m)) return m;
    const copy = { ...m } as HookMessage & { replayed?: boolean };
    delete copy.replayed;
    return copy;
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
      const m = unmarked(msg);
      track(m);
      post(m);
    } catch {
      // never throw out of an event handler
    }
  });

  // Global constraint "frame without a channel": no HOOK_READY by DOMContentLoaded → inactive.
  // Only the browser's DOMContentLoaded counts: one the page dispatches is ignored and does not use
  // up the listener.
  const onLoaded = (e: Event): void => {
    try {
      if (!e.isTrusted) return;
      doc.removeEventListener('DOMContentLoaded', onLoaded);
      checkHook();
    } catch {
      // never throw out of an event handler
    }
  };
  const checkHook = (): void => {
    try {
      if (hookReady || reported) return;
      reported = true;
      channel.closeHandshake();
      const m: HookMessage = { kind: 'inactive', reason: 'channel' };
      remember(m);
      post(m);
    } catch {
      // never throw out of an event handler
    }
  };

  // A bfcache restore or a prerender activation (see `restore`). Only trusted events: page script
  // can dispatch a `pageshow` with persisted: true or a `prerenderingchange` at will, and each
  // reconnect would drop the port a verdict is on its way to.
  win.addEventListener('pageshow', (e) => {
    try {
      if (!e.isTrusted || !(e as PageTransitionEvent).persisted) return;
      restore();
    } catch {
      // never throw out of an event handler
    }
  });
  doc.addEventListener('prerenderingchange', (e) => {
    try {
      if (!e.isTrusted) return;
      restore();
    } catch {
      // never throw out of an event handler
    }
  });

  connect();
  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', onLoaded);
  } else {
    // Past DOMContentLoaded already (e.g. an initial about:blank). The hook
    // runs right after this script, so check on the next task, not now.
    setTimeout(checkHook, 0);
  }
}
