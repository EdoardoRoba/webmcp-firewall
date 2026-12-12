/*
 * Built-ins the hook needs at call time, captured when this module is
 * evaluated. The hook runs at document_start, before any page script, so
 * these are the browser's own. Page script can later patch prototypes and
 * globals (Promise, Function.prototype.call, Map.prototype.get, ...), so hook
 * code must call only these captures (as plain calls, never through
 * .call/.apply/.bind or a prototype method) for anything it does at call time.
 *
 * Keep it to what is used; Tasks 10-12 extend it.
 */

import { MAX_INPUT_DEPTH, MAX_INPUT_NODES } from '../shared/constants';

const PromiseCtor = Promise;
const objectCreate = Object.create;
const setPrototypeOf = Reflect.setPrototypeOf;

/** A new native promise plus its resolve and reject functions. Construction uses no patchable method. */
export function newPromise<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new PromiseCtor<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A prototype-less dictionary: lookups never reach a (patchable) prototype chain. */
export function dict<V>(): Record<string, V | undefined> {
  return objectCreate(null) as Record<string, V | undefined>;
}

/**
 * Drops the prototype of a freshly built object. Values a promise is resolved
 * with must have no inherited `then`, or a page defining Object.prototype.then
 * could hijack the resolution.
 */
export function bare<T extends object>(o: T): T {
  setPrototypeOf(o, null);
  return o;
}

/*
 * Uncurried built-ins. Each is captured once here and invoked through the
 * captured Reflect.apply, so a page that later patches a prototype method,
 * Function.prototype.call/apply/bind or a global constructor reaches none of
 * them. Event init dictionaries passed to the constructors must be bare()
 * objects, or the constructor would read absent members from Object.prototype.
 */
const apply = Reflect.apply;
const getOwnDescriptor = Reflect.getOwnPropertyDescriptor;
const defineProperty = Reflect.defineProperty;
const objectKeys = Object.keys;
const isArray = Array.isArray;
const jsonStringify = JSON.stringify;
const jsonParse = JSON.parse;
const speciesSymbol = Symbol.species;
const dateNow = Date.now;
const mathRandom = Math.random;
const setTimeoutFn = setTimeout;
const clearTimeoutFn = clearTimeout;
const queueMicrotaskFn = queueMicrotask;
const ET = EventTarget.prototype;
const addEventListenerFn = ET.addEventListener;
const removeEventListenerFn = ET.removeEventListener;
const dispatchEventFn = ET.dispatchEvent;
const stopImmediatePropagationFn = Event.prototype.stopImmediatePropagation;
const createElementFn = Document.prototype.createElement;
const promiseThenFn = PromiseCtor.prototype.then;
const promiseProto = PromiseCtor.prototype;
const deleteProperty = Reflect.deleteProperty;
const getPrototypeOf = Reflect.getPrototypeOf;
const stringIndexOf = String.prototype.indexOf;
const stringLastIndexOf = String.prototype.lastIndexOf;
const stringSlice = String.prototype.slice;
const WeakSetCtor = WeakSet;
const weakSetAddFn = WeakSetCtor.prototype.add;
const weakSetHasFn = WeakSetCtor.prototype.has;
const weakSetDeleteFn = WeakSetCtor.prototype.delete;

function getterOf(proto: object, name: string): (self: unknown) => unknown {
  const desc = getOwnDescriptor(proto, name);
  const get = desc === undefined ? undefined : desc.get;
  if (get === undefined) throw new Error(`no getter ${name}`);
  return (self) => apply(get, self, []);
}
const relatedTargetGetter = getterOf(MouseEvent.prototype, 'relatedTarget');
const detailGetter = getterOf(CustomEvent.prototype, 'detail');
const abortedGetter = typeof AbortSignal === 'function' ? getterOf(AbortSignal.prototype, 'aborted') : null;
/** EventTarget.prototype.addEventListener in Chrome, resolved once through AbortSignal's own chain. */
const signalAddListenerFn = typeof AbortSignal === 'function' ? AbortSignal.prototype.addEventListener : addEventListenerFn;
const documentUrlGetter = getterOf(Document.prototype, 'URL');
const domExceptionNameGetter = getterOf(DOMException.prototype, 'name');
const AbortControllerCtor = typeof AbortController === 'function' ? AbortController : null;
const abortFn = AbortControllerCtor === null ? null : AbortControllerCtor.prototype.abort;
const controllerSignalGetter = AbortControllerCtor === null ? null : getterOf(AbortControllerCtor.prototype, 'signal');

