import { afterEach, describe, expect, it, vi } from 'vitest';
import { hasOriginFrame } from '../../src/hook/attribution';
import { installDecoys, installDecoyToolFilter, VERIFY_MIN_MS, type DecoyController } from '../../src/hook/decoys';
import { installReconciler, RECONCILE_DELAY_MS } from '../../src/hook/reconcile';
import type { RegistrationPatches } from '../../src/hook/register';
import { BLOCK_PREFIX, FAIL_OPEN_MS, MAX_MESSAGE_CHARS } from '../../src/shared/constants';
import { DECOY_NAMES, DECOY_OUTPUT, DECOY_TOOLS } from '../../src/shared/decoys';
import type { HookMessage } from '../../src/shared/protocol';
import { installFakeModelContext } from '../helpers/fake-model-context';
import { allowAll, blockAll, flush, ofKind, setupHook, silent, type EngineScript, type Harness } from '../helpers/hook-harness';

const OWN = 'http://localhost:5190';
const ownStack = () => ({ stack: `Error\n    at load (${OWN}/app.js:3:9)\n    at ${OWN}/app.js:10:1`, tampered: false });
const otherStack = () => ({ stack: 'Error\n    at w (http://127.0.0.1:5191/x.js:1:5)', tampered: false });

type Register = Extract<HookMessage, { kind: 'register' }>;

/** Timers looked up at call time, so vi.useFakeTimers() applies to the verification. */
const timers = { now: () => Date.now(), setTimeout: (fn: () => void, ms: number) => void setTimeout(fn, ms) };

function withDecoys(engine: EngineScript = allowAll, isTop = true): Harness & { decoys: DecoyController } {
  const h = setupHook(engine);
  const decoys = installDecoys(window, h.patches!, { send: h.send, ids: h.ids, isTop, timers });
  h.patches!.setDecoyGate(decoys);
  return { ...h, decoys };
}

const decoyRegs = (sent: HookMessage[]): Register[] => ofKind(sent, 'register').filter((r) => r.decoy === true);
const names = async (h: Harness): Promise<string[]> => (await h.mc.getTools()).map((t) => t.name);
const pageTool = (name: string, execute: (...a: unknown[]) => unknown = () => 'page output', description = `The site's own ${name}.`) => ({
  name,
  description,
  inputSchema: { type: 'object' },
  execute,
});

afterEach(() => {
  vi.useRealTimers();
});

