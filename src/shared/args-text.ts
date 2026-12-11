/**
 * The approval window's view of a call's arguments, shared by the worker (which renders them before
 * it sends the request, so the window never receives the page's raw, possibly huge, value) and the
 * UI pages (`src/ui/shared/text.ts` re-exports it). Pure; never throws; every input may come from a
 * page, and the result is rendered as text nodes only.
 */
import { invisiblePattern } from './invisible';

export const CUT_MARK = '… (cut)';

/** The first `n` UTF-16 units of `s`, one fewer if that would split a surrogate pair. */
export function headUnits(s: string, n: number): string {
  if (n <= 0) return '';
  const c = s.charCodeAt(n - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? n - 1 : n);
}

/** Invisible and bidi characters, except tab and newline (which a `<pre>` shows as they are). */
const HIDDEN = invisiblePattern([0x09, 0x0a]);

/** ⟨U+XXXX⟩ for one invisible character. */
export const invisibleToken = (ch: string): string => `⟨U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}⟩`;

/**
 * Shows every invisible, control or bidi character as a token like ⟨U+202E⟩, so text cannot
 * reorder itself, hide characters, or make two different strings look the same.
 */
export function visible(text: string): string {
  return text.replace(HIDDEN, invisibleToken);
}

/** A string value longer than this (in code points) is shown as its head and tail only. */
export const ARG_STRING_CHARS = 2000;
export const ARG_HEAD_CHARS = 1500;
export const ARG_TAIL_CHARS = 300;
export const ARG_KEY_CHARS = 100;
export const ARG_MAX_DEPTH = 8;
export const ARG_MAX_NODES = 500;
/** Hard ceiling on the whole text (the `<pre>` scrolls below it), before the cut mark and the "more fields" count. */
export const ARGS_MAX_CHARS = 20_000;
export const ARGS_INCOMPLETE = 'This call has more input than can be shown. Deny if unsure.';
/** Shown in place of arguments the renderer could not walk. */
export const ARGS_NOT_SHOWN = 'The arguments could not be shown.';
/** Shown in place of a rendering still too large to send to the approval window. */
export const argsTooLarge = (bytes: number): string => `The arguments are too large to show (${bytes} bytes).`;

export interface ArgsText {
  text: string;
  /** Some of the input is not shown (a cut string or key, node or length limit): the page shows ARGS_INCOMPLETE. */
  incomplete: boolean;
}

/**
 * Strings up to this many UTF-16 units get an exact "characters not shown" count (one pass that
 * allocates nothing); longer ones get "about N", N in UTF-16 units, so a render never scans tens of
 * megabytes. Nothing here copies or splits a whole string: head and tail are found by walking code
 * points from each end.
 */
export const EXACT_COUNT_UNITS = 1_000_000;

const isHigh = (c: number): boolean => c >= 0xd800 && c <= 0xdbff;
const isLow = (c: number): boolean => c >= 0xdc00 && c <= 0xdfff;

/** The index just after the first `n` code points of `s` (a lone surrogate counts as one, as in `Array.from`). */
function afterCodePoints(s: string, n: number): number {
  let i = 0;
  for (let k = 0; k < n && i < s.length; k++) i += isHigh(s.charCodeAt(i)) && i + 1 < s.length && isLow(s.charCodeAt(i + 1)) ? 2 : 1;
  return i;
}

/** The index where the last `n` code points of `s` begin. */
function beforeCodePoints(s: string, n: number): number {
  let j = s.length;
  for (let k = 0; k < n && j > 0; k++) j -= isLow(s.charCodeAt(j - 1)) && j >= 2 && isHigh(s.charCodeAt(j - 2)) ? 2 : 1;
  return j;
}

/** Whether `s` has more than `n` code points; reads at most 2n + 2 units. */
function longerThan(s: string, n: number): boolean {
  return s.length > n && afterCodePoints(s, n) < s.length;
}

/** Code points in `s` (only called for strings up to EXACT_COUNT_UNITS). */
function codePoints(s: string): number {
  let pairs = 0;
  for (let i = 0; i + 1 < s.length; i++) {
    if (isHigh(s.charCodeAt(i)) && isLow(s.charCodeAt(i + 1))) {
      pairs++;
      i++;
    }
  }
  return s.length - pairs;
}

/** How many characters of `s` lie between `from` and `to`, in words: exact, or "about" for huge strings. */
function notShown(s: string, from: number, to: number, keptCodePoints: number): string {
  return s.length <= EXACT_COUNT_UNITS ? String(codePoints(s) - keptCodePoints) : `about ${to - from}`;
}

