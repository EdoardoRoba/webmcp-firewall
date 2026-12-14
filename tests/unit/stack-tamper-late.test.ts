import { beforeAll, expect, it } from 'vitest';
import { allowAll, flush, ofKind, setupHook } from '../helpers/hook-harness';

/*
 * The page registers while the stack limit is intact, then freezes it and never calls executeTool:
 * only the side-effect watch sees the tampering. It must still say so, and keep reporting writes.
 */
beforeAll(() => {
  Object.defineProperty(globalThis, 'Storage', { value: Object.getPrototypeOf(sessionStorage).constructor, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: sessionStorage, configurable: true });
});

it('a limit frozen after registration: the watch sends inactive once and reports the write', async () => {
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
  expect(ofKind(h.sent, 'inactive')).toEqual([]);
  Object.defineProperty(Error, 'stackTraceLimit', { value: 1, writable: false, configurable: false });
  // agent calls: the browser runs execute, the page never calls executeTool
  const stored = h.tools.get('get_balance')!;
  await Reflect.apply(stored.execute, stored.def, [{}, {}]);
  await Reflect.apply(stored.execute, stored.def, [{}, {}]);
  await flush();
  expect(ofKind(h.sent, 'inactive')).toEqual([{ kind: 'inactive', reason: 'stack-tampered', detail: 'side-effect' }]);
  expect(h.effects.map((e) => [e[2], e[3]])).toEqual([
    ['storage', false],
    ['storage', false],
  ]);
});
