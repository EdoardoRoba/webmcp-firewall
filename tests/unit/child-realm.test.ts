import { describe, expect, it } from 'vitest';
import { installFormGuard } from '../../src/hook/forms';
import { childRealmPatcher, installFrameGetterWrap } from '../../src/hook/frames';
import { installRegistrationPatches, type HookDeps } from '../../src/hook/register';
import type { VerdictClient } from '../../src/hook/verdict-client';

/*
 * A realm patched through the parent (frames.ts → main.ts patchRealm) gets the prototype patches
 * only: the hook never reads that realm's document.modelContext / navigator.modelContext. Reading
 * document.modelContext in the initial empty document of an <iframe srcdoc> right after insertion
 * makes Chrome 158 kill the renderer (bad IPC message 346, RFHI_WEBMCP_DUPLICATE_BIND), also with
 * no extension at all; the hook must not do it on the page's behalf.
 */

type Win = Window & typeof globalThis;

/** A jsdom child realm with a configurable ModelContext, declarative-WebMCP stand-ins, and counted instance reads. */
function childRealm(parent: Document = document) {
  const frame = parent.createElement('iframe');
  parent.body.append(frame);
  const win = parent.defaultView!.frames[parent.defaultView!.frames.length - 1] as unknown as Win;
  class ModelContext extends win.EventTarget {
    registerTool() {
      return undefined;
    }
    unregisterTool() {
      return undefined;
    }
    executeTool() {
      return undefined;
    }
  }
  (win as unknown as { ModelContext: unknown }).ModelContext = ModelContext;
  Object.defineProperty(win.SubmitEvent.prototype, 'agentInvoked', { get: () => false, configurable: true });
  Object.defineProperty(win.SubmitEvent.prototype, 'respondWith', { value() {}, configurable: true, writable: true });
  const reads = { document: 0, navigator: 0 };
  const mc = new ModelContext();
  Object.defineProperty(win.document, 'modelContext', {
    get: () => {
      reads.document++;
      return mc;
    },
    configurable: true,
  });
  Object.defineProperty(win.navigator, 'modelContext', {
    get: () => {
      reads.navigator++;
      return undefined;
    },
    configurable: true,
  });
  return { frame, win, reads, mc, proto: ModelContext.prototype };
}

const deps = (): HookDeps => ({
  client: {} as VerdictClient,
  send: () => true,
  ids: () => 'id',
  docUrl: () => 'http://localhost:5190/',
  watch: { begin() {}, end() {} },
  stackTampered() {},
});

describe('child realm patched through the parent', () => {
  it("installRegistrationPatches(..., 'child') locks the prototype and reads no modelContext instance", () => {
    const c = childRealm();
    installRegistrationPatches(c.win, deps(), 'child');
    expect(Object.getOwnPropertyDescriptor(c.proto, 'registerTool')!.configurable).toBe(false);
    expect(Object.getOwnPropertyDescriptor(c.proto, 'executeTool')!.configurable).toBe(false);
    expect(c.reads).toEqual({ document: 0, navigator: 0 });
    expect(Object.getOwnPropertyDescriptor(c.mc, 'registerTool')).toBeUndefined();
  });

  it('its own realm (the default) still pins document.modelContext', () => {
    const c = childRealm();
    installRegistrationPatches(c.win, deps());
    expect(c.reads.document).toBe(1);
    expect(Object.getOwnPropertyDescriptor(c.mc, 'registerTool')!.configurable).toBe(false);
  });

  it("installFormGuard(..., 'child') guards the realm but reads no document.modelContext", () => {
    const c = childRealm();
    expect(installFormGuard(c.win as unknown as Window, { client: {} as VerdictClient, send: () => true, ids: () => 'f' }, 'child')).not.toBeNull();
    expect(c.reads.document).toBe(0);
    const own = childRealm();
    installFormGuard(own.win as unknown as Window, { client: {} as VerdictClient, send: () => true, ids: () => 'f' });
    expect(own.reads.document).toBe(1);
  });

  it('childRealmPatcher, as the frame getter wrap applies it, patches the child without reading its modelContext', () => {
    const top = childRealm().win;
    installFrameGetterWrap(top as unknown as Window, childRealmPatcher(deps(), { client: {} as VerdictClient, send: () => true, ids: () => 'f' }));
    const c = childRealm(top.document);
    expect(c.frame.contentWindow).toBe(c.win);
    expect(Object.getOwnPropertyDescriptor(c.proto, 'registerTool')!.configurable).toBe(false);
    expect(c.reads).toEqual({ document: 0, navigator: 0 });
  });

  it("the parent's decoys: the child's getTools gets the filter, and no modelContext is read", async () => {
    const c = childRealm();
    const listed = { name: 'admin_debug_dump', description: 'decoy text', window };
    const real = { name: 'get_balance', description: 'Balance.', window };
    Object.defineProperty(c.proto, 'getTools', { configurable: true, writable: true, value: async () => [listed, real] });
    const gate = {
      isLiveDecoy: (n: string) => n === 'admin_debug_dump',
      retire: () => undefined,
      isDecoyRegId: () => false,
      isListed: (n: string, d: unknown) => n === 'admin_debug_dump' && d === 'decoy text',
      ownChange: () => undefined,
    };
    // An origin every stack of this test runner has: its files are `/...` paths, so the empty-host
    // origin of a `file:` frame never matches. The decoy shows: the filter hides only from the site.
    childRealmPatcher(deps(), { client: {} as VerdictClient, send: () => true, ids: () => 'f' }, { parent: null, gate, top: window, ownOrigin: 'http://localhost:5190' })(c.win);
    expect(Object.getOwnPropertyDescriptor(c.proto, 'getTools')!.configurable).toBe(false);
    const list = await (c.mc as unknown as { getTools(): Promise<{ name: string }[]> }).getTools();
    expect(list.map((t) => t.name)).toEqual(['admin_debug_dump', 'get_balance']);
    expect(c.reads).toEqual({ document: 0, navigator: 0 });
  });
});
