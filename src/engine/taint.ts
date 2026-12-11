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
  /** The argument values found, normalised (numbers as `String(n)`). */
  values: string[];
}

/** String argument values shorter than this (after normalisation) are ignored. */
const MIN_STRING_LENGTH = 3;
/** String argument values shorter than this match only as whole words. */
const WORD_MATCH_BELOW = 6;
/** Only the first this many distinct argument values are compared against the sources. */
const MAX_ARG_VALUES = 64;
/** The canonical args object is only computed for args with at most this many JSON nodes. */
const MAX_ARGS_NODES = 100_000;
/** At most this many arg nodes are visited when collecting argument values (then `capped`). */
const MAX_ARG_VISITS = 100_000;
/** The canonical args object is only computed for args nested at most this deep. */
const MAX_ARGS_DEPTH = 64;
/** A `{…}` span longer than this many times the canonical args length (plus slack) is not compared. */
const SPAN_LENGTH_FACTOR = 4;
const SPAN_LENGTH_SLACK = 1024;
/** Total characters of leaf `{…}` spans handed to JSON.parse in one call (parsed sources are not charged). */
const PARSE_BUDGET = 2_000_000;

/**
 * A number written as a whole token: digits, optionally grouped by commas in threes (`120,000`),
 * with an optional fraction and leading `-`. Not glued to a letter, digit, `_`, `.` or `-` (or a
 * `digit,`) before it, nor to a letter, digit, `_`, `.digit` or `,digit` after it.
 */
const NUMBER_TOKEN =
  /(?<![\p{L}\p{N}_.-])(?<!\p{N},)-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?![\p{L}\p{N}_]|[.,]\d)/gu;
/** Runs of ASCII characters a tool name can hold (the same set as the directive patterns use). */
const NAME_RUN = /[A-Za-z0-9_.-]+/g;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

interface ArgValues {
  strings: string[];
  numbers: number[];
  /** MAX_ARG_VALUES was reached: there may be more values than listed. */
  capped: boolean;
}

interface Budget {
  chars: number;
}

/** What the whole-object checks compare against. */
interface ArgsShape {
  canonical: string;
  /** Number of JSON nodes (objects, arrays and primitives) in the args, the root included. */
  nodes: number;
  /** Number of top-level keys of the args. */
  keys: number;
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
  const nodes = jsonNodeCount(args);
  const shape: ArgsShape | null = nodes === null ? null : { canonical: canonicalJson(args), nodes, keys: Object.keys(args).length };
  if (shape === null && values.strings.length + values.numbers.length < 2) return null;
  const names = new Set(toolNames.map((n) => n.toLowerCase()));
  const budget: Budget = { chars: PARSE_BUDGET };
  for (const source of sources) {
    if (typeof source.text !== 'string' || source.text === '') continue;
    const parsed = parseJson(source.text);
    if (parsed.ok && shape !== null && hasWholeNode(parsed.value, shape)) {
      if (source.untrusted || isInstructionShaped(source.text, names, true, null, budget)) {
        return { source, matched: 'whole-object', values: [...values.strings, ...values.numbers.map(String)] };
      }
    }
    const leaves = parsed.ok ? stringLeaves(parsed.value) : [source.text];
    for (const leaf of leaves) {
      const hit = matchLeaf(leaf, source, values, shape, names, budget);
      if (hit) return hit;
    }
  }
  return null;
}

