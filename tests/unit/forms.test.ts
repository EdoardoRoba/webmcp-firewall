import { afterEach, describe, expect, it, vi } from 'vitest';
import { formHiddenReason, installFormGuard, MAX_FIELD_NAMES, MAX_NAME_CHARS, type GuardedFormNames } from '../../src/hook/forms';
import { P } from '../../src/hook/pristine';
import { VerdictClient } from '../../src/hook/verdict-client';
import { BLOCK_PREFIX, FAIL_OPEN_MS } from '../../src/shared/constants';
import type { EngineMessage, HookMessage } from '../../src/shared/protocol';
import { flush } from '../helpers/hook-harness';

type Win = Window & typeof globalThis;

/**
 * A fresh realm (a jsdom iframe window): each test patches its own prototypes, and vitest's global
 * `window` is Node's globalThis, which jsdom's EventTarget methods reject.
 */
function realm(html: string): Win {
  const frame = document.createElement('iframe');
  document.body.append(frame);
  const win = frame.contentWindow as Win;
  win.document.body.innerHTML = html;
  return win;
}
type FormSubmit = Extract<HookMessage, { kind: 'form-submit' }>;
type Engine = (m: HookMessage) => EngineMessage[];

const FORM = `<form id="f" toolname="send_payment" tooldescription="Sends a payment." toolautosubmit action="/pay">
  <input name="payee" value=""><input name="amount" value=""><input value="unnamed"><button>Send</button>
</form>`;

const blockForms: Engine = (m) =>
  m.kind === 'form-submit' ? [{ kind: 'verdict', callId: m.callId, verdict: { outcome: 'block', reason: 'test block', decidedBy: 'preset' } }] : [];
const allowForms: Engine = (m) =>
  m.kind === 'form-submit' ? [{ kind: 'verdict', callId: m.callId, verdict: { outcome: 'allow', decidedBy: 'preset' } }] : [];
const askForms: Engine = (m) =>
  m.kind === 'form-submit' ? [{ kind: 'verdict', callId: m.callId, verdict: { outcome: 'ask', approvalId: 'appr-1' } }] : [];

interface Page {
  win: Win;
  form: HTMLFormElement;
  /** Every promise handed to respondWith, in order. */
  responded: Promise<unknown>[];
  /** Forms the (pre-install) submit / reset ran on. */
  submits: HTMLFormElement[];
  resets: HTMLFormElement[];
  sent: HookMessage[];
  client: VerdictClient;
  /** Fires a trusted submit (jsdom's requestSubmit) whose native agentInvoked is `agent`. */
  agentSubmit(agent?: boolean): void;
  /** What installFormGuard returned. */
  guarded: GuardedFormNames | null;
  /** Makes the stand-in respondWith throw, as Chrome does for an already answered event. */
  control: { respondWithThrows: boolean };
  /** The same, for another form (e.g. one in a shadow root). */
  agentSubmitIn(form: HTMLFormElement): void;
  /** Page listeners that ran, by label. */
  pageRan: string[];
}

/**
 * A fresh jsdom window with stand-ins for Chrome's declarative WebMCP (SubmitEvent.prototype
 * agentInvoked / respondWith), spies for HTMLFormElement.prototype.submit / reset taken before the
 * hook captures them, a VerdictClient wired to `engine`, and the guard installed.
 */
interface SetupOptions {
  channel?: boolean;
  visible?: boolean;
  /** Replaces the VerdictClient handed to the guard (its `request` only). */
  request?: (m: HookMessage) => Promise<unknown>;
  /** Runs before the guard is installed. */
  before?: (win: Win) => void;
}