/*
 * Promise.prototype.then looks up `constructor` and then Symbol.species to
 * build its result promise; both are patchable. promiseThen pins an own
 * `constructor` on the promise whose species is the captured Promise.
 */
const speciesHolder = bare({ [speciesSymbol]: PromiseCtor });
const pinnedConstructor = bare({ value: speciesHolder, writable: false, enumerable: false, configurable: false });

type Listener = (e: Event) => void;

export const P = bare({
  JSON_stringify: (value: unknown): string => jsonStringify(value),
  JSON_parse: (text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown): unknown => jsonParse(text, reviver),
  CustomEvent: CustomEvent,
  MouseEvent: MouseEvent,
  dispatchEvent: (target: EventTarget, event: Event): boolean => apply(dispatchEventFn, target, [event]),
  /** `capture` is a boolean, never an options object (which would be read through Object.prototype). */
  addEventListener: (target: EventTarget, type: string, fn: Listener, capture: boolean): void =>
    apply(addEventListenerFn, target, [type, fn, capture]),
  removeEventListener: (target: EventTarget, type: string, fn: Listener, capture: boolean): void =>
    apply(removeEventListenerFn, target, [type, fn, capture]),
  stopImmediatePropagation: (event: Event): void => apply(stopImmediatePropagationFn, event, []),
  /** Only for native promises the hook created; it pins their `constructor` (see above). */
  promiseThen: <T>(p: Promise<T>, onFulfilled?: (v: T) => unknown, onRejected?: (e: unknown) => unknown): Promise<unknown> => {
    defineProperty(p, 'constructor', pinnedConstructor);
    return apply(promiseThenFn, p, [onFulfilled, onRejected]);
  },
  /** True for a promise made by this realm's native Promise (not a page thenable or subclass instance). */
  isNativePromise: (x: unknown): x is Promise<unknown> =>
    typeof x === 'object' && x !== null && getPrototypeOf(x) === promiseProto,
  createElement: (doc: Document, tag: string): HTMLElement => apply(createElementFn, doc, [tag]),
  ErrorCtor: Error,
  setTimeout: (fn: () => void, ms: number): ReturnType<typeof setTimeout> => setTimeoutFn(fn, ms),
  clearTimeout: (t: ReturnType<typeof setTimeout> | undefined): void => clearTimeoutFn(t),
  /** Runs `fn` once the current script stack has emptied, after any event dispatch in progress has returned. */
  queueMicrotask: (fn: () => void): void => queueMicrotaskFn(fn),
  now: (): number => dateNow(),
  random: (): number => mathRandom(),
  /** MouseEvent.prototype.relatedTarget getter; throws on a non-MouseEvent. */
  relatedTarget: (event: Event): unknown => relatedTargetGetter(event),
  /** CustomEvent.prototype.detail getter; throws on a non-CustomEvent. */
  detail: (event: Event): unknown => detailGetter(event),
  /** AbortSignal.prototype.aborted getter; throws on a non-AbortSignal. */
  aborted: (signal: unknown): boolean => (abortedGetter === null ? false : abortedGetter(signal) === true),
  /** Adds a bubbling-phase 'abort' listener to an AbortSignal; throws on anything else. */
  onAbort: (signal: unknown, fn: Listener): void => apply(signalAddListenerFn, signal, ['abort', fn, false]),
  /** Document.prototype.URL getter. */
  documentUrl: (doc: Document): string => documentUrlGetter(doc) as string,
  indexOf: (s: string, search: string, from: number): number => apply(stringIndexOf, s, [search, from]),
  lastIndexOf: (s: string, search: string, from: number): number => apply(stringLastIndexOf, s, [search, from]),
  slice: (s: string, start: number, end: number): string => apply(stringSlice, s, [start, end]),
  /** ToString, as WebIDL DOMString conversion does: throws on a symbol, calls an object's own conversion once. */
  toStringValue: (x: unknown): string => `${x as string}`,
  getOwnDescriptor: (o: object, key: string): PropertyDescriptor | undefined => {
    const d = getOwnDescriptor(o, key);
    if (d !== undefined) setPrototypeOf(d, null);
    return d;
  },
  defineProperty: (o: object, key: string, desc: PropertyDescriptor): boolean => defineProperty(o, key, bare(desc)),
  deleteProperty: (o: object, key: string): boolean => deleteProperty(o, key),
  keys: (o: object): string[] => objectKeys(o),
  isArray: (x: unknown): boolean => isArray(x),
  getPrototypeOf: (o: object): object | null => getPrototypeOf(o),
  /** DOMException.prototype.name getter; throws on a non-DOMException. */
  domExceptionName: (e: unknown): unknown => domExceptionNameGetter(e),

  /** A new WeakSet; with no iterable the constructor looks up no `add`. Use it only through the three below. */
  newWeakSet: (): WeakSet<object> => new WeakSetCtor<object>(),
  weakSetAdd: (set: WeakSet<object>, v: object): void => {
    apply(weakSetAddFn, set, [v]);
  },
  weakSetHas: (set: WeakSet<object>, v: unknown): boolean => apply(weakSetHasFn, set, [v]) as boolean,
  weakSetDelete: (set: WeakSet<object>, v: unknown): boolean => apply(weakSetDeleteFn, set, [v]) as boolean,

  apply: <R>(fn: (...a: never[]) => R, self: unknown, args: readonly unknown[]): R => apply(fn as (...a: unknown[]) => R, self, args),

  /** A new AbortController and its signal (captured constructor and getter); null without AbortController. */
  newAbortController: (): { controller: AbortController; signal: AbortSignal } | null => {
    if (AbortControllerCtor === null || controllerSignalGetter === null) return null;
    const controller = new AbortControllerCtor();
    return bare({ controller, signal: controllerSignalGetter(controller) as AbortSignal });
  },
  /** AbortController.prototype.abort, captured; a no-op without AbortController. */
  abort: (controller: AbortController): void => {
    if (abortFn !== null) apply(abortFn, controller, []);
  },
});

