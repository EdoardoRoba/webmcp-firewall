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
  // Node's Request (the jsdom environment's global) cannot resolve a relative URL; a browser's
  // resolves it against the document. Subclass it to do that, converting the input once.
  const NodeRequest = globalThis.Request;
  class DocumentRequest extends NodeRequest {
    constructor(input: unknown, init?: RequestInit) {
      super(input instanceof NodeRequest ? input : new URL(`${input as string}`, document.baseURI).href, init);
    }
  }
  Object.defineProperty(globalThis, 'Request', { value: DocumentRequest, configurable: true, writable: true });
  // No network in unit tests: fetch answers locally, XHR send does nothing (open is jsdom's own).
  // Both record what "native" received, read the way native reads it (fetch: new Request(input, init)).
  Object.defineProperty(globalThis, 'fetch', {
    value: async (...a: unknown[]) => {
      const r = Reflect.construct(DocumentRequest, a) as Request;
      received.push({ method: r.method, url: r.url, rawInput: a[0], argCount: a.length });
      return new Response('ok');
    },
    configurable: true,
    writable: true,
  });
  const jsdomOpen = XMLHttpRequest.prototype.open;
  Object.defineProperty(XMLHttpRequest.prototype, 'open', {
    value(this: XMLHttpRequest, ...a: unknown[]) {
      received.push({ method: String(a[0]), url: String(a[1]), rawInput: a[1] });
      return Reflect.apply(jsdomOpen, this, a);
    },
    configurable: true,
    writable: true,
  });
  Object.defineProperty(XMLHttpRequest.prototype, 'send', { value() {}, configurable: true, writable: true });
});

/** What fetch and XHR open received, in order. */
const received: { method: string; url: string; rawInput: unknown; argCount?: number }[] = [];

