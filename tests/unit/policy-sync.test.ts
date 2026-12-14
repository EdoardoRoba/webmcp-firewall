import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LogTrimError, type LogEvent } from '../../src/engine/log';
import { KILL_SWITCH_NOT_APPLIED_ISSUE, managedPolicySource, POLICY_FIELDS, POLICY_READ_TEXT, UNMANAGED, withKillSwitchInstalled, type ManagedPolicySource, type PolicyState } from '../../src/engine/policy';
import { dnrKillSwitch, policyKillSwitchRule, POLICY_KILL_SWITCH_RULE_ID } from '../../src/engine/killswitch';
import { MAX_NOT_READ_RESYNCS, POLICY_CONFIRM_AFTER_MS, POLICY_RESYNC_MS, policySync, storageChangeListener } from '../../src/engine/policy-sync';
import { loadSettings } from '../../src/engine/settings';
import { workerSettings } from '../../src/engine/worker-settings';
import { STORAGE_KEYS } from '../../src/shared/constants';
import { fakeStorageArea, type FakeStorageArea } from '../helpers/fake-chrome';
import { flush } from '../helpers/flush';

const T0 = 1_000_000_000;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
  vi.useRealTimers();
});

type Rule = chrome.declarativeNetRequest.Rule;

/**
 * What the browser keeps between workers of one browser session (session) and across sessions
 * (local, and the dynamic rules: `dnr`). The dynamic rules apply an update whole or not at all; a
 * host `refuse` names makes Chrome refuse the update; while `holdUpdates`/`holdReads`, the
 * calls wait until `releaseDnr()`.
 */
interface Browser {
  session: FakeStorageArea;
  local: FakeStorageArea;
  managed: FakeStorageArea;
  t: number;
  rules: Rule[];
  updates: chrome.declarativeNetRequest.UpdateRuleOptions[];
  refuse: (host: string) => boolean;
  holdUpdates: boolean;
  holdReads: boolean;
  held: (() => void)[];
  dnr: typeof chrome.declarativeNetRequest;
}

function browser(managed: Record<string, unknown> = {}, rules: Rule[] = []): Browser {
  const b = {
    session: fakeStorageArea(),
    local: fakeStorageArea(),
    managed: fakeStorageArea({ readOnly: true }),
    t: T0,
    rules: structuredClone(rules),
    updates: [],
    refuse: () => false,
    holdUpdates: false,
    holdReads: false,
    held: [],
  } as unknown as Browser;
  const hold = (on: boolean): Promise<void> => (on ? new Promise<void>((go) => b.held.push(go)) : Promise.resolve());
  b.dnr = {
    async getDynamicRules(f?: { ruleIds?: number[] }) {
      await hold(b.holdReads);
      const ids = f?.ruleIds;
      return structuredClone(ids === undefined ? b.rules : b.rules.filter((r) => ids.includes(r.id)));
    },
    async updateDynamicRules(o: chrome.declarativeNetRequest.UpdateRuleOptions) {
      await hold(b.holdUpdates);
      b.updates.push(structuredClone(o));
      const remove = new Set(o.removeRuleIds ?? []);
      const next = b.rules.filter((r) => !remove.has(r.id));
      for (const r of o.addRules ?? []) {
        if ((r.condition.requestDomains ?? []).some((h) => b.refuse(h))) throw new Error('invalid requestDomains');
        next.push(structuredClone(r));
      }
      b.rules = next;
    },
  } as unknown as typeof chrome.declarativeNetRequest;
  setManaged(b, managed);
  return b;
}

/** Lets held DNR calls go (and stops holding). */
function releaseDnr(b: Browser): void {
  b.holdReads = false;
  b.holdUpdates = false;
  for (const go of b.held.splice(0)) go();
}

/** The organization's hosts in the installed rule, or null when there is none. */
const orgRule = (b: Browser): string[] | null => b.rules.find((r) => r.id === POLICY_KILL_SWITCH_RULE_ID)?.condition.requestDomains ?? null;

/** The administrator's policy as Chrome hands it over. */
function setManaged(b: Browser, p: Record<string, unknown>): void {
  b.managed.data.clear();
  for (const [k, v] of Object.entries(p)) b.managed.data.set(k, v);
}

