import { describe, expect, it } from 'vitest';
import type { GuardedFormNames } from '../../src/hook/forms';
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
  guarded: GuardedFormNames | null = null,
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
    expect(reconciles(sent)).toEqual([{ kind: 'reconcile', ownToolNames: ['own_tool'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false }]);
  });

  it('reports once at DOMContentLoaded', async () => {
    const { sent } = setup(() => [{ name: 'own_tool', description: 'd', window }]);
    window.document.dispatchEvent(new window.Event('DOMContentLoaded', { bubbles: true }));
    await flush(100);
    expect(reconciles(sent)).toEqual([{ kind: 'reconcile', ownToolNames: ['own_tool'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false }]);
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
    expect(reconciles(long.sent)[0]).toEqual({ kind: 'reconcile', ownToolNames: ['y'.repeat(128)], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: true });
  });

  it('getTools replaced by the page after installation is not used', async () => {
    const { fake, sent } = setup(() => [{ name: 'own_tool', description: 'd', window }]);
    (fake.ModelContext.prototype as unknown as { getTools: () => Promise<unknown[]> }).getTools = async () => [];
    (fake.mc as unknown as { getTools: () => Promise<unknown[]> }).getTools = async () => [];
    toolchange(fake.mc);
    await flush(100);
    expect(reconciles(sent)).toEqual([{ kind: 'reconcile', ownToolNames: ['own_tool'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false }]);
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
    expect(reconciles(sent)).toEqual([{ kind: 'reconcile', ownToolNames: ['own_tool'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false }]);
  });
  it('guarded forms: listed at report time only when native lists that name with that description, once', async () => {
    let forms = [{ name: 'contact_form', description: 'Contact us.' }];
    let truncated = false;
    const { fake, sent } = setup(
      () => [
        { name: 'contact_form', description: 'Contact us.', window },
        { name: 'dup_tool', description: 'Imperative, registered behind the hook.', window },
      ],
      undefined,
      () => ({ forms, truncated }),
    );
    toolchange(fake.mc);
    await flush(100);
    // decoys: a name native does not list, a name native lists with another description, a duplicate
    forms = [
      { name: 'contact_form', description: 'Contact us.' },
      { name: 'contact_form', description: 'Contact us.' },
      { name: 'not_native', description: 'x' },
      { name: 'dup_tool', description: 'Decoy form.' },
    ];
    truncated = true;
    toolchange(fake.mc);
    await flush(100);
    const base = { kind: 'reconcile', ownToolNames: ['contact_form', 'dup_tool'], ownToolCount: 2, truncated: false };
    expect(reconciles(sent)).toEqual([
      { ...base, guardedFormToolNames: ['contact_form'], guardedTruncated: false },
      { ...base, guardedFormToolNames: ['contact_form'], guardedTruncated: true },
    ]);
  });

  it('guarded forms: matched against the cut name; a throwing source marks the list incomplete', async () => {
    const long = 'z'.repeat(200);
    const a = setup(() => [{ name: long, description: 'd', window }], undefined, () => ({ forms: [{ name: long.slice(0, 128), description: 'd' }], truncated: true }));
    toolchange(a.fake.mc);
    await flush(100);
    expect(reconciles(a.sent)[0]).toMatchObject({ guardedFormToolNames: [long.slice(0, 128)], guardedTruncated: true, truncated: true });

    const b = setup(() => [{ name: 'f', description: 'd', window }], undefined, () => {
      throw new Error('broken');
    });
    toolchange(b.fake.mc);
    await flush(100);
    expect(reconciles(b.sent)[0]).toMatchObject({ guardedFormToolNames: [], guardedTruncated: true, truncated: false });
  });
});