/**
 * The descriptor of `key` on `o` or the nearest of its first `depth` prototypes (prototype-less),
 * or undefined. For capturing built-in members at installation; throws what the reads throw
 * (a cross-origin WindowProxy throws SecurityError).
 */
export function lookupDescriptor(o: object | null | undefined, key: string, depth = 8): PropertyDescriptor | undefined {
  let p: object | null = o === undefined ? null : o;
  for (let i = 0; i < depth && p !== null; i++) {
    const d = P.getOwnDescriptor(p, key);
    if (d !== undefined) return d;
    p = getPrototypeOf(p);
  }
  return undefined;
}

/** The getter of `key` on `o` or its prototypes, as a function of the receiver; null if there is none. */
export function getterIn(o: object | null | undefined, key: string): ((self: unknown) => unknown) | null {
  const d = lookupDescriptor(o, key);
  const get = d === undefined ? undefined : d.get;
  return typeof get === 'function' ? (self) => apply(get, self, []) : null;
}

/** The function value of `key` on `o` or its prototypes; null if there is none. */
export function methodIn(o: object | null | undefined, key: string): ((...a: never[]) => unknown) | null {
  const d = lookupDescriptor(o, key);
  const v = d === undefined ? undefined : d.value;
  return typeof v === 'function' ? (v as (...a: never[]) => unknown) : null;
}

const ProxyCtor = Proxy;

type AnyFn = (...a: unknown[]) => unknown;

/**
 * Replaces `obj[key]` with a non-configurable Proxy of the native function whose apply trap is
 * `trap`; no-op if absent, not a function, or already non-configurable (locked). The handler is
 * prototype-less: absent traps must not be found on a page-patched Object.prototype.
 */
export function lock(obj: object, key: string, trap: (target: AnyFn, thisArg: unknown, args: unknown[]) => unknown): void {
  const d = P.getOwnDescriptor(obj, key);
  if (d === undefined || typeof d.value !== 'function' || d.configurable !== true) return;
  const proxy = new ProxyCtor(d.value as AnyFn, bare({ apply: trap }));
  P.defineProperty(obj, key, { value: proxy, writable: false, enumerable: d.enumerable, configurable: false });
}

/**
 * Replaces the own method (`kind: 'method'`) or getter (`kind: 'getter'`) `key` of `obj` with a
 * Proxy of the native function that calls native with the caller's `this` and arguments, then
 * passes the result to `after` (which must not throw; it is guarded anyway) and returns it. The
 * property keeps its attributes. Name and length are the native ones; note that
 * Function.prototype.toString of a Proxy prints `function () { [native code] }` without the name.
 * No-op if the property is absent or not of that kind.
 */
