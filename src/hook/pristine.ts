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
const hasRejectionEvent = typeof PromiseRejectionEvent === 'function';
const rejectionPromiseGetter = hasRejectionEvent ? getterOf(PromiseRejectionEvent.prototype, 'promise') : null;
const rejectionReasonGetter = hasRejectionEvent ? getterOf(PromiseRejectionEvent.prototype, 'reason') : null;

/*
 * Promise.prototype.then looks up `constructor` and then Symbol.species to
 * build its result promise; both are patchable. promiseThen pins an own
 * `constructor` on the promise whose species is the captured Promise.
 */
const speciesHolder = bare({ [speciesSymbol]: PromiseCtor });
const pinnedConstructor = bare({ value: speciesHolder, writable: false, enumerable: false, configurable: false });
/** As pinnedConstructor, but removable: for promises the page also holds (see thenQuiet). */
const transientConstructor = bare({ value: speciesHolder, writable: false, enumerable: false, configurable: true });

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
  /**
   * promiseThen for a native promise the page also holds (the one a native method returned to the
   * page): the pinned `constructor` is removed again once `then` returned, so the page sees the
   * promise unchanged. Callbacks are attached to `p` itself and run whatever the page patches later.
   */
  thenQuiet: <T>(p: Promise<T>, onFulfilled?: (v: T) => unknown, onRejected?: (e: unknown) => unknown): void => {
    if (!defineProperty(p, 'constructor', transientConstructor)) return;
    try {
      apply(promiseThenFn, p, [onFulfilled, onRejected]);
    } finally {
      deleteProperty(p, 'constructor');
    }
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
  /** PromiseRejectionEvent.prototype.promise getter (undefined where the event type is absent). */
  rejectionPromise: (e: Event): unknown => (rejectionPromiseGetter === null ? undefined : rejectionPromiseGetter(e)),
  rejectionReason: (e: Event): unknown => (rejectionReasonGetter === null ? undefined : rejectionReasonGetter(e)),
  /** DOMException.prototype.name getter; throws on a non-DOMException. */
  domExceptionName: (e: unknown): unknown => domExceptionNameGetter(e),
  /** The first data property `name` on `e` or its prototypes (a few levels); getters are not run. */
  errorName: (e: unknown): unknown => {
    let o: unknown = e;
    for (let depth = 0; depth < 8 && typeof o === 'object' && o !== null; depth++) {
      const d = getOwnDescriptor(o, 'name');
      if (d !== undefined) {
        setPrototypeOf(d, null);
        return d.get === undefined && d.set === undefined ? d.value : undefined;
      }
      o = getPrototypeOf(o);
    }
    return undefined;
  },
  apply: <R>(fn: (...a: never[]) => R, self: unknown, args: readonly unknown[]): R => apply(fn as (...a: unknown[]) => R, self, args),
});

/**
 * A copy of `v` made only of prototype-less objects and arrays, so that
 * JSON.stringify finds no inherited toJSON and assignments hit no inherited
 * setter. Functions, symbols and bigints become undefined, as JSON drops
 * them; objects with a toJSON of their own (Date) are copied by own keys.
 * A cycle overflows the stack and throws, as JSON.stringify would.
 */
function nullProtoCopy(v: unknown): unknown {
  if (typeof v === 'function' || typeof v === 'bigint' || typeof v === 'symbol') return undefined;
  if (typeof v !== 'object' || v === null) return v;
  if (isArray(v)) {
    const out: unknown[] = [];
    setPrototypeOf(out, null);
    const n = v.length;
    for (let i = 0; i < n; i++) out[i] = nullProtoCopy(v[i]);
    return out;
  }
  const out = objectCreate(null) as Record<string, unknown>;
  const src = v as Record<string, unknown>;
  const keys = objectKeys(src);
  const n = keys.length;
  for (let i = 0; i < n; i++) {
    const k = keys[i] as string;
    out[k] = nullProtoCopy(src[k]);
  }
  return out;
}

/** JSON text for `v` that no patched prototype can alter. Throws if `v` cannot be serialised. */
export function toWire(v: unknown): string {
  const s = jsonStringify(nullProtoCopy(v)) as string | undefined;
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