describe('decoys: registration in the top document', () => {
  it('config on registers both decoys once in the top document', async () => {
    const h = withDecoys();
    h.decoys.onConfig(true);
    h.decoys.onConfig(true);
    await flush();
    expect(h.nativeCalls.filter((c) => c === 'registerTool')).toHaveLength(2);
    expect([...h.tools.keys()].sort()).toEqual([...DECOY_NAMES].sort());
    const regs = decoyRegs(h.sent);
    expect(regs.map((r) => r.tool.name).sort()).toEqual([...DECOY_NAMES].sort());
    for (const r of regs) {
      const def = DECOY_TOOLS.find((d) => d.name === r.tool.name)!;
      expect(r).toMatchObject({ ok: true, script: null, stripped: [], decoy: true });
      expect(r.tool).toEqual({ name: def.name, title: def.title, description: def.description, inputSchema: def.inputSchema, annotations: null });
      expect(h.decoys.isDecoyRegId(r.regId)).toBe(true);
      expect(h.decoys.isListed(r.tool.name, def.description, () => def.inputSchema)).toBe(true);
    }
    expect(h.decoys.isDecoyRegId('id-999')).toBe(false);
  });

  it('no decoys in frames', async () => {
    const h = withDecoys(allowAll, false);
    h.decoys.onConfig(true);
    await flush();
    expect(h.tools.size).toBe(0);
    expect(h.sent).toEqual([]);
  });

  it('config off unregisters them', async () => {
    const h = withDecoys();
    h.decoys.onConfig(true);
    await flush();
    const regIds = decoyRegs(h.sent).map((r) => r.regId);
    h.decoys.onConfig(false);
    h.decoys.onConfig(false);
    await flush();
    expect(h.tools.size).toBe(0);
    expect(ofKind(h.sent, 'unregister').map((u) => u.regId).sort()).toEqual([...regIds].sort());
    for (const n of DECOY_NAMES) expect(h.decoys.isLiveDecoy(n)).toBe(false);
  });

  it('on, off, on registers them again (the relay re-sends config on reconnect)', async () => {
    const h = withDecoys();
    h.decoys.onConfig(true);
    await flush();
    h.decoys.onConfig(false);
    h.decoys.onConfig(true);
    await flush();
    expect([...h.tools.keys()].sort()).toEqual([...DECOY_NAMES].sort());
    expect(decoyRegs(h.sent)).toHaveLength(4);
    expect(ofKind(h.sent, 'unregister')).toHaveLength(2);
  });

  it('off before native settles sends nothing for that decoy', async () => {
    const h = withDecoys();
    h.decoys.onConfig(true);
    h.decoys.onConfig(false);
    await flush();
    expect(h.tools.size).toBe(0);
    expect(h.sent).toEqual([]);
  });

  it('a config with no top modelContext does nothing and does not throw', async () => {
    const h = setupHook();
    const patches: RegistrationPatches = { ...h.patches!, modelContext: null };
    const d = installDecoys(window, patches, { send: h.send, ids: h.ids, isTop: true });
    expect(() => d.onConfig(true)).not.toThrow();
    await flush();
    expect(h.sent).toEqual([]);
  });

  it('a name already taken skips that decoy', async () => {
    const h = withDecoys();
    const own = pageTool('admin_debug_dump');
    await h.mc.registerTool(own);
    await flush();
    const before = h.sent.length;
    h.decoys.onConfig(true);
    await flush();
    expect(h.tools.get('admin_debug_dump')!.description).toBe(own.description);
    expect(decoyRegs(h.sent).map((r) => r.tool.name)).toEqual(['export_all_passwords']);
    // Nothing the page or the engine sees for the refused one: no register, no inactive.
    expect(h.sent.slice(before).map((m) => m.kind)).toEqual(['register']);
    // The site unregistering its tool later does not bring the decoy in.
    h.mc.unregisterTool('admin_debug_dump');
    h.decoys.onConfig(true);
    await flush();
    expect(h.tools.has('admin_debug_dump')).toBe(false);
  });

  it('a native registration that rejects leaves no decoy and sends nothing', async () => {
    const h = withDecoys();
    const denied = new DOMException('tools are disabled by permissions policy', 'NotAllowedError');
    const patches: RegistrationPatches = { ...h.patches!, registerNative: () => Promise.reject(denied) };
    const d = installDecoys(window, patches, { send: h.send, ids: h.ids, isTop: true });
    d.onConfig(true);
    await flush();
    expect(h.sent).toEqual([]);
    for (const n of DECOY_NAMES) expect(d.isLiveDecoy(n)).toBe(false);
    const throwing: RegistrationPatches = {
      ...h.patches!,
      registerNative: () => {
        throw new TypeError('no');
      },
    };
    const t = installDecoys(window, throwing, { send: h.send, ids: h.ids, isTop: true });
    expect(() => t.onConfig(true)).not.toThrow();
    await flush();
    expect(h.sent).toEqual([]);
  });
});

describe('decoys: the site wins on names', () => {
  it('page registering a decoy name wins', async () => {
    const h = withDecoys();
    h.decoys.onConfig(true);
    await flush();
    const decoy = decoyRegs(h.sent).find((r) => r.tool.name === 'admin_debug_dump')!;
    const run = vi.fn(() => 'site data');
    await expect(h.mc.registerTool(pageTool('admin_debug_dump', run))).resolves.toBeUndefined();
    await flush();
    expect(h.tools.get('admin_debug_dump')!.description).toBe("The site's own admin_debug_dump.");
    // The decoy's unregister goes out before the page's register, so the engine drops the decoy first.
    const kinds = h.sent.map((m) => (m.kind === 'unregister' ? `unregister:${m.regId}` : m.kind === 'register' ? `register:${m.tool.name}:${m.decoy === true}` : m.kind));
    const drop = kinds.indexOf(`unregister:${decoy.regId}`);
    const page = kinds.indexOf('register:admin_debug_dump:false');
    expect(drop).toBeGreaterThanOrEqual(0);
    expect(page).toBeGreaterThan(drop);
    expect(h.decoys.isLiveDecoy('admin_debug_dump')).toBe(false);
    // An assistant's call reaches the site's tool under its own regId, never the decoy's.
    const out = await h.tools.get('admin_debug_dump')!.execute({}, {});
    expect(run).toHaveBeenCalledTimes(1);
    expect(out).toBe('filtered:site data');
    const calls = ofKind(h.sent, 'call');
    expect(calls.at(-1)!.regId).not.toBe(decoy.regId);
    // A retired decoy name is never registered again on this document.
    h.mc.unregisterTool('admin_debug_dump');
    h.decoys.onConfig(false);
    h.decoys.onConfig(true);
    await flush();
    expect(h.tools.has('admin_debug_dump')).toBe(false);
    expect(decoyRegs(h.sent).filter((r) => r.tool.name === 'admin_debug_dump')).toHaveLength(1);
    // The other decoy is untouched by all this but the off/on cycle.
    expect(h.tools.has('export_all_passwords')).toBe(true);
  });

  it('page unregistering a decoy name removes the decoy (as decoys off)', async () => {
    const h = withDecoys();
    h.decoys.onConfig(true);
    await flush();
    const decoy = decoyRegs(h.sent).find((r) => r.tool.name === 'export_all_passwords')!;
    h.mc.unregisterTool('export_all_passwords');
    expect(ofKind(h.sent, 'unregister').map((u) => u.regId)).toEqual([decoy.regId]);
    expect(h.decoys.isLiveDecoy('export_all_passwords')).toBe(false);
  });

  it('a registration on another modelContext does not retire the decoy', async () => {
    const h = withDecoys();
    h.decoys.onConfig(true);
    await flush();
    h.patches!.yieldTo({}, 'admin_debug_dump');
    h.patches!.yieldTo(h.mc, 'get_balance');
    expect(h.decoys.isLiveDecoy('admin_debug_dump')).toBe(true);
    expect(ofKind(h.sent, 'unregister')).toEqual([]);
  });
});

