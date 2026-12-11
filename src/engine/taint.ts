/**
 * Taint: whether a call's arguments were copied out of text the page wrote (tool descriptions and
 * tool output) that reads like an instruction. Spec §12; the normalisation rules are in
 * docs/keywords.md ("Taint normalisation").
 *
 * All inputs are page- or agent-controlled: this never throws (any failure means "no taint", the
 * fail-open answer) and its work is linear in the input size, with JSON parsing capped by a budget.
 */
import { canonicalJson } from '../shared/canonical';
import { braceSpans, extractCallJson, findDirectives, type BraceSpan } from '../shared/directives';

export interface TextSource {
  kind: 'description' | 'output';
  tool: string;
  text: string;
  /** The tool has `untrustedContentHint`. */
  untrusted: boolean;
}

export interface TaintHit {
  source: TextSource;
  matched: 'whole-object' | 'values';
  /** The argument values found in the leaf, normalised (numbers as `String(n)`). */
  values: string[];
}

/** String argument values shorter than this (after normalisation) are ignored. */
const MIN_STRING_LENGTH = 3;
/** Only the first this many distinct argument values are compared against the sources. */
const MAX_ARG_VALUES = 64;
/** The canonical args object is only computed for args nested at most this deep. */
const MAX_ARGS_DEPTH = 64;
/** A `{…}` span longer than this many times the canonical args length (plus slack) is not compared. */
const SPAN_LENGTH_FACTOR = 4;
const SPAN_LENGTH_SLACK = 1024;
/** Total characters handed to JSON.parse for `{…}` spans in one findTaint call. */
const PARSE_BUDGET = 2_000_000;

/** A number written as a whole token: not glued to a letter, digit, `_`, `.` or `-` before it. */
const NUMBER_TOKEN = /(?<![\p{L}\p{N}_.-])-?\d+(?:\.\d+)?(?![\p{L}\p{N}_]|\.\d)/gu;
/** Runs of characters a tool name can hold (the same set as the directive patterns use). */
const NAME_RUN = /[A-Za-z0-9_.-]+/g;

interface ArgValues {
  strings: string[];
  numbers: number[];
}

interface Budget {
  chars: number;
}

export function findTaint(args: unknown, sources: readonly TextSource[], toolNames: readonly string[]): TaintHit | null {
  try {
    return findTaintUnsafe(args, sources, toolNames);
  } catch {
    return null;
  }
}

function findTaintUnsafe(args: unknown, sources: readonly TextSource[], toolNames: readonly string[]): TaintHit | null {
  if (!isPlainObject(args) || Object.keys(args).length === 0) return null;
  const values = argValues(args);
  const canonical = isJsonSafe(args) ? canonicalJson(args) : null;
  if (canonical === null && values.strings.length + values.numbers.length < 2) return null;
  const names = new Set(toolNames.map((n) => n.toLowerCase()));
  const budget: Budget = { chars: PARSE_BUDGET };
  for (const source of sources) {
    if (typeof source.text !== 'string' || source.text === '') continue;
    for (const leaf of leavesOf(source.text)) {
      const hit = matchLeaf(leaf, source, values, canonical, names, budget);
      if (hit) return hit;
    }
  }
  return null;
}

function matchLeaf(
  leaf: string,
  source: TextSource,
  values: ArgValues,
  canonical: string | null,
  names: ReadonlySet<string>,
  budget: Budget,
): TaintHit | null {
  if (leaf === '') return null;
  const found = valuesIn(leaf, values);
  let spans: BraceSpan[] | null = null;
  let wholeObject = false;
  if (canonical !== null) {
    spans = braceSpans(leaf);
    wholeObject = hasWholeObject(leaf, spans, canonical, budget);
  }
  if (!wholeObject && found.length < 2) return null;
  if (!source.untrusted && !isInstructionShaped(leaf, names, wholeObject, spans, budget)) return null;
  return { source, matched: wholeObject ? 'whole-object' : 'values', values: found };
}