function setup(engine: Engine, html = FORM, opts: SetupOptions = {}): Page {
  const win = realm(html);
  let agent = false;
  const control = { respondWithThrows: false };
  const responded: Promise<unknown>[] = [];
  Object.defineProperty(win.SubmitEvent.prototype, 'agentInvoked', { get: () => agent, configurable: true });
  Object.defineProperty(win.SubmitEvent.prototype, 'respondWith', {
    value(p: Promise<unknown>) {
      if (control.respondWithThrows) throw new DOMException('already responded', 'InvalidStateError');
      responded.push(p);
    },
    configurable: true,
    writable: true,
  });
  const submits: HTMLFormElement[] = [];
  const resets: HTMLFormElement[] = [];
  const nativeReset = win.HTMLFormElement.prototype.reset;
  win.HTMLFormElement.prototype.submit = function (this: HTMLFormElement) {
    submits.push(this);
  };
  win.HTMLFormElement.prototype.reset = function (this: HTMLFormElement) {
    resets.push(this);
    Reflect.apply(nativeReset, this, []);
  };
  if (opts.visible !== false) {
    // jsdom has no layout: a plain on-screen box.
    win.Element.prototype.getBoundingClientRect = () => ({ left: 10, top: 10, width: 300, height: 50, right: 310, bottom: 60, x: 10, y: 10 }) as DOMRect;
  }

  const sent: HookMessage[] = [];
  let client: VerdictClient | null = null;
  const send = (m: HookMessage): boolean => {
    const wire = JSON.parse(JSON.stringify(m)) as HookMessage;
    sent.push(wire);
    if (opts.channel === false) return false;
    const replies = engine(wire);
    queueMicrotask(() => {
      for (const r of replies) client?.onEngineMessage(r);
    });
    return true;
  };
  client = new VerdictClient({
    send,
    now: () => Date.now(),
    setTimeout: ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms)) as typeof setTimeout,
    clearTimeout: ((t: ReturnType<typeof setTimeout>) => globalThis.clearTimeout(t)) as typeof clearTimeout,
  });
  let n = 0;
  opts.before?.(win);
  const guardClient = opts.request ? ({ request: opts.request } as unknown as VerdictClient) : client;
  const guarded = installFormGuard(win as unknown as Window, { client: guardClient, send, ids: () => `form-${++n}` });

  const form = win.document.querySelector('form') as HTMLFormElement;
  const pageRan: string[] = [];
  // Page listeners added after the hook, as a page would: window capture, form, window bubble.
  win.addEventListener('submit', (e) => {
    pageRan.push('window-capture');
    e.preventDefault(); // keeps jsdom from trying to navigate
  }, true);
  form.addEventListener('submit', () => pageRan.push('form'));
  win.addEventListener('submit', () => pageRan.push('window-bubble'));
  return {
    win,
    form,
    responded,
    submits,
    resets,
    sent,
    client,
    pageRan,
    guarded,
    control,
    agentSubmit(a = true) {
      agent = a;
      try {
        form.requestSubmit();
      } finally {
        agent = false;
      }
    },
    agentSubmitIn(other: HTMLFormElement) {
      agent = true;
      try {
        other.requestSubmit();
      } finally {
        agent = false;
      }
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

const formMessages = (sent: HookMessage[]): FormSubmit[] => sent.filter((m): m is FormSubmit => m.kind === 'form-submit');

describe('formHiddenReason', () => {
  const page = (html: string) => {
    const win = realm(html);
    return { win, form: win.document.querySelector('form') as HTMLFormElement };
  };
  const box = (win: Win, left: number, top: number, width = 300, height = 50) => {
    win.Element.prototype.getBoundingClientRect = () =>
      ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top }) as DOMRect;
  };

  it('off-screen form', () => {
    const { win, form } = page('<form style="position:absolute;left:-10000px" toolname="t"></form>');
    box(win, -10000, 0);
    expect(formHiddenReason(form, win as unknown as Window)).toBe('off-screen');
  });

  it('display:none form or ancestor', () => {
    const a = page('<form style="display:none" toolname="t"></form>');
    box(a.win, 10, 10);
    expect(formHiddenReason(a.form, a.win as unknown as Window)).toBe('display-none');
    const b = page('<div style="display:none"><div><form toolname="t"></form></div></div>');
    box(b.win, 10, 10);
    expect(formHiddenReason(b.form, b.win as unknown as Window)).toBe('display-none');
  });

  it('visible form', () => {
    const { win, form } = page('<form toolname="t"><input name="q"></form>');
    box(win, 10, 10);
    expect(formHiddenReason(form, win as unknown as Window)).toBeNull();
  });

  it('visibility, size, opacity, covered', () => {
    const v = page('<form style="visibility:hidden" toolname="t"></form>');
    box(v.win, 10, 10);
    expect(formHiddenReason(v.form, v.win as unknown as Window)).toBe('visibility-hidden');

    const z = page('<form toolname="t"></form>');
    box(z.win, 10, 10, 300, 0);
    expect(formHiddenReason(z.form, z.win as unknown as Window)).toBe('zero-size');

    const t = page('<div style="opacity:0.01"><form toolname="t"></form></div>');
    box(t.win, 10, 10);
    expect(formHiddenReason(t.form, t.win as unknown as Window)).toBe('transparent');

    const c = page('<form toolname="t"><input name="q"></form><div id="overlay"></div>');
    box(c.win, 10, 10);
    const overlay = c.win.document.getElementById('overlay');
    (c.win.Document.prototype as unknown as { elementFromPoint: unknown }).elementFromPoint = () => overlay;
    expect(formHiddenReason(c.form, c.win as unknown as Window)).toBe('covered');

    const inside = page('<form toolname="t"><input name="q"></form>');
    box(inside.win, 10, 10);
    const input = inside.win.document.querySelector('input');
    (inside.win.Document.prototype as unknown as { elementFromPoint: unknown }).elementFromPoint = () => input;
    expect(formHiddenReason(inside.form, inside.win as unknown as Window)).toBeNull();
  });

  it('page patches after the first check change nothing', () => {
    const { win, form } = page('<form style="display:none" toolname="t"></form>');
    box(win, -10000, 0);
    expect(formHiddenReason(form, win as unknown as Window)).toBe('display-none');
    win.getComputedStyle = (() => ({ getPropertyValue: () => 'block' })) as unknown as typeof win.getComputedStyle;
    win.Element.prototype.getBoundingClientRect = () => ({ left: 10, top: 10, width: 300, height: 50 }) as DOMRect;
    expect(formHiddenReason(form, win as unknown as Window)).toBe('display-none');
  });
});