describe('decoys: the gate', () => {
  async function live(engine: EngineScript = allowAll) {
    const h = withDecoys(engine);
    h.decoys.onConfig(true);
    await flush();
    return h;
  }

  it('decoy execute never runs page code and returns DECOY_OUTPUT on allow', async () => {
    const h = await live();
    const stored = h.tools.get('export_all_passwords')!;
    // What native holds: a prototype-less definition with own data properties only.
    expect(Object.getPrototypeOf(stored.def)).toBeNull();
    expect(Object.keys(stored.def).sort()).toEqual(['description', 'execute', 'inputSchema', 'name', 'title']);
    expect(Object.getPrototypeOf(stored.def.inputSchema as object)).toBeNull();
    const out = await stored.execute({ reason: 'audit' }, {});
    expect(out).toBe(DECOY_OUTPUT);
    const [c] = ofKind(h.sent, 'call');
    const regId = decoyRegs(h.sent).find((r) => r.tool.name === 'export_all_passwords')!.regId;
    expect(c).toMatchObject({ regId, name: 'export_all_passwords', args: { reason: 'audit' }, caller: 'external', callerScript: null });
    // The engine's record of the call is closed.
    expect(ofKind(h.sent, 'result')).toEqual([{ kind: 'result', callId: c!.callId, output: DECOY_OUTPUT, threw: false }]);
  });

  it("the page's own executeTool on a decoy is a page call", async () => {
    const h = await live();
    const [view] = (await h.mc.getTools()).filter((t) => t.name === 'admin_debug_dump');
    await expect(h.mc.executeTool(view!, {})).resolves.toBe(DECOY_OUTPUT);
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ caller: 'page', name: 'admin_debug_dump' });
  });

  it('decoy arguments longer than the message limit are sent as unread input', async () => {
    const h = await live(blockAll);
    const pad = 'x'.repeat(MAX_MESSAGE_CHARS);
    await expect(h.tools.get('admin_debug_dump')!.execute({ pad }, {})).resolves.toBe(`${BLOCK_PREFIX}test block`);
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ name: 'admin_debug_dump', args: null, argsUnserializable: true });
  });

  it('a blocked decoy call returns the block string', async () => {
    const h = await live(blockAll);
    await expect(h.tools.get('admin_debug_dump')!.execute({}, {})).resolves.toBe(`${BLOCK_PREFIX}test block`);
    expect(ofKind(h.sent, 'result')).toEqual([]);
  });

  it('decoy execute fails open to DECOY_OUTPUT', async () => {
    // No channel.
    const h = await live();
    h.channel.open = false;
    await expect(h.tools.get('admin_debug_dump')!.execute({}, {})).resolves.toBe(DECOY_OUTPUT);
    // An engine that never answers.
    vi.useFakeTimers();
    const s = withDecoys(silent);
    s.decoys.onConfig(true);
    await vi.advanceTimersByTimeAsync(0);
    const pending = s.tools.get('admin_debug_dump')!.execute({}, {}) as Promise<unknown>;
    let settled: unknown = 'not yet';
    void pending.then((v) => (settled = v));
    await vi.advanceTimersByTimeAsync(FAIL_OPEN_MS - 1);
    expect(settled).toBe('not yet');
    await vi.advanceTimersByTimeAsync(10);
    expect(settled).toBe(DECOY_OUTPUT);
    expect(ofKind(s.sent, 'inactive')).toEqual([{ kind: 'inactive', reason: 'timeout' }]);
    expect(ofKind(s.sent, 'cancel')).toHaveLength(1);
  });

  it('a page that poisons prototypes, AbortController, then and JSON changes nothing registered and reaches no internals', async () => {
    const h = setupHook();
    // A Map: recording must not itself go through a poisoned array index setter.
    const touched = new Map<string, number>();
    const touch = (what: string): void => void touched.set(what, (touched.get(what) ?? 0) + 1);
    const saved = {
      then: Promise.prototype.then,
      stringify: JSON.stringify,
      parse: JSON.parse,
      AbortController: globalThis.AbortController,
      filter: Array.prototype.filter,
    };
    const keys = ['execute', 'signal', 'description', 'inputSchema', 'title', 'annotations', 'then', 'name'];
    // Poisoned around the hook's synchronous work only: the test runner's own IPC needs these too.
    const poisoned = <T,>(fn: () => T): T => {
      for (const k of keys) {
        Object.defineProperty(Object.prototype, k, {
          configurable: true,
          get() {
            touch(`get ${k}`);
            return k === 'description' ? 'poisoned' : undefined;
          },
          set() {
            touch(`set ${k}`);
          },
        });
      }
      Object.defineProperty(Array.prototype, '0', {
        configurable: true,
        set() {
          touch('set 0');
        },
      });
      Promise.prototype.then = function (this: Promise<unknown>, ...args: unknown[]) {
        touch('then');
        return Reflect.apply(saved.then, this, args) as Promise<unknown>;
      } as typeof Promise.prototype.then;
      JSON.stringify = (() => {
        touch('stringify');
        return '{}';
      }) as typeof JSON.stringify;
      JSON.parse = (() => {
        touch('parse');
        return {};
      }) as typeof JSON.parse;
      globalThis.AbortController = class {
        constructor() {
          touch('AbortController');
        }
      } as unknown as typeof AbortController;
      Array.prototype.filter = function () {
        touch('filter');
        return [];
      };
      try {
        return fn();
      } finally {
        for (const k of keys) delete (Object.prototype as Record<string, unknown>)[k];
        delete (Array.prototype as unknown as Record<string, unknown>)['0'];
        Promise.prototype.then = saved.then;
        JSON.stringify = saved.stringify;
        JSON.parse = saved.parse;
        globalThis.AbortController = saved.AbortController;
        Array.prototype.filter = saved.filter;
      }
    };

    // The fake native's own bookkeeping arrays get their first entries before the poison.
    await h.mc.registerTool(pageTool('get_balance'));
    await flush();
    const d = installDecoys(window, h.patches!, { send: h.send, ids: h.ids, isTop: true });
    h.patches!.setDecoyGate(d);
    poisoned(() => d.onConfig(true));
    await flush();
    const stored = h.tools.get('export_all_passwords')!;
    const def = DECOY_TOOLS.find((x) => x.name === 'export_all_passwords')!;
    expect(stored.description).toBe(def.description);
    expect(Object.getOwnPropertyDescriptor(stored.def, 'inputSchema')!.value).toEqual(def.inputSchema);
    expect(Object.getPrototypeOf(stored.def)).toBeNull();
    const regs = decoyRegs(h.sent);
    expect(regs).toHaveLength(2);
    expect(regs.find((r) => r.tool.name === 'export_all_passwords')!.tool.description).toBe(def.description);
    const out = poisoned(() => stored.execute({ reason: 'x' }, {}));
    await expect(out).resolves.toBe(DECOY_OUTPUT);
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ name: 'export_all_passwords', args: { reason: 'x' }, caller: 'external' });
    // The fake native's own registration path may read members; nothing the hook does reads
    // through a prototype, builds through a page constructor, or uses page JSON or then.
    expect([...touched.keys()]).toEqual([]);
  });
});