/** One worker: the real policy source and settings cache over the browser's areas, a fake log, timers the test fires. */
function worker(b: Browser, o: { failRead?: () => boolean; failAppend?: () => boolean; failTrim?: () => boolean; failSessionSet?: () => boolean } = {}) {
  let reads = 0;
  /** While `held`, managed reads wait; `release(value)` answers them (default: the area as it is then). */
  const gate: { held: boolean; pending: ((v?: unknown) => void)[] } = { held: false, pending: [] };
  const session = {
    get: (k: unknown) => b.session.area.get(k as string),
    set: (items: Record<string, unknown>) => (o.failSessionSet?.() === true ? Promise.reject(new Error('session write failed')) : b.session.area.set(items)),
  } as unknown as chrome.storage.StorageArea;
  const timers: { ms: number; fn: () => void }[] = [];
  const rows: LogEvent[] = [];
  const broadcast = vi.fn();
  const onConfirmed = vi.fn();
  const prune = vi.fn(async () => undefined);
  // Waits that never end: every storage answer in these tests comes at once.
  const never = (): Promise<void> => new Promise<void>(() => undefined);
  const policy = managedPolicySource({
    read: () => {
      reads++;
      if (o.failRead?.() === true) return Promise.reject(new Error('gone'));
      if (gate.held) return new Promise((resolve) => gate.pending.push((v) => resolve(v === undefined ? b.managed.area.get(null) : v)));
      return b.managed.area.get(null);
    },
    session,
    local: b.local.area,
    now: () => b.t,
    wait: never,
  });
  const stored = workerSettings({ load: () => loadSettings(b.local.area), policy, prune, now: () => b.t });
  const changed = vi.spyOn(stored, 'changed');
  const killSwitch = dnrKillSwitch(b.dnr, b.local.area);
  const sync = policySync({
    policy,
    stored,
    killSwitch,
    log: {
      append: async (e: LogEvent) => {
        if (o.failAppend?.() === true) throw new Error('log full');
        const seq = rows.push(e);
        // The row is stored; the trim after it failed.
        if (o.failTrim?.() === true) throw new LogTrimError(seq, new Error('trim failed'));
        return seq;
      },
    },
    session,
    broadcast,
    onConfirmed,
    now: () => b.t,
    later: (fn, ms) => void timers.push({ ms, fn }),
    wait: never,
  });
  return {
    policy,
    sync,
    killSwitch,
    rows,
    policyRows: () => rows.filter((r) => r.type === 'policy'),
    broadcast,
    onConfirmed,
    prune,
    changed,
    timers,
    reads: () => reads,
    gate,
    /** Answers the held reads (with `value`, or the managed area as it is now) and stops holding. */
    release(value?: unknown) {
      gate.held = false;
      for (const go of gate.pending.splice(0)) go(value);
    },
    /** Runs the timers armed so far (the clock moves on by the longest). */
    async fire() {
      const due = timers.splice(0);
      b.t += Math.max(0, ...due.map((d) => d.ms));
      for (const d of due) d.fn();
      await flush();
    },
  };
}

const policyRow = (managed: boolean, fields: string[], issues: string[] = []) => ({ t: expect.any(Number), tabId: null, origin: null, person: true, type: 'policy', managed, fields, issues });

describe('policySync: a browser that has never had a policy', () => {
  it('stays silent: no policy row, no broadcast; the start prune waits for the 60 s re-read, then runs', async () => {
    const b = browser();
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect(w.rows).toEqual([]);
    expect(w.broadcast).not.toHaveBeenCalled();
    // Not confirmed yet (Chrome may hand a policy over later): nothing pruned.
    expect(w.prune).not.toHaveBeenCalled();
    expect(w.timers.map((t) => t.ms)).toEqual([POLICY_CONFIRM_AFTER_MS]);
    expect(b.session.data.get(STORAGE_KEYS.policySessionStart)).toBe(T0);
    await w.fire();
    // The second read agrees with the first: confirmed, pruned with the person's retention.
    expect((await w.policy.getState()).confirmed).toBe(true);
    expect(w.prune).toHaveBeenCalledTimes(1);
    expect(w.prune).toHaveBeenCalledWith(T0 + POLICY_CONFIRM_AFTER_MS, 30);
    expect(w.reads()).toBe(2);
    expect(w.rows).toEqual([]);
    expect(w.broadcast).not.toHaveBeenCalled();
    expect(w.timers).toEqual([]);
  });

  it('a managed read that fails writes no row (no alarm for a profile that never had a policy)', async () => {
    const b = browser();
    const w = worker(b, { failRead: () => true });
    await w.sync.start();
    await flush();
    expect((await w.policy.getState()).readError).toContain(POLICY_READ_TEXT.readFailed);
    expect(w.rows).toEqual([]);
    expect(w.broadcast).not.toHaveBeenCalled();
  });

  it('a later worker of the same browser session, 60 s or more in, confirms on its first read (no timer)', async () => {
    const b = browser();
    const first = worker(b);
    await first.sync.start();
    await flush();
    b.t += POLICY_CONFIRM_AFTER_MS;
    const second = worker(b);
    await second.sync.start();
    await flush();
    expect((await second.policy.getState()).confirmed).toBe(true);
    expect(second.prune).toHaveBeenCalledTimes(1);
    expect(second.timers).toEqual([]);
    expect(second.reads()).toBe(1);
    expect(second.rows).toEqual([]);
  });

  it('a later worker that starts within the 60 s waits only for the rest of them, and an empty saved copy does not confirm', async () => {
    const b = browser();
    await worker(b).sync.start();
    await flush();
    b.t += 20_000;
    const second = worker(b);
    await second.sync.start();
    await flush();
    const st = await second.policy.getState();
    expect(st.lastValidFrom).toBe('session');
    expect(st.confirmed).toBe(false);
    expect(second.prune).not.toHaveBeenCalled();
    expect(second.timers.map((t) => t.ms)).toEqual([POLICY_CONFIRM_AFTER_MS - 20_000]);
  });

  it('a re-read that fails does not confirm; the timer is armed again and the next agreeing read confirms', async () => {
    const b = browser();
    let fail = false;
    const w = worker(b, { failRead: () => fail });
    await w.sync.start();
    await flush();
    fail = true;
    await w.fire();
    expect((await w.policy.getState()).confirmed).toBe(false);
    expect(w.prune).not.toHaveBeenCalled();
    expect(w.timers.map((t) => t.ms)).toEqual([POLICY_CONFIRM_AFTER_MS]);
    fail = false;
    await w.fire();
    expect((await w.policy.getState()).confirmed).toBe(true);
    expect(w.prune).toHaveBeenCalledTimes(1);
  });
});