describe('form guard', () => {
  it('block: respondWith resolves to the block string, page listeners never run, the form is reset', async () => {
    const p = setup(blockForms);
    (p.form.elements.namedItem('payee') as HTMLInputElement).value = 'p-alice';
    p.agentSubmit();
    expect(p.responded).toHaveLength(1);
    // Chrome cancels an open invocation on reset: the form is reset only after the answer.
    const resetsWhenAnswered = await (p.responded[0] as Promise<unknown>).then((v) => [v, p.resets.length]);
    expect(resetsWhenAnswered).toEqual([`${BLOCK_PREFIX}test block`, 0]);
    await flush();
    expect(p.pageRan).toEqual([]);
    expect(p.resets).toEqual([p.form]);
    expect(p.submits).toEqual([]);
    expect((p.form.elements.namedItem('payee') as HTMLInputElement).value).toBe('');
    const [m] = formMessages(p.sent);
    expect(m).toEqual({
      kind: 'form-submit',
      callId: 'form-1',
      toolName: 'send_payment',
      toolDescription: 'Sends a payment.',
      agentInvoked: true,
      hidden: null,
      autosubmit: true,
      fieldNames: ['payee', 'amount'],
      truncated: false,
    });
  });

  it('ask then allow: the pristine submit runs once, after the allow', async () => {
    const p = setup(askForms);
    p.agentSubmit();
    await flush();
    expect(p.submits).toEqual([]);
    const [m] = formMessages(p.sent);
    p.client.onEngineMessage({ kind: 'verdict', callId: m!.callId, verdict: { outcome: 'allow', decidedBy: 'person' } });
    await expect(p.responded[0]).resolves.toBe('');
    await flush();
    expect(p.submits).toEqual([p.form]);
    expect(p.resets).toEqual([]);
    expect(p.pageRan).toEqual([]);
  });

  it('allow: the submit captured before the page could patch it runs once', async () => {
    const p = setup(allowForms);
    const late: unknown[] = [];
    p.win.HTMLFormElement.prototype.submit = function (this: HTMLFormElement) {
      late.push(this);
    };
    p.agentSubmit();
    await expect(p.responded[0]).resolves.toBe('');
    await flush();
    expect(p.submits).toEqual([p.form]);
    expect(late).toEqual([]);
    expect(p.pageRan).toEqual([]);
  });

  it('agentInvoked false: untouched, page listeners run', async () => {
    const p = setup(blockForms);
    p.agentSubmit(false);
    await flush();
    expect(p.responded).toEqual([]);
    expect(formMessages(p.sent)).toEqual([]);
    expect(p.pageRan).toEqual(['window-capture', 'form', 'window-bubble']);
  });

  it('forged events (synthetic, agentInvoked defined on the event) are ignored', async () => {
    const p = setup(blockForms);
    const synthetic = new p.win.SubmitEvent('submit', { bubbles: true, cancelable: true });
    Object.defineProperty(synthetic, 'agentInvoked', { value: true });
    p.form.dispatchEvent(synthetic);
    class Forged extends p.win.SubmitEvent {
      get agentInvoked() {
        return true;
      }
    }
    p.form.dispatchEvent(new Forged('submit', { bubbles: true, cancelable: true }));
    await flush();
    expect(p.responded).toEqual([]);
    expect(formMessages(p.sent)).toEqual([]);
    expect(p.submits).toEqual([]);
    expect(p.resets).toEqual([]);
    expect(p.pageRan).toEqual(['window-capture', 'form', 'window-bubble', 'window-capture', 'form', 'window-bubble']);
  });

  it('a page patching agentInvoked after installation cannot make a user submit look agent-invoked', async () => {
    const p = setup(blockForms);
    Object.defineProperty(p.win.SubmitEvent.prototype, 'agentInvoked', { get: () => true, configurable: true });
    p.agentSubmit(false);
    await flush();
    expect(formMessages(p.sent)).toEqual([]);
    expect(p.pageRan).toEqual(['window-capture', 'form', 'window-bubble']);
  });

  it('page patches of event, element and form methods after installation change nothing', async () => {
    const p = setup(blockForms);
    const E = p.win.Event.prototype as unknown as Record<string, unknown>;
    E.preventDefault = () => undefined;
    E.stopImmediatePropagation = () => undefined;
    Object.defineProperty(E, 'target', { get: () => null, configurable: true });
    const El = p.win.Element.prototype as unknown as Record<string, unknown>;
    El.getAttribute = () => 'forged_name';
    El.hasAttribute = () => false;
    Object.defineProperty(p.win.HTMLFormElement.prototype, 'elements', { get: () => [], configurable: true });
    (p.win.SubmitEvent.prototype as unknown as Record<string, unknown>).respondWith = () => undefined;
    p.win.HTMLFormElement.prototype.reset = () => undefined;
    p.agentSubmit();
    await flush();
    expect(p.responded).toHaveLength(1);
    await expect(p.responded[0]).resolves.toBe(`${BLOCK_PREFIX}test block`);
    expect(p.resets).toEqual([p.form]);
    expect(p.pageRan).toEqual([]);
    const [m] = formMessages(p.sent);
    expect(m).toMatchObject({ toolName: 'send_payment', autosubmit: true, fieldNames: ['payee', 'amount'] });
  });

  it('controls named like form members (DOM clobbering) change nothing', async () => {
    const clobbered = `<form toolname="clobbered" toolautosubmit>
      <input name="submit"><input name="reset"><input name="elements"><input name="getAttribute"><input name="hasAttribute">
    </form>`;
    const blocked = setup(blockForms, clobbered);
    blocked.agentSubmit();
    await expect(blocked.responded[0]).resolves.toBe(`${BLOCK_PREFIX}test block`);
    await flush();
    expect(blocked.resets).toEqual([blocked.form]);
    expect(formMessages(blocked.sent)[0]).toMatchObject({
      toolName: 'clobbered',
      autosubmit: true,
      fieldNames: ['submit', 'reset', 'elements', 'getAttribute', 'hasAttribute'],
    });

    const allowed = setup(allowForms, clobbered);
    allowed.agentSubmit();
    await expect(allowed.responded[0]).resolves.toBe('');
    await flush();
    expect(allowed.submits).toEqual([allowed.form]);
  });

  it('bounded: field names capped, distinct and cut; tool name cut', async () => {
    const longName = 'n'.repeat(500);
    let inputs = `<input name="${longName}"><input name="dup"><input name="dup">`;
    for (let i = 0; i < 300; i++) inputs += `<input name="field${i}">`;
    const p = setup(blockForms, `<form toolname="${'t'.repeat(500)}">${inputs}</form>`);
    p.agentSubmit();
    await flush();
    const [m] = formMessages(p.sent);
    expect(m!.toolName).toBe('t'.repeat(MAX_NAME_CHARS));
    expect(m!.fieldNames).toHaveLength(MAX_FIELD_NAMES);
    expect(m!.fieldNames[0]).toBe('n'.repeat(MAX_NAME_CHARS));
    expect(m!.fieldNames.slice(1, 3)).toEqual(['dup', 'field0']);
    expect(m!.toolDescription).toBe('');
    expect(m!.autosubmit).toBe(false);
    expect(m!.truncated).toBe(true);
  });

  it('truncated: 201 distinct field names; a cut tool name; nothing cut', async () => {
    let inputs = '';
    for (let i = 0; i < 201; i++) inputs += `<input name="field${i}">`;
    const many = setup(blockForms, `<form toolname="t">${inputs}</form>`);
    many.agentSubmit();
    await flush();
    expect(formMessages(many.sent)[0]).toMatchObject({ truncated: true });
    expect(formMessages(many.sent)[0]!.fieldNames).toHaveLength(MAX_FIELD_NAMES);

    let exact = '';
    for (let i = 0; i < 200; i++) exact += `<input name="field${i}"><input name="field${i}">`;
    const full = setup(blockForms, `<form toolname="t">${exact}</form>`);
    full.agentSubmit();
    await flush();
    expect(formMessages(full.sent)[0]).toMatchObject({ truncated: false });

    const longTool = setup(blockForms, `<form toolname="${'t'.repeat(129)}"><input name="q"></form>`);
    longTool.agentSubmit();
    await flush();
    expect(formMessages(longTool.sent)[0]).toMatchObject({ truncated: true, fieldNames: ['q'] });
  });

  it('hidden form is reported', async () => {
    const p = setup(blockForms, '<form toolname="hidden_form" style="display:none"><input name="q"></form>');
    p.agentSubmit();
    await flush();
    expect(formMessages(p.sent)[0]!.hidden).toBe('display-none');
  });

  it('no channel: fails open with cancel and inactive, then submits', async () => {
    const p = setup(blockForms, FORM, { channel: false });
    p.agentSubmit();
    await expect(p.responded[0]).resolves.toBe('');
    await flush();
    expect(p.submits).toEqual([p.form]);
    expect(p.sent.map((m) => m.kind)).toEqual(['form-submit', 'inactive', 'cancel']);
    expect(p.sent[1]).toEqual({ kind: 'inactive', reason: 'channel' });
    expect(p.sent[2]).toEqual({ kind: 'cancel', callId: 'form-1' });
    expect(p.pageRan).toEqual([]);
  });
  it('internal error while handling the verdict: fails open with hook-error and submits', async () => {
    const malformed = { kind: 'verdict' };
    Object.defineProperty(malformed, 'verdict', {
      get() {
        throw new Error('broken result');
      },
    });
    const p = setup(blockForms, FORM, { request: () => Promise.resolve(malformed) });
    p.agentSubmit();
    await expect(p.responded[0]).resolves.toBe('');
    await flush();
    expect(p.submits).toEqual([p.form]);
    expect(p.sent).toEqual([
      { kind: 'inactive', reason: 'hook-error' },
      { kind: 'cancel', callId: 'form-1' },
    ]);
  });

  it('engine silent: the form fails open on the timer with inactive + cancel, then submits', async () => {
    vi.useFakeTimers();
    const p = setup(() => []);
    p.agentSubmit();
    await vi.advanceTimersByTimeAsync(FAIL_OPEN_MS - 100);
    expect(p.submits).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(p.submits).toEqual([p.form]);
    expect(p.sent.map((m) => m.kind)).toEqual(['form-submit', 'inactive', 'cancel']);
    expect(p.sent[1]).toEqual({ kind: 'inactive', reason: 'timeout' });
    expect(p.sent[2]).toEqual({ kind: 'cancel', callId: 'form-1' });
    vi.useRealTimers();
    await expect(p.responded[0]).resolves.toBe('');
  });
  it('respondWith refused: the form is never submitted from that path, and it is reported', async () => {
    const p = setup(allowForms);
    p.control.respondWithThrows = true;
    p.agentSubmit();
    await flush();
    expect(p.submits).toEqual([]);
    expect(p.resets).toEqual([]);
    expect(formMessages(p.sent)).toEqual([]);
    expect(p.sent).toEqual([{ kind: 'inactive', reason: 'hook-error', detail: 'form-respondwith:send_payment' }]);
  });

  it('blocked latch: an internal error after the block string was handed over never submits', async () => {
    const p = setup(blockForms);
    const spy = vi.spyOn(P, 'setTimeout').mockImplementation(() => {
      throw new Error('timer refused');
    });
    try {
      p.agentSubmit();
      await expect(p.responded[0]).resolves.toBe(`${BLOCK_PREFIX}test block`);
      await flush();
    } finally {
      spy.mockRestore();
    }
    expect(p.submits).toEqual([]);
    expect(p.sent.map((m) => m.kind)).toEqual(['form-submit', 'inactive', 'cancel']);
  });
});

