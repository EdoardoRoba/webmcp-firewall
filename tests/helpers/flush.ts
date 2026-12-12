import { vi } from 'vitest';

/*
 * Settling the engine's asynchronous work under fake timers.
 *
 * The engine hashes tool definitions with WebCrypto (`crypto.subtle.digest`). Node runs a digest
 * on its thread pool, so it resolves after some real time that fake timers do not drive and that
 * depends on the machine: a fixed number of event-loop turns can pass before the digest is back
 * (it did on the 2-core CI runner). Importing this module wraps `SubtleCrypto.prototype.digest`
 * so the test can see the digests still running; the wrapper returns the real promise unchanged.
 */

const inFlight = new Set<Promise<unknown>>();
let started = 0;

const proto = Object.getPrototypeOf(globalThis.crypto.subtle) as SubtleCrypto;
const realDigest = proto.digest;
proto.digest = function digest(this: SubtleCrypto, ...args: Parameters<SubtleCrypto['digest']>): Promise<ArrayBuffer> {
  const p = realDigest.apply(this, args);
  started++;
  const tracked = p.then(
    () => undefined,
    () => undefined,
  );
  inFlight.add(tracked);
  void tracked.then(() => inFlight.delete(tracked));
  return p;
};

/**
 * Event-loop rounds with nothing hashing that end a flush. Five was the fixed count the tests
 * used before; with an instant digest every engine test settles within two.
 */
const QUIET_ROUNDS = 5;

/**
 * Waits until the engine's real asynchronous work has settled: each round waits for every digest
 * in flight, then one real event-loop turn, then the fake timers that are due now (no simulated
 * time passes). Ends after QUIET_ROUNDS rounds in a row in which no digest was running or started.
 */
export async function flush(): Promise<void> {
  let quiet = 0;
  // No round cap: a round that found a digest running made progress (a flood of calls hashes one
  // after another), and work that never settles ends at the test's own timeout.
  while (quiet < QUIET_ROUNDS) {
    const before = started;
    const busy = inFlight.size > 0;
    if (busy) await Promise.all(inFlight);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(0);
    quiet = !busy && inFlight.size === 0 && started === before ? quiet + 1 : 0;
  }
}
