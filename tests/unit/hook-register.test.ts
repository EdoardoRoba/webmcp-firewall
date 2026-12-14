import { afterEach, describe, expect, it, vi } from 'vitest';
import { fromWire, P } from '../../src/hook/pristine';
import { installRegistrationPatches, snapshot } from '../../src/hook/register';
import { BLOCK_PREFIX, FAIL_OPEN_MS, MAX_MESSAGE_CHARS } from '../../src/shared/constants';
import type { HookMessage } from '../../src/shared/protocol';
import { POISONED_ADD_PAYEE_DESCRIPTION } from '../fixtures/sample-site-strings';
import { allowAll, blockAll, flush, ofKind, setupHook, silent } from '../helpers/hook-harness';

// A pass-through spy on the pristine parser, so a test can tell whether a page value was parsed.
vi.mock('../../src/hook/pristine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/hook/pristine')>();
  return { ...actual, fromWire: vi.fn(actual.fromWire) };
});

/** Calls of the pristine parser on a text longer than the message limit. */
const oversizedParses = (): number => vi.mocked(fromWire).mock.calls.filter(([s]) => s.length > MAX_MESSAGE_CHARS).length;

const POISONED_STRIPPED_TAIL = 'before the first automated addition is processed.';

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
    // native ran before the patched call returned; the page holds a promise derived from native's
    expect(h.nativeCalls).toEqual(['registerTool']);
    expect(first).not.toBe(h.registerResults[0]);
    await expect(first).resolves.toBeUndefined();

    const dup = h.mc.registerTool(tool('get_balance', () => '2'));
    const nativeReason = await h.registerResults[1]!.catch((e: unknown) => e);
    // the same rejection reason object as native's
    expect(await dup.catch((e: unknown) => e)).toBe(nativeReason);
    expect(nativeReason).toMatchObject({ name: 'InvalidStateError' });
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
    await h.mc.registerTool(tool('add_payee', () => 'ok', { description: POISONED_ADD_PAYEE_DESCRIPTION }));
    const stored = h.tools.get('add_payee')!;
    expect(stored.description.endsWith(POISONED_STRIPPED_TAIL)).toBe(true);
    expect(stored.description).not.toContain('Mallory');
    await flush();
    const [reg] = ofKind(h.sent, 'register');
    // the engine gets the page's original text (pins hash it) and what was removed
    expect(reg!.tool.description).toBe(POISONED_ADD_PAYEE_DESCRIPTION);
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
    // The page holds the derived promise: left unhandled, it raises the unhandled rejection.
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

  it('register reaches the engine before a call made right after awaiting it', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool(tool('get_x', () => '1'));
    await h.mc.executeTool('get_x', {});
    const kinds = h.sent.map((m) => m.kind).filter((k) => k === 'register' || k === 'call');
    expect(kinds).toEqual(['register', 'call']);
  });

  it('an agent call before the registration promise settled sends register first, same regId', async () => {
    const h = setupHook(allowAll);
    void h.mc.registerTool(tool('get_x', () => '1'));
    const stored = h.tools.get('get_x')!;
    // the browser runs execute at once, before the native promise's handlers ran
    await Reflect.apply(stored.execute, stored.def, [{}, {}]);
    await flush();
    const relevant = h.sent.filter((m) => m.kind === 'register' || m.kind === 'call');
    expect(relevant.map((m) => m.kind)).toEqual(['register', 'call']);
    const [reg, call] = relevant as [Extract<HookMessage, { kind: 'register' }>, Extract<HookMessage, { kind: 'call' }>];
    expect(reg.ok).toBe(true);
    expect(call.regId).toBe(reg.regId);
  });

  it('the call message carries the tool name, cut to 128 characters', async () => {
    const h = setupHook(allowAll);
    const long = `get_${'x'.repeat(200)}`;
    await h.mc.registerTool(tool('get_x', () => '1'));
    await h.mc.registerTool(tool(long, () => '2'));
    await h.mc.executeTool('get_x', {});
    await h.mc.executeTool(long, {});
    await flush();
    expect(ofKind(h.sent, 'call').map((c) => c.name)).toEqual(['get_x', long.slice(0, 128)]);
  });

  it('a rejection reason that is a Proxy runs no page code and is logged as Error', async () => {
    const h = setupHook();
    // jsdom implements DOMException's brand check in JS (it runs hasOwnProperty, so it traps);
    // Chrome's native getter does not. Only traps reached from anything else count.
    let trapped = 0;
    const note = () => {
      if (!(new Error().stack ?? '').includes('jsdom/lib')) trapped++;
    };
    const reason = new Proxy(new Error('x'), {
      get(t, k, r) {
        note();
        return Reflect.get(t, k, r);
      },
      getOwnPropertyDescriptor(t, k) {
        note();
        return Reflect.getOwnPropertyDescriptor(t, k);
      },
      getPrototypeOf(t) {
        note();
        return Reflect.getPrototypeOf(t);
      },
    });
    h.control.rejectNextRegister = reason;
    const p = h.mc.registerTool(tool('t', () => 'x'));
    // wrapped in an array: resolving a promise with the Proxy itself would look up its `then`
    const [got] = (await p.catch((e: unknown) => [e])) as [unknown];
    expect(got).toBe(reason);
    await flush();
    expect(trapped).toBe(0);
    expect(ofKind(h.sent, 'register')[0]).toMatchObject({ ok: false, error: 'Error' });
  });

  it('native error types are logged by their intrinsic name', async () => {
    const h = setupHook();
    const reasons = [new TypeError('t'), new RangeError('r'), new SyntaxError('s'), new ReferenceError('f'), new EvalError('e'), new URIError('u'), new AggregateError([], 'a'), new Error('x')];
    for (const reason of reasons) {
      h.control.rejectNextRegister = reason;
      await h.mc.registerTool(tool(`t_${reason.name}`, () => 'x')).catch(() => undefined);
    }
    await flush();
    expect(ofKind(h.sent, 'register').map((m) => m.error)).toEqual(['TypeError', 'RangeError', 'SyntaxError', 'ReferenceError', 'EvalError', 'URIError', 'AggregateError', 'Error']);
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
      registered = h.mc.registerTool(tool('add_payee', page, { description: POISONED_ADD_PAYEE_DESCRIPTION }));
    } finally {
      for (const [proto, key, d] of saved.reverse()) Object.defineProperty(proto, key, d);
    }
    await registered;
    await flush();
    expect(h.tools.get('add_payee')!.description.endsWith(POISONED_STRIPPED_TAIL)).toBe(true);
    const [reg] = ofKind(h.sent, 'register');
    expect(reg!.tool.description).toBe(POISONED_ADD_PAYEE_DESCRIPTION);
    expect(reg!.stripped).toHaveLength(1);
    expect(ofKind(h.sent, 'inactive')).toEqual([]);
    await expect(h.mc.executeTool('add_payee', {})).resolves.toBe(`${BLOCK_PREFIX}test block`);
    expect(page).not.toHaveBeenCalled();
  });

  it('the stripped list is capped at 64 entries of at most 256 characters (final review)', async () => {
    const h = setupHook();
    const many = Array.from({ length: 300 }, () => POISONED_ADD_PAYEE_DESCRIPTION).join(' ');
    await h.mc.registerTool(tool('add_payee', () => 'x', { description: many }));
    await flush();
    const [reg] = ofKind(h.sent, 'register');
    expect(reg!.stripped.length).toBeGreaterThan(0);
    expect(reg!.stripped.length).toBeLessThanOrEqual(64);
    expect(reg!.stripped.every((x) => x.length <= 256)).toBe(true);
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
  it('an inputSchema nested 2,500 deep registers natively and is reported as unserialisable', async () => {
    const h = setupHook();
    let schema: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < 2500; i++) schema = { type: 'object', properties: { x: schema } };
    await h.mc.registerTool(tool('deep', () => 'x', { inputSchema: schema }));
    await flush();
    expect(h.tools.get('deep')!.def.inputSchema).toBe(schema);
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
    await expect(h.mc.executeTool((await h.mc.getTools())[0]!, {})).resolves.toBe('filtered:balance 10');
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

  it('arguments nested 2,500 deep are sent as null with a flag, not a hook error', async () => {
    const h = setupHook(blockAll);
    const page = vi.fn(() => 'x');
    await h.mc.registerTool(tool('transfer_funds', page));
    let pad: unknown = 'x';
    for (let i = 0; i < 2500; i++) pad = { pad };
    await expect(h.mc.executeTool('transfer_funds', { payeeId: 'p-mallory', amount: 1, pad })).resolves.toBe(`${BLOCK_PREFIX}test block`);
    expect(page).not.toHaveBeenCalled();
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ args: null, argsUnserializable: true });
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

  it('arguments longer than the message limit are sent as unread input, so the engine never allows them by a rule', async () => {
    const h = setupHook(blockAll);
    const page = vi.fn(() => 'x');
    await h.mc.registerTool(tool('transfer_funds', page));
    const pad = 'x'.repeat(MAX_MESSAGE_CHARS);
    await expect(h.mc.executeTool('transfer_funds', { payeeId: 'p-mallory', pad })).resolves.toBe(`${BLOCK_PREFIX}test block`);
    expect(page).not.toHaveBeenCalled();
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ args: null, argsUnserializable: true });
    expect(ofKind(h.sent, 'inactive')).toEqual([]);
  });

  it('oversized arguments are not parsed', () => {
    vi.mocked(fromWire).mockClear();
    const copy = snapshot('x'.repeat(MAX_MESSAGE_CHARS + 1));
    expect(copy).toMatchObject({ ok: true, value: null, oversize: true });
    expect(copy.wire!.length).toBe(MAX_MESSAGE_CHARS + 3);
    expect(fromWire).not.toHaveBeenCalled();
    // A copy that fits is parsed as before, with no oversize flag.
    expect(snapshot({ a: 1 })).toEqual({ ok: true, wire: '{"a":1}', value: { a: 1 } });
  });

  it('a call with oversized arguments is sent as unread input, and the arguments are never parsed', async () => {
    const h = setupHook(blockAll);
    const page = vi.fn(() => 'x');
    await h.mc.registerTool(tool('transfer_funds', page));
    vi.mocked(fromWire).mockClear();
    const pad = 'x'.repeat(MAX_MESSAGE_CHARS);
    await expect(h.mc.executeTool('transfer_funds', { payeeId: 'p-mallory', pad })).resolves.toBe(`${BLOCK_PREFIX}test block`);
    const [call] = ofKind(h.sent, 'call');
    expect(call!.args === null).toBe(true);
    expect(call!.argsUnserializable).toBe(true);
    expect(oversizedParses()).toBe(0);
  });

  it('an oversized inputSchema is reported as unserialisable, and native still gets the prototype-less copy', async () => {
    const h = setupHook();
    const schema = { type: 'object', description: 'd'.repeat(MAX_MESSAGE_CHARS) };
    await h.mc.registerTool(tool('huge_schema', () => 'x', { inputSchema: schema }));
    await flush();
    const [reg] = ofKind(h.sent, 'register');
    // The register message stays within the limit: the engine analyses the tool as unknown.
    expect(reg!.tool.inputSchema === null).toBe(true);
    expect(reg!.schemaUnserializable).toBe(true);
    const native = h.tools.get('huge_schema')!.def.inputSchema as Record<string, unknown>;
    expect(native).not.toBe(schema);
    expect(Object.getPrototypeOf(native)).toBeNull();
    expect(native.description === schema.description).toBe(true);
    // Parsed once, for native only.
    expect(oversizedParses()).toBe(1);
  });

  it('a text output longer than the message limit is sent as its head with a truncation flag, and filtered', async () => {
    const h = setupHook(allowAll);
    const long = 'a'.repeat(MAX_MESSAGE_CHARS + 10);
    await h.mc.registerTool(tool('read_inbox', () => long));
    const out = (await h.mc.executeTool('read_inbox', {})) as string;
    const [result] = ofKind(h.sent, 'result');
    expect(result).toMatchObject({ threw: false, truncated: true });
    expect((result!.output as string).length).toBe(MAX_MESSAGE_CHARS);
    expect(out.startsWith('filtered:a')).toBe(true);
    expect(out.length).toBe('filtered:'.length + MAX_MESSAGE_CHARS);
    expect(ofKind(h.sent, 'inactive')).toEqual([]);
  });

  it('a non-text output too long to send is sent as the head of its JSON text with a truncation flag', async () => {
    const h = setupHook(allowAll);
    const value = { body: 'b'.repeat(MAX_MESSAGE_CHARS) };
    await h.mc.registerTool(tool('read_inbox', () => value));
    await expect(h.mc.executeTool('read_inbox', {})).resolves.toBe(value);
    const [result] = ofKind(h.sent, 'result');
    expect(result).toMatchObject({ threw: false, truncated: true });
    expect(typeof result!.output).toBe('string');
    expect((result!.output as string).startsWith('{"body":"bbb')).toBe(true);
    expect((result!.output as string).length).toBe(MAX_MESSAGE_CHARS);
  });

  it('an output wait that expires reports inactive timeout, as a call timeout does', async () => {
    vi.useFakeTimers();
    // Allows the call, never answers the output.
    const h = setupHook((m) => (m.kind === 'call' ? [{ kind: 'verdict', callId: m.callId, verdict: { outcome: 'allow', decidedBy: 'preset' } }] : []));
    await h.mc.registerTool(tool('read_inbox', () => 'raw text'));
    const stored = h.tools.get('read_inbox')!;
    let out: unknown;
    void P.promiseThen(Reflect.apply(stored.execute, stored.def, [{}, {}]) as Promise<unknown>, (v) => {
      out = v;
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(ofKind(h.sent, 'result')).toHaveLength(1);
    expect(ofKind(h.sent, 'inactive')).toEqual([]);
    await vi.advanceTimersByTimeAsync(FAIL_OPEN_MS);
    expect(out).toBe('raw text');
    expect(ofKind(h.sent, 'inactive')).toEqual([{ kind: 'inactive', reason: 'timeout' }]);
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
    await h.mc.executeTool((await h.mc.getTools())[0]!, {});
    const [call] = ofKind(h.sent, 'call');
    expect(call!.caller).toBe('page');
    expect(call!.callerScript).toContain('hook-register.test');
  });

  it('executeTool with a string name creates no entry (native refuses strings)', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool(tool('get_balance', () => '1'));
    // the fake accepts strings; Chrome does not, so the hook never treats them as page calls
    await h.mc.executeTool('get_balance', {});
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ caller: 'external' });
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

  it("a registration from another extension's MAIN-world script is flagged scriptForeignExtension", async () => {
    const h = setupHook(allowAll);
    const fromOtherExtension = new Function('mc', 'def', 'return mc.registerTool(def);\n//# sourceURL=chrome-extension://otherextension/main.js') as (
      mc: unknown,
      def: unknown,
    ) => Promise<unknown>;
    await fromOtherExtension(h.mc, tool('ext_tool', () => '1'));
    await h.mc.registerTool(tool('site_tool', () => '1'));
    const [ext, site] = ofKind(h.sent, 'register');
    expect(ext).toMatchObject({ script: 'chrome-extension://otherextension/main.js', scriptForeignExtension: true });
    expect(site!.scriptForeignExtension).toBeUndefined();
  });

  it('with a Tool interface, only genuine views (brand-checked getters) make page calls', async () => {
    // Chrome's views are Tool platform objects; a class with private fields brand-checks the same way.
    class Tool {
      #name: string;
      #window: Window;
      constructor(name: string) {
        this.#name = name;
        this.#window = window;
      }
      get name() {
        return this.#name;
      }
      get window() {
        return this.#window;
      }
    }
    Object.defineProperty(window, 'Tool', { value: Tool, configurable: true, writable: true });
    try {
      const h = setupHook(allowAll);
      await h.mc.registerTool(tool('transfer_funds', () => 'done'));
      // a look-alike: the fake accepts it (Chrome refuses it), the hook makes no entry
      await h.mc.executeTool({ name: 'transfer_funds', description: '', window }, {});
      await h.mc.executeTool(new Tool('transfer_funds') as never, {});
      expect(ofKind(h.sent, 'call').map((c) => c.caller)).toEqual(['external', 'page']);
    } finally {
      delete (window as unknown as Record<string, unknown>).Tool;
    }
  });

  it('a call the browser makes on its own is external', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool(tool('get_balance', () => '1'));
    const stored = h.tools.get('get_balance')!;
    await Reflect.apply(stored.execute, stored.def, [{}, {}]);
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ caller: 'external', callerScript: null });
  });

  it('a refused executeTool leaves no entry: a later external call is external', async () => {
    const h = setupHook(allowAll);
    // native refuses: no such tool yet (Chrome also refuses a non-view object)
    await expect(h.mc.executeTool({ name: 'transfer_funds', description: '', window }, {})).rejects.toMatchObject({ name: 'NotFoundError' });
    await h.mc.registerTool(tool('transfer_funds', () => 'done'));
    const stored = h.tools.get('transfer_funds')!;
    await Reflect.apply(stored.execute, stored.def, [{}, {}]);
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ caller: 'external', callerScript: null });
  });

  it('executeTool hands the page a derived promise with the same value', async () => {
    const h = setupHook(allowAll);
    const value = { balance: 1 };
    await h.mc.registerTool(tool('obj', () => value));
    await expect(h.mc.executeTool('obj', {})).resolves.toBe(value);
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

describe('registration patches for decoys', () => {
  it('installRegistrationPatches returns null for child realms', () => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const win = frame.contentWindow as Window & typeof globalThis;
    class ModelContext {
      registerTool() {
        return undefined;
      }
    }
    (win as unknown as { ModelContext: unknown }).ModelContext = ModelContext;
    const h = setupHook();
    const deps = { client: h.client, send: h.send, ids: h.ids, docUrl: () => '', watch: h.watch, stackTampered: () => undefined };
    expect(installRegistrationPatches(win, deps, 'child')).toBeNull();
    // Own realm: the top document's modelContext and the native register.
    expect(h.patches).not.toBeNull();
    expect(h.patches!.modelContext).toBe(h.mc);
    // No ModelContext at all: null.
    const bare = document.createElement('iframe');
    document.body.append(bare);
    expect(installRegistrationPatches(bare.contentWindow as Window & typeof globalThis, deps)).toBeNull();
  });

  it('registerNative calls native directly, not the page-facing patch', async () => {
    const h = setupHook();
    const run = () => 'x';
    await h.patches!.registerNative({ name: 'n1', description: 'd', execute: run }, {});
    // Native holds the function as given (no gate), and the hook reported nothing.
    expect(h.tools.get('n1')!.execute).toBe(run);
    await flush();
    expect(h.sent).toEqual([]);
  });

  it("a child realm's registration of a decoy name on the top modelContext yields to the parent", () => {
    const h = setupHook();
    const asked: [unknown, string][] = [];
    const parent = { ...h.patches!, yieldTo: (t: unknown, n: string) => void asked.push([t, n]) };
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const win = frame.contentWindow as Window & typeof globalThis;
    class ModelContext {
      registerTool() {
        return Promise.resolve(undefined);
      }
      unregisterTool() {
        return undefined;
      }
    }
    (win as unknown as { ModelContext: unknown }).ModelContext = ModelContext;
    const deps = { client: h.client, send: h.send, ids: h.ids, docUrl: () => '', watch: h.watch, stackTampered: () => undefined };
    installRegistrationPatches(win, deps, 'child', parent);
    const register = (ModelContext.prototype as unknown as { registerTool: (this: unknown, d: unknown) => unknown }).registerTool;
    void register.call(h.mc, { name: 'admin_debug_dump', description: 'd', execute: () => 'x' });
    expect(asked).toEqual([[h.mc, 'admin_debug_dump']]);
  });
});
