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
 * - A sync reads the state once. A state of an older generation (the policy changed while its read
 *   was out) is not acted on at all: the sync goes again with a fresh read (at most
 *   MAX_STALE_RESYNCS times in a row). Otherwise:
 *   1. a state not read yet (`POLICY_READ_TEXT.notReadYet`) is not acted on: it is synced again a
 *      little later (at most MAX_NOT_READ_RESYNCS times);
 *   2. confirmation (see below), then `onConfirmed` for a confirmed or managed readable state
 *      (the "not read yet" grey heals), then the gated log prune (`startPrune`: only for a confirmed,
 *      readable policy, with the effective retention), then the organization's kill-switch rule
 *      (`applyKillSwitch`): hosts the policy adds are installed at once; a host is taken out of the
 *      installed rule only when `mayUndoPolicyEffects` holds for this state (current generation,
 *      confirmed, read), `killSwitchSites` is not broken without a last valid value (a broken
 *      list never removes hosts), and the list is set or the whole policy is gone (a missing list
 *      beside other keys keeps the sites off), checked right before the rule update with no await between.
 *      Every sync applies again, so a failed apply is retried; its outcome is part of the
 *      fingerprint (`killSwitchApplied`), so a lasting failure is logged once per change;
 *   3. the `policy` log row, written only when the effective policy changed: its fingerprint
 *      (`policyFingerprint`, values included) is kept in `chrome.storage.session`
 *      (`STORAGE_KEYS.policyLogged`), so a worker start with the same policy writes nothing. The first
 *      worker of a browser session writes one row when a policy is in force, and one when a profile
 *      that had a policy finds none (removed while the browser was closed), once that is confirmed.
 *      After that row (or the one for a policy removed live), the profile counts as never managed
 *      again (`forgetManaged`), and open pages are told.
 *      A browser that has never had a policy (`!everManaged && !managed`) never gets a row. A row the
 *      log refuses is tried again by the next sync (nothing is stored for it); one the log stored
 *      before its trim failed (`LogTrimError`) counts as written;
 *   4. the `policy-changed` broadcast to open extension pages (no policy content), after an event or
 *      when the fingerprint changed.
 * - Confirmation (`PolicyState.confirmed`; at browser start Chrome may answer `{}` before a cloud
 *   policy arrives). An `onChanged` event confirms. Otherwise: this browser session's first worker
 *   start is kept in session storage (`STORAGE_KEYS.policySessionStart`); while it cannot be read
 *   or written, a worker counts from its own start (so it confirms only after its own 60 s) and
 *   every sync tries again; the prune after a person's settings write stays ungated. A worker that starts
 *   POLICY_CONFIRM_AFTER_MS or more after it confirms on its first readable state (a policy that
 *   arrived later would have fired `onChanged`, which wakes the worker); every sync checks the time
 *   again (`late()`), so any sync that late confirms on a readable state. An earlier worker arms a
 *   timer for the rest of that time; when it fires, the policy is read again: a readable state then
 *   confirms (the sync runs late enough, or its read agrees with the last readable one, the same
 *   fingerprint), and a read that does not confirm re-arms the timer (at most MAX_RECHECKS times). The manifest has no `alarms` permission (none is added), so a worker that
 *   Chrome stops before its timer fires confirms at its next start instead. In a browser with no
 *   policy this costs one more managed read and two small session entries per browser session, and
 *   shows nothing.
 *
 * Never throws, never rejects.
 */
import { STORAGE_KEYS } from '../shared/constants';
import { LogTrimError, type LogStore } from './log';
import type { KillSwitch } from './killswitch';
import {
  KILL_SWITCH_NOT_APPLIED_ISSUE,
  killSwitchKeptWhileAbsent,
  mayUndoPolicyEffects,
  POLICY_LIMITS,
  POLICY_READ_TEXT,
  POLICY_READ_WAIT_MS,
  policyFingerprint,
  policySummary,
  type ManagedPolicySource,
  type PolicyState,
} from './policy';
import type { WorkerSettings } from './worker-settings';

