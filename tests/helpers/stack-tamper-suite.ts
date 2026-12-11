import { beforeAll, describe, expect, it } from 'vitest';
import { captureChecked, captureStack, ownPrefix } from '../../src/hook/attribution';
import { allowAll, flush, ofKind, setupHook } from './hook-harness';

/**
 * A page that freezes Error.stackTraceLimit at `limit`. The freeze cannot be undone, so each
 * limit has its own test file (vitest isolates files).
 */
export function stackTamperSuite(limit: number): void {
  beforeAll(() => {
    Object.defineProperty(globalThis, 'Storage', { value: Object.getPrototypeOf(sessionStorage).constructor, configurable: true, writable: true });
    Object.defineProperty(globalThis, 'localStorage', { value: sessionStorage, configurable: true });
    expect(ownPrefix()).not.toBe('');
    expect(captureChecked().tampered).toBe(false);
    Object.defineProperty(Error, 'stackTraceLimit', { value: limit, writable: false, configurable: false });
  });

  describe(`a page that freezes Error.stackTraceLimit at ${limit}`, () => {
    it('is detected', () => {
      expect(captureChecked().tampered).toBe(true);
      // Error.captureStackTrace obeys the same limit, so it is no way around it
      const o: { stack?: string } = {};
      Error.captureStackTrace(o);
      expect((o.stack ?? '').split('\n').length).toBeLessThanOrEqual(limit + 1);
      expect(captureStack().split('\n').length).toBeLessThanOrEqual(limit + 1);
    });

    it('page executeTool calls become external, registrations have no script, inactive is sent once', async () => {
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

    it('one read-only call in flight: a write is reported for it, unambiguous', async () => {
      const h = setupHook(allowAll, true);
      await h.mc.registerTool({
        name: 'get_balance',
        description: 'b',
        annotations: { readOnlyHint: true },
        execute: async () => {
          await new Promise((r) => setTimeout(r, 0));
          localStorage.setItem('k', 'v');
          return '1';
        },
      });
      await h.mc.executeTool((await h.mc.getTools())[0]!, {});
      expect(h.effects.map((e) => [e[2], e[3]])).toEqual([['storage', false]]);
    });

    it('two read-only calls in flight: a write is reported for both, ambiguous', async () => {
      const h = setupHook(allowAll, true);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      await h.mc.registerTool({ name: 'get_a', description: 'a', annotations: { readOnlyHint: true }, execute: async () => (await gate, 'a') });
      await h.mc.registerTool({
        name: 'get_b',
        description: 'b',
        annotations: { readOnlyHint: true },
        execute: async () => {
          await new Promise((r) => setTimeout(r, 0));
          localStorage.setItem('k', 'v');
          return 'b';
        },
      });
      const views = await h.mc.getTools();
      const a = h.mc.executeTool(views.find((v) => v.name === 'get_a')!, {});
      await h.mc.executeTool(views.find((v) => v.name === 'get_b')!, {});
      release();
      await a;
      expect(h.effects.map((e) => [e[2], e[3]])).toEqual([
        ['storage', true],
        ['storage', true],
      ]);
    });
  });
}
