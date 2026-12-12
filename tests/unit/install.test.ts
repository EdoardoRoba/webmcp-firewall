/**
 * The welcome page opens once, on a person's own first install (Task 7): `onInstalledHandler` is
 * pure, so every case is a call with fake dependencies. Chrome fires `onInstalled` with reason
 * `install` once per install; the handler keeps no state of its own, so a new worker (a fresh
 * handler) decides from the event alone.
 */
import { describe, expect, it, vi } from 'vitest';
import { onInstalledHandler, WELCOME_PAGE } from '../../src/engine/install';

function deps(installType: () => Promise<string | null>, openTab: (url: string) => Promise<void> = () => Promise.resolve()) {
  return { openTab: vi.fn(openTab), installType: vi.fn(installType) };
}

describe('onInstalledHandler', () => {
  it("opens the welcome page only on a person's first install", async () => {
    const table: {
      reason: string;
      installType: () => Promise<string | null>;
      opens: number;
    }[] = [
      {
        reason: 'install',
        installType: () => Promise.resolve('normal'),
        opens: 1,
      },
      {
        reason: 'install',
        installType: () => Promise.resolve('development'),
        opens: 1,
      },
      {
        reason: 'install',
        installType: () => Promise.resolve('sideload'),
        opens: 1,
      },
      {
        reason: 'install',
        installType: () => Promise.resolve('admin'),
        opens: 0,
      },
      { reason: 'install', installType: () => Promise.resolve(null), opens: 1 },
      // The install type cannot be read: the person's own install is the likelier case (fail open).
      {
        reason: 'install',
        installType: () => Promise.reject(new Error('no management api')),
        opens: 1,
      },
      {
        reason: 'update',
        installType: () => Promise.resolve('normal'),
        opens: 0,
      },
      {
        reason: 'chrome_update',
        installType: () => Promise.resolve('normal'),
        opens: 0,
      },
      {
        reason: 'shared_module_update',
        installType: () => Promise.resolve('normal'),
        opens: 0,
      },
    ];
    for (const row of table) {
      const d = deps(row.installType);
      await onInstalledHandler(d)({ reason: row.reason });
      expect(d.openTab.mock.calls, `${row.reason}`).toEqual(Array.from({ length: row.opens }, () => [WELCOME_PAGE]));
    }
    expect(WELCOME_PAGE).toBe('welcome.html');
  });

  it('an update never asks for the install type and never opens a tab', async () => {
    const d = deps(() => Promise.resolve('normal'));
    await onInstalledHandler(d)({ reason: 'update' });
    expect(d.installType).not.toHaveBeenCalled();
    expect(d.openTab).not.toHaveBeenCalled();
  });

  it('a tab that cannot be opened is ignored: the handler resolves', async () => {
    const d = deps(
      () => Promise.resolve('normal'),
      () => Promise.reject(new Error('no window')),
    );
    await expect(onInstalledHandler(d)({ reason: 'install' })).resolves.toBeUndefined();
    expect(d.openTab).toHaveBeenCalledTimes(1);
  });

  it('never throws, even when a dependency throws synchronously or the event is odd', async () => {
    const throwing = {
      openTab: () => {
        throw new Error('sync');
      },
      installType: () => {
        throw new Error('sync');
      },
    };
    await expect(onInstalledHandler(throwing)({ reason: 'install' })).resolves.toBeUndefined();
    const d = deps(() => Promise.resolve('normal'));
    await expect(onInstalledHandler(d)(undefined as never)).resolves.toBeUndefined();
    await expect(onInstalledHandler(d)({} as never)).resolves.toBeUndefined();
    expect(d.openTab).not.toHaveBeenCalled();
  });

  it('keeps no state: each event decides alone (a worker restart does not re-fire onInstalled, and nothing in memory is relied on)', async () => {
    const d = deps(() => Promise.resolve('normal'));
    const handler = onInstalledHandler(d);
    await handler({ reason: 'update' });
    await handler({ reason: 'chrome_update' });
    expect(d.openTab).not.toHaveBeenCalled();
    // A fresh handler (a new worker) with no event opens nothing; only Chrome's single `install` event does.
    const fresh = deps(() => Promise.resolve('normal'));
    onInstalledHandler(fresh);
    expect(fresh.openTab).not.toHaveBeenCalled();
    expect(fresh.installType).not.toHaveBeenCalled();
  });
});