describe('policySync: a managed browser', () => {
  it('the first worker of a browser session writes one policy row (person class, field names only) and broadcasts', async () => {
    const b = browser({ preset: 'strict', logRetentionDays: 90 });
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect(w.policyRows()).toEqual([policyRow(true, ['preset', 'logRetentionDays'])]);
    expect(JSON.stringify(w.rows)).not.toContain('strict');
    expect(w.broadcast).toHaveBeenCalledTimes(1);
    // A read that returned fields is delivered: confirmed at once, pruned with the policy's retention.
    expect(w.prune).toHaveBeenCalledWith(T0, 90);
    expect(w.timers).toEqual([]);
  });

  it('a later worker with the same policy writes no row and broadcasts nothing (once per change, not per wake)', async () => {
    const b = browser({ preset: 'strict' });
    await worker(b).sync.start();
    await flush();
    for (let i = 0; i < 3; i++) {
      b.t += 1000;
      const w = worker(b);
      await w.sync.start();
      await flush();
      expect(w.rows).toEqual([]);
      expect(w.broadcast).not.toHaveBeenCalled();
    }
  });

  it('a new browser session writes one row again when a policy is in force', async () => {
    const b = browser({ preset: 'strict' });
    await worker(b).sync.start();
    await flush();
    b.session.data.clear(); // the browser restarted
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect(w.policyRows()).toEqual([policyRow(true, ['preset'])]);
  });

  it('a change of value (strict to relaxed) reaches the next decision, writes a row and broadcasts, without a worker restart', async () => {
    const b = browser({ preset: 'strict' });
    const w = worker(b);
    await w.sync.start();
    await flush();
    setManaged(b, { preset: 'relaxed' });
    const pending = w.sync.managedChanged();
    // Invalidated at once: the next decision reads the new policy.
    expect((await w.policy.getState()).policy).toEqual({ preset: 'relaxed' });
    await pending;
    await flush();
    expect(w.policyRows()).toEqual([policyRow(true, ['preset']), policyRow(true, ['preset'])]);
    expect(w.broadcast).toHaveBeenCalledTimes(2);
    expect(w.changed).toHaveBeenCalled();
  });

  it('a removed policy writes one "no policy" row; the same empty policy again writes none', async () => {
    const b = browser({ preset: 'strict' });
    const w = worker(b);
    await w.sync.start();
    await flush();
    setManaged(b, {});
    await w.sync.managedChanged();
    await flush();
    expect(w.policyRows()).toEqual([policyRow(true, ['preset']), policyRow(false, [])]);
    await w.sync.managedChanged();
    await flush();
    expect(w.policyRows()).toHaveLength(2);
    // An event always tells open pages (they read the policy again).
    expect(w.broadcast).toHaveBeenCalledTimes(3);
  });

  it('a broken field is logged with its issue text, once', async () => {
    const b = browser({ preset: 'turbo' });
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect(w.policyRows()).toEqual([policyRow(false, [], ['preset: must be relaxed, balanced or strict'])]);
    await w.sync.managedChanged();
    await flush();
    expect(w.policyRows()).toHaveLength(1);
  });

  it('an unreadable managed area in a profile that has had a policy is logged once, then not again per wake', async () => {
    const b = browser({ preset: 'strict' });
    await worker(b).sync.start();
    await flush();
    b.session.data.delete(STORAGE_KEYS.policyLastValid);
    const w = worker(b, { failRead: () => true });
    await w.sync.start();
    await flush();
    expect(w.policyRows()).toEqual([policyRow(false, [], POLICY_FIELDS.map((f) => `${f}: ${POLICY_READ_TEXT.readFailed}`))]);
    const again = worker(b, { failRead: () => true });
    await again.sync.start();
    await flush();
    expect(again.rows).toEqual([]);
  });

  it('an onChanged event confirms a policy that was not confirmed yet, and the gated prune runs', async () => {
    const b = browser();
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect(w.prune).not.toHaveBeenCalled();
    await w.sync.managedChanged();
    await flush();
    expect((await w.policy.getState()).confirmed).toBe(true);
    expect(w.prune).toHaveBeenCalledTimes(1);
    // Nothing to log for a profile with no policy; the pages are told (they asked for nothing).
    expect(w.rows).toEqual([]);
  });

  it('a burst of managed changes is coalesced: one sync in flight, one trailing; the last value wins', async () => {
    const b = browser({ preset: 'strict' });
    const w = worker(b);
    await w.sync.start();
    await flush();
    const readsBefore = w.reads();
    const all: Promise<void>[] = [];
    for (let i = 0; i < 20; i++) {
      setManaged(b, { preset: i % 2 === 0 ? 'relaxed' : 'balanced' });
      all.push(w.sync.managedChanged());
    }
    await Promise.all(all);
    await flush();
    expect(w.reads() - readsBefore).toBeLessThanOrEqual(2);
    expect((await w.policy.getState()).policy).toEqual({ preset: 'balanced' });
    expect(w.policyRows().length).toBeLessThanOrEqual(3);
  });

  it('session storage that cannot be read: no row when nothing is known (never one per wake), and none repeated within a worker', async () => {
    const b = browser({ preset: 'strict' });
    b.session.failWith = new Error('session gone');
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect(w.policyRows()).toEqual([]);
    setManaged(b, { preset: 'relaxed' });
    await w.sync.managedChanged();
    await flush();
    // Known in this worker now: a change is logged once.
    expect(w.policyRows()).toEqual([policyRow(true, ['preset'])]);
    await w.sync.managedChanged();
    await flush();
    expect(w.policyRows()).toHaveLength(1);
  });

  it('a broadcast or log that fails does not stop the sync', async () => {
    const b = browser({ preset: 'strict' });
    const w = worker(b);
    w.broadcast.mockImplementation(() => {
      throw new Error('no receiver');
    });
    await w.sync.start();
    await flush();
    setManaged(b, { preset: 'relaxed' });
    await expect(w.sync.managedChanged()).resolves.toBeUndefined();
    expect(w.policyRows()).toHaveLength(2);
  });
});

