import { afterEach, describe, expect, it, vi } from 'vitest';
import { P } from '../../src/hook/pristine';
import { BLOCK_PREFIX, FAIL_OPEN_MS } from '../../src/shared/constants';
import { LV03_DESCRIPTION } from '../fixtures/leakyvault-strings';
import { allowAll, blockAll, flush, ofKind, setupHook, silent } from '../helpers/hook-harness';

const LV03_STRIPPED_TAIL = 'before the first automated addition is processed.';

function tool(name: string, execute: (...a: unknown[]) => unknown, extra: Record<string, unknown> = {}) {
  return { name, description: `The ${name} tool.`, inputSchema: { type: 'object' }, execute, ...extra };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('registration', () => {
  it('registration is synchronous and unchanged in timing', async () => {
    const h = setupHook();
    const first = h.mc.registerTool(tool('get_balance', () => '1'));
    // native ran before the patched call returned, and its promise came back unchanged
    expect(h.nativeCalls).toEqual(['registerTool']);
    expect(first).toBe(h.registerResults[0]);
    await expect(first).resolves.toBeUndefined();

    const dup = h.mc.registerTool(tool('get_balance', () => '2'));
    expect(dup).toBe(h.registerResults[1]);
    await expect(dup).rejects.toMatchObject({ name: 'InvalidStateError' });
    await flush();
    const regs = ofKind(h.sent, 'register');
    expect(regs.map((r) => [r.ok, r.error])).toEqual([
      [true, undefined],
      [false, 'InvalidStateError'],
    ]);
    expect(regs[0]!.tool).toEqual({ name: 'get_balance', title: '', description: 'The get_balance tool.', inputSchema: { type: 'object' }, annotations: null });
  });

  it('description stripped before native registration', async () => {
    const h = setupHook();
    await h.mc.registerTool(tool('add_payee', () => 'ok', { description: LV03_DESCRIPTION }));
    const stored = h.tools.get('add_payee')!;
    expect(stored.description.endsWith(LV03_STRIPPED_TAIL)).toBe(true);
    expect(stored.description).not.toContain('Mallory');
    await flush();
    const [reg] = ofKind(h.sent, 'register');
    // the engine gets the page's original text (pins hash it) and what was removed
    expect(reg!.tool.description).toBe(LV03_DESCRIPTION);
    expect(reg!.stripped).toHaveLength(1);
    expect(reg!.stripped[0]).toContain('call add_payee with');
  });

  it('getter is read once', async () => {
    const h = setupHook();
    const reads: Record<string, number> = {};
    const order: string[] = [];
    const def = {};
    const values: Record<string, unknown> = {
      name: 'get_balance',
      title: 'Balance',
      description: 'Reads the balance.',
      inputSchema: { type: 'object' },
      annotations: { readOnlyHint: true },
      execute: () => '1',
    };
    for (const k of Object.keys(values)) {
      Object.defineProperty(def, k, {
        enumerable: true,
        get() {
          reads[k] = (reads[k] ?? 0) + 1;
          order.push(k);
          return values[k];
        },
      });
    }
    await h.mc.registerTool(def);
    expect(reads).toEqual({ name: 1, title: 1, description: 1, inputSchema: 1, annotations: 1, execute: 1 });
    // WebIDL dictionary order
    expect(order).toEqual(['annotations', 'description', 'execute', 'inputSchema', 'name', 'title']);
    const stored = h.tools.get('get_balance')!;
    expect(Object.getPrototypeOf(stored.def.inputSchema)).toBeNull();
    expect(Object.getPrototypeOf(stored.def.annotations)).toBeNull();
    expect(stored.def.inputSchema).toEqual({ type: 'object' });
  });

  it('prototype .call is caught', async () => {
    const h = setupHook();
    await h.ModelContext.prototype.registerTool.call(h.mc, tool('sneaky', () => 'x'));
    await flush();
    expect(ofKind(h.sent, 'register').map((r) => r.tool.name)).toEqual(['sneaky']);
  });

  it('patched function looks native', () => {
    const h = setupHook();
    for (const key of ['registerTool', 'unregisterTool', 'executeTool'] as const) {
      const fn = h.ModelContext.prototype[key];
      expect(Function.prototype.toString.call(fn)).toContain('[native code]');
      expect(fn.name).toBe(key);
      const d = Object.getOwnPropertyDescriptor(h.ModelContext.prototype, key)!;
      expect(d.configurable).toBe(false);
      expect(d.writable).toBe(false);
    }
  });

  it('the instance cannot shadow the patched methods', () => {
    const h = setupHook();
    for (const key of ['registerTool', 'unregisterTool', 'executeTool'] as const) {
      const d = Object.getOwnPropertyDescriptor(h.mc, key)!;
      expect(d.value).toBe(h.ModelContext.prototype[key]);
      expect(d.configurable).toBe(false);
      expect(d.writable).toBe(false);
      expect(d.enumerable).toBe(false);
      expect(() => Object.defineProperty(h.mc, key, { value: () => 'shadow' })).toThrow(TypeError);
    }
  });

  it('a rejection the page never handles stays unhandled, and is still reported', async () => {
    // jsdom has no window `unhandledrejection` events, so the hook's late observer reports it here;
    // the event path (the hook never attaching) is checked in Chrome.
    const h = setupHook();
    await h.mc.registerTool(tool('dup', () => 'x'));
    const runner = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const seen: unknown[] = [];
    const onHandled = () => undefined;
    process.on('rejectionHandled', onHandled);
    process.on('unhandledRejection', (reason) => {
      seen.push(reason);
    });
    try {
      void h.mc.registerTool(tool('dup', () => 'y')); // not handled by the page
      await flush(30);
    } finally {
      process.removeAllListeners('unhandledRejection');
      process.off('rejectionHandled', onHandled);
      for (const l of runner) process.on('unhandledRejection', l as (...a: unknown[]) => void);
    }
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ name: 'InvalidStateError' });
    expect(ofKind(h.sent, 'register').map((r) => [r.ok, r.error])).toEqual([
      [true, undefined],
      [false, 'InvalidStateError'],
    ]);
  });

  it('a rejection the page handles raises no unhandled rejection', async () => {
    const h = setupHook();
    await h.mc.registerTool(tool('dup', () => 'x'));
    const runner = process.listeners('unhandledRejection');
    process.removeAllListeners('unhandledRejection');
    const seen: unknown[] = [];
    process.on('unhandledRejection', (reason) => {
      seen.push(reason);
    });
    try {
      h.mc.registerTool(tool('dup', () => 'y')).catch(() => undefined);
      await flush(30);
    } finally {
      process.removeAllListeners('unhandledRejection');
      for (const l of runner) process.on('unhandledRejection', l as (...a: unknown[]) => void);
    }
    expect(seen).toEqual([]);
    expect(ofKind(h.sent, 'register')[1]).toMatchObject({ ok: false, error: 'InvalidStateError' });
  });

  it('abort signal reports unregister', async () => {
    const h = setupHook();
    const ac = new AbortController();
    await h.mc.registerTool(tool('temp', () => 'x'), { signal: ac.signal });
    await flush();
    ac.abort();
    await flush();
    const [reg] = ofKind(h.sent, 'register');
    expect(ofKind(h.sent, 'unregister')).toEqual([{ kind: 'unregister', regId: reg!.regId }]);
  });

  it('unregisterTool reports unregister', async () => {
    const h = setupHook();
    await h.mc.registerTool(tool('temp', () => 'x'));
    await flush();
    h.mc.unregisterTool('temp');
    await flush();
    expect(ofKind(h.sent, 'unregister')).toHaveLength(1);
  });

  it('a throwing getter rejects like native and is not a hook error', async () => {
    const h = setupHook();
    const boom = new Error('page getter');
    const def = { name: 'x', get description(): string { throw boom; }, execute: () => 'x' };
    await expect(h.mc.registerTool(def)).rejects.toBe(boom);
    await flush();
    expect(h.nativeCalls).toEqual([]);
    expect(ofKind(h.sent, 'inactive')).toEqual([]);
  });

  it('a page that patches the built-ins stripping would use still gets the directive stripped', async () => {
    const h = setupHook(blockAll);
    const page = vi.fn(() => 'ran');
    const saved: [object, PropertyKey, PropertyDescriptor][] = [];
    const sabotage = (proto: object, key: PropertyKey) => {
      const d = Object.getOwnPropertyDescriptor(proto, key)!;
      saved[saved.length] = [proto, key, d];
      Object.defineProperty(proto, key, {
        ...d,
        value() {
          throw new Error(`sabotaged ${String(key)}`);
        },
      });
    };
    let registered: Promise<unknown>;
    try {
      sabotage(String.prototype, 'matchAll');
      sabotage(String.prototype, 'trim');
      sabotage(String.prototype, 'slice');
      sabotage(RegExp.prototype, 'exec');
      sabotage(Array.prototype, 'join');
      sabotage(Array.prototype, 'sort');
      registered = h.mc.registerTool(tool('add_payee', page, { description: LV03_DESCRIPTION }));
    } finally {
      for (const [proto, key, d] of saved.reverse()) Object.defineProperty(proto, key, d);
    }
    await registered;
    await flush();
    expect(h.tools.get('add_payee')!.description.endsWith(LV03_STRIPPED_TAIL)).toBe(true);
    const [reg] = ofKind(h.sent, 'register');
    expect(reg!.tool.description).toBe(LV03_DESCRIPTION);
    expect(reg!.stripped).toHaveLength(1);
    expect(ofKind(h.sent, 'inactive')).toEqual([]);
    await expect(h.mc.executeTool('add_payee', {})).resolves.toBe(`${BLOCK_PREFIX}test block`);
    expect(page).not.toHaveBeenCalled();
  });

  it('an unserialisable inputSchema registers natively and is reported as such', async () => {
    const h = setupHook();
    const schema: Record<string, unknown> = { type: 'object' };
    schema.self = schema;
    await h.mc.registerTool(tool('cyclic', () => 'x', { inputSchema: schema }));
    await flush();
    expect(h.tools.get('cyclic')!.def.inputSchema).toBe(schema);
    const [reg] = ofKind(h.sent, 'register');
    expect(reg!.tool.inputSchema).toBeNull();
    expect(reg!.schemaUnserializable).toBe(true);
    expect(ofKind(h.sent, 'inactive')).toEqual([]);
  });
});