/** A string value: whole, or head and tail around a count, cut on code points. `cut` is set if cut. */
function stringValue(s: string, cutFlag: { cut: boolean }): string {
  if (!longerThan(s, ARG_STRING_CHARS)) return JSON.stringify(s);
  cutFlag.cut = true;
  const headEnd = afterCodePoints(s, ARG_HEAD_CHARS);
  const tailStart = beforeCodePoints(s, ARG_TAIL_CHARS);
  const count = notShown(s, headEnd, tailStart, ARG_HEAD_CHARS + ARG_TAIL_CHARS);
  return `${JSON.stringify(s.slice(0, headEnd))} … (${count} characters not shown) … ${JSON.stringify(s.slice(tailStart))}`;
}

function keyText(k: string, cutFlag: { cut: boolean }): string {
  if (!longerThan(k, ARG_KEY_CHARS)) return JSON.stringify(k);
  cutFlag.cut = true;
  const headEnd = afterCodePoints(k, ARG_KEY_CHARS);
  return `${JSON.stringify(k.slice(0, headEnd))}… (${notShown(k, headEnd, k.length, ARG_KEY_CHARS)} more characters)`;
}

/**
 * Arguments pretty-printed for a `<pre>`, JSON-like, in the caller's order. Each string is cut on
 * its own, head and tail kept, so one padded string cannot push other fields out of view. Keys are
 * shown up to ARG_MAX_NODES values, ARG_MAX_DEPTH levels and ARGS_MAX_CHARS characters of text in
 * all: past the node cap the rest is counted as "more fields not shown"; past the character cap the
 * text is cut and the top-level fields whose line was not completed are counted the same way
 * (nested ones are not). Any cut sets `incomplete` (the page then warns). Invisible characters are made visible.
 * Never throws.
 */
export function argsText(args: unknown): ArgsText {
  if (args === undefined) return { text: '(no arguments)', incomplete: false };
  let nodes = 0;
  /** Fields not shown in full (see the loop in `walk`). */
  let skipped = 0;
  let length = 0;
  let over = false;
  const cutFlag = { cut: false };
  const out: string[] = [];
  const emit = (s: string): void => {
    if (over) return;
    if (length + s.length > ARGS_MAX_CHARS) {
      out.push(headUnits(s, ARGS_MAX_CHARS - length), CUT_MARK);
      over = true;
      return;
    }
    out.push(s);
    length += s.length;
  };
  const ancestors = new Set<object>();

  const walk = (v: unknown, depth: number, indent: string): void => {
    nodes++;
    if (typeof v === 'string') return emit(stringValue(v, cutFlag));
    if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') return emit(String(v));
    if (v === null) return emit('null');
    if (typeof v !== 'object') return emit(String(v));
    if (ancestors.has(v)) return emit('⟨circular⟩');
    if (depth >= ARG_MAX_DEPTH) return emit('⟨nested⟩');
    const isArray = Array.isArray(v);
    const plain = isArray || Object.prototype.toString.call(v) === '[object Object]';
    if (!plain) return emit(v instanceof Date ? `⟨date ${Number.isNaN(v.getTime()) ? 'invalid' : v.toISOString()}⟩` : `⟨${Object.prototype.toString.call(v).slice(8, -1)}⟩`);
    const keys = isArray ? null : Object.keys(v);
    const size = isArray ? (v as unknown[]).length : keys!.length;
    const [open, close] = isArray ? ['[', ']'] : ['{', '}'];
    if (size === 0) return emit(open + close);
    ancestors.add(v);
    emit(`${open}\n`);
    const inner = `${indent}  `;
    for (let i = 0; i < size; i++) {
      if (!over && nodes < ARG_MAX_NODES) emit(inner);
      if (over || nodes >= ARG_MAX_NODES) {
        // Fields i.. get no line: counted past the node cap at any level, past the character cap
        // at the top level only.
        if (!over || depth === 0) skipped += size - i;
        break;
      }
      if (keys) emit(`${keyText(keys[i]!, cutFlag)}: `);
      walk(isArray ? (v as unknown[])[i] : (v as Record<string, unknown>)[keys![i]!], depth + 1, inner);
      emit(i < size - 1 ? ',\n' : '\n');
      if (over) {
        // The ceiling fell inside field i (key, value or separator): its line is not complete.
        if (depth === 0) skipped += size - i;
        break;
      }
    }
    emit(`${indent}${close}`);
    ancestors.delete(v);
  };

  try {
    walk(args, 0, '');
  } catch {
    return { text: ARGS_NOT_SHOWN, incomplete: true };
  }
  // Written past the character ceiling too (a few dozen characters), so the count is never cut.
  if (skipped > 0) out.push(`\n… ${skipped} more fields not shown`);
  return { text: visible(out.join('')), incomplete: skipped > 0 || over || cutFlag.cut };
}
