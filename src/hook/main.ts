import { openHookSide } from '../shared/channel';
import type { EngineMessage, HookMessage } from '../shared/protocol';
import { installStackGuard } from './attribution';
import { installDecoys, installDecoyToolFilter, type DecoyController } from './decoys';
import { installFormGuard, type GuardedFormNames } from './forms';
import { childRealmPatcher, installFrameGetterWrap } from './frames';
import { P } from './pristine';
import { installReconciler } from './reconcile';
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
  // Set below once the registration patches are in. `config` is handled in a microtask, so no page
  // code (a toolchange listener) can run inside the channel listener.
  let decoys: DecoyController | null = null;
  if (channel !== null)
    channel.onMessage((m) => {
      let config: boolean | null = null;
      try {
        const d = P.getOwnDescriptor(m as object, 'kind');
        if (d !== undefined && d.value === 'config') {
          const v = P.getOwnDescriptor(m as object, 'decoys');
          config = v !== undefined && v.value === true;
        }
      } catch {
        config = null;
      }
      if (config === null) {
        client.onEngineMessage(m as EngineMessage);
        return;
      }
      const on = config;
      P.queueMicrotask(() => {
        try {
          if (decoys !== null) decoys.onConfig(on);
        } catch {
          // no decoys
        }
      });
    });

  let counter = 0;
  const prefix = `${P.now()}-${P.random()}-`;
  const ids = (): string => `${prefix}${++counter}`;
  const doc = document;
  const docUrl = (): string => P.documentUrl(doc);
  // Captured at injection: decoys go in the top document only; the getTools filter knows the site by its origin.
  let isTop = false;
  let ownOrigin = '';
  try {
    isTop = window.top === window;
    ownOrigin = `${window.location.origin}`;
  } catch {
    isTop = false;
  }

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
  const hookDeps = { client, send, ids, docUrl, watch, stackTampered };
  const patches = installRegistrationPatches(window, hookDeps);

  // Each of these is independent: one failing (not expected at document_start) leaves the others.
  const guarded = (what: string, install: () => void): void => {
    try {
      install();
    } catch {
      send({ kind: 'inactive', reason: 'hook-error', detail: what });
    }
  };
  // The first window capture listener for `submit` (nothing above adds one).
  let guardedForms: GuardedFormNames | null = null;
  guarded('forms', () => {
    guardedForms = installFormGuard(window, { client, send, ids });
  });
  guarded('decoys', () => {
    if (patches === null) return;
    const d = installDecoys(window, patches, { send, ids, isTop });
    patches.setDecoyGate(d);
    decoys = d;
  });
  const gate = decoys as DecoyController | null;
  guarded('reconcile', () => {
    const rescan = installReconciler(window, send, guardedForms, gate === null ? null : (name, description, schema) => gate.isListed(name, description, schema));
    if (gate !== null && rescan !== null) gate.setRescan(rescan);
  });
  // After the reconciler, which keeps the native getTools it captured at installation.
  guarded('decoy-filter', () => installDecoyToolFilter(window, gate, ownOrigin));
  // A fresh same-origin realm reached through a wrapped getter gets the registration patches and the
  // form guard (childRealmPatcher in ./frames: prototypes only), and frames.ts then wraps that realm's
  // own frame getters with the same function, recursively. Not the reconciler: its report would
  // replace this document's list in the engine.
  // Attribution (Task 13 accounting): everything a child realm reports (registrations, calls, form
  // submits) goes through this document's channel, so the engine attributes it to this document's
  // sender (documentId, origin) and docUrl, not to the child's document.
  const patchRealm = childRealmPatcher(hookDeps, { client, send, ids }, { parent: patches, gate, top: window, ownOrigin });
  guarded('frames', () => installFrameGetterWrap(window, patchRealm));
}

try {
  start();
} catch {
  // fail open: the page runs as if the extension were absent
}
