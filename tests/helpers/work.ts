/**
 * Deterministic work bounds for the "hostile input stays cheap" tests, in place of wall-clock
 * limits (which fail under CPU load). A test counts the work done on its input and compares the
 * count with a bound derived from the code's own caps: a walk that ignored a cap would do work in
 * proportion to the input (or exponential in a shared-reference DAG) and go far past the bound.
 */

/** Thrown once a counted input has been read more than its limit, so a runaway walk stops at once. */
export class ReadLimitExceeded extends Error {
  constructor(limit: number) {
    super(`more than ${limit} property reads`);
  }
}

export interface CountedReads<T> {
  /** The input to pass to the code under test, in place of the original. */
  value: T;
  /**
   * Work done through `value` so far, at any depth: string-keyed property reads (`get`),
   * descriptor reads (`getOwnPropertyDescriptor`: `Object.keys`, `Object.values`, `hasOwn` and
   * for…in each make them, one per key they look at) and key listings (`ownKeys`, one per call).
   */
  reads(): number;
  /**
   * Keys handed out by `ownKeys` (not in `reads`): a for…in or `Object.keys` lists every key of
   * an object at once, however early the loop stops, so this is the input's size, not a bound.
   */
  keysListed(): number;
  /** Whether the limit was passed (the code under test may have caught the throw). */
  exceeded(): boolean;
}

/**
 * Wraps `root` in proxies, built lazily as the code under test reads its way in, that count its
 * work (see `CountedReads.reads`). One proxy per object, so shared references and cycles keep
 * their identity (`Set`/`WeakMap` bookkeeping in the code under test still sees one object). Past
 * `limit` every further counted step throws ReadLimitExceeded. Only for plain objects and arrays
 * built by the test (not frozen ones).
 */
