/** A `FirewallApi` of `vi.fn()`s for UI tests: each method answers undefined unless overridden. */
import { vi } from 'vitest';
import type { StatusView } from '../../src/engine/engine';
import type { FirewallApi } from '../../src/ui/shared/api';

type Fakes = { [K in keyof FirewallApi]: ReturnType<typeof vi.fn<FirewallApi[K]>> };

export function fakeApi<O extends Partial<Fakes>>(over: O = {} as O): Omit<Fakes, keyof O> & O {
  const none = () => Promise.resolve(undefined);
  const base: Fakes = {
    status: vi.fn<FirewallApi['status']>(none),
    approvalGet: vi.fn<FirewallApi['approvalGet']>(none),
    approvalAnswer: vi.fn<FirewallApi['approvalAnswer']>(none),
    killSwitch: vi.fn<FirewallApi['killSwitch']>(() => Promise.resolve({ ok: true as const })),
    killSwitchHost: vi.fn<FirewallApi['killSwitchHost']>(none),
    settingsGet: vi.fn<FirewallApi['settingsGet']>(none),
    settingsWrite: vi.fn<FirewallApi['settingsWrite']>(none),
    settingsReset: vi.fn<FirewallApi['settingsReset']>(none),
    sitesList: vi.fn<FirewallApi['sitesList']>(none),
    pinsList: vi.fn<FirewallApi['pinsList']>(none),
    pinsReset: vi.fn<FirewallApi['pinsReset']>(none),
    pinsSites: vi.fn<FirewallApi['pinsSites']>(none),
    pinsResetAll: vi.fn<FirewallApi['pinsResetAll']>(none),
    grantsList: vi.fn<FirewallApi['grantsList']>(none),
    grantsRevoke: vi.fn<FirewallApi['grantsRevoke']>(none),
    logPage: vi.fn<FirewallApi['logPage']>(none),
    logTrace: vi.fn<FirewallApi['logTrace']>(none),
    failOpenHistory: vi.fn<FirewallApi['failOpenHistory']>(none),
    scanNow: vi.fn<FirewallApi['scanNow']>(none),
    scanHistory: vi.fn<FirewallApi['scanHistory']>(none),
    scanSites: vi.fn<FirewallApi['scanSites']>(none),
  };
  return { ...base, ...over } as Omit<Fakes, keyof O> & O;
}

/** A full StatusView for an active tab, with `over` on top. */
export function statusView(over: Partial<StatusView> = {}): StatusView {
  return { status: 'active', tools: 3, allowed: 2, asked: 1, blocked: 4, cancelled: 0, unwrapped: [], killSwitch: false, killSwitchVia: null, killSwitchBy: null, killSwitchLocked: false, logDropped: 0, decoyHit: null, failOpen: null, ...over };
}
