/*
 * Built-ins captured when this module is evaluated, for shared code that also runs in the page's
 * MAIN world (bundled into the hook, evaluated at document_start before any page script). No DOM:
 * it is evaluated in the service worker too. Each is invoked through the captured Reflect.apply,
 * so a page that later patches a prototype method, Function.prototype.call or a global reaches
 * none of them. Arrays are grown with defineProperty (never `[[Set]]`, which an index setter on
 * Array.prototype could intercept) and lengths are own properties.
 */

const apply = Reflect.apply;
const defineProperty = Reflect.defineProperty;
const setPrototypeOf = Reflect.setPrototypeOf;
const regexpExec = RegExp.prototype.exec;
const stringSlice = String.prototype.slice;
const jsonParse = JSON.parse;
const isArrayFn = Array.isArray;
const Int32ArrayCtor = Int32Array;
const objectCreate = Object.create;

/** `re.exec(s)` with the captured exec. */
export function exec(re: RegExp, s: string): RegExpExecArray | null {
  return apply(regexpExec, re, [s]) as RegExpExecArray | null;
}

/** `s.slice(start, end)` with the captured slice. */
export function slice(s: string, start: number, end: number): string {
  return apply(stringSlice, s, [start, end]) as string;
}

/** Appends `v` as an own data property (no setter on Array.prototype can intercept it). */
export function push<T>(arr: T[], v: T): void {
  const d = { value: v, writable: true, enumerable: true, configurable: true };
  setPrototypeOf(d, null);
  defineProperty(arr, arr.length, d);
}

export function jsonParseValue(text: string): unknown {
  return jsonParse(text);
}

export function isArray(x: unknown): boolean {
  return isArrayFn(x);
}

export function int32Array(n: number): Int32Array {
  return new Int32ArrayCtor(n);
}

/** A prototype-less dictionary. */
export function dict<V>(): Record<string, V | undefined> {
  return objectCreate(null) as Record<string, V | undefined>;
}

const WHITESPACE = /\s/;

/** True if `c` (one UTF-16 unit) matches /\s/ (the set String.prototype.trim removes, too). */
export function isSpace(c: string): boolean {
  return exec(WHITESPACE, c) !== null;
}

/** `s.trim()` on captured built-ins. */
export function trim(s: string): string {
  let start = 0;
  let end = s.length;
  while (start < end && isSpace(s[start] as string)) start++;
  while (end > start && isSpace(s[end - 1] as string)) end--;
  return start === 0 && end === s.length ? s : slice(s, start, end);
}

/**
 * Every match of global regex `re` in `s`, in order, like `s.matchAll(re)` (empty matches advance by
 * one code unit). `re` must be module-private: its lastIndex is reset before and after.
 */
export function execAll(re: RegExp, s: string, visit: (m: RegExpExecArray) => void): void {
  re.lastIndex = 0;
  try {
    for (;;) {
      const m = exec(re, s);
      if (m === null) return;
      if ((m[0] as string).length === 0) re.lastIndex = re.lastIndex + 1;
      visit(m);
    }
  } finally {
    re.lastIndex = 0;
  }
}

/** Stable merge sort by a numeric key, on captured built-ins (Array.prototype.sort is stable too). */
export function sortBy<T>(items: T[], key: (x: T) => number): T[] {
  const n = items.length;
  if (n < 2) return items;
  let src: T[] = [];
  for (let i = 0; i < n; i++) push(src, items[i] as T);
  let dst: T[] = [];
  for (let width = 1; width < n; width *= 2) {
    dst = [];
    for (let lo = 0; lo < n; lo += 2 * width) {
      const mid = lo + width < n ? lo + width : n;
      const hi = lo + 2 * width < n ? lo + 2 * width : n;
      let i = lo;
      let j = mid;
      while (i < mid && j < hi) {
        if (key(src[j] as T) < key(src[i] as T)) push(dst, src[j++] as T);
        else push(dst, src[i++] as T);
      }
      while (i < mid) push(dst, src[i++] as T);
      while (j < hi) push(dst, src[j++] as T);
    }
    src = dst;
  }
  return src;
}
