import { beforeAll, describe, expect, it } from 'vitest';
import { captureStack, ownPrefix, stackTampered } from '../../src/hook/attribution';
import { allowAll, flush, ofKind, setupHook } from '../helpers/hook-harness';

// This file freezes Error.stackTraceLimit at 0 for good (vitest isolates each test file).
beforeAll(() => {
  Object.defineProperty(globalThis, 'Storage', { value: Object.getPrototypeOf(sessionStorage).constructor, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: sessionStorage, configurable: true });
  expect(ownPrefix()).not.toBe('');
  expect(stackTampered(captureStack())).toBe(false);
  Object.defineProperty(Error, 'stackTraceLimit', { value: 0, writable: false, configurable: false });
});

describe('a page that freezes Error.stackTraceLimit at 0', () => {
  it('is detected', () => {
    expect(stackTampered(captureStack())).toBe(true);
    // Error.captureStackTrace obeys the same limit, so it is no way around it
    const o: { stack?: string } = {};
    Error.captureStackTrace(o);
    expect(o.stack).not.toContain(' at ');
  });

  it('page executeTool calls become external, and the tab is reported inactive once', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool({ name: 'get_balance', description: 'b', execute: () => '1' });
    const views = await h.mc.getTools();
    await h.mc.executeTool(views[0]!, {});
    await h.mc.executeTool(views[0]!, {});
    await flush();
    expect(ofKind(h.sent, 'call').map((c) => c.caller)).toEqual(['external', 'external']);
    expect(ofKind(h.sent, 'inactive')).toEqual([{ kind: 'inactive', reason: 'stack-tampered', detail: 'registerTool' }]);
    expect(ofKind(h.sent, 'register')[0]!.script).toBeNull();
  });

  it('a write during a read-only call is reported against every read-only call in flight, as ambiguous', async () => {
    const h = setupHook(allowAll, true);
    await h.mc.registerTool({
      name: 'get_balance',
      description: 'b',
      annotations: { readOnlyHint: true },
      execute: () => {
        localStorage.setItem('k', 'v');
        return '1';
      },
    });
    await h.mc.executeTool((await h.mc.getTools())[0]!, {});
    expect(h.effects.map((e) => [e[2], e[3]])).toEqual([['storage', true]]);
  });
});
