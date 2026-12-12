import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LogEvent } from '../../src/engine/log';
import { managedPolicySource, POLICY_FIELDS, POLICY_READ_TEXT, UNMANAGED, type ManagedPolicySource, type PolicyState } from '../../src/engine/policy';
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

/** What the browser keeps between workers of one browser session (session) and across sessions (local). */
interface Browser {
  session: FakeStorageArea;
  local: FakeStorageArea;
  managed: FakeStorageArea;
  t: number;
}

function browser(managed: Record<string, unknown> = {}): Browser {
  const b: Browser = { session: fakeStorageArea(), local: fakeStorageArea(), managed: fakeStorageArea({ readOnly: true }), t: T0 };
  setManaged(b, managed);
  return b;
}

/** The administrator's policy as Chrome hands it over. */
function setManaged(b: Browser, p: Record<string, unknown>): void {
  b.managed.data.clear();
  for (const [k, v] of Object.entries(p)) b.managed.data.set(k, v);
}

/** One worker: the real policy source and settings cache over the browser's areas, a fake log, timers the test fires. */
function worker(b: Browser, o: { failRead?: () => boolean } = {}) {
  let reads = 0;
  const timers: { ms: number; fn: () => void }[] = [];
  const rows: LogEvent[] = [];
  const broadcast = vi.fn();
  const prune = vi.fn(async () => undefined);
  // Waits that never end: every storage answer in these tests comes at once.
  const never = (): Promise<void> => new Promise<void>(() => undefined);
  const policy = managedPolicySource({
    read: () => {
      reads++;
      if (o.failRead?.() === true) return Promise.reject(new Error('gone'));
      return b.managed.area.get(null);
    },
    session: b.session.area,
    local: b.local.area,
    now: () => b.t,
    wait: never,
  });
  const stored = workerSettings({ load: () => loadSettings(b.local.area), policy, prune, now: () => b.t });
  const changed = vi.spyOn(stored, 'changed');
  const sync = policySync({
    policy,
    stored,
    log: {
      append: async (e: LogEvent) => rows.push(e),
    },
    session: b.session.area,
    broadcast,
    now: () => b.t,
    later: (fn, ms) => void timers.push({ ms, fn }),
    wait: never,
  });
  return {
    policy,
    sync,
    rows,
    policyRows: () => rows.filter((r) => r.type === 'policy'),
    broadcast,
    prune,
    changed,
    timers,
    reads: () => reads,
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
