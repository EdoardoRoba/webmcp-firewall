import { openHookSide } from '../shared/channel';
import type { EngineMessage, HookMessage } from '../shared/protocol';
import { installStackGuard } from './attribution';
import { P } from './pristine';
import { installRegistrationPatches } from './register';
import { installSideEffectWatch } from './side-effects';
import { VerdictClient } from './verdict-client';

/*
 * MAIN-world hook entry, run at document_start before any page script. It exports nothing and
 * defines no page global; under __TEST_HOOKS__ it exposes nothing either (test hooks live in the
 * worker). Every installer is wrapped: a failure here leaves the page as if the extension were
 * absent.
 */

function start(): void {
  installStackGuard();
  const channel = openHookSide(window, document);
  const send = (m: HookMessage): boolean => {
    if (channel === null) return false;
    try {
      channel.send(m);
      return true;
    } catch {
      return false;
    }
  };
  // Receiver-free closures over pristine captures (Chrome's timers reject a foreign `this`).
  const client = new VerdictClient({
    send,
    now: () => P.now(),
    setTimeout: ((fn: () => void, ms: number) => P.setTimeout(fn, ms)) as typeof setTimeout,
    clearTimeout: ((t: ReturnType<typeof setTimeout> | undefined) => P.clearTimeout(t)) as typeof clearTimeout,
  });
  if (channel !== null) channel.onMessage((m) => client.onEngineMessage(m as EngineMessage));

  let counter = 0;
  const prefix = `${P.now()}-${P.random()}-`;
  const ids = (): string => `${prefix}${++counter}`;
  const doc = document;
  const docUrl = (): string => P.documentUrl(doc);

  // Once per realm, from whichever sees the frozen stack limit first (registration, executeTool
  // or the side-effect watch).
  let tamperReported = false;
  const stackTampered = (where: string): void => {
    if (tamperReported) return;
    tamperReported = true;
    send({ kind: 'inactive', reason: 'stack-tampered', detail: where });
  };
  const watch = installSideEffectWatch(
    window,
    (callId, regId, effect, ambiguous) => {
      send({ kind: 'side-effect', regId, callId, effect, ambiguous });
    },
    stackTampered,
  );
  installRegistrationPatches(window, { client, send, ids, docUrl, watch, stackTampered });
}

try {
  start();
} catch {
  // fail open: the page runs as if the extension were absent
}