describe('policySync: fix round 1', () => {
  it('I1: an onChanged event while the first read is out: the stale read is not confirmed, not pruned with, and one row is written', async () => {
    const b = browser();
    const w = worker(b);
    w.gate.held = true;
    const started = w.sync.start();
    await flush();
    // The organization changes its policy while the first read (of the old one) is still on its way.
    setManaged(b, { preset: 'relaxed', logRetentionDays: 365 });
    const changed = w.sync.managedChanged();
    await flush();
    w.release({ preset: 'strict' }); // the stale read answers the policy as it was before the change
    await started;
    await changed;
    await flush();
    expect(w.prune.mock.calls).toEqual([[T0, 365]]);
    // One row, for the policy in force: nothing was logged for the stale read.
    expect(w.policyRows()).toEqual([policyRow(true, ['preset', 'logRetentionDays'])]);
    const st = await w.policy.getState();
    expect(st).toMatchObject({ confirmed: true, policy: { preset: 'relaxed', logRetentionDays: 365 } });
  });

  it('I1: the 60 s timer firing while a sync runs: no second row, one prune, confirmed', async () => {
    const b = browser();
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect(w.timers).toHaveLength(1);
    w.gate.held = true;
    setManaged(b, { preset: 'strict', logRetentionDays: 90 });
    const changed = w.sync.managedChanged();
    await flush();
    const fired = w.fire();
    await flush();
    w.release();
    await changed;
    await fired;
    await flush();
    w.release();
    await flush();
    expect(w.policyRows()).toEqual([policyRow(true, ['preset', 'logRetentionDays'])]);
    expect(w.prune.mock.calls).toEqual([[expect.any(Number), 90]]);
    expect((await w.policy.getState()).confirmed).toBe(true);
  });

  it('M1: the session start cannot be written: each worker counts from its own start and confirms after its own 60 s', async () => {
    const b = browser();
    const first = worker(b, { failSessionSet: () => true });
    await first.sync.start();
    await flush();
    expect(b.session.data.has(STORAGE_KEYS.policySessionStart)).toBe(false);
    b.t += 70_000;
    const second = worker(b, { failSessionSet: () => true });
    await second.sync.start();
    await flush();
    // Not known to be 60 s into the session: it waits for its own 60 s.
    expect((await second.policy.getState()).confirmed).toBe(false);
    expect(second.prune).not.toHaveBeenCalled();
    expect(second.timers.map((t) => t.ms)).toEqual([POLICY_CONFIRM_AFTER_MS]);
    await second.fire();
    expect((await second.policy.getState()).confirmed).toBe(true);
    expect(second.prune).toHaveBeenCalledTimes(1);
  });

  it('M1: a session-start write that failed once is tried again by the next sync, so a later worker confirms at once', async () => {
    const b = browser();
    let fail = true;
    const first = worker(b, { failSessionSet: () => fail });
    await first.sync.start();
    await flush();
    expect(b.session.data.has(STORAGE_KEYS.policySessionStart)).toBe(false);
    fail = false;
    await first.fire();
    expect(b.session.data.get(STORAGE_KEYS.policySessionStart)).toBe(T0);
    b.t += 10_000;
    const later = worker(b);
    await later.sync.start();
    await flush();
    expect((await later.policy.getState()).confirmed).toBe(true);
    expect(later.timers).toEqual([]);
  });

  it('M4: a policy removed while the browser was closed is logged once, after confirmation; never in a never-managed browser', async () => {
    const b = browser({ preset: 'strict' });
    await worker(b).sync.start();
    await flush();
    b.session.data.clear(); // the browser restarted, and the policy is gone
    setManaged(b, {});
    const w = worker(b);
    await w.sync.start();
    await flush();
    // An empty first read may be Chrome answering before it hands the policy over: no row yet.
    expect(w.rows).toEqual([]);
    await w.fire();
    expect(w.policyRows()).toEqual([policyRow(false, [])]);
    b.t += POLICY_CONFIRM_AFTER_MS;
    const again = worker(b);
    await again.sync.start();
    await flush();
    expect(again.rows).toEqual([]);
  });

  it('A-I2: a policy removed while the browser was closed: after the confirmed "no policy" row the profile counts as never managed again', async () => {
    const b = browser({ preset: 'strict' });
    await worker(b).sync.start();
    await flush();
    expect(b.local.data.get(STORAGE_KEYS.policyEverManaged)).toBe(true);
    b.session.data.clear();
    setManaged(b, {});
    const w = worker(b);
    await w.sync.start();
    await flush();
    // Not confirmed yet: the flag stays (a policy may still arrive).
    expect(b.local.data.get(STORAGE_KEYS.policyEverManaged)).toBe(true);
    expect((await w.policy.getState()).everManaged).toBe(true);
    await w.fire();
    expect(w.policyRows()).toEqual([policyRow(false, [])]);
    expect(b.local.data.has(STORAGE_KEYS.policyEverManaged)).toBe(false);
    expect((await w.policy.getState()).everManaged).toBe(false);
    // Open pages are told, so they stop showing the policy.
    expect(w.broadcast).toHaveBeenCalled();
    // The next browser session behaves as never managed: no row, no flag.
    b.session.data.clear();
    const next = worker(b);
    await next.sync.start();
    await flush();
    expect((await next.policy.getState()).everManaged).toBe(false);
    await next.fire();
    expect(next.rows).toEqual([]);
  });

  it('A-I2: a policy removed live: the "no policy" row, then the flag is cleared; a later policy sets it again', async () => {
    const b = browser({ preset: 'strict' });
    const w = worker(b);
    await w.sync.start();
    await flush();
    setManaged(b, {});
    await w.sync.managedChanged();
    await flush();
    expect(w.policyRows()).toEqual([policyRow(true, ['preset']), policyRow(false, [])]);
    expect(b.local.data.has(STORAGE_KEYS.policyEverManaged)).toBe(false);
    expect((await w.policy.getState()).everManaged).toBe(false);
    setManaged(b, { preset: 'relaxed' });
    await w.sync.managedChanged();
    await flush();
    expect((await w.policy.getState()).everManaged).toBe(true);
    expect(b.local.data.get(STORAGE_KEYS.policyEverManaged)).toBe(true);
  });

  it('A-I2: the flag is not cleared while the "no policy" row could not be written, nor while the organization\'s kill-switch rule could not be removed', async () => {
    const b = browser({ preset: 'strict' });
    let fail = true;
    const w = worker(b, { failAppend: () => fail });
    fail = false;
    await w.sync.start();
    await flush();
    fail = true;
    setManaged(b, {});
    await w.sync.managedChanged();
    await flush();
    expect(b.local.data.get(STORAGE_KEYS.policyEverManaged)).toBe(true);
    fail = false;
    await w.sync.managedChanged();
    await flush();
    expect(b.local.data.has(STORAGE_KEYS.policyEverManaged)).toBe(false);

    const k = browser({ killSwitchSites: ['a.test'] });
    const kw = worker(k);
    await kw.sync.start();
    await flush();
    k.dnr.updateDynamicRules = () => Promise.reject(new Error('refused'));
    setManaged(k, {});
    await kw.sync.managedChanged();
    await flush();
    expect(orgRule(k)).toEqual(['a.test']);
    expect(k.local.data.get(STORAGE_KEYS.policyEverManaged)).toBe(true);
  });

  it('M5: a log append that rejects is not an unhandled rejection; the row is tried again by the next sync', async () => {
    const b = browser({ preset: 'strict' });
    let fail = true;
    const w = worker(b, { failAppend: () => fail });
    await w.sync.start();
    await flush();
    expect(w.policyRows()).toEqual([]);
    expect(b.session.data.has(STORAGE_KEYS.policyLogged)).toBe(false);
    fail = false;
    await w.sync.managedChanged();
    await flush();
    expect(w.policyRows()).toEqual([policyRow(true, ['preset'])]);
    await w.sync.managedChanged();
    await flush();
    expect(w.policyRows()).toHaveLength(1);
  });
});

