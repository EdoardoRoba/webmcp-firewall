import { captureStack, hasOwnFrame } from './attribution';
import { P, bare, dict } from './pristine';

/*
 * Side-effect watch (spec §5): a tool that claims readOnlyHint must not write. While at least one
 * read-only call is in flight, each wrapped write API checks whether the page's execute of a
 * read-only call is on the stack (sync, or after an `await` through V8 async stack frames). Writes
 * from timers or event handlers the execute scheduled carry no such frame and are not reported.
 *
 * Only the execute of a read-only call runs inside the frame named READ_ONLY_FRAME (./register),
 * so writes from a concurrent tool that makes no read-only claim are never pinned on a read-only one.
 *
 * Best effort: a page can reach unwrapped copies of these APIs (e.g. from a frame realm whose own
 * hook watches its own calls), or replace the wrappers before calling.
 *
 * Wraps at injection with Proxy (name, length and native toString kept) and keeps each property's
 * attributes, so pages that wrap fetch themselves still can. Always calls through, with the original
 * `this` and arguments; a failure in the check is swallowed.
 */

/** Name of the function around the page's execute of a read-only call. */
export const READ_ONLY_FRAME = 'webmcpFirewallExecute';

export type Effect = 'storage' | 'fetch' | 'xhr' | 'beacon';

export interface SideEffectWatch {
  begin(callId: string, regId: string): void;
  end(callId: string): void;
}

export function installSideEffectWatch(
  win: Window & typeof globalThis,
  report: (callId: string, regId: string, effect: Effect, ambiguous: boolean) => void,
): SideEffectWatch {
  /** callId → regId of read-only calls in flight. */
  const inFlight = dict<string>();
  let count = 0;

  const check = (effect: Effect): void => {
    if (count === 0) return;
    try {
      if (!hasOwnFrame(captureStack(), READ_ONLY_FRAME)) return;
      const ids = P.keys(inFlight);
      const n = ids.length;
      const ambiguous = n > 1;
      for (let i = 0; i < n; i++) {
        const callId = ids[i] as string;
        const regId = inFlight[callId];
        if (regId !== undefined) report(callId, regId, effect, ambiguous);
      }
    } catch {
      // the write goes ahead unreported
    }
  };

  const wrap = (owner: object | undefined, key: string, effect: Effect): void => {
    if (owner === undefined || owner === null) return;
    try {
      const d = P.getOwnDescriptor(owner, key);
      if (d === undefined || typeof d.value !== 'function') return;
      const original = d.value as (...a: unknown[]) => unknown;
      // A prototype-less handler: absent traps must not be found on a page-patched Object.prototype.
      const proxy = new Proxy(
        original,
        bare({
          apply(target: (...a: unknown[]) => unknown, thisArg: unknown, args: unknown[]): unknown {
            check(effect);
            return P.apply(target, thisArg, args);
          },
        }),
      );
      P.defineProperty(owner, key, { value: proxy, writable: d.writable, enumerable: d.enumerable, configurable: d.configurable });
    } catch {
      // that API stays unwatched
    }
  };

  wrap(win.Storage?.prototype, 'setItem', 'storage');
  wrap(win.Storage?.prototype, 'removeItem', 'storage');
  wrap(win.Storage?.prototype, 'clear', 'storage');
  wrap(win, 'fetch', 'fetch');
  wrap(win.XMLHttpRequest?.prototype, 'send', 'xhr');
  wrap(win.Navigator?.prototype, 'sendBeacon', 'beacon');

  return {
    begin(callId: string, regId: string): void {
      if (inFlight[callId] === undefined) count++;
      inFlight[callId] = regId;
    },
    end(callId: string): void {
      if (inFlight[callId] === undefined) return;
      delete inFlight[callId];
      count--;
    },
  };
}
