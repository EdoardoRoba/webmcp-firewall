import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNMANAGED, type PolicyState } from '../../src/engine/policy';
import { DEFAULT_SETTINGS, noManagedPolicy, type LoadedSettings, type PolicySource, type Settings } from '../../src/engine/settings';
import { workerSettings } from '../../src/engine/worker-settings';
import { flush } from '../helpers/flush';

const stored = (over: Partial<Settings> = {}): Settings => ({ ...structuredClone(DEFAULT_SETTINGS), logRetentionDays: 30, ...over });
const read = (p: Partial<PolicyState>): PolicyState => ({ ...UNMANAGED, readAt: 1, confirmed: true, lastValidFrom: 'session', ...p });

/** The wiring sw.ts uses, over a fake load, a policy whose state the test sets, and a prune spy. */
function wiring(state: PolicyState, loaded: LoadedSettings = { ok: true, settings: stored() }) {
  const box = { state, loaded };
  const policy: PolicySource = { ...noManagedPolicy, getState: async () => box.state };
  const load = vi.fn(async () => box.loaded);
  const prune = vi.fn<(now: number, days: number) => Promise<unknown>>(async () => undefined);
  const w = workerSettings({ load, policy, prune, now: () => 42 });
  return { w, box, load, prune };
}

describe('workerSettings (sw.ts wiring)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('written settings are what the next call reads, at once, before the page is answered', async () => {
    const { w, load } = wiring(read({}));
    expect(await w.settings()).toEqual({ ok: true, settings: stored() });
    w.written(stored({ preset: 'strict', rev: 4 }));
    expect(await w.settings()).toEqual({ ok: true, settings: stored({ preset: 'strict', rev: 4 }) });
    expect(load).toHaveBeenCalledTimes(1);
    w.changed();
    await w.settings();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a transient read error is not cached', async () => {
    const { w, box, load } = wiring(read({}), { ok: false, error: 'x', transient: true });
    expect((await w.settings()).ok).toBe(false);
    box.loaded = { ok: true, settings: stored() };
    await flush();
    expect((await w.settings()).ok).toBe(true);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('a settings write prunes with the effective retention: under a policy of 365 days a write never prunes to the stored 30', async () => {
    const { w, prune } = wiring(read({ managed: true, policy: { logRetentionDays: 365 } }));
    w.written(stored({ advanced: true }));
    await flush();
    expect(prune).toHaveBeenCalledWith(42, 365);
    w.written(stored({ advanced: false }));
    await flush();
    expect(prune).toHaveBeenCalledTimes(1);
    expect(prune.mock.calls.some(([, d]) => d === 30)).toBe(false);
  });

  it("on a never-managed profile a person's write prunes with their retention even before the policy is confirmed (it is not held back)", async () => {
    const { w, prune } = wiring(read({ confirmed: false, lastValidFrom: 'none', everManaged: false }));
    w.written(stored({ logRetentionDays: 7 }));
    await flush();
    expect(prune).toHaveBeenCalledWith(42, 7);
  });

  it("on a profile that has had a policy a person's write does not prune before the policy is confirmed; the start prune does once it is", async () => {
    // Browser start where Chrome answers {} before the organization's policy arrives: the person's
    // 1 day must not prune an organization's longer history.
    const { w, box, prune } = wiring(read({ confirmed: false, lastValidFrom: 'none', everManaged: true }));
    w.written(stored({ logRetentionDays: 1 }));
    await flush();
    expect(prune).not.toHaveBeenCalled();
    box.state = read({ confirmed: true, everManaged: true, managed: true, policy: { logRetentionDays: 365 } });
    expect(await w.startPrune()).toBe(true);
    expect(prune).toHaveBeenCalledTimes(1);
    expect(prune).toHaveBeenCalledWith(42, 365);
  });

  it('the start prune waits for a confirmed policy, then prunes with the effective retention', async () => {
    const { w, box, prune } = wiring(read({ confirmed: false, lastValidFrom: 'none' }));
    expect(await w.startPrune()).toBe(false);
    expect(prune).not.toHaveBeenCalled();
    box.state = read({ confirmed: true, lastValidFrom: 'none', managed: true, policy: { logRetentionDays: 90 } });
    expect(await w.startPrune()).toBe(true);
    expect(prune).toHaveBeenCalledWith(42, 90);
  });

  it('the start prune does nothing while the policy is unread, even when confirmed', async () => {
    const { w, prune } = wiring(read({ readError: 'the policy has not been read yet' }));
    expect(await w.startPrune()).toBe(false);
    expect(prune).not.toHaveBeenCalled();
  });

  it('the start prune with a confirmed, readable policy that sets no retention uses the person\'s', async () => {
    const { w, prune } = wiring(read({}));
    expect(await w.startPrune()).toBe(true);
    expect(prune).toHaveBeenCalledWith(42, 30);
  });

  it('never throws or rejects', async () => {
    const policy: PolicySource = { ...noManagedPolicy, getState: () => Promise.reject(new Error('x')) };
    const w = workerSettings({ load: () => Promise.reject(new Error('y')), policy, prune: () => Promise.reject(new Error('z')), now: () => 1 });
    await expect(w.startPrune()).resolves.toBe(false);
    await expect(w.settings()).resolves.toMatchObject({ ok: false, transient: true });
    expect(() => w.written(stored())).not.toThrow();
    // The written settings are cached whatever the prune does.
    await expect(w.settings()).resolves.toEqual({ ok: true, settings: stored() });
  });
});