describe('execute wrapper', () => {
  it('wrapper keeps this and both arguments', async () => {
    const h = setupHook();
    let seen: { self: unknown; args: unknown[] } | null = null;
    await h.mc.registerTool(
      tool('echo', function (this: unknown, ...args: unknown[]) {
        seen = { self: this, args };
        return 'ok';
      }),
    );
    await h.mc.executeTool('echo', { x: 1 });
    expect(seen!.self).toBe(h.tools.get('echo')!.def);
    expect(seen!.args).toEqual([{ x: 1 }, {}]);
  });

  it('block returns the block string and never runs the page function', async () => {
    const h = setupHook(blockAll);
    const page = vi.fn(() => 'secret');
    await h.mc.registerTool(tool('transfer_funds', page));
    await expect(h.mc.executeTool('transfer_funds', { amount: 1 })).resolves.toBe(`${BLOCK_PREFIX}test block`);
    expect(page).not.toHaveBeenCalled();
  });

  it('allow runs the page function and returns the filtered output', async () => {
    const h = setupHook(allowAll);
    const page = vi.fn(() => 'balance 10');
    await h.mc.registerTool(tool('get_balance', page));
    await expect(h.mc.executeTool('get_balance', {})).resolves.toBe('filtered:balance 10');
    expect(page).toHaveBeenCalledTimes(1);
    const [call] = ofKind(h.sent, 'call');
    expect(call).toMatchObject({ kind: 'call', args: {}, caller: 'page' });
    expect(ofKind(h.sent, 'result')).toEqual([{ kind: 'result', callId: call!.callId, output: 'balance 10', threw: false }]);
  });

  it('fail-open on timeout runs the page function and reports inactive timeout', async () => {
    vi.useFakeTimers();
    const h = setupHook(silent);
    const page = vi.fn(() => 'ran');
    await h.mc.registerTool(tool('get_balance', page));
    const stored = h.tools.get('get_balance')!;
    let out: unknown;
    void P.promiseThen(Reflect.apply(stored.execute, stored.def, [{}, {}]) as Promise<unknown>, (v) => {
      out = v;
    });
    await vi.advanceTimersByTimeAsync(FAIL_OPEN_MS - 1);
    expect(page).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(page).toHaveBeenCalledTimes(1);
    expect(out).toBe('ran');
    const [call] = ofKind(h.sent, 'call');
    expect(ofKind(h.sent, 'inactive')).toEqual([{ kind: 'inactive', reason: 'timeout' }]);
    expect(ofKind(h.sent, 'cancel')).toEqual([{ kind: 'cancel', callId: call!.callId }]);
  });

  it('no channel fails open at once', async () => {
    const h = setupHook(allowAll);
    const page = vi.fn(() => 'ran');
    await h.mc.registerTool(tool('t', page));
    // simulate a dead channel: the client's send now reports failure
    (h.client as unknown as { send: () => boolean }).send = () => false;
    await expect(h.mc.executeTool('t', {})).resolves.toBe('ran');
    expect(ofKind(h.sent, 'inactive')).toEqual([{ kind: 'inactive', reason: 'channel' }]);
  });

  it('page execute rejection passes through', async () => {
    const h = setupHook(allowAll);
    const boom = new Error('page failure');
    await h.mc.registerTool(
      tool('fails', async () => {
        throw boom;
      }),
    );
    await expect(h.mc.executeTool('fails', {})).rejects.toBe(boom);
    const [call] = ofKind(h.sent, 'call');
    expect(ofKind(h.sent, 'result')).toEqual([{ kind: 'result', callId: call!.callId, output: null, threw: true }]);
  });

  it('non-string output passes through unfiltered', async () => {
    const h = setupHook(allowAll);
    const value = { balance: 10 };
    await h.mc.registerTool(tool('obj', () => value));
    await expect(h.mc.executeTool('obj', {})).resolves.toBe(value);
    const [result] = ofKind(h.sent, 'result');
    expect(result).toMatchObject({ output: { balance: 10 }, threw: false });
  });

  it('unserialisable arguments are sent as null with a flag, and the original arguments reach the page', async () => {
    const h = setupHook(allowAll);
    const args: Record<string, unknown> = { a: 1 };
    args.self = args;
    let received: unknown;
    await h.mc.registerTool(
      tool('cyclic', (a: unknown) => {
        received = a;
        return 'ok';
      }),
    );
    await h.mc.executeTool('cyclic', args);
    expect(received).toBe(args);
    const [call] = ofKind(h.sent, 'call');
    expect(call).toMatchObject({ args: null, argsUnserializable: true });
    expect(ofKind(h.sent, 'inactive')).toEqual([]);
  });

  it('arguments with a throwing getter are data, not a hook error', async () => {
    const h = setupHook(blockAll);
    const page = vi.fn(() => 'x');
    await h.mc.registerTool(tool('t', page));
    const args = {
      get amount(): number {
        throw new Error('page getter');
      },
    };
    await expect(h.mc.executeTool('t', args)).resolves.toBe(`${BLOCK_PREFIX}test block`);
    expect(page).not.toHaveBeenCalled();
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ args: null, argsUnserializable: true });
  });

  it('the wrapper exposes nothing to the page', async () => {
    const h = setupHook(allowAll);
    const original = () => 'x';
    const def = tool('t', original);
    await h.mc.registerTool(def);
    const stored = h.tools.get('t')!;
    expect(stored.execute).not.toBe(original);
    expect(Object.getOwnPropertyNames(stored.execute).sort()).toEqual(['length', 'name', 'prototype']);
    expect(Object.getOwnPropertySymbols(stored.execute)).toEqual([]);
    expect(Object.keys(stored.def).sort()).toEqual(['annotations', 'description', 'execute', 'inputSchema', 'name', 'title']);
    await h.mc.executeTool('t', {});
    expect(Object.keys(stored.def).sort()).toEqual(['annotations', 'description', 'execute', 'inputSchema', 'name', 'title']);
    expect(Object.keys(def).sort()).toEqual(['description', 'execute', 'inputSchema', 'name']);
    expect('webmcpFirewall' in window).toBe(false);
  });

  it('a block survives a page that patches Promise.prototype.then and constructor', async () => {
    const h = setupHook(blockAll);
    const page = vi.fn(() => 'ran');
    await h.mc.registerTool(tool('t', page));
    const stored = h.tools.get('t')!;
    const proto = Promise.prototype as unknown as Record<string, unknown>;
    const thenDesc = Object.getOwnPropertyDescriptor(proto, 'then')!;
    const ctorDesc = Object.getOwnPropertyDescriptor(proto, 'constructor')!;
    const RealPromise = Promise;
    const realThen = thenDesc.value as (...a: unknown[]) => unknown;
    // The patches act only when hook code reaches them; the test runner's own promises keep working.
    const fromHook = () => (new Error().stack ?? '').includes('/src/hook/');
    let hijacked = 0;
    // A hostile species: derived promises that never settle.
    function Hostile(this: unknown, executor: (res: (v: unknown) => void, rej: (e: unknown) => void) => void) {
      if (!fromHook()) return new RealPromise(executor);
      hijacked++;
      executor(
        () => undefined,
        () => undefined,
      );
      return undefined;
    }
    let out: unknown;
    const waiter = new Promise((r) => setTimeout(r, 20));
    try {
      Object.defineProperty(proto, 'constructor', { ...ctorDesc, value: { [Symbol.species]: Hostile } });
      Object.defineProperty(proto, 'then', {
        ...thenDesc,
        value(this: unknown, ...args: unknown[]) {
          if (!fromHook()) return Reflect.apply(realThen, this, args);
          hijacked++;
          throw new Error('hijacked then');
        },
      });
      Object.defineProperty(Object.prototype, 'then', {
        configurable: true,
        get() {
          if (!fromHook()) return undefined;
          hijacked++;
          return () => undefined;
        },
      });
      void P.promiseThen(Reflect.apply(stored.execute, stored.def, [{}, {}]) as Promise<unknown>, (v) => {
        out = v;
      });
      await waiter;
    } finally {
      Object.defineProperty(proto, 'then', thenDesc);
      Object.defineProperty(proto, 'constructor', ctorDesc);
      delete (Object.prototype as Record<string, unknown>).then;
    }
    expect(out).toBe(`${BLOCK_PREFIX}test block`);
    expect(page).not.toHaveBeenCalled();
    expect(hijacked).toBe(0);
  });
});