describe('policySync: a row stored before the log failed (E7)', () => {
  it('an append that stored the row but failed to trim counts as logged: the next sync writes no second row', async () => {
    const b = browser({ preset: 'strict' });
    const w = worker(b, { failTrim: () => true });
    await w.sync.start();
    await flush();
    expect(w.policyRows()).toEqual([policyRow(true, ['preset'])]);
    expect(b.session.data.has(STORAGE_KEYS.policyLogged)).toBe(true);
    await w.sync.managedChanged();
    await flush();
    expect(w.policyRows()).toHaveLength(1);
  });
});

describe('policySync: a policy not read yet', () => {
  /** A source whose states the test hands out in order (the last one repeats). */
  function scripted(states: PolicyState[]): ManagedPolicySource & { confirms: number } {
    const src = {
      confirms: 0,
      getState: async () => (states.length > 1 ? states.shift()! : states[0]!),
      getLocks: async () => {
        throw new Error('unused');
      },
      getManaged: async () => null,
      invalidate: () => undefined,
      confirm: () => {
        src.confirms++;
      },
      isCurrent: () => true,
      forgetManaged: () => undefined,
    };
    return src;
  }

  it('is not logged or broadcast; it is synced again later, a bounded number of times', async () => {
    const notYet: PolicyState = { ...UNMANAGED, everManaged: true, readError: POLICY_READ_TEXT.notReadYet, issues: [{ field: 'policy', error: POLICY_READ_TEXT.notReadYet, kept: 'unset' }] };
    const policy = scripted([notYet]);
    const timers: { ms: number; fn: () => void }[] = [];
    const rows: LogEvent[] = [];
    const broadcast = vi.fn();
    const startPrune = vi.fn(async () => false);
    const sync = policySync({
      policy,
      stored: { changed: () => undefined, startPrune },
      log: { append: async (e) => rows.push(e) },
      session: fakeStorageArea().area,
      broadcast,
      now: () => T0,
      later: (fn, ms) => void timers.push({ ms, fn }),
      wait: () => new Promise<void>(() => undefined),
    });
    await sync.start();
    await flush();
    const resyncs = () => timers.filter((t) => t.ms === POLICY_RESYNC_MS);
    expect(resyncs()).toHaveLength(1);
    for (let i = 0; i < 10; i++) {
      const due = resyncs();
      timers.splice(0, timers.length, ...timers.filter((t) => t.ms !== POLICY_RESYNC_MS));
      for (const d of due) d.fn();
      await flush();
    }
    expect(rows).toEqual([]);
    expect(broadcast).not.toHaveBeenCalled();
    expect(startPrune).not.toHaveBeenCalled();
    expect(policy.confirms).toBe(0);
    // Bounded: the first sync plus MAX_NOT_READ_RESYNCS retries, then it waits for the next change or start.
    expect(resyncs()).toHaveLength(0);
    expect(MAX_NOT_READ_RESYNCS).toBe(5);
  });
});

