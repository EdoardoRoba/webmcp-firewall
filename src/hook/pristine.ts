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

/** A new native promise plus its resolve function. Construction uses no patchable method. */
export function newPromise<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new PromiseCtor<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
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