export function countReads<T>(root: T, limit: number): CountedReads<T> {
  let reads = 0;
  let keysListed = 0;
  let exceeded = false;
  const step = (): void => {
    if (++reads > limit) {
      exceeded = true;
      throw new ReadLimitExceeded(limit);
    }
  };
  const proxies = new WeakMap<object, object>();
  const wrap = (v: unknown): unknown => {
    if (v === null || typeof v !== 'object') return v;
    let p = proxies.get(v);
    if (p === undefined) {
      p = new Proxy(v, {
        get(target, key, receiver) {
          if (typeof key === 'string') step();
          return wrap(Reflect.get(target, key, receiver));
        },
        getOwnPropertyDescriptor(target, key) {
          if (typeof key === 'string') step();
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        ownKeys(target) {
          step();
          const keys = Reflect.ownKeys(target);
          keysListed += keys.length;
          return keys;
        },
      });
      proxies.set(v, p);
    }
    return p;
  };
  return { value: wrap(root) as T, reads: () => reads, keysListed: () => keysListed, exceeded: () => exceeded };
}

/**
 * Text work: a running count of the characters the code under test hands to scanning built-ins
 * (each regex scan, slice, JSON.parse, trim, …, charged by the length it covers), of the
 * characters it reads one by one from a `countedText`, and of the other captured helpers it calls.
 * Charges are upper bounds (a regex scan is charged the whole text). What it cannot see is a single
 * regex's own backtracking: that stays inside one built-in call.
 */
export const textWork = {
  units: 0,
  /** Past this many units a charge throws WorkLimitExceeded (set by `textWorkOf`). */
  limit: Infinity,
  exceeded: false,
  charge(n: number): void {
    this.units += n;
    if (this.units > this.limit) {
      this.exceeded = true;
      throw new WorkLimitExceeded(this.limit);
    }
  },
};

/** Thrown once a metered run passes its limit, so a runaway (e.g. quadratic) scan stops at once. */
export class WorkLimitExceeded extends Error {
  constructor(limit: number) {
    super(`more than ${limit} units of text work`);
  }
}

type Intrinsics = typeof import('../../src/shared/intrinsics');

/**
 * `src/shared/intrinsics` with every helper the shared scanners call charged to `textWork`. For a
 * test file's `vi.mock('../../src/shared/intrinsics', …)`; behaviour is unchanged.
 */
export function meteredIntrinsics(real: Intrinsics): Intrinsics {
  return {
    ...real,
    execAll(re, s, visit) {
      textWork.charge(String(s).length);
      real.execAll(re, s, (m) => {
        textWork.charge(1 + (m[0] as string).length);
        visit(m);
      });
    },
    slice(s, start, end) {
      const out = real.slice(s, start, end);
      textWork.charge(1 + out.length);
      return out;
    },
    jsonParseValue(text) {
      textWork.charge(1 + text.length);
      return real.jsonParseValue(text);
    },
    trim(s) {
      textWork.charge(1 + s.length);
      return real.trim(s);
    },
    isSpace(c) {
      textWork.charge(1);
      return real.isSpace(c);
    },
    push(arr, v) {
      textWork.charge(1);
      real.push(arr, v);
    },
    sortBy(items, key) {
      textWork.charge(1 + items.length);
      return real.sortBy(items, key);
    },
    int32Array(n) {
      textWork.charge(1 + n);
      return real.int32Array(n);
    },
  };
}

/**
 * `s` as a String object whose index and `length` reads are each charged one unit to `textWork`
 * (so a scanner's own loops are counted too). Converts to the same primitive `s`, so built-ins that
 * take it cost what they would on `s`. Only for code that does not check `typeof text`.
 */
export function countedText(s: string): string {
  const toPrimitive = (): string => s;
  return new Proxy(new String(s), {
    get(target, key) {
      if (key === 'toString' || key === 'valueOf' || key === Symbol.toPrimitive) return toPrimitive;
      if (typeof key === 'string') textWork.charge(1);
      const v = Reflect.get(target, key, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(s) : v;
    },
  }) as unknown as string;
}

const SCANNING_STRING_METHODS = ['slice', 'substring', 'includes', 'indexOf', 'lastIndexOf', 'toLowerCase', 'toUpperCase', 'replace', 'replaceAll', 'matchAll', 'match', 'split', 'trim', 'startsWith', 'endsWith'] as const;

/**
 * Runs `f` with String.prototype's scanning methods and JSON.parse / JSON.stringify charged to
 * `textWork` (by the length of the string they work on; slice and substring by their result), then
 * puts the originals back. For code that calls those built-ins directly (not through intrinsics).
 */
export function withMeteredNatives<T>(f: () => T): T {
  const proto = String.prototype as unknown as Record<string, (...a: unknown[]) => unknown>;
  const saved = SCANNING_STRING_METHODS.map((name) => [name, proto[name]!] as const);
  const parse = JSON.parse;
  const stringify = JSON.stringify;
  for (const [name, orig] of saved) {
    proto[name] = function (this: string, ...a: unknown[]) {
      const out = orig.apply(this, a);
      textWork.charge(1 + (name === 'slice' || name === 'substring' ? (out as string).length : String(this).length));
      return out;
    };
  }
  JSON.parse = function (text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) {
    textWork.charge(1 + String(text).length);
    return parse(text, reviver);
  } as typeof JSON.parse;
  JSON.stringify = function (...a: Parameters<typeof JSON.stringify>) {
    const out = stringify(...a);
    textWork.charge(1 + (typeof out === 'string' ? out.length : 0));
    return out;
  } as typeof JSON.stringify;
  try {
    return f();
  } finally {
    for (const [name, orig] of saved) proto[name] = orig;
    JSON.parse = parse;
    JSON.stringify = stringify;
  }
}

/**
 * The text work `f` did (see `textWork`), stopped by a throw past `limit` units. `exceeded` is
 * also set when the code under test caught that throw (it fails open on internal errors).
 */
export function textWorkOf(f: () => unknown, limit: number): { work: number; exceeded: boolean } {
  textWork.units = 0;
  textWork.limit = limit;
  textWork.exceeded = false;
  try {
    f();
  } catch (e) {
    if (!(e instanceof WorkLimitExceeded)) throw e;
  } finally {
    textWork.limit = Infinity;
  }
  return { work: textWork.units, exceeded: textWork.exceeded };
}