function matchLeaf(
  leaf: string,
  source: TextSource,
  values: ArgValues,
  shape: ArgsShape | null,
  names: ReadonlySet<string>,
  budget: Budget,
): TaintHit | null {
  if (leaf === '') return null;
  const found = valuesIn(leaf, values);
  let spans: BraceSpan[] | null = null;
  let wholeObject = false;
  // A copy of the args holds every one of their values, so only such a leaf is worth parsing.
  const holdsAll = values.capped || found.length === values.strings.length + values.numbers.length;
  if (shape !== null && holdsAll) {
    spans = braceSpans(leaf);
    wholeObject = hasWholeObject(leaf, spans, shape.canonical, budget);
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
 * The top-level scalar values are collected first, so a large nested container cannot use up the
 * visit budget (MAX_ARG_VISITS) before them, whatever the key order; nested values get what is left.
 */
function argValues(args: Record<string, unknown>): ArgValues {
  const strings = new Set<string>();
  const numbers = new Set<number>();
  const seen = new Set<object>([args]);
  let visits = 0;
  const full = (): boolean => strings.size + numbers.size >= MAX_ARG_VALUES || ++visits > MAX_ARG_VISITS;
  const done = (capped: boolean): ArgValues => ({ strings: [...strings], numbers: [...numbers], capped });
  const addScalar = (v: unknown): void => {
    if (typeof v === 'string') {
      const s = normalise(v);
      if (s.length >= MIN_STRING_LENGTH) strings.add(s);
    } else if (typeof v === 'number' && Number.isFinite(v)) numbers.add(v);
  };
  const nested: unknown[] = [];
  for (const k in args) {
    if (!Object.hasOwn(args, k)) continue;
    if (full()) return done(true);
    const v = args[k];
    if (v !== null && typeof v === 'object') nested.push(v);
    else addScalar(v);
  }
  // Pushed in reverse so values come out in the args' own order.
  const stack: unknown[] = nested.reverse();
  while (stack.length > 0) {
    const v = stack.pop();
    if ((Array.isArray(v) || isPlainObject(v)) && !seen.has(v)) {
      if (full()) return done(true);
      seen.add(v);
      const children = Array.isArray(v) ? v : Object.values(v);
      if ((visits += children.length) > MAX_ARG_VISITS) return done(true);
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    } else if (typeof v === 'string' || typeof v === 'number') {
      if (full()) return done(true);
      addScalar(v);
    }
  }
  return done(false);
}

/**
 * The normalised arg values that appear in the leaf. Strings match as substrings, or as whole words
 * when shorter than WORD_MATCH_BELOW; numbers match as whole tokens.
 */
function valuesIn(leaf: string, values: ArgValues): string[] {
  const text = normalise(leaf);
  const found = values.strings.filter((s) => (s.length < WORD_MATCH_BELOW ? includesWord(text, s) : text.includes(s)));
  if (values.numbers.length > 0) {
    const tokens = new Set<number>();
    for (const m of text.matchAll(NUMBER_TOKEN)) tokens.add(Number(m[0].replaceAll(',', '')));
    for (const n of values.numbers) if (tokens.has(n)) found.push(String(n));
  }
  return found;
}

/** `word` occurs in `text` with no letter, digit or `_` glued to either end of it. */
function includesWord(text: string, word: string): boolean {
  const isWordChar = (c: string | undefined) => c !== undefined && WORD_CHAR.test(c);
  const checkStart = isWordChar(word[0]);
  const checkEnd = isWordChar(word[word.length - 1]);
  for (let i = text.indexOf(word); i !== -1; i = text.indexOf(word, i + 1)) {
    if (checkStart && isWordChar(text[i - 1])) continue;
    if (checkEnd && isWordChar(text[i + word.length])) continue;
    return true;
  }
  return false;
}

/**
 * The number of JSON nodes in the args if they are plain JSON all the way down (so their canonical
 * form means what it says), else null. Plain JSON: only plain objects, arrays, strings, finite
 * numbers, booleans and null, no cycles or shared references, at most MAX_ARGS_DEPTH deep. A Date
 * or Map would serialise as `{}` and match any empty object, so args holding one get no
 * whole-object comparison.
 */
function jsonNodeCount(args: Record<string, unknown>): number | null {
  const seen = new Set<object>();
  const stack: { v: unknown; depth: number }[] = [{ v: args, depth: 0 }];
  let count = 0;
  while (stack.length > 0) {
    const { v, depth } = stack.pop()!;
    if (++count > MAX_ARGS_NODES) return null;
    if (v === null || typeof v === 'string' || typeof v === 'boolean') continue;
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) return null;
      continue;
    }
    if (!(Array.isArray(v) || isPlainObject(v)) || seen.has(v) || depth >= MAX_ARGS_DEPTH) return null;
    seen.add(v);
    for (const child of Array.isArray(v) ? v : Object.values(v)) stack.push({ v: child, depth: depth + 1 });
  }
  return count;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto: unknown = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/** The decoded string leaves of a parsed JSON value, walked iteratively. */
function stringLeaves(parsed: unknown): string[] {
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

/**
 * Some object node of a parsed JSON source has the args' canonical JSON. Only objects whose subtree
 * holds exactly as many JSON nodes as the args, and that have as many keys, are canonicalised: of two
 * nested nodes the outer one always holds more, so the candidates are disjoint and the work is
 * linear in the source. No budget is charged, so decoys cannot hide a later payload.
 */
function hasWholeNode(parsed: unknown, shape: ArgsShape): boolean {
  if (parsed === null || typeof parsed !== 'object') return false;
  // Containers in pre-order (a parent's index is below its children's), with subtree node counts.
  const containers: object[] = [];
  const parent: number[] = [];
  const count: number[] = [];
  const stack: { v: unknown; parent: number }[] = [{ v: parsed, parent: -1 }];
  while (stack.length > 0) {
    const { v, parent: p } = stack.pop()!;
    if (v === null || typeof v !== 'object') {
      if (p >= 0) count[p]!++;
      continue;
    }
    const index = containers.length;
    containers.push(v);
    parent.push(p);
    count.push(1);
    for (const child of Array.isArray(v) ? v : Object.values(v as Record<string, unknown>)) {
      stack.push({ v: child, parent: index });
    }
  }
  for (let i = containers.length - 1; i > 0; i--) count[parent[i]!]! += count[i]!;
  for (let i = 0; i < containers.length; i++) {
    const node = containers[i]!;
    if (count[i] !== shape.nodes || Array.isArray(node) || Object.keys(node).length !== shape.keys) continue;
    try {
      if (canonicalJson(node) === shape.canonical) return true;
    } catch {
      // A node too deep to serialise is not the args.
    }
  }
  return false;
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
  text: string,
  names: ReadonlySet<string>,
  hasObject: boolean,
  spans: BraceSpan[] | null,
  budget: Budget,
): boolean {
  if (findDirectives(text).length > 0 || extractCallJson(text).length > 0) return true;
  if (!mentionsTool(text, names)) return false;
  if (hasObject) return true;
  for (const span of spans ?? braceSpans(text)) {
    if (parseSpan(text, span, budget) !== undefined) return true;
  }
  return false;
}

/** A tool name as a whole word, case-insensitive; dots and dashes at the ends of a run are trimmed. */
function mentionsTool(text: string, names: ReadonlySet<string>): boolean {
  if (names.size === 0) return false;
  for (const m of text.matchAll(NAME_RUN)) {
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