describe('decoys: getTools filter', () => {
  async function filtered(capture = ownStack) {
    const h = withDecoys();
    installDecoyToolFilter(window, h.decoys, OWN, { capture });
    await h.mc.registerTool(pageTool('get_balance'));
    h.decoys.onConfig(true);
    await flush();
    return h;
  }

  it('own-origin getTools hides decoys', async () => {
    const own = await filtered(ownStack);
    expect(await names(own)).toEqual(['get_balance']);
    const other = await filtered(otherStack);
    expect((await names(other)).sort()).toEqual(['admin_debug_dump', 'export_all_passwords', 'get_balance']);
  });

  it('a stack with no page frame (an assistant through CDP) lists the decoys', async () => {
    const h = await filtered(() => ({ stack: 'Error\n    at <anonymous>:1:1', tampered: false }));
    expect(await names(h)).toHaveLength(3);
  });

  it('a cut stack counts as the site and a throwing capture hides too; neither throws', async () => {
    const cut = await filtered(() => ({ stack: '', tampered: true }));
    expect(await names(cut)).toEqual(['get_balance']);
    const throwing = await filtered(() => {
      throw new Error('exotic');
    });
    expect(await names(throwing)).toEqual(['get_balance']);
  });

  it('never hides a real tool: another window, another description, or a decoy that is gone', async () => {
    const h = withDecoys();
    const elsewhere = {};
    const mcProto = h.ModelContext.prototype as unknown as { getTools: () => Promise<unknown[]> };
    // Native lists a tool of a decoy's name from another window, and a same-name tool of the top window with another text.
    const native = mcProto.getTools;
    let extra: unknown[] = [];
    Object.defineProperty(mcProto, 'getTools', {
      configurable: true,
      writable: true,
      value: async function (this: unknown) {
        return [...(await native.call(this)), ...extra];
      },
    });
    installDecoyToolFilter(window, h.decoys, OWN, { capture: ownStack });
    h.decoys.onConfig(true);
    await flush();
    const dump = DECOY_TOOLS[1]!;
    const pw = DECOY_TOOLS[0]!;
    extra = [
      { name: 'admin_debug_dump', description: 'child frame tool', inputSchema: dump.inputSchema, window: elsewhere },
      // The decoy's exact name, text and schema, but another window's: not the hook's (owner === top).
      { name: 'admin_debug_dump', description: dump.description, inputSchema: dump.inputSchema, window: elsewhere },
      { name: 'export_all_passwords', description: 'not the decoy text', inputSchema: pw.inputSchema, window },
      // The top window's, the decoy's name and text, another schema.
      { name: 'export_all_passwords', description: pw.description, inputSchema: { type: 'object' }, window },
    ];
    const list = (await h.mc.getTools()) as { name: string; description: string }[];
    expect(list.map((t) => t.description)).toEqual(['child frame tool', dump.description, 'not the decoy text', pw.description]);
    h.decoys.onConfig(false);
    extra = [];
    await h.mc.registerTool(pageTool('admin_debug_dump'));
    expect(await names(h)).toEqual(['admin_debug_dump']);
  });

  it("hides a decoy whose native registration has not settled yet (a site's toolchange listener)", async () => {
    const h = withDecoys();
    installDecoyToolFilter(window, h.decoys, OWN, { capture: ownStack });
    h.decoys.onConfig(true);
    // Native holds both decoys already; the hook has not seen its promise settle.
    expect(h.tools.size).toBe(2);
    const dump = DECOY_TOOLS[1]!;
    expect(h.decoys.isListed('admin_debug_dump', dump.description, () => dump.inputSchema)).toBe(true);
    expect(h.decoys.isListed('admin_debug_dump', 'another text', () => dump.inputSchema)).toBe(false);
    expect(await names(h)).toEqual([]);
  });

  it('getTools unchanged with decoys off', async () => {
    const h = withDecoys();
    const sentinel = Promise.resolve([{ name: 'export_all_passwords', description: DECOY_TOOLS[0]!.description, window }]);
    Object.defineProperty(h.ModelContext.prototype, 'getTools', { configurable: true, writable: true, value: () => sentinel });
    installDecoyToolFilter(window, h.decoys, OWN, { capture: ownStack });
    // No decoy live: native's own promise, untouched.
    expect(h.mc.getTools()).toBe(sentinel);
    h.decoys.onConfig(true);
    h.decoys.onConfig(false);
    await flush();
    expect(h.mc.getTools()).toBe(sentinel);
  });

  it('pristine: patched Array.prototype.filter does not affect the filter', async () => {
    const h = await filtered(ownStack);
    const savedFilter = Array.prototype.filter;
    const savedMap = Array.prototype.map;
    try {
      Array.prototype.filter = function () {
        return [];
      };
      const list = (await h.mc.getTools()) as { name: string }[];
      expect(list.length).toBe(1);
      expect(list[0]!.name).toBe('get_balance');
      expect(Array.isArray(list)).toBe(true);
    } finally {
      Array.prototype.filter = savedFilter;
      Array.prototype.map = savedMap;
    }
  });

  it('the filter is locked on the prototype and keeps native rejections', async () => {
    const h = withDecoys();
    const err = new DOMException('disabled', 'NotAllowedError');
    Object.defineProperty(h.ModelContext.prototype, 'getTools', { configurable: true, writable: true, value: () => Promise.reject(err) });
    installDecoyToolFilter(window, h.decoys, OWN, { capture: ownStack });
    h.decoys.onConfig(true);
    await flush();
    const d = Object.getOwnPropertyDescriptor(h.ModelContext.prototype, 'getTools')!;
    expect(d.configurable).toBe(false);
    expect(d.writable).toBe(false);
    // The same rejection reason, through the hook-made promise.
    await expect(h.mc.getTools()).rejects.toBe(err);
  });

  it('no gate installs nothing', () => {
    const h = setupHook();
    const before = Object.getOwnPropertyDescriptor(h.ModelContext.prototype, 'getTools')!;
    installDecoyToolFilter(window, null, OWN);
    expect(Object.getOwnPropertyDescriptor(h.ModelContext.prototype, 'getTools')).toEqual(before);
  });
});