/** Syncs in a row that found the generation moved during their read (a change came meanwhile) and went again. */
const MAX_STALE_RESYNCS = 3;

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
  /** The organization's kill-switch rule (sw.ts: the worker's `dnrKillSwitch`); absent: none is kept (tests of other parts). */
  killSwitch?: Pick<KillSwitch, 'setPolicyHosts'>;
  /** `chrome.storage.session`. */
  session: chrome.storage.StorageArea;
  /** Tells open extension pages the policy changed (sw.ts: `chrome.runtime.sendMessage(POLICY_CHANGED)`, its rejection ignored). */
  broadcast(): void;
  /**
   * The policy in force is known (sw.ts: `engine.healPolicyNotRead()`, which clears the "policy not
   * read yet" partial grey on open tabs): called after every sync whose state is current, read
   * (`readError` null) and confirmed or managed. Its throw is ignored. Absent: nothing to heal.
   */
  onConfirmed?(): void;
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
  /** A bounded session write: true once it is known to be stored. */
  const sessionSaved = async (items: Record<string, unknown>): Promise<boolean> => {
    try {
      return await Promise.race([deps.session.set(items).then(() => true), deps.wait(POLICY_READ_WAIT_MS).then(() => false)]);
    } catch {
      return false;
    }
  };

  /**
   * When this browser session's first worker started: the stored value, or this worker's own start
   * while session storage could not be read or written (then it counts from this worker: it confirms
   * only once it has itself run POLICY_CONFIRM_AFTER_MS, and keeps trying to read or store the value).
   */
  let sessionStart: number | null = null;
  /** The session start is known to be stored (or read back): no more tries. */
  let sessionStartSettled = false;
  /** Reads the stored session start, or stores this worker's own when there is none. Never throws. */
  const settleSessionStart = async (startedAt: number): Promise<void> => {
    if (sessionStartSettled) return;
    const got = await sessionGet(STORAGE_KEYS.policySessionStart);
    if (!got.ok) {
      sessionStart ??= startedAt;
      return;
    }
    const v = got.value;
    if (typeof v === 'number' && Number.isFinite(v) && v <= deps.now()) {
      sessionStart = sessionStart === null ? v : Math.min(sessionStart, v);
      sessionStartSettled = true;
      return;
    }
    // None stored (the first worker of the browser session), or not one this code wrote.
    sessionStart ??= startedAt;
    sessionStartSettled = await sessionSaved({ [STORAGE_KEYS.policySessionStart]: sessionStart });
  };
  /** This worker runs POLICY_CONFIRM_AFTER_MS or more into the browser session (as far as it knows). */
  const late = (): boolean => sessionStart !== null && deps.now() - sessionStart >= POLICY_CONFIRM_AFTER_MS;
  let workerStart = 0;
  /** This worker's copy of `STORAGE_KEYS.policyLogged`, for when session storage cannot be read. */
  let seenHere: Seen | null = null;
  /** The fingerprint of the last readable state a sync saw. */
  let lastReadable: string | null = null;
  /** Set by the timer: the fingerprint the next sync's state must agree with to confirm. */
  let agreeWith: string | null = null;
  /** An onChanged event (or the seam) asked for the coming sync: it broadcasts whatever it finds. */
  let fromEvent = false;
  let notReadResyncs = 0;
  let staleResyncs = 0;
  let rechecks = 0;

  const confirmedNow = async (): Promise<boolean> => {
    try {
      return (await deps.policy.getState()).confirmed;
    } catch {
      return false;
    }
  };

  /**
   * Makes the organization's kill-switch rule hold `state`'s `killSwitchSites`: called only for a
   * current state that was read (a sync returns earlier for one not read yet or of an older
   * generation). Adding hosts needs no confirmation. Taking a host out needs
   * `mayUndoPolicyEffects` (current generation, confirmed, the managed area read), a list that is
   * not broken without a last valid value (`kept: 'unset'`), and a list that is set unless the
   * whole policy is gone (`killSwitchKeptWhileAbsent`: a missing list beside other keys keeps the
   * sites off; clearing is `[]`): `setPolicyHosts` asks it right before
   * the rule update, with no await between. An `invalidate()` landing while the update is out needs
   * nothing more: the trailing sync this module guarantees applies again. `confirmedHere`: this
   * sync confirmed the source after `read` was produced, so the state is read again (the same
   * generation answers a confirmed copy at once; a newer one is the newest policy, also fine to
   * apply). Null: no kill switch is kept (deps without one); else whether the rule now holds what
   * was meant. Never rejects.
   */
  const applyKillSwitch = async (read: PolicyState, confirmedHere: boolean): Promise<boolean | null> => {
    const ks = deps.killSwitch;
    if (ks === undefined) return null;
    try {
      const state = confirmedHere && !read.confirmed ? await deps.policy.getState() : read;
      const broken = state.issues.some((i) => i.field === 'killSwitchSites' && i.kept === 'unset');
      const keptAbsent = killSwitchKeptWhileAbsent(state);
      const r = await ks.setPolicyHosts(state.policy.killSwitchSites ?? [], () => !broken && !keptAbsent && mayUndoPolicyEffects(deps.policy, state));
      return r.ok;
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
    // The policy changed while this read was out (an event invalidated it): this state is not the
    // one in force, so nothing is done with it; the sync goes again with a fresh read.
    if (!deps.policy.isCurrent(state)) {
      if (event) fromEvent = true;
      if (staleResyncs++ < MAX_STALE_RESYNCS) again = true;
      return;
    }
    staleResyncs = 0;
    await settleSessionStart(workerStart);
    const readFp = policyFingerprint(state);
    let confirmed = state.confirmed;
    if (state.readError === null) {
      if (!confirmed && (late() || (against !== null && against === readFp)) && deps.policy.isCurrent(state)) {
        deps.policy.confirm();
        confirmed = true;
      }
      lastReadable = readFp;
      // The policy in force is known now: a "not read yet" grey on an open tab is no longer true.
      if ((confirmed || state.managed) && deps.policy.isCurrent(state)) {
        try {
          deps.onConfirmed?.();
        } catch {
          // a failed heal leaves the grey, which is still shown truthfully in the past tense
        }
      }
    }
    if (deps.policy.isCurrent(state)) await deps.stored.startPrune();
    const applied = await applyKillSwitch(state, confirmed);
    const fp = applied === null ? readFp : policyFingerprint(state, { killSwitchApplied: applied });

    const rel = relevant(state);
    const got = await sessionGet(STORAGE_KEYS.policyLogged);
    const prev = got.ok ? asSeen(got.value) : seenHere;
    // Session storage unreadable and nothing known here: no row (better than one per worker start).
    const known = got.ok || seenHere !== null;
    const changed = prev === null || prev.fp !== fp;
    // A profile that had a policy finds none at the first worker of a browser session: it was
    // removed while the browser was closed. One row once that is confirmed (not a read Chrome
    // answered before handing the policy over); until then nothing is stored, so a later sync decides.
    const removedMeanwhile = prev === null && !rel && state.everManaged && !state.managed && state.readError === null;
    if (removedMeanwhile && !confirmed) return;
    let logged = true;
    if (known && changed && (prev === null ? rel || removedMeanwhile : rel || prev.relevant)) {
      // A row that could not be written is tried again by the next sync (nothing is stored for it).
      const summary = policySummary(state);
      if (applied === false) summary.issues = [...summary.issues.slice(0, POLICY_LIMITS.maxIssues - 1), KILL_SWITCH_NOT_APPLIED_ISSUE];
      // A row stored before the log's trim failed is logged: retrying it would write it twice (E7).
      logged = await deps.log.append({ t: deps.now(), tabId: null, origin: null, person: true, type: 'policy', ...summary }).then(
        () => true,
        (e: unknown) => e instanceof LogTrimError,
      );
    }
    if (changed && logged) {
      seenHere = { fp, relevant: rel || removedMeanwhile };
      sessionSet({ [STORAGE_KEYS.policyLogged]: seenHere });
    }
    // The policy is confirmed gone, its "no policy" row is written and the organization's
    // kill-switch rule is removed: from now on this profile counts as never managed (no grey at the
    // next browser start, no row per browser session, no long wait). A later policy sets the flag again.
    const gone = confirmed && known && logged && applied !== false && state.everManaged && !state.managed && state.readError === null && state.issues.length === 0 && deps.policy.isCurrent(state);
    if (gone) deps.policy.forgetManaged();
    if (gone || event || (changed && (prev !== null || rel))) {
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

  /**
   * The timer: reads the policy again; its sync confirms a readable state (late enough by then, or
   * agreeing with the last readable read); otherwise try again later.
   */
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
        workerStart = deps.now();
        await settleSessionStart(workerStart);
        await request();
        const elapsed = deps.now() - (sessionStart ?? workerStart);
        if (!(await confirmedNow())) arm(elapsed >= POLICY_CONFIRM_AFTER_MS ? POLICY_CONFIRM_AFTER_MS : POLICY_CONFIRM_AFTER_MS - elapsed);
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
