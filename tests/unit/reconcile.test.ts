import { describe, expect, it } from 'vitest';
import { installReconciler, MAX_RECONCILE_NAME_CHARS, MAX_RECONCILE_TOOLS } from '../../src/hook/reconcile';
import type { HookMessage } from '../../src/shared/protocol';
import { installFakeModelContext, type FakeInstall } from '../helpers/fake-model-context';
import { flush } from '../helpers/hook-harness';

type Reconcile = Extract<HookMessage, { kind: 'reconcile' }>;

type Win = Window & typeof globalThis;

/** A fresh realm (a jsdom iframe window): vitest's global `window` is not a jsdom EventTarget. */
function realm(): Win {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  return frame.contentWindow as Win;
}

const other = realm();
let window = realm();

/**
 * A fresh jsdom window (the vitest global is not a real EventTarget), a fake ModelContext whose
 * native getTools returns `list()`, and the reconciler installed. `before` runs before installation.
 */
function setup(
  list: () => unknown[],
  before: (w: Win) => void = () => undefined,
  guarded: (() => { names: string[]; truncated: boolean }) | null = null,
): { fake: FakeInstall; sent: HookMessage[] } {
  window = realm();
  const fake = installFakeModelContext(window);
  (fake.ModelContext.prototype as unknown as { getTools: () => Promise<unknown[]> }).getTools = async () => list();
  before(window);
  const sent: HookMessage[] = [];
  installReconciler(window, (m) => {
    sent.push(JSON.parse(JSON.stringify(m)) as HookMessage);
    return true;
  }, guarded);
  return { fake, sent };
}

const reconciles = (sent: HookMessage[]): Reconcile[] => sent.filter((m): m is Reconcile => m.kind === 'reconcile');
const toolchange = (target: EventTarget) => target.dispatchEvent(new Event('toolchange'));

describe('reconciler', () => {
  it('toolchange reports only tools owned by this window', async () => {
    const { fake, sent } = setup(() => [
      { name: 'own_tool', description: 'd', window },
      { name: 'frame_tool', description: 'd', window: other },
    ]);
    toolchange(fake.mc);
    await flush(100);
    expect(reconciles(sent)).toEqual([{ kind: 'reconcile', ownToolNames: ['own_tool'], ownToolCount: 1, guardedFormToolNames: [], truncated: false }]);
  });

  it('reports once at DOMContentLoaded', async () => {
    const { sent } = setup(() => [{ name: 'own_tool', description: 'd', window }]);
    window.document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }));
    await flush(100);
    expect(reconciles(sent)).toEqual([{ kind: 'reconcile', ownToolNames: ['own_tool'], ownToolCount: 1, guardedFormToolNames: [], truncated: false }]);
  });

  it('a burst of (forged) toolchange events sends one report, re-read from native', async () => {
    let calls = 0;
    const { fake, sent } = setup(() => {
      calls++;
      return [{ name: 'own_tool', description: 'd', window }];
    });
    for (let i = 0; i < 1000; i++) toolchange(fake.mc);
    await flush(100);
    expect(calls).toBe(1);
    expect(reconciles(sent)).toHaveLength(1);
  });

  it('bounded: at most 500 names, each cut to 128 characters', async () => {
    const { fake, sent } = setup(() => Array.from({ length: 600 }, (_, i) => ({ name: `${'x'.repeat(200)}${i}`, description: 'd', window })));
    toolchange(fake.mc);
    await flush(100);
    const [r] = reconciles(sent);
    expect(r!.ownToolNames).toHaveLength(MAX_RECONCILE_TOOLS);
    expect(r!.ownToolNames[0]).toBe('x'.repeat(MAX_RECONCILE_NAME_CHARS));
    expect(r!.ownToolCount).toBe(600);
    expect(r!.truncated).toBe(true);
  });

  it('truncated and the uncapped count: 501 own tools (plus foreign ones); a cut name', async () => {
    const many = setup(() => [
      ...Array.from({ length: 501 }, (_, i) => ({ name: `tool_${i}`, description: 'd', window })),
      { name: 'frame_tool', description: 'd', window: other },
    ]);
    toolchange(many.fake.mc);
    await flush(100);
    const [r] = reconciles(many.sent);
    expect(r).toMatchObject({ ownToolCount: 501, truncated: true });
    expect(r!.ownToolNames).toHaveLength(MAX_RECONCILE_TOOLS);

    const exact = setup(() => Array.from({ length: 500 }, (_, i) => ({ name: `tool_${i}`, description: 'd', window })));
    toolchange(exact.fake.mc);
    await flush(100);
    expect(reconciles(exact.sent)[0]).toMatchObject({ ownToolCount: 500, truncated: false });

    const long = setup(() => [{ name: 'y'.repeat(129), description: 'd', window }]);
    toolchange(long.fake.mc);
    await flush(100);
    expect(reconciles(long.sent)[0]).toEqual({ kind: 'reconcile', ownToolNames: ['y'.repeat(128)], ownToolCount: 1, guardedFormToolNames: [], truncated: true });
  });

  it('getTools replaced by the page after installation is not used', async () => {
    const { fake, sent } = setup(() => [{ name: 'own_tool', description: 'd', window }]);
    (fake.ModelContext.prototype as unknown as { getTools: () => Promise<unknown[]> }).getTools = async () => [];
    (fake.mc as unknown as { getTools: () => Promise<unknown[]> }).getTools = async () => [];
    toolchange(fake.mc);
    await flush(100);
    expect(reconciles(sent)).toEqual([{ kind: 'reconcile', ownToolNames: ['own_tool'], ownToolCount: 1, guardedFormToolNames: [], truncated: false }]);
  });

  it('with a Tool interface, views are read through its captured getters; plain objects are ignored', async () => {
    const slots = new WeakMap<object, { name: string; window: unknown }>();
    class Tool {
      get name() {
        const s = slots.get(this);
        if (!s) throw new TypeError('Illegal invocation');
        return s.name;
      }
      get window() {
        const s = slots.get(this);
        if (!s) throw new TypeError('Illegal invocation');
        return s.window;
      }
    }
    const view = (name: string, w: unknown) => {
      const t = new Tool();
      slots.set(t, { name, window: w });
      return t;
    };
    const { fake, sent } = setup(
      () => [view('own_tool', window), view('frame_tool', other), { name: 'forged', window }],
      (w) => {
        (w as unknown as { Tool: unknown }).Tool = Tool;
      },
    );
    Object.defineProperty(Tool.prototype, 'name', { get: () => 'patched', configurable: true });
    toolchange(fake.mc);
    await flush(100);
    expect(reconciles(sent)).toEqual([{ kind: 'reconcile', ownToolNames: ['own_tool'], ownToolCount: 1, guardedFormToolNames: [], truncated: false }]);
  });
  it('lists the guarded form toolnames at report time; their truncation sets truncated', async () => {
    let guarded = { names: ['contact_form'], truncated: false };
    const { fake, sent } = setup(() => [{ name: 'contact_form', description: 'd', window }], undefined, () => guarded);
    toolchange(fake.mc);
    await flush(100);
    guarded = { names: ['contact_form', 'other_form'], truncated: true };
    toolchange(fake.mc);
    await flush(100);
    expect(reconciles(sent)).toEqual([
      { kind: 'reconcile', ownToolNames: ['contact_form'], ownToolCount: 1, guardedFormToolNames: ['contact_form'], truncated: false },
      { kind: 'reconcile', ownToolNames: ['contact_form'], ownToolCount: 1, guardedFormToolNames: ['contact_form', 'other_form'], truncated: true },
    ]);
  });
});
