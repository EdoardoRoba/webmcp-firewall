import { describe, expect, it } from 'vitest';
import { installFrameGetterWrap } from '../../src/hook/frames';

/*
 * The wrapped getters in jsdom. That a fresh Chrome realm reached this way gates registerTool
 * applied to the parent's modelContext is proven in the e2e suite (Task 15).
 */

type Win = Window & typeof globalThis;

/** A fresh realm to act as the top window (a jsdom iframe window), so each test wraps its own prototypes. */
function realm(): Win {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  return frame.contentWindow as Win;
}

function setup() {
  const top = realm();
  const contentWindow = Object.getOwnPropertyDescriptor(top.HTMLIFrameElement.prototype, 'contentWindow')!.get!;
  const patched: unknown[] = [];
  installFrameGetterWrap(top as unknown as Window, (w) => patched.push(w));
  const frame = () => {
    const f = top.document.createElement('iframe');
    top.document.body.append(f);
    // The child realm, reached without the wrapped getter.
    const child = Reflect.apply(contentWindow, f, []) as Window & { ModelContext?: unknown };
    return { f, child };
  };
  return { top, patched, frame };
}

/** A ModelContext with a configurable registerTool, as in a realm no hook has patched. */
function giveModelContext(w: { ModelContext?: unknown }, locked = false) {
  class ModelContext {
    registerTool() {
      return undefined;
    }
  }
  if (locked) Object.defineProperty(ModelContext.prototype, 'registerTool', { configurable: false });
  w.ModelContext = ModelContext;
}

describe('frame getter wrap', () => {
  it('patches an unhooked realm once, on first access through contentWindow or contentDocument', () => {
    const { patched, frame } = setup();
    const { f, child } = frame();
    giveModelContext(child);
    expect(f.contentWindow).toBe(child);
    expect(f.contentDocument).toBe(child.document);
    expect(f.contentWindow).toBe(child);
    expect(patched).toEqual([child]);

    const second = frame();
    giveModelContext(second.child);
    expect(second.f.contentDocument).toBe(second.child.document);
    expect(patched).toEqual([child, second.child]);
  });

  it('a patched realm gets the wrap too: its getters reach further realms (nested, or a frame of the top)', () => {
    const { patched, frame } = setup();
    const a = frame();
    const b = frame();
    giveModelContext(a.child);
    giveModelContext(b.child);
    void a.f.contentWindow; // A is patched, and so are A's own frame getters
    expect(patched).toEqual([a.child]);

    // A's (native-looking) getter applied to a frame element of the top document.
    const aGetter = Object.getOwnPropertyDescriptor((a.child as Win).HTMLIFrameElement.prototype, 'contentWindow')!.get!;
    expect(Reflect.apply(aGetter, b.f, [])).toBe(b.child);
    expect(patched).toEqual([a.child, b.child]);

  });

  it('nested realm with WebMCP is patched through the parent realm getter', () => {
    const { patched, frame } = setup();
    const a = frame();
    giveModelContext(a.child);
    void a.f.contentDocument;
    const aWin = a.child as Win;
    const aGetter = Object.getOwnPropertyDescriptor(aWin.HTMLIFrameElement.prototype, 'contentWindow')!;
    const inner = aWin.document.createElement('iframe');
    aWin.document.body.append(inner);
    // Reach the inner realm without any getter of A: through A's frames collection.
    const innerChild = aWin.frames[0] as Window & { ModelContext?: unknown };
    giveModelContext(innerChild);
    expect(Reflect.apply(aGetter.get!, inner, [])).toBe(innerChild);
    expect(patched).toEqual([a.child, innerChild]);
  });

  it('leaves realms that are already hooked or have no WebMCP', () => {
    const { patched, frame } = setup();
    const hooked = frame();
    giveModelContext(hooked.child, true);
    void hooked.f.contentWindow;
    const plain = frame();
    void plain.f.contentWindow;
    expect(patched).toEqual([]);
  });

  it('keeps the getter looking native and swallows a failing patch', () => {
    const top = realm();
    const before = Object.getOwnPropertyDescriptor(top.HTMLIFrameElement.prototype, 'contentWindow')!;
    installFrameGetterWrap(top as unknown as Window, () => {
      throw new Error('patch failed');
    });
    const after = Object.getOwnPropertyDescriptor(top.HTMLIFrameElement.prototype, 'contentWindow')!;
    expect(after.get).not.toBe(before.get);
    expect(after.get!.name).toBe(before.get!.name);
    expect(after.configurable).toBe(before.configurable);
    const f = top.document.createElement('iframe');
    top.document.body.append(f);
    const child = Reflect.apply(before.get!, f, []) as { ModelContext?: unknown };
    giveModelContext(child);
    expect(f.contentWindow).toBe(child);
  });
});