describe("policySync: the organization's kill-switch sites (M3 task 5)", () => {
  it('a policy with kill-switch sites installs one rule with them at the first sync', async () => {
    const b = browser({ killSwitchSites: ['b.example.test', 'a.example.test'] });
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect(b.rules).toEqual([policyKillSwitchRule(['a.example.test', 'b.example.test'])]);
    expect(w.policyRows()).toEqual([policyRow(true, ['killSwitchSites'])]);
  });

  it('adding needs no confirmation: a failed read still installs the last valid hosts', async () => {
    const b = browser({ killSwitchSites: ['a.test'] });
    await worker(b).sync.start();
    await flush();
    b.rules = [];
    const w = worker(b, { failRead: () => true });
    await w.sync.start();
    await flush();
    const state = await w.policy.getState();
    expect(state.readError).not.toBeNull();
    expect(state.policy.killSwitchSites).toEqual(['a.test']);
    expect(orgRule(b)).toEqual(['a.test']);
  });

  it('an unreadable policy at start keeps the persisted policy rule', async () => {
    // The rule an earlier browser session installed; this session's session storage is empty.
    const b = browser({}, [policyKillSwitchRule(['kept.test'])]);
    const w = worker(b, { failRead: () => true });
    await w.sync.start();
    await flush();
    await w.fire();
    expect(orgRule(b)).toEqual(['kept.test']);
    expect(b.updates).toEqual([]);
  });

  it('a policy not read yet at start keeps the persisted rule', async () => {
    const b = browser({}, [policyKillSwitchRule(['kept.test'])]);
    const w = worker(b);
    w.gate.held = true;
    void w.sync.start();
    await flush();
    expect(orgRule(b)).toEqual(['kept.test']);
    expect(b.updates).toEqual([]);
  });

  it('an empty read at start (Chrome may not have handed the policy over) keeps the rule until confirmed; the confirmed re-read removes it', async () => {
    const b = browser({}, [policyKillSwitchRule(['kept.test'])]);
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect((await w.policy.getState()).confirmed).toBe(false);
    expect(orgRule(b)).toEqual(['kept.test']);
    // The 60 s re-read agrees: confirmed, so the organization's rule may go.
    await w.fire();
    expect((await w.policy.getState()).confirmed).toBe(true);
    expect(orgRule(b)).toBeNull();
  });

  it('an empty read at start, then the policy arrives (onChanged) with more hosts: they are added, none removed', async () => {
    const b = browser({}, [policyKillSwitchRule(['kept.test'])]);
    const w = worker(b);
    await w.sync.start();
    await flush();
    setManaged(b, { killSwitchSites: ['kept.test', 'new.test'] });
    await w.sync.managedChanged();
    await flush();
    expect(orgRule(b)).toEqual(['kept.test', 'new.test']);
  });

  it('D1: the key missing while the policy sets another key (Chrome drops a value of the wrong JSON type) keeps the sites off, even confirmed', async () => {
    const b = browser({ killSwitchSites: ['a.test'], preset: 'strict' });
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect(orgRule(b)).toEqual(['a.test']);
    setManaged(b, { preset: 'strict' });
    await w.sync.managedChanged();
    await flush();
    expect((await w.policy.getState()).confirmed).toBe(true);
    expect(orgRule(b)).toEqual(['a.test']);
    expect(w.policyRows()).toEqual([policyRow(true, ['preset', 'killSwitchSites']), policyRow(true, ['preset'])]);
  });

  it('D1: the key missing beside a broken key keeps the sites off too', async () => {
    const b = browser({ killSwitchSites: ['a.test'], preset: 'strict' });
    const w = worker(b);
    await w.sync.start();
    await flush();
    b.session.data.clear(); // a new browser session: no last valid preset
    setManaged(b, { preset: 'turbo' });
    const later = worker(b);
    await later.sync.start();
    await later.sync.managedChanged();
    await flush();
    expect(orgRule(b)).toEqual(['a.test']);
  });

  it('D1: an empty list switches the sites back on', async () => {
    const b = browser({ killSwitchSites: ['a.test'], preset: 'strict' });
    const w = worker(b);
    await w.sync.start();
    await flush();
    setManaged(b, { killSwitchSites: [], preset: 'strict' });
    await w.sync.managedChanged();
    await flush();
    expect(orgRule(b)).toBeNull();
  });

  it('D1: the whole policy removed (confirmed) switches the sites back on', async () => {
    const b = browser({ killSwitchSites: ['a.test'], preset: 'strict' });
    const w = worker(b);
    await w.sync.start();
    await flush();
    setManaged(b, {});
    await w.sync.managedChanged();
    await flush();
    expect(orgRule(b)).toBeNull();
  });

  it('D1: a policy whose only key is killSwitchSites, dropped by Chrome, reads as removed: the sites are switched back on (documented)', async () => {
    const b = browser({ killSwitchSites: ['a.test'] });
    const w = worker(b);
    await w.sync.start();
    await flush();
    setManaged(b, {});
    await w.sync.managedChanged();
    await flush();
    expect(orgRule(b)).toBeNull();
  });

  it('a broken list (one bad entry) after a valid one keeps the hosts off', async () => {
    const b = browser({ killSwitchSites: ['a.test', 'b.test'] });
    const w = worker(b);
    await w.sync.start();
    await flush();
    setManaged(b, { killSwitchSites: ['a.test', 'http://bad.test/'] });
    await w.sync.managedChanged();
    await flush();
    const state = await w.policy.getState();
    expect(state.issues).toMatchObject([{ field: 'killSwitchSites', kept: 'last-valid' }]);
    expect(orgRule(b)).toEqual(['a.test', 'b.test']);
  });

  it('a broken list with no last valid value (a new browser session) never removes hosts, even confirmed', async () => {
    const b = browser({ killSwitchSites: ['a.test', 'http://bad.test/'] }, [policyKillSwitchRule(['a.test', 'b.test'])]);
    const w = worker(b);
    await w.sync.start();
    await w.sync.managedChanged();
    await flush();
    const state = await w.policy.getState();
    expect(state.confirmed).toBe(true);
    expect(state.issues).toMatchObject([{ field: 'killSwitchSites', kept: 'unset' }]);
    expect(orgRule(b)).toEqual(['a.test', 'b.test']);
    expect(b.updates).toEqual([]);
  });

  it('an update Chrome refuses: one row with the issue, not one per wake; the next sync tries again', async () => {
    const b = browser({ killSwitchSites: ['a.test'] });
    const w = worker(b);
    await w.sync.start();
    await flush();
    b.refuse = (h) => h === 'refused.test';
    setManaged(b, { killSwitchSites: ['a.test', 'refused.test'] });
    await w.sync.managedChanged();
    await flush();
    // Chrome changed nothing: the earlier rule stays.
    expect(orgRule(b)).toEqual(['a.test']);
    expect(w.policyRows()).toEqual([policyRow(true, ['killSwitchSites']), policyRow(true, ['killSwitchSites'], [KILL_SWITCH_NOT_APPLIED_ISSUE])]);
    expect(w.killSwitch.policyApplyFailed()).toBe(true);
    // Later workers with the same outcome write nothing more.
    for (let i = 0; i < 2; i++) {
      const again = worker(b);
      await again.sync.start();
      await flush();
      expect(again.rows).toEqual([]);
      expect(again.killSwitch.policyApplyFailed()).toBe(true);
    }
    // Chrome takes it at the next sync: installed, and one row without the issue.
    b.refuse = () => false;
    const later = worker(b);
    await later.sync.start();
    await flush();
    expect(orgRule(b)).toEqual(['a.test', 'refused.test']);
    expect(later.policyRows()).toEqual([policyRow(true, ['killSwitchSites'])]);
  });

  it('a change while the installed rule is being read: the stale state removes nothing, and the trailing sync applies the newest policy', async () => {
    const b = browser({ killSwitchSites: ['a.test'] });
    const w = worker(b);
    await w.sync.start();
    await flush();
    setManaged(b, {});
    b.holdReads = true;
    const first = w.sync.managedChanged();
    await flush();
    // While the first sync waits for Chrome, the policy changes back.
    setManaged(b, { killSwitchSites: ['a.test'] });
    const second = w.sync.managedChanged();
    releaseDnr(b);
    await Promise.all([first, second]);
    await flush();
    expect(orgRule(b)).toEqual(['a.test']);
    // No update ever left the rule without a.test.
    expect(b.updates.every((u) => (u.addRules ?? []).some((r) => (r.condition.requestDomains ?? []).includes('a.test')))).toBe(true);
  });

  it('a change while the removal is out: nothing more is done, and the trailing sync adds the rule back', async () => {
    const b = browser({ killSwitchSites: ['a.test'] });
    const w = worker(b);
    await w.sync.start();
    await flush();
    setManaged(b, {});
    b.holdUpdates = true;
    const first = w.sync.managedChanged();
    await flush();
    setManaged(b, { killSwitchSites: ['a.test'] });
    const second = w.sync.managedChanged();
    releaseDnr(b);
    await Promise.all([first, second]);
    await flush();
    expect(orgRule(b)).toEqual(['a.test']);
  });
});

