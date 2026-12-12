/**
 * Keeps the worker in step with the organization's policy (spec §8) while it runs: what happens
 * when Chrome hands over a new managed value, and at worker start. sw.ts builds one over the policy
 * source, the stored-settings cache, the log and `chrome.storage.session`.
 *
 * - `managedChanged()` (sw.ts: `chrome.storage.onChanged` with `areaName === 'managed'` only, and
 *   the e2e seam `__fwTest.setManaged`): the source is invalidated at once, so the NEXT decision
 *   reads the new policy (no worker restart), and the policy counts as delivered (`confirm()`).
 *   Then one sync runs. Syncs are coalesced: one runs at a time, and any number of events while it
 *   runs give one trailing sync.
 * - A sync reads the state once, then:
 *   1. a state not read yet (`POLICY_READ_TEXT.notReadYet`) is not acted on: it is synced again a
 *      little later (at most MAX_NOT_READ_RESYNCS times);
 *   2. confirmation (see below), then the gated log prune (`startPrune`: only for a confirmed,
 *      readable policy, with the effective retention);
 *   3. the `policy` log row, written only when the effective policy changed: its fingerprint
 *      (`policyFingerprint`, values included) is kept in `chrome.storage.session`
 *      (`STORAGE_KEYS.policyLogged`), so a worker start with the same policy writes nothing. The first
 *      worker of a browser session writes one row when a policy is in force. A browser that has never
 *      had a policy (`!everManaged && !managed`) never gets a row;
 *   4. the `policy-changed` broadcast to open extension pages (no policy content), after an event or
 *      when the fingerprint changed.
 * - Confirmation (`PolicyState.confirmed`; at browser start Chrome may answer `{}` before a cloud
 *   policy arrives). An `onChanged` event confirms. Otherwise: this browser session's first worker
 *   start is kept in session storage (`STORAGE_KEYS.policySessionStart`). A worker that starts
 *   POLICY_CONFIRM_AFTER_MS or more after it confirms on its first readable state (a policy that
 *   arrived later would have fired `onChanged`, which wakes the worker). An earlier worker arms a
 *   timer for the rest of that time; when it fires, a second read that agrees with the last
 *   readable one (same fingerprint) confirms, and one that does not re-arms the timer (at most
 *   MAX_RECHECKS times). The manifest has no `alarms` permission (none is added), so a worker that
 *   Chrome stops before its timer fires confirms at its next start instead. In a browser with no
 *   policy this costs one more managed read and two small session entries per browser session, and
 *   shows nothing.
 *
 * Never throws, never rejects.
 */
import { STORAGE_KEYS } from '../shared/constants';
import type { LogStore } from './log';
import { POLICY_READ_TEXT, POLICY_READ_WAIT_MS, policyFingerprint, policySummary, type ManagedPolicySource, type PolicyState } from './policy';
import type { WorkerSettings } from './worker-settings';

/** How long after this browser session's first worker start a policy read counts as delivered. */
export const POLICY_CONFIRM_AFTER_MS = 60_000;
/** A sync that found the policy not read yet tries again this much later... */
export const POLICY_RESYNC_MS = POLICY_READ_WAIT_MS;
/** ...at most this many times in a row. */
export const MAX_NOT_READ_RESYNCS = 5;
/** Timer re-reads that disagreed (or failed) before the worker stops trying (its next start confirms). */
export const MAX_RECHECKS = 10;
/** A stored fingerprint longer than this is not one this code wrote. */
const MAX_FP_CHARS = 20_000;

export interface PolicySyncDeps {
  policy: ManagedPolicySource;
  stored: Pick<WorkerSettings, 'changed' | 'startPrune'>;
  log: Pick<LogStore, 'append'>;
  /** `chrome.storage.session`. */
  session: chrome.storage.StorageArea;
  /** Tells open extension pages the policy changed (sw.ts: `chrome.runtime.sendMessage(POLICY_CHANGED)`, its rejection ignored). */
  broadcast(): void;
  now(): number;
  /** Runs `fn` after `ms` (sw.ts: `setTimeout`); tests pass one they control. */
  later(fn: () => void, ms: number): void;
  /** Resolves after `ms` (bounds a session read); tests pass one they control. */
  wait(ms: number): Promise<void>;
}