export function wrapNative(obj: object | null, key: string, kind: 'method' | 'getter', after: (result: unknown) => void): void {
  if (obj === null) return;
  const d = P.getOwnDescriptor(obj, key);
  if (d === undefined) return;
  const original = kind === 'method' ? d.value : d.get;
  if (typeof original !== 'function') return;
  const proxy = new ProxyCtor(
    original as (...a: unknown[]) => unknown,
    bare({
      apply(target: (...a: unknown[]) => unknown, thisArg: unknown, args: unknown[]): unknown {
        const result = apply(target, thisArg, args);
        try {
          after(result);
        } catch {
          // best effort
        }
        return result;
      },
    }),
  );
  if (kind === 'method') P.defineProperty(obj, key, { value: proxy, writable: d.writable, enumerable: d.enumerable, configurable: d.configurable });
  else P.defineProperty(obj, key, { get: proxy, set: d.set, enumerable: d.enumerable, configurable: d.configurable });
}

/** Bounds of a copy: nesting depth (the outermost object or array is level 1) and values visited. */
export interface WireLimits {
  depth: number;
  nodes: number;
}

/** For a page value (arguments, schema, annotations, output). */
const VALUE_LIMITS: WireLimits = bare({ depth: MAX_INPUT_DEPTH, nodes: MAX_INPUT_NODES });
/**
 * For a whole channel message: room for the envelope around values already cut to VALUE_LIMITS
 * (a registration carries a schema and annotations).
 */
export const CHANNEL_LIMITS: WireLimits = bare({ depth: MAX_INPUT_DEPTH + 8, nodes: 3 * MAX_INPUT_NODES + 10_000 });

/**
 * A copy of `v` made only of prototype-less objects and arrays, so that
 * JSON.stringify finds no inherited toJSON and assignments hit no inherited
 * setter. Functions, symbols and bigints become undefined, as JSON drops
 * them; objects with a toJSON of their own (Date) are copied by own keys.
 * Throws past `limits` (a cycle included), so the recursion is at most
 * `limits.depth` frames deep and can never overflow the stack by itself.
 */
function nullProtoCopy(v: unknown, limits: WireLimits): unknown {
  const count = { n: 0 };
  setPrototypeOf(count, null);
  const copy = (x: unknown, depth: number): unknown => {
    if (++count.n > limits.nodes) throw new P.ErrorCtor('not serialisable');
    if (typeof x === 'function' || typeof x === 'bigint' || typeof x === 'symbol') return undefined;
    if (typeof x !== 'object' || x === null) return x;
    if (depth >= limits.depth) throw new P.ErrorCtor('not serialisable');
    if (isArray(x)) {
      const out: unknown[] = [];
      setPrototypeOf(out, null);
      const arr = x as unknown[];
      const n = arr.length;
      for (let i = 0; i < n; i++) out[i] = copy(arr[i], depth + 1);
      return out;
    }
    const out = objectCreate(null) as Record<string, unknown>;
    const src = x as Record<string, unknown>;
    const keys = objectKeys(src);
    const n = keys.length;
    for (let i = 0; i < n; i++) {
      const k = keys[i] as string;
      out[k] = copy(src[k], depth + 1);
    }
    return out;
  };
  return copy(v, 0);
}

/**
 * JSON text for `v` that no patched prototype can alter. Throws if `v` cannot be serialised or is
 * past `limits` (by default MAX_INPUT_DEPTH levels and MAX_INPUT_NODES values).
 */
export function toWire(v: unknown, limits: WireLimits = VALUE_LIMITS): string {
  const s = jsonStringify(nullProtoCopy(v, limits)) as string | undefined;
  if (typeof s !== 'string') throw new P.ErrorCtor('not serialisable');
  return s;
}

function dropPrototype(this: unknown, _key: string, value: unknown): unknown {
  if (typeof value === 'object' && value !== null) setPrototypeOf(value, null);
  return value;
}

/** Parses JSON text into prototype-less objects and arrays, so reads of absent fields never reach a patched prototype. */
export function fromWire(s: string): unknown {
  return jsonParse(s, dropPrototype);
}