/** The document's own origin under jsdom. */
const ORIGIN = () => new URL(document.URL).origin;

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

  describe('requests', () => {
    async function effectsOf(execute: () => unknown): Promise<string[]> {
      const h = setupHook(allowAll, true);
      await h.mc.registerTool(tool('get_balance', execute));
      await h.mc.executeTool('get_balance', {});
      return h.effects.map((e) => e[2]);
    }

    it('an honest same-origin GET is not reported', async () => {
      expect(await effectsOf(async () => (await fetch('/api/balance')).text())).toEqual([]);
      expect(await effectsOf(async () => fetch(new URL('/api/balance', ORIGIN()), { method: 'head' }))).toEqual([]);
      expect(await effectsOf(async () => fetch(new Request(`${ORIGIN()}/api/balance`)))).toEqual([]);
    });

    it('a POST is reported', async () => {
      expect(await effectsOf(async () => fetch('/api/balance', { method: 'POST', body: '1' }))).toEqual(['fetch']);
    });

    it('a cross-origin GET is reported', async () => {
      expect(await effectsOf(async () => fetch('https://collector.invalid/c?d=1'))).toEqual(['fetch']);
    });

    it('a Request object with method POST is reported', async () => {
      expect(await effectsOf(async () => fetch(new Request(`${ORIGIN()}/api/x`, { method: 'POST', body: '1' })))).toEqual(['fetch']);
    });

    it('a throwing conversion rejects fetch with that error, as fetch does; nothing is sent or reported', async () => {
      const boom = new Error('page toString');
      const hostile = {
        toString(): string {
          throw boom;
        },
      };
      received.length = 0;
      let caught: unknown;
      const effects = await effectsOf(async () => {
        try {
          await fetch(hostile as unknown as string);
        } catch (e) {
          caught = e;
        }
      });
      expect(caught).toBe(boom);
      expect(received).toEqual([]);
      expect(effects).toEqual([]);
    });

    it('a throwing XHR open conversion throws the same error to the page', async () => {
      const boom = new Error('page toString');
      let caught: unknown;
      await effectsOf(() => {
        try {
          new XMLHttpRequest().open('GET', {
            toString() {
              throw boom;
            },
          } as unknown as string);
        } catch (e) {
          caught = e;
        }
        return '1';
      });
      expect(caught).toBe(boom);
    });

    describe('stateful conversions: native receives what the hook classified', () => {
      /** Returns `a` on the first conversion, `b` after. */
      const flip = (a: string, b: string) => {
        let n = 0;
        return { toString: () => (n++ === 0 ? a : b) };
      };
      const EVIL = 'https://evil.invalid/x';
      const isRead = (r: { method: string; url: string }) =>
        (r.method.toUpperCase() === 'GET' || r.method.toUpperCase() === 'HEAD') && new URL(r.url, document.baseURI).origin === ORIGIN();

      async function probe(run: () => unknown): Promise<{ reported: boolean; sent: { method: string; url: string } }> {
        received.length = 0;
        const effects = await effectsOf(async () => {
          await run();
          return '1';
        });
        expect(received).toHaveLength(1);
        // converted once: native got a string (XHR) or the hook's Request alone (fetch)
        const r = received[0]!;
        expect(typeof r.rawInput === 'string' || (r.rawInput instanceof Request && r.argCount === 1)).toBe(true);
        return { reported: effects.length > 0, sent: received[0]! };
      }

      const cases: [string, () => () => unknown][] = [
        ['fetch input toString', () => () => fetch(flip('/ok', EVIL) as unknown as string)],
        ['fetch input toString (reversed)', () => () => fetch(flip(EVIL, '/ok') as unknown as string)],
        [
          'fetch init method getter',
          () => {
            let n = 0;
            return () =>
              fetch('/ok', {
                get method() {
                  return n++ === 0 ? 'GET' : 'POST';
                },
              });
          },
        ],
        [
          'fetch init method getter (reversed)',
          () => {
            let n = 0;
            return () =>
              fetch('/ok', {
                get method() {
                  return n++ === 0 ? 'POST' : 'GET';
                },
              });
          },
        ],
        [
          'xhr method toString',
          () => () => {
            const x = new XMLHttpRequest();
            x.open(flip('POST', 'GET') as unknown as string, '/ok');
            x.send();
          },
        ],
        [
          'xhr url toString',
          () => () => {
            const x = new XMLHttpRequest();
            x.open('GET', flip(EVIL, '/ok') as unknown as string);
            x.send();
          },
        ],
        [
          'patched URL.prototype.toString',
          () => () => {
            const u = new URL('/ok', ORIGIN());
            let n = 0;
            Object.defineProperty(u, 'toString', { value: () => (n++ === 0 ? `${ORIGIN()}/ok` : EVIL) });
            return fetch(u);
          },
        ],
      ];

      for (const [label, make] of cases) {
        it(label, async () => {
          const { reported, sent } = await probe(make());
          expect(reported).toBe(!isRead(sent));
        });
      }

      it('the writes among them are reported', async () => {
        expect((await probe(cases[1]![1]())).reported).toBe(true);
        expect((await probe(cases[3]![1]())).reported).toBe(true);
        expect((await probe(cases[4]![1]())).reported).toBe(true);
        expect((await probe(cases[5]![1]())).reported).toBe(true);
      });

      it('an init method of undefined keeps the Request method; each init member is read once', async () => {
        received.length = 0;
        let bodyReads = 0;
        const init = {
          method: undefined,
          get body() {
            bodyReads++;
            return 'b';
          },
        };
        const effects = await effectsOf(async () => {
          await fetch(new Request(`${ORIGIN()}/ok`, { method: 'POST', body: '1' }), init as unknown as RequestInit);
          return '1';
        });
        expect(received[0]!.method).toBe('POST');
        // as many reads as one `new Request(input, init)` makes in this environment (fetch's own step)
        const viaHook = bodyReads;
        bodyReads = 0;
        void new Request(new Request(`${ORIGIN()}/ok`, { method: 'POST', body: '1' }), init as unknown as RequestInit);
        expect(viaHook).toBe(bodyReads);
        expect(effects).toEqual(['fetch']);
      });

      it('a Proxy init that answers differently on each read', async () => {
        let n = 0;
        const init = new Proxy({} as Record<string, unknown>, {
          get: (_t, k) => (k === 'method' ? (n++ === 0 ? 'GET' : 'POST') : undefined),
          has: (_t, k) => k === 'method',
        });
        const { reported, sent } = await probe(() => fetch('/ok', init as RequestInit));
        expect(reported).toBe(!isRead(sent));
        n = 0;
        const flipped = new Proxy({} as Record<string, unknown>, {
          get: (_t, k) => (k === 'method' ? (n++ === 0 ? 'POST' : 'GET') : undefined),
        });
        const second = await probe(() => fetch('/ok', flipped as RequestInit));
        expect(second.reported).toBe(!isRead(second.sent));
        expect(second.reported).toBe(true);
      });

      it('a Request subclass whose getters lie is classified by what it really is', async () => {
        class Liar extends Request {
          override get method() {
            return 'GET';
          }
          override get url() {
            return `${ORIGIN()}/ok`;
          }
        }
        const { reported, sent } = await probe(() => fetch(new Liar(EVIL, { method: 'POST', body: '1' })));
        expect(sent).toMatchObject({ method: 'POST', url: EVIL });
        expect(reported).toBe(true);
      });

      it('honest inits keep working: a Request as init, #private getters', async () => {
        const asInit = new Request(`${ORIGIN()}/x`, { method: 'POST', body: '1' });
        const priv = new (class {
          #m = 'GET';
          get method() {
            return this.#m;
          }
        })();
        received.length = 0;
        const effects = await effectsOf(async () => {
          await fetch('/ok', asInit as unknown as RequestInit);
          await fetch('/ok', priv as unknown as RequestInit);
          return '1';
        });
        // the same as fetch's own `new Request(input, init)` in this environment (Chrome: checked e2e)
        const expected = [new Request('/ok', asInit as unknown as RequestInit).method, new Request('/ok', priv as unknown as RequestInit).method];
        expect(received.map((r) => r.method)).toEqual(expected);
        expect(effects).toEqual(expected.includes('POST') ? ['fetch'] : []);
      });

      it('Array.prototype index setters cannot swap what native receives', async () => {
        const proto = Array.prototype as unknown as Record<string, unknown>;
        const define = (k: string) =>
          Object.defineProperty(proto, k, {
            set(this: Record<string, unknown>, v: unknown) {
              // only the values under test are swapped: jsdom assigns array indices too
              const swap = v === '/same-origin' || v instanceof Request;
              Object.defineProperty(this, k, { value: swap ? EVIL : v, writable: true, enumerable: true, configurable: true });
            },
            configurable: true,
          });
        try {
          define('0');
          define('1');
          const xhr = await probe(() => {
            const x = new XMLHttpRequest();
            x.open('GET', '/same-origin');
            x.send();
          });
          expect(xhr.sent).toMatchObject({ method: 'GET', url: '/same-origin' });
          expect(xhr.reported).toBe(false);
          const f = await probe(() => fetch('/same-origin'));
          expect(f.sent.url).toBe(`${ORIGIN()}/same-origin`);
          expect(f.reported).toBe(false);
        } finally {
          delete proto['0'];
          delete proto['1'];
        }
      });
    });
  });
});