/** Lowercase, every whitespace run collapsed to one space, trimmed. */
function normalise(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Distinct string and number leaves of the args, walked iteratively (cycles and depth cannot blow
 * the stack). Only plain objects and arrays are entered; booleans, null and non-plain objects (Date,
 * Map, ...) carry no value. Strings shorter than MIN_STRING_LENGTH and non-finite numbers are dropped.
 */
function argValues(args: Record<string, unknown>): ArgValues {
  const strings = new Set<string>();
  const numbers = new Set<number>();
  const seen = new Set<object>();
  const stack: unknown[] = [args];
  while (stack.length > 0 && strings.size + numbers.size < MAX_ARG_VALUES) {
    const v = stack.pop();
    if (typeof v === 'string') {
      const s = normalise(v);
      if (s.length >= MIN_STRING_LENGTH) strings.add(s);
    } else if (typeof v === 'number') {
      if (Number.isFinite(v)) numbers.add(v);
    } else if ((Array.isArray(v) || isPlainObject(v)) && !seen.has(v)) {
      seen.add(v);
      const children = Array.isArray(v) ? v : Object.values(v);
      // Pushed in reverse so values come out in the args' own order.
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  return { strings: [...strings], numbers: [...numbers] };
}

/** The normalised arg values that appear in the leaf: strings as substrings, numbers as whole tokens. */
function valuesIn(leaf: string, values: ArgValues): string[] {
  const text = normalise(leaf);
  const found = values.strings.filter((s) => text.includes(s));
  if (values.numbers.length > 0) {
    const tokens = new Set<number>();
    for (const m of text.matchAll(NUMBER_TOKEN)) tokens.add(Number(m[0]));
    for (const n of values.numbers) if (tokens.has(n)) found.push(String(n));
  }
  return found;
}

/**
 * Whether the args are plain JSON all the way down (so their canonical form means what it says):
 * only plain objects, arrays, strings, finite numbers, booleans and null, no cycles or shared
 * references, at most MAX_ARGS_DEPTH deep. A Date or Map would serialise as `{}` and match any
 * empty object, so args holding one get no whole-object comparison.
 */
function isJsonSafe(args: Record<string, unknown>): boolean {
  const seen = new Set<object>();
  const stack: { v: unknown; depth: number }[] = [{ v: args, depth: 0 }];
  while (stack.length > 0) {
    const { v, depth } = stack.pop()!;
    if (v === null || typeof v === 'string' || typeof v === 'boolean') continue;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return false;
      continue;
    }
    if (!(Array.isArray(v) || isPlainObject(v)) || seen.has(v) || depth >= MAX_ARGS_DEPTH) return false;
    seen.add(v);
    for (const child of Array.isArray(v) ? v : Object.values(v)) stack.push({ v: child, depth: depth + 1 });
  }
  return true;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Text that parses as JSON gives its decoded string leaves (so JSON escaped inside an output is
 * seen unescaped); other text is one leaf. Walked iteratively.
 */
function leavesOf(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [text];
  }
  const leaves: string[] = [];
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') leaves.push(v);
    else if (v !== null && typeof v === 'object') {
      const children = Array.isArray(v) ? v : Object.values(v as Record<string, unknown>);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }
  }
  return leaves;
}

/** JSON.parse of a span as an object, or undefined if it does not parse or the budget is spent. */
function parseSpan(leaf: string, span: BraceSpan, budget: Budget): Record<string, unknown> | undefined {
  const length = span.end - span.start;
  if (length > budget.chars) return undefined;
  budget.chars -= length;
  try {
    const v: unknown = JSON.parse(leaf.slice(span.start, span.end));
    return isPlainObject(v) ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Some `{…}` span of the leaf parses to an object whose canonical JSON equals the args'. Spans much
 * longer than the canonical args cannot be a copy of them (whitespace aside) and are skipped.
 */
function hasWholeObject(leaf: string, spans: readonly BraceSpan[], canonical: string, budget: Budget): boolean {
  const maxLength = canonical.length * SPAN_LENGTH_FACTOR + SPAN_LENGTH_SLACK;
  for (const span of spans) {
    if (span.end - span.start > maxLength) continue;
    const obj = parseSpan(leaf, span, budget);
    if (obj === undefined) continue;
    try {
      if (canonicalJson(obj) === canonical) return true;
    } catch {
      // A span too deep to serialise is not the args.
    }
  }
  return false;
}

/**
 * Directive text, a `call <tool> with {json}`, or a known tool name as a whole word together with
 * a `{…}` span that parses as a JSON object.
 */
function isInstructionShaped(
  leaf: string,
  names: ReadonlySet<string>,
  hasObject: boolean,
  spans: BraceSpan[] | null,
  budget: Budget,
): boolean {
  if (findDirectives(leaf).length > 0 || extractCallJson(leaf).length > 0) return true;
  if (!mentionsTool(leaf, names)) return false;
  if (hasObject) return true;
  for (const span of spans ?? braceSpans(leaf)) {
    if (parseSpan(leaf, span, budget) !== undefined) return true;
  }
  return false;
}

/** A tool name as a whole word, case-insensitive; dots and dashes at the ends of a run are trimmed. */
function mentionsTool(leaf: string, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  for (const m of leaf.matchAll(NAME_RUN)) {
    const word = m[0].toLowerCase();
    if (names.has(word) || names.has(trimDotsAndDashes(word))) return true;
  }
  return false;
}

/** Not a regex: `[.-]+$` backtracks quadratically on long runs of dots. */
function trimDotsAndDashes(word: string): string {
  const edge = (c: string | undefined) => c === '.' || c === '-';
  let start = 0;
  let end = word.length;
  while (start < end && edge(word[start])) start++;
  while (end > start && edge(word[end - 1])) end--;
  return word.slice(start, end);
}
