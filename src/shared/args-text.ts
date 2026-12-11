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
/** Hard ceiling on the whole text (the `<pre>` scrolls below it). */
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

/** A string value: whole, or head and tail around a count, cut on code points. `cut` is set if cut. */
function stringValue(s: string, cutFlag: { cut: boolean }): string {
  if (s.length <= ARG_STRING_CHARS) return JSON.stringify(s); // UTF-16 length ≥ code points
  const cps = Array.from(s);
  if (cps.length <= ARG_STRING_CHARS) return JSON.stringify(s);
  cutFlag.cut = true;
  const head = cps.slice(0, ARG_HEAD_CHARS).join('');
  const tail = cps.slice(cps.length - ARG_TAIL_CHARS).join('');
  return `${JSON.stringify(head)} … (${cps.length - ARG_HEAD_CHARS - ARG_TAIL_CHARS} characters not shown) … ${JSON.stringify(tail)}`;
}

function keyText(k: string, cutFlag: { cut: boolean }): string {
  const cps = k.length <= ARG_KEY_CHARS ? null : Array.from(k);
  if (cps === null || cps.length <= ARG_KEY_CHARS) return JSON.stringify(k);
  cutFlag.cut = true;
  return `${JSON.stringify(cps.slice(0, ARG_KEY_CHARS).join(''))}… (${cps.length - ARG_KEY_CHARS} more characters)`;
}

/**
 * Arguments pretty-printed for a `<pre>`, JSON-like, in the caller's order. Each string is cut on
 * its own, head and tail kept, so one padded string cannot push other fields out of view. Keys are
 * shown up to ARG_MAX_NODES values, ARG_MAX_DEPTH levels and ARGS_MAX_CHARS characters of text in
 * all: past the node cap the rest is counted as "more fields not shown", past the character cap the
 * text is cut, so many or long keys can still hide later fields. Any cut sets `incomplete` (the page
 * then warns). Invisible characters are made visible. Never throws.
 */
export function argsText(args: unknown): ArgsText {
  if (args === undefined) return { text: '(no arguments)', incomplete: false };
  let nodes = 0;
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
      if (over) break;
      if (nodes >= ARG_MAX_NODES) {
        skipped += size - i;
        break;
      }
      emit(inner);
      if (keys) emit(`${keyText(keys[i]!, cutFlag)}: `);
      walk(isArray ? (v as unknown[])[i] : (v as Record<string, unknown>)[keys![i]!], depth + 1, inner);
      emit(i < size - 1 ? ',\n' : '\n');
    }
    emit(`${indent}${close}`);
    ancestors.delete(v);
  };

  try {
    walk(args, 0, '');
  } catch {
    return { text: ARGS_NOT_SHOWN, incomplete: true };
  }
  if (skipped > 0) emit(`\n… ${skipped} more fields not shown`);
  return { text: visible(out.join('')), incomplete: skipped > 0 || over || cutFlag.cut };
}