export interface PolicySync {
  /** Worker start: the first sync and the confirmation timer. */
  start(): Promise<void>;
  /** The managed area changed: the next decision reads the new policy; then one (coalesced) sync. */
  managedChanged(): Promise<void>;
}

/** What `STORAGE_KEYS.policyLogged` holds: the last fingerprint seen, and whether its state was worth a row. */
interface Seen {
  fp: string;
  relevant: boolean;
}

const ignore = (): void => undefined;

/**
 * A state worth a `policy` row: a policy is in force, or the profile has had one and the policy now
 * has a problem. Never for a profile that has never had a policy.
 */
function relevant(s: PolicyState): boolean {
  return s.managed || (s.everManaged && policySummary(s).issues.length > 0);
}

function asSeen(v: unknown): Seen | null {
  if (typeof v !== 'object' || v === null) return null;
  const o = v as Record<string, unknown>;
  return typeof o.fp === 'string' && o.fp.length <= MAX_FP_CHARS && typeof o.relevant === 'boolean' ? { fp: o.fp, relevant: o.relevant } : null;
}

export function policySync(deps: PolicySyncDeps): PolicySync {
  /** Bounded session read of one key: `{ ok: false }` when it fails or has not answered in time. */
  const sessionGet = async (key: string): Promise<{ ok: true; value: unknown } | { ok: false }> => {
    try {
      const got = await Promise.race([deps.session.get(key) as Promise<Record<string, unknown>>, deps.wait(POLICY_READ_WAIT_MS).then(() => null)]);
      if (got === null || typeof got !== 'object') return { ok: false };
      return { ok: true, value: got[key] };
    } catch {
      return { ok: false };
    }
  };
  const sessionSet = (items: Record<string, unknown>): void => {
    try {
      deps.session.set(items).catch(ignore);
    } catch {
      // kept in memory for this worker
    }
  };

  /** This worker started POLICY_CONFIRM_AFTER_MS or more into the browser session. */
  let lateStart = false;
  /** This worker's copy of `STORAGE_KEYS.policyLogged`, for when session storage cannot be read. */
  let seenHere: Seen | null = null;
  /** The fingerprint of the last readable state a sync saw. */
  let lastReadable: string | null = null;
  /** Set by the timer: the fingerprint the next sync's state must agree with to confirm. */
  let agreeWith: string | null = null;
  /** An onChanged event (or the seam) asked for the coming sync: it broadcasts whatever it finds. */
  let fromEvent = false;
  let notReadResyncs = 0;
  let rechecks = 0;

  const confirmedNow = async (): Promise<boolean> => {
    try {
      return (await deps.policy.getState()).confirmed;
    } catch {
      return false;
    }
  };

  async function syncOnce(): Promise<void> {
    const event = fromEvent;
    fromEvent = false;
    const against = agreeWith;
    agreeWith = null;
    const state = await deps.policy.getState();
    if (state.readError === POLICY_READ_TEXT.notReadYet) {
      // The read is still out: act on it once it has answered.
      if (event) fromEvent = true;
      if (notReadResyncs++ < MAX_NOT_READ_RESYNCS) deps.later(() => void request(), POLICY_RESYNC_MS);
      return;
    }
    notReadResyncs = 0;
    const fp = policyFingerprint(state);
    if (state.readError === null) {
      if (!state.confirmed && (lateStart || (against !== null && against === fp))) deps.policy.confirm();
      lastReadable = fp;
    }
    await deps.stored.startPrune();

    const rel = relevant(state);
    const got = await sessionGet(STORAGE_KEYS.policyLogged);
    const prev = got.ok ? asSeen(got.value) : seenHere;
    // Session storage unreadable and nothing known here: no row (better than one per worker start).
    const known = got.ok || seenHere !== null;
    const changed = prev === null || prev.fp !== fp;
    if (known && changed && (prev === null ? rel : rel || prev.relevant)) {
      await deps.log.append({ t: deps.now(), tabId: null, origin: null, person: true, type: 'policy', ...policySummary(state) }).catch(ignore);
    }
    if (changed) {
      seenHere = { fp, relevant: rel };
      sessionSet({ [STORAGE_KEYS.policyLogged]: seenHere });
    }
    if (event || (changed && (prev !== null || rel))) {
      try {
        deps.broadcast();
      } catch {
        // no page is open, or it is going away
      }
    }
  }

  let running: Promise<void> | null = null;
  let again = false;
  /** One sync at a time; requests while one runs give one trailing sync. */
  function request(): Promise<void> {
    if (running !== null) {
      again = true;
      return running;
    }
    const run = (async () => {
      do {
        again = false;
        try {
          await syncOnce();
        } catch {
          // the next change or start syncs again
        }
      } while (again);
    })();
    running = run.finally(() => {
      running = null;
    });
    return running;
  }

  /** The timer: a second read that agrees with the last readable one confirms; otherwise try again later. */
  async function recheck(): Promise<void> {
    try {
      if (await confirmedNow()) return;
      if (lastReadable !== null) {
        deps.policy.invalidate();
        agreeWith = lastReadable;
      }
      await request();
      if (!(await confirmedNow()) && ++rechecks < MAX_RECHECKS) arm(POLICY_CONFIRM_AFTER_MS);
    } catch {
      // the next worker start confirms
    }
  }
  const arm = (ms: number): void => {
    try {
      deps.later(() => void recheck(), Math.max(0, ms));
    } catch {
      // the next worker start confirms
    }
  };

  return {
    async start() {
      try {
        const now = deps.now();
        const got = await sessionGet(STORAGE_KEYS.policySessionStart);
        const v = got.ok ? got.value : undefined;
        // When this browser session's first worker started; unknown counts as now (wait the whole time).
        const sessionStart = typeof v === 'number' && Number.isFinite(v) && v <= now ? v : now;
        // Only the first worker of the browser session writes it (an unreadable entry is left alone).
        if (got.ok && sessionStart === now && v !== now) sessionSet({ [STORAGE_KEYS.policySessionStart]: now });
        const elapsed = now - sessionStart;
        lateStart = elapsed >= POLICY_CONFIRM_AFTER_MS;
        await request();
        if (!(await confirmedNow())) arm(lateStart ? POLICY_CONFIRM_AFTER_MS : POLICY_CONFIRM_AFTER_MS - elapsed);
      } catch {
        // the next change or start syncs again
      }
    },
    managedChanged() {
      try {
        deps.policy.invalidate();
        deps.policy.confirm();
        deps.stored.changed();
        fromEvent = true;
        return request().catch(ignore);
      } catch {
        return Promise.resolve();
      }
    },
  };
}

/**
 * The worker's `chrome.storage.onChanged` listener. Every area fires it: only the managed area
 * (written by Chrome from the organization's policy, never by a page or by this extension) re-reads
 * the policy, and only the stored settings key of the local area clears the settings cache. A write
 * to the session or local area (some of which a page's activity causes) never re-reads the policy
 * or broadcasts. Never throws.
 */
export function storageChangeListener(on: { settingsChanged(): void; managedChanged(): void }, settingsKey: string) {
  return (changes: Record<string, unknown>, areaName: string): void => {
    try {
      if (areaName === 'managed') on.managedChanged();
      else if (areaName === 'local' && typeof changes === 'object' && changes !== null && Object.hasOwn(changes, settingsKey)) on.settingsChanged();
    } catch {
      // never throw out of a listener
    }
  };
}