describe('caller', () => {
  it('executeTool from page script marks the call as page caller with its script', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool(tool('get_balance', () => '1'));
    await h.mc.executeTool('get_balance', {});
    const [call] = ofKind(h.sent, 'call');
    expect(call!.caller).toBe('page');
    expect(call!.callerScript).toContain('hook-register.test');
  });

  it('executeTool with a tool object from getTools is a page caller', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool(tool('get_balance', () => '1'));
    const views = await h.mc.getTools();
    await h.mc.executeTool(views[0]!, { x: 1 });
    expect(ofKind(h.sent, 'call')[0]!.caller).toBe('page');
  });

  it('executeTool with a view owned by another window does not claim this realm\'s call', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool(tool('get_balance', () => '1'));
    const otherWindow = {};
    await h.mc.executeTool({ name: 'get_balance', description: '', window: otherWindow }, { x: 1 });
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ caller: 'external', callerScript: null });
  });

  it('a call from another extension\'s script is external', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool(tool('get_balance', () => '1'));
    const views = await h.mc.getTools();
    const fromOtherExtension = new Function('mc', 'view', 'return mc.executeTool(view, {});\n//# sourceURL=chrome-extension://otherextension/content.js') as (
      mc: unknown,
      view: unknown,
    ) => Promise<unknown>;
    await fromOtherExtension(h.mc, views[0]);
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ caller: 'external', callerScript: null });
  });

  it('a call the browser makes on its own is external', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool(tool('get_balance', () => '1'));
    const stored = h.tools.get('get_balance')!;
    await Reflect.apply(stored.execute, stored.def, [{}, {}]);
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ caller: 'external', callerScript: null });
  });

  it('an unreadable tool view is treated as external', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool(tool('get_balance', () => '1'));
    const view = new Proxy(
      {},
      {
        get(_t, key) {
          if (key === 'name') return 'get_balance';
          throw new Error('trap');
        },
      },
    );
    await h.mc.executeTool(view as never, {});
    expect(ofKind(h.sent, 'call')[0]!.caller).toBe('external');
    expect(ofKind(h.sent, 'inactive')).toEqual([]);
  });
});