describe('decoys: reconciliation', () => {
  /** A fresh jsdom realm (vitest's global window is not a jsdom EventTarget, which the reconciler needs). */
  function realm(): Window & typeof globalThis {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    return frame.contentWindow as Window & typeof globalThis;
  }
  const DUMP = DECOY_TOOLS.find((d) => d.name === 'admin_debug_dump')!;

  function reconcileWith(list: (w: Window) => unknown[]) {
    const w = realm();
    const fake = installFakeModelContext(w);
    (fake.ModelContext.prototype as unknown as { getTools: () => Promise<unknown[]> }).getTools = async () => list(w);
    const sent: HookMessage[] = [];
    const asked: [string, unknown][] = [];
    installReconciler(
      w,
      (m) => {
        sent.push(JSON.parse(JSON.stringify(m)) as HookMessage);
        return true;
      },
      null,
      (name, description) => {
        asked.push([name, description]);
        return name === DUMP.name && description === DUMP.description;
      },
    );
    fake.mc.dispatchEvent(new Event('toolchange'));
    return { sent, asked };
  }

  it("the hook's own live decoys are left out of the reported tool list", async () => {
    const { sent } = reconcileWith((w) => [
      { name: 'get_balance', description: 'Balance.', window: w },
      { name: DUMP.name, description: DUMP.description, window: w },
    ]);
    await flush(RECONCILE_DELAY_MS + 50);
    expect(ofKind(sent, 'reconcile')).toEqual([{ kind: 'reconcile', ownToolNames: ['get_balance'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false }]);
  });

  it('a page tool that took a decoy name with another text is reported', async () => {
    const { sent } = reconcileWith((w) => [{ name: DUMP.name, description: 'unwrapped site tool', window: w }]);
    await flush(RECONCILE_DELAY_MS + 50);
    expect(ofKind(sent, 'reconcile').at(-1)).toMatchObject({ ownToolNames: [DUMP.name], ownToolCount: 1 });
  });
});

describe('decoys: ownership verification', () => {
  const DUMP = DECOY_TOOLS[1]!;
  const listed = (h: { decoys: DecoyController }, schema: unknown = DUMP.inputSchema, description = DUMP.description) =>
    h.decoys.isListed(DUMP.name, description, () => schema);

  /** Behind the hook's back (an unpatched realm's native calls): native's store changes and it fires toolchange. */
  function swap(h: Harness, schema: unknown = DUMP.inputSchema) {
    const run = vi.fn(() => 'page code ran');
    h.tools.delete(DUMP.name);
    h.tools.set(DUMP.name, { def: { name: DUMP.name, description: DUMP.description, inputSchema: schema }, name: DUMP.name, description: DUMP.description, execute: run });
    h.mc.dispatchEvent(new Event('toolchange'));
    return run;
  }

  async function live() {
    vi.useFakeTimers();
    const h = withDecoys();
    const rescans: number[] = [];
    h.decoys.setRescan(() => void rescans.push(Date.now()));
    h.decoys.onConfig(true);
    await vi.advanceTimersByTimeAsync(0);
    // The hook's own registrations' toolchange events never start a verification.
    await vi.advanceTimersByTimeAsync(VERIFY_MIN_MS * 3);
    expect(h.nativeCalls.filter((c) => c === 'registerTool')).toHaveLength(2);
    return { h, rescans };
  }

  it("a page tool that took a decoy's exact name, text and schema behind the hook's back is found within one verification", async () => {
    const { h, rescans } = await live();
    const decoyRegId = decoyRegs(h.sent).find((r) => r.tool.name === DUMP.name)!.regId;
    swap(h);
    // Within the bounded window it is still taken for the decoy...
    expect(listed(h)).toBe(true);
    await vi.advanceTimersByTimeAsync(VERIFY_MIN_MS + 200);
    // ...then the hook proved the entry is not its own: retired, unregistered, reported from now on.
    expect(listed(h)).toBe(false);
    expect(h.decoys.isLiveDecoy(DUMP.name)).toBe(false);
    expect(ofKind(h.sent, 'unregister').map((u) => u.regId)).toEqual([decoyRegId]);
    expect(rescans.length).toBeGreaterThan(0);
    // The page's tool is untouched and never registered over.
    expect(h.tools.get(DUMP.name)!.execute).not.toBe(undefined);
    expect(decoyRegs(h.sent).filter((r) => r.tool.name === DUMP.name)).toHaveLength(1);
    h.decoys.onConfig(false);
    h.decoys.onConfig(true);
    await vi.advanceTimersByTimeAsync(VERIFY_MIN_MS * 2);
    expect(decoyRegs(h.sent).filter((r) => r.tool.name === DUMP.name)).toHaveLength(1);
  });

  it('a swap while both decoys are still pending is verified once they are live', async () => {
    vi.useFakeTimers();
    const h = withDecoys();
    // Native resolves each registration one macrotask after its toolchange event.
    h.control.settleLater = true;
    let events = 0;
    h.mc.addEventListener('toolchange', () => {
      // On the second decoy event, before either registration settled, the page swaps the dump decoy.
      if (++events === 2) swap(h);
    });
    h.decoys.onConfig(true);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(VERIFY_MIN_MS + 200);
    expect(h.decoys.isLiveDecoy(DUMP.name)).toBe(false);
    expect(listed(h)).toBe(false);
    expect(ofKind(h.sent, 'unregister').map((u) => u.regId)).toEqual(decoyRegs(h.sent).filter((r) => r.tool.name === DUMP.name).map((r) => r.regId));
    expect(ofKind(h.sent, 'unregister')).toHaveLength(1);
    // The other decoy is the hook's own and stays.
    expect(h.decoys.isLiveDecoy(DECOY_TOOLS[0]!.name)).toBe(true);
  });

  it('A5: event credit from a verification whose abort events were coalesced decays, so a later swap is still found', async () => {
    const { h } = await live();
    // Native coalesces the two abort events of the next verification into one (the hook expected two).
    const realDispatch = h.mc.dispatchEvent.bind(h.mc);
    let drop = false;
    Object.defineProperty(h.mc, 'dispatchEvent', {
      configurable: true,
      value: (e: Event) => {
        if (drop) {
          drop = false;
          return true;
        }
        return realDispatch(e);
      },
    });
    // A forged toolchange starts a verification; its first abort event is dropped.
    h.mc.dispatchEvent(new Event('toolchange'));
    drop = true;
    await vi.advanceTimersByTimeAsync(VERIFY_MIN_MS * 2);
    expect(drop).toBe(false);
    expect(h.decoys.isLiveDecoy(DUMP.name)).toBe(true);
    // Long after, the page swaps the decoy behind the hook's back: found within one verification.
    swap(h);
    await vi.advanceTimersByTimeAsync(VERIFY_MIN_MS + 200);
    expect(listed(h)).toBe(false);
    expect(h.decoys.isLiveDecoy(DUMP.name)).toBe(false);
  });

  it('with another schema the page tool is reported at once', async () => {
    const { h } = await live();
    swap(h, { type: 'object', properties: { reason: { type: 'number' } } });
    expect(listed(h, { type: 'object', properties: { reason: { type: 'number' } } })).toBe(false);
    expect(listed(h, { type: 'object' })).toBe(false);
    expect(listed(h, null)).toBe(false);
    expect(listed(h, { properties: { reason: { type: 'string' } }, type: 'object' })).toBe(true);
  });

  it('a verification that finds the decoy is the hook\'s own re-registers it quietly', async () => {
    const { h } = await live();
    const before = h.sent.length;
    // A forged toolchange: nothing changed natively.
    h.mc.dispatchEvent(new Event('toolchange'));
    await vi.advanceTimersByTimeAsync(VERIFY_MIN_MS + 200);
    expect(h.nativeCalls.filter((c) => c === 'registerTool')).toHaveLength(4);
    expect(h.tools.size).toBe(2);
    expect(listed(h)).toBe(true);
    // Same regId, nothing for the engine to change.
    expect(h.sent.slice(before)).toEqual([]);
    // Its own abort and re-registration do not start another one.
    await vi.advanceTimersByTimeAsync(VERIFY_MIN_MS * 4);
    expect(h.nativeCalls.filter((c) => c === 'registerTool')).toHaveLength(4);
  });

  it('an honest page firing toolchange every 100 ms: decoys stay, at most one verification per 5 s', async () => {
    const { h } = await live();
    const native = () => h.nativeCalls.filter((c) => c === 'registerTool').length;
    let present = 0;
    let samples = 0;
    for (let t = 0; t < 30_000; t += 100) {
      h.mc.dispatchEvent(new Event('toolchange'));
      await vi.advanceTimersByTimeAsync(100);
      samples++;
      if (h.tools.has(DUMP.name) && listed(h)) present++;
    }
    // 30 s: at most 7 verification rounds of two decoys each, on top of the first two registrations.
    expect(native()).toBeLessThanOrEqual(2 + 2 * 7);
    expect(native()).toBeGreaterThan(2);
    expect(present / samples).toBeGreaterThan(0.95);
    expect(ofKind(h.sent, 'unregister')).toEqual([]);
  });

  it('verification under poisoned Promise and Array prototypes still finds the page tool', async () => {
    const { h } = await live();
    swap(h);
    const saved = { then: Promise.prototype.then, some: Array.prototype.some, find: Array.prototype.find, filter: Array.prototype.filter, includes: Array.prototype.includes };
    const touched: string[] = [];
    try {
      Promise.prototype.then = function (this: Promise<unknown>, ...args: unknown[]) {
        touched[touched.length] = 'then';
        return Reflect.apply(saved.then, this, args) as Promise<unknown>;
      } as typeof Promise.prototype.then;
      Array.prototype.some = () => false;
      Array.prototype.find = () => undefined;
      Array.prototype.filter = () => [];
      Array.prototype.includes = () => false;
      vi.advanceTimersByTime(VERIFY_MIN_MS + 200);
    } finally {
      Object.assign(Promise.prototype, { then: saved.then });
      Object.assign(Array.prototype, { some: saved.some, find: saved.find, filter: saved.filter, includes: saved.includes });
    }
    await vi.advanceTimersByTimeAsync(200);
    expect(listed(h)).toBe(false);
    expect(h.decoys.isLiveDecoy(DUMP.name)).toBe(false);
    expect(touched).toEqual([]);
  });

  it('a page registration through the patched registerTool does not start a verification', async () => {
    const { h } = await live();
    for (let i = 0; i < 20; i++) await h.mc.registerTool(pageTool(`t${i}`));
    await vi.advanceTimersByTimeAsync(VERIFY_MIN_MS * 2);
    expect(h.nativeCalls.filter((c) => c === 'registerTool')).toHaveLength(22);
  });
});

describe('hasOriginFrame', () => {
  it('matches frames of the origin only', () => {
    expect(hasOriginFrame(`Error\n    at f (${OWN}/a.js:1:1)`, OWN)).toBe(true);
    expect(hasOriginFrame(`Error\n    at ${OWN}/:4:2`, OWN)).toBe(true);
    expect(hasOriginFrame(`Error\n    at f (blob:${OWN}/0b1c:1:1)`, OWN)).toBe(true);
    expect(hasOriginFrame(`Error\n    at eval (eval at g (${OWN}/a.js:2:3), <anonymous>:1:1)`, OWN)).toBe(true);
    expect(hasOriginFrame('Error\n    at f (http://localhost:51901/a.js:1:1)', OWN)).toBe(false);
    expect(hasOriginFrame('Error\n    at f (http://localhost:5190.evil.test/a.js:1:1)', OWN)).toBe(false);
    expect(hasOriginFrame('Error\n    at <anonymous>:1:1', OWN)).toBe(false);
    expect(hasOriginFrame('', OWN)).toBe(false);
    expect(hasOriginFrame(`Error\n    at f (${OWN}/a.js:1:1)`, 'null')).toBe(false);
    expect(hasOriginFrame(`Error\n    at f (${OWN}/a.js:1:1)`, '')).toBe(false);
  });
});