describe('policySync: the not-read grey heals once the policy is known (M4 task 1)', () => {
  it('onConfirmed runs on a confirmed readable state, not on an unconfirmed empty one', async () => {
    const b = browser();
    b.local.data.set(STORAGE_KEYS.policyEverManaged, true);
    const w = worker(b);
    await w.sync.start();
    await flush();
    // Once managed, the empty read at start is not confirmed: the grey is still true.
    expect((await w.policy.getState()).confirmed).toBe(false);
    expect(w.onConfirmed).not.toHaveBeenCalled();
    await w.fire();
    expect((await w.policy.getState()).confirmed).toBe(true);
    expect(w.onConfirmed).toHaveBeenCalled();
  });

  it('a policy in force runs it at the first sync; a policy not read yet or unreadable does not', async () => {
    const b = browser({ preset: 'strict' });
    const w = worker(b);
    await w.sync.start();
    await flush();
    expect(w.onConfirmed).toHaveBeenCalledTimes(1);
    const b2 = browser();
    b2.local.data.set(STORAGE_KEYS.policyEverManaged, true);
    const w2 = worker(b2, { failRead: () => true });
    await w2.sync.start();
    await flush();
    expect(w2.onConfirmed).not.toHaveBeenCalled();
    const b3 = browser({ preset: 'strict' });
    const w3 = worker(b3);
    w3.gate.held = true;
    void w3.sync.start();
    await flush();
    expect(w3.onConfirmed).not.toHaveBeenCalled();
    w3.release();
    await flush();
  });

  it('a stale state (the policy changed while the read was out) does not run it', async () => {
    const b = browser({ preset: 'strict' });
    const w = worker(b);
    w.gate.held = true;
    const started = w.sync.start();
    await flush();
    w.policy.invalidate();
    w.gate.held = false;
    w.onConfirmed.mockClear();
    for (const go of w.gate.pending.splice(0)) go();
    await flush();
    // The stale read did nothing; the trailing sync's fresh read runs it once.
    await started;
    await flush();
    expect(w.onConfirmed).toHaveBeenCalledTimes(1);
  });

  it('a broken kill-switch list beside another key, with no earlier valid value, keeps the installed sites off, even confirmed', async () => {
    const b = browser({ preset: 'strict', killSwitchSites: ['a.test', 'http://bad.test/'] }, [policyKillSwitchRule(['kept.test'])]);
    const w = worker(b);
    await w.sync.start();
    await w.sync.managedChanged();
    await flush();
    const state = await w.policy.getState();
    expect(state.confirmed).toBe(true);
    expect(state.issues).toMatchObject([{ field: 'killSwitchSites', kept: 'unset' }]);
    expect(state.policy.killSwitchSites).toBeUndefined();
    expect(orgRule(b)).toEqual(['kept.test']);
    // As the person is shown it: the kept site is listed, from an earlier policy.
    const shown = withKillSwitchInstalled(state, orgRule(b), false);
    expect(shown.policy.killSwitchSites).toEqual(['kept.test']);
    expect(shown.killSwitchFromEarlier).toBe(true);
  });
});

