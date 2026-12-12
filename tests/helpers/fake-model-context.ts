/*
 * A stand-in for Chrome's native WebMCP API (ModelContext) in jsdom. Each install defines a fresh
 * class, because the hook locks the prototype methods it patches (non-configurable). Built-ins it
 * needs are captured at module evaluation, so tests that patch Promise.prototype or
 * Function.prototype do not break the fake itself.
 */

const apply = Reflect.apply;
const resolved = Promise.resolve.bind(Promise);
const rejected = Promise.reject.bind(Promise);
const promiseThen = Promise.prototype.then;
const defineProperty = Reflect.defineProperty;

/** then() on a promise the fake made, immune to a patched Promise.prototype.then/constructor. */
function chain<T>(p: Promise<unknown>, fn: () => T): Promise<T> {
  defineProperty(p, 'constructor', { value: Promise, configurable: true });
  return apply(promiseThen, p, [fn]) as Promise<T>;
}

export interface StoredTool {
  /** The object native received: `this` of execute. */
  def: Record<string, unknown>;
  name: string;
  description: string;
  execute: (...a: unknown[]) => unknown;
}

export interface ToolView {
  name: string;
  description: string;
  /** As Chrome's `Tool.inputSchema`: the registered schema object. */
  inputSchema?: unknown;
  window: unknown;
}

export interface FakeModelContext extends EventTarget {
  registerTool(def: unknown, opts?: { signal?: AbortSignal }): Promise<undefined>;
  unregisterTool(name: string): void;
  executeTool(tool: string | ToolView, input: unknown, opts?: unknown): Promise<unknown>;
  getTools(): Promise<ToolView[]>;
}

export interface FakeInstall {
  ModelContext: { prototype: FakeModelContext; new (): FakeModelContext };
  mc: FakeModelContext;
  tools: Map<string, StoredTool>;
  /** Names of native methods in call order ('registerTool', 'executeTool', ...). */
  nativeCalls: string[];
  /** Every promise native registerTool returned, in order. */
  registerResults: Promise<undefined>[];
  /**
   * Set `rejectNextRegister` to make the next registerTool reject with that value. Set
   * `settleLater` to resolve each registration one macrotask after its toolchange event (as Chrome
   * may), instead of at once.
   */
  control: { rejectNextRegister: unknown; settleLater?: boolean };
}

export function installFakeModelContext(win: Window & typeof globalThis = window): FakeInstall {
  const tools = new Map<string, StoredTool>();
  const nativeCalls: string[] = [];
  const registerResults: Promise<undefined>[] = [];
  const control: FakeInstall['control'] = { rejectNextRegister: undefined };
  const changed = (target: EventTarget) => queueMicrotask(() => target.dispatchEvent(new Event('toolchange')));

  class ModelContext extends EventTarget {
    registerTool(def: unknown, opts?: { signal?: AbortSignal }): Promise<undefined> {
      nativeCalls[nativeCalls.length] = 'registerTool';
      const result = this.register(def, opts);
      registerResults[registerResults.length] = result;
      return result;
    }

    private register(def: unknown, opts?: { signal?: AbortSignal }): Promise<undefined> {
      if (control.rejectNextRegister !== undefined) {
        const reason = control.rejectNextRegister;
        control.rejectNextRegister = undefined;
        return rejected(reason);
      }
      if (typeof def !== 'object' || def === null) return rejected(new TypeError('definition required'));
      const d = def as Record<string, unknown>;
      const name = d.name;
      const description = d.description;
      const execute = d.execute;
      if (typeof name !== 'string' || typeof description !== 'string' || typeof execute !== 'function') {
        return rejected(new TypeError('name, description and execute are required'));
      }
      if (tools.has(name)) return rejected(new DOMException(`Duplicate tool name: ${name}`, 'InvalidStateError'));
      const stored: StoredTool = { def: d, name, description, execute: execute as (...a: unknown[]) => unknown };
      tools.set(name, stored);
      // As in Chrome: an abort removes that registration only (not a later one of the same name).
      opts?.signal?.addEventListener('abort', () => {
        if (tools.get(name) !== stored) return;
        tools.delete(name);
        changed(this);
      });
      changed(this);
      if (control.settleLater === true) return new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 0));
      return resolved(undefined);
    }

    unregisterTool(name: string): void {
      nativeCalls[nativeCalls.length] = 'unregisterTool';
      if (tools.delete(name)) changed(this);
    }

    /** Native signature: `tool` is a view from getTools() or a name string. Execute runs later, as in Chrome. */
    executeTool(tool: string | ToolView, input: unknown, opts?: unknown): Promise<unknown> {
      void opts;
      nativeCalls[nativeCalls.length] = 'executeTool';
      const name = typeof tool === 'string' ? tool : tool.name;
      const stored = tools.get(name);
      if (!stored) return rejected(new DOMException(`No tool named ${name}`, 'NotFoundError'));
      return chain(resolved(undefined), () => apply(stored.execute, stored.def, [input, {}]));
    }

    async getTools(): Promise<ToolView[]> {
      return [...tools.values()].map((t) => ({ name: t.name, description: t.description, inputSchema: t.def.inputSchema, window: win }));
    }
  }

  const mc = new ModelContext();
  (win as unknown as { ModelContext: unknown }).ModelContext = ModelContext;
  Object.defineProperty(win.document, 'modelContext', { value: mc, configurable: true });
  return { ModelContext: ModelContext as unknown as FakeInstall['ModelContext'], mc, tools, nativeCalls, registerResults, control };
}
