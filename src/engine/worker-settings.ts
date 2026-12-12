/**
 * The worker's stored-settings cache and log pruning, wired to the policy source (sw.ts builds one
 * over chrome.storage.local and the log). Its own module so the wiring is unit-tested.
 *
 * - `settings()`: the stored settings, cached on success or on invalid settings; a storage read
 *   error is retried on the next call. The engine and the page API apply the policy over them.
 * - `written(s)`: a page wrote settings. The cache holds them at once (before the page is
 *   answered: the next call decides with them), and the log is pruned with the effective retention
 *   (the policy's over the person's), so a write never prunes below what the policy keeps. On a
 *   profile that has never had a policy the write prunes at once (the person chose their own
 *   retention); on one that has had a policy it prunes nothing until the policy is `confirmed`
 *   (the sync's start prune then prunes), so a read Chrome answered before handing the policy over
 *   never prunes an organization's longer history.
 * - `changed()`: the stored settings changed elsewhere (chrome.storage.onChanged): read again.
 * - `startPrune()`: the prune at worker start. It is destructive for an absent policy retention, so
 *   it waits for a `confirmed` policy state (see `PolicyState.confirmed`) and a known retention;
 *   until then it prunes nothing and answers false. Called again later (policy-sync.ts: once the
 *   policy is confirmed or changes), it prunes then.
 * Nothing here throws or rejects.
 */
import { retentionPruner } from './policy';
import type { LoadedSettings, PolicySource, Settings } from './settings';

export interface WorkerSettings {
  settings(): Promise<LoadedSettings>;
  written(s: Settings): void;
  changed(): void;
  startPrune(): Promise<boolean>;
}

export interface WorkerSettingsDeps {
  load(): Promise<LoadedSettings>;
  policy: PolicySource;
  prune(now: number, days: number): Promise<unknown>;
  now(): number;
}

const ignore = (): void => undefined;

export function workerSettings(deps: WorkerSettingsDeps): WorkerSettings {
  let cache: Promise<LoadedSettings> | null = null;
  const retention = retentionPruner(deps.prune, deps.now);
  const settings = (): Promise<LoadedSettings> => {
    if (cache !== null) return cache;
    const loading = deps.load().catch((e: unknown): LoadedSettings => ({ ok: false, error: `settings could not be read: ${e instanceof Error ? e.message : 'unknown error'}`, transient: true }));
    cache = loading;
    loading.then((r) => {
      if (!r.ok && r.transient === true && cache === loading) cache = null;
    }, ignore);
    return loading;
  };
  return {
    settings,
    written(s) {
      try {
        const written: LoadedSettings = { ok: true, settings: structuredClone(s) };
        cache = Promise.resolve(written);
        deps.policy
          .getState()
          // A profile that has had a policy waits for a confirmed read: at browser start Chrome
          // may answer {} before the organization's policy (and its longer retention) arrives.
          // The sync's next start prune runs once the policy is confirmed.
          .then((state) => (!state.confirmed && state.everManaged ? false : retention.apply(written, state)))
          .catch(ignore);
      } catch {
        cache = null;
      }
    },
    changed() {
      cache = null;
    },
    async startPrune() {
      try {
        const [stored, state] = await Promise.all([settings(), deps.policy.getState()]);
        if (!state.confirmed) return false;
        return retention.apply(stored, state);
      } catch {
        return false;
      }
    },
  };
}