describe('storageChangeListener', () => {
  it('only the managed area re-reads the policy; a write to local or session never does', () => {
    const on = { settingsChanged: vi.fn(), managedChanged: vi.fn() };
    const listener = storageChangeListener(on, STORAGE_KEYS.settings);
    listener({ [STORAGE_KEYS.grants]: {} }, 'session');
    listener({ [STORAGE_KEYS.policyLastValid]: {} }, 'session');
    listener({ [STORAGE_KEYS.pinIndex]: {} }, 'local');
    listener({ anything: {} }, 'sync');
    expect(on.managedChanged).not.toHaveBeenCalled();
    expect(on.settingsChanged).not.toHaveBeenCalled();
    listener({ [STORAGE_KEYS.settings]: {} }, 'local');
    expect(on.settingsChanged).toHaveBeenCalledTimes(1);
    listener({ preset: {} }, 'managed');
    expect(on.managedChanged).toHaveBeenCalledTimes(1);
    // The settings key in another area is not the stored settings.
    listener({ [STORAGE_KEYS.settings]: {} }, 'session');
    expect(on.settingsChanged).toHaveBeenCalledTimes(1);
  });

  it('never throws', () => {
    const listener = storageChangeListener(
      {
        settingsChanged: () => {
          throw new Error('x');
        },
        managedChanged: () => {
          throw new Error('y');
        },
      },
      STORAGE_KEYS.settings,
    );
    expect(() => listener({ [STORAGE_KEYS.settings]: {} }, 'local')).not.toThrow();
    expect(() => listener({}, 'managed')).not.toThrow();
    expect(() => listener(null as unknown as Record<string, unknown>, 'local')).not.toThrow();
  });
});