describe('form guard in shadow roots', () => {
  /** A form in a shadow root the page makes after installation, with a page capture listener on the root. */
  function shadowForm(p: Page, mode: 'open' | 'closed') {
    const host = p.win.document.createElement('div');
    p.win.document.body.append(host);
    const root = host.attachShadow({ mode });
    root.innerHTML = '<form toolname="shadow_form" toolautosubmit><input name="q"></form>';
    const form = root.querySelector('form') as HTMLFormElement;
    const rootRan: string[] = [];
    root.addEventListener('submit', () => rootRan.push('root'), true);
    return { host, root, form, rootRan };
  }
  it('agent submit in an attachShadow root (open or closed): blocked before the page root listener', async () => {
    for (const mode of ['open', 'closed'] as const) {
      const p = setup(blockForms);
      const s = shadowForm(p, mode);
      p.agentSubmitIn(s.form);
      await expect(p.responded[0]).resolves.toBe(`${BLOCK_PREFIX}test block`);
      await flush();
      expect(s.rootRan).toEqual([]);
      expect(p.resets).toEqual([s.form]);
      expect(formMessages(p.sent)[0]).toMatchObject({ toolName: 'shadow_form', fieldNames: ['q'] });
    }
  });

  it('open roots made before installation (as by the parser) are found by the scan at DOMContentLoaded', async () => {
    let early: { root: ShadowRoot; form: HTMLFormElement } | null = null;
    const p = setup(blockForms, FORM, {
      before: (win) => {
        const host = win.document.createElement('div');
        win.document.body.append(host);
        const outer = host.attachShadow({ mode: 'open' });
        const inner = win.document.createElement('div');
        outer.append(inner);
        const root = inner.attachShadow({ mode: 'open' });
        root.innerHTML = '<form toolname="nested_form"><input name="q"></form>';
        // Keeps jsdom from navigating on the first (unguarded) submit, then goes away.
        const once = (e: Event) => {
          e.preventDefault();
          root.removeEventListener('submit', once, true);
        };
        root.addEventListener('submit', once, true);
        early = { root, form: root.querySelector('form') as HTMLFormElement };
      },
    });
    p.agentSubmitIn(early!.form);
    await flush();
    expect(formMessages(p.sent)).toEqual([]); // not guarded yet
    p.win.dispatchEvent(new p.win.Event('DOMContentLoaded'));
    await flush(100);
    p.agentSubmitIn(early!.form);
    await expect(p.responded[0]).resolves.toBe(`${BLOCK_PREFIX}test block`);
    expect(formMessages(p.sent)[0]).toMatchObject({ toolName: 'nested_form' });
  });

  it('hidden check crosses shadow boundaries', () => {
    const p = setup(blockForms);
    const s = shadowForm(p, 'open');
    s.host.style.display = 'none';
    expect(formHiddenReason(s.form, p.win as unknown as Window)).toBe('display-none');
  });
  it('raced: a page root listener that already cancelled the submit wins; no submit, no reset, reported', async () => {
    let raced: HTMLFormElement | null = null;
    const p = setup(blockForms, FORM, {
      before: (win) => {
        const host = win.document.createElement('div');
        win.document.body.append(host);
        const root = host.attachShadow({ mode: 'open' });
        root.innerHTML = '<form toolname="raced_form"><input name="q"></form>';
        root.addEventListener('submit', (e) => e.preventDefault(), true);
        raced = root.querySelector('form') as HTMLFormElement;
      },
    });
    p.win.dispatchEvent(new p.win.Event('DOMContentLoaded'));
    await flush(100);
    p.agentSubmitIn(raced!);
    await flush();
    expect(p.responded).toEqual([]);
    expect(p.submits).toEqual([]);
    expect(p.resets).toEqual([]);
    expect(p.sent).toEqual([{ kind: 'inactive', reason: 'hook-error', detail: 'form-raced:raced_form' }]);
  });

  it('guarded form toolnames: the document and roots guarded at creation, not scan-found or detached roots', () => {
    const p = setup(blockForms, FORM, {
      before: (win) => {
        const host = win.document.createElement('div');
        win.document.body.append(host);
        host.attachShadow({ mode: 'open' }).innerHTML = '<form toolname="scan_found_form"></form>';
      },
    });
    shadowForm(p, 'closed');
    const detached = p.win.document.createElement('div').attachShadow({ mode: 'open' });
    detached.innerHTML = '<form toolname="detached_form"></form>';
    p.win.document.body.insertAdjacentHTML('beforeend', '<form toolname="" tooldescription="empty"></form><form></form>');
    p.win.dispatchEvent(new p.win.Event('DOMContentLoaded')); // the scan guards scan_found_form's root, but does not list it
    expect(p.guarded!()).toEqual({
      forms: [
        { name: 'send_payment', description: 'Sends a payment.' },
        { name: 'shadow_form', description: '' },
      ],
      truncated: false,
    });
  });

  it('registry of roots guarded at creation: full of detached roots, it prunes them instead of marking incomplete', () => {
    const p = setup(blockForms);
    for (let i = 0; i < 10_000; i++) p.win.document.createElement('div').attachShadow({ mode: 'open' });
    const s = shadowForm(p, 'open'); // the 10,001st root, connected
    void s;
    expect(p.guarded!()).toEqual({
      forms: [
        { name: 'send_payment', description: 'Sends a payment.' },
        { name: 'shadow_form', description: '' },
      ],
      truncated: false,
    });
  });

  it('a shadow root removed and reattached stays guarded', () => {
    const p = setup(blockForms);
    const host = p.win.document.createElement('div');
    p.win.document.body.append(host);
    host.attachShadow({ mode: 'open' }).innerHTML = '<form toolname="x"></form>';
    host.remove();
    // Fill the registry, then one more root: the prune drops every disconnected entry, x's root too.
    for (let i = 0; i < 9_999; i++) p.win.document.createElement('div').attachShadow({ mode: 'open' });
    p.win.document.createElement('div').attachShadow({ mode: 'open' });
    expect(p.guarded!().forms.map((f) => f.name)).toEqual(['send_payment']);
    p.win.document.body.append(host);
    expect(p.guarded!()).toEqual({
      forms: [
        { name: 'send_payment', description: 'Sends a payment.' },
        { name: 'x', description: '' },
      ],
      truncated: false,
    });
    // Still guarded at creation: an agent submit is blocked.
    const form = host.shadowRoot!.querySelector('form') as HTMLFormElement;
    p.agentSubmitIn(form);
    expect(formMessages(p.sent)[0]).toMatchObject({ toolName: 'x' });
  });

  it('a reattached root guarded at creation is listed once, inside a reattached open root too', () => {
    const p = setup(blockForms);
    const host = p.win.document.createElement('div');
    p.win.document.body.append(host);
    const outer = host.attachShadow({ mode: 'open' });
    const inner = p.win.document.createElement('span');
    outer.append(inner);
    inner.attachShadow({ mode: 'open' }).innerHTML = '<form toolname="nested_x"></form>';
    host.remove();
    for (let i = 0; i < 9_998; i++) p.win.document.createElement('div').attachShadow({ mode: 'open' });
    p.win.document.createElement('div').attachShadow({ mode: 'open' });
    p.win.document.body.append(host);
    expect(p.guarded!().forms.map((f) => f.name)).toEqual(['send_payment', 'nested_x']);
    expect(p.guarded!().forms.map((f) => f.name)).toEqual(['send_payment', 'nested_x']);
  });

  it('registry full of connected roots: the new root is left out and the list is marked incomplete', () => {
    const p = setup(blockForms);
    const holder = p.win.document.createElement('div');
    p.win.document.body.append(holder);
    for (let i = 0; i < 10_000; i++) {
      const host = p.win.document.createElement('span');
      holder.append(host);
      host.attachShadow({ mode: 'open' });
    }
    shadowForm(p, 'open');
    const g = p.guarded!();
    expect(g.truncated).toBe(true);
    expect(g.forms.map((f) => f.name)).toEqual(['send_payment']);
  });
});
