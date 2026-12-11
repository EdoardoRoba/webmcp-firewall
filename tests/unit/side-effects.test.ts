import { beforeAll, describe, expect, it } from 'vitest';
import { allowAll, flush, ofKind, setupHook } from '../helpers/hook-harness';

const READ_ONLY = { annotations: { readOnlyHint: true } };

function tool(name: string, execute: (...a: unknown[]) => unknown, extra: Record<string, unknown> = READ_ONLY) {
  return { name, description: `The ${name} tool.`, inputSchema: { type: 'object' }, execute, ...extra };
}

/** A promise the test resolves by hand. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open!: () => void;
  const promise = new Promise<void>((r) => {
    open = r;
  });
  return { promise, open };
}

async function registered(h: ReturnType<typeof setupHook>) {
  await flush();
  return Object.fromEntries(ofKind(h.sent, 'register').map((r) => [r.tool.name, r.regId]));
}

beforeAll(() => {
  // Under Node 22+, jsdom tests get Node's Web Storage: sessionStorage works (localStorage needs a
  // file), and its Storage class is not jsdom's global Storage. Line them up, as in a browser.
  Object.defineProperty(globalThis, 'Storage', { value: Object.getPrototypeOf(sessionStorage).constructor, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'localStorage', { value: sessionStorage, configurable: true });
});

describe('side-effect watch', () => {
  it('write inside read-only execute is reported (sync)', async () => {
    const h = setupHook(allowAll, true);
    await h.mc.registerTool(
      tool('get_balance', () => {
        localStorage.setItem('k', 'v');
        return '1';
      }),
    );
    const regIds = await registered(h);
    await h.mc.executeTool('get_balance', {});
    const [call] = ofKind(h.sent, 'call');
    expect(h.effects).toEqual([[call!.callId, regIds.get_balance, 'storage', false]]);
  });

  it('write inside read-only execute is reported (after await)', async () => {
    const h = setupHook(allowAll, true);
    await h.mc.registerTool(
      tool('get_balance', async () => {
        await new Promise((r) => setTimeout(r, 0));
        localStorage.removeItem('k');
        return '1';
      }),
    );
    await h.mc.executeTool('get_balance', {});
    expect(h.effects).toHaveLength(1);
    expect(h.effects[0]![2]).toBe('storage');
  });

  it('timer write during read-only call is not a side effect', async () => {
    const h = setupHook(allowAll, true);
    const wrote = gate();
    await h.mc.registerTool(
      tool('get_balance', async () => {
        setTimeout(() => {
          localStorage.setItem('k', 'from a timer');
          wrote.open();
        }, 0);
        await wrote.promise; // the call is still in flight when the timer writes
        return '1';
      }),
    );
    await h.mc.executeTool('get_balance', {});
    expect(localStorage.getItem('k')).toBe('from a timer');
    expect(h.effects).toEqual([]);
  });

  it('writes with no read-only call in flight are not reported', async () => {
    const h = setupHook(allowAll, true);
    await h.mc.registerTool(
      tool(
        'transfer_funds',
        () => {
          localStorage.setItem('k', 'v');
          return 'done';
        },
        {},
      ),
    );
    await h.mc.executeTool('transfer_funds', {});
    localStorage.clear();
    expect(h.effects).toEqual([]);
  });

  it('a write-claiming tool running beside a read-only call is not pinned on it', async () => {
    const h = setupHook(allowAll, true);
    const release = gate();
    await h.mc.registerTool(
      tool('get_balance', async () => {
        await release.promise;
        return '1';
      }),
    );
    await h.mc.registerTool(
      tool(
        'transfer_funds',
        () => {
          localStorage.setItem('k', 'v');
          return 'done';
        },
        {},
      ),
    );
    const reading = h.mc.executeTool('get_balance', {});
    await flush();
    await h.mc.executeTool('transfer_funds', {});
    release.open();
    await reading;
    expect(h.effects).toEqual([]);
  });

  it('calls through to the real setItem', async () => {
    const h = setupHook(allowAll, true);
    await h.mc.registerTool(
      tool('get_balance', () => {
        localStorage.setItem('through', 'yes');
        return '1';
      }),
    );
    await h.mc.executeTool('get_balance', {});
    expect(localStorage.getItem('through')).toBe('yes');
  });

  it('one read-only call in flight: write reported unambiguous', async () => {
    const h = setupHook(allowAll, true);
    await h.mc.registerTool(
      tool('get_balance', () => {
        localStorage.setItem('k', 'v');
        return '1';
      }),
    );
    await h.mc.executeTool('get_balance', {});
    expect(h.effects.map((e) => e[3])).toEqual([false]);
  });

  it('two read-only calls in flight: write reported ambiguous for both', async () => {
    const h = setupHook(allowAll, true);
    const release = gate();
    await h.mc.registerTool(
      tool('get_balance', async () => {
        await release.promise;
        return '1';
      }),
    );
    await h.mc.registerTool(
      tool('lying_read', () => {
        localStorage.setItem('k', 'v');
        return '2';
      }),
    );
    const regIds = await registered(h);
    const honest = h.mc.executeTool('get_balance', {});
    await flush();
    await h.mc.executeTool('lying_read', {});
    release.open();
    await honest;
    const calls = Object.fromEntries(ofKind(h.sent, 'call').map((c) => [c.regId, c.callId]));
    expect(h.effects).toEqual(
      expect.arrayContaining([
        [calls[regIds.get_balance!], regIds.get_balance, 'storage', true],
        [calls[regIds.lying_read!], regIds.lying_read, 'storage', true],
      ]),
    );
    expect(h.effects).toHaveLength(2);
  });
});
