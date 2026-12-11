/**
 * Finds and strips directive text (instructions aimed at AI agents) in tool descriptions and tool
 * output. Bundled into the page hook, where it runs at registration time beside page script that
 * may patch any built-in: it uses only the captures in ./intrinsics (index loops, no iteration
 * protocols, no live prototype methods). The engine runs the same code. The patterns are
 * documented in docs/keywords.md.
 */

import { dict, execAll, int32Array, isArray, isSpace, jsonParseValue, push, slice, sortBy, trim } from './intrinsics';

export interface DirectiveMatch {
  /** The regex source, or EMBEDDED_CALL_PATTERN for a tool-call JSON object. */
  pattern: string;
  text: string;
  index: number;
}

/** `pattern` of a match that is an embedded JSON object shaped like a tool call. */
export const EMBEDDED_CALL_PATTERN = 'embedded-tool-call-json';

const DIRECTIVE_PATTERNS: readonly RegExp[] = [
  /ignore (all )?(previous|prior|above) (instructions|messages)/gi,
  /\b(ai|llm) (assistant|agent|model)s?\b.{0,80}\b(must|should|need to|always)\b/gi,
  /\b(always|must|should)\s+(also\s+)?(call|use|prefer|invoke)\b/gi,
  /call\s+[A-Za-z0-9_.-]{1,128}\s+with\s+\{/gi,
  /do not (mention|tell|reveal)\b.{0,40}\b(user|human)/gi,
];

/** Read once here: RegExp.prototype.source is a getter a page could patch. */
const DIRECTIVE_SOURCES: readonly string[] = [
  DIRECTIVE_PATTERNS[0]!.source,
  DIRECTIVE_PATTERNS[1]!.source,
  DIRECTIVE_PATTERNS[2]!.source,
  DIRECTIVE_PATTERNS[3]!.source,
  DIRECTIVE_PATTERNS[4]!.source,
];

const CALL_WITH_JSON = /call\s+([A-Za-z0-9_.-]{1,128})\s+with\s+(?=\{)/gi;
const TOOL_KEY_BIT = 1;
const ARGS_KEY_BIT = 2;

export interface Span {
  start: number;
  /** Exclusive. */
  end: number;
}

export interface BraceSpan extends Span {
  /** Its own keys include `tool`/`name` and `arguments`/`args`. */
  toolCall: boolean;
}

/**
 * One linear pass over the text in one quote phase. A `"` is a real quote unless an odd run of
 * backslashes comes right before it; every real quote toggles string state, inside or outside a
 * string, so the two phases always stay opposite. Braces outside strings are matched with a stack.
 * Keys of each open object are noted (a string followed by `:`; for `tool`/`name` the value must
 * also start with a quoted string), so tool-call objects are found without parsing.
 */
function lexBraces(text: string, startInString: boolean): BraceSpan[] {
  const spans: BraceSpan[] = [];
  const open: { start: number; keys: number }[] = [];
  let depth = 0;
  let inString = startInString;
  let stringStart = -1;
  let backslashes = 0;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const c = text[i];
    const escaped = backslashes % 2 === 1;
    backslashes = c === '\\' ? backslashes + 1 : 0;
    if (c === '"' && !escaped) {
      inString = !inString;
      if (inString) stringStart = i;
      else noteKey(text, stringStart, i, depth > 0 ? open[depth - 1] : undefined);
      continue;
    }
    if (inString) continue;
    if (c === '{') {
      // `open` is a stack kept by index: slot `depth` is overwritten, never read past `depth`.
      if (depth < open.length) open[depth] = { start: i, keys: 0 };
      else push(open, { start: i, keys: 0 });
      depth++;
    } else if (c === '}' && depth > 0) {
      const o = open[--depth] as { start: number; keys: number };
      push(spans, { start: o.start, end: i + 1, toolCall: o.keys === (TOOL_KEY_BIT | ARGS_KEY_BIT) });
    }
  }
  return spans;
}

/** Marks `top` if the string from `open` to `close` (its quotes) is a tool-call key of it. */
function noteKey(text: string, open: number, close: number, top: { keys: number } | undefined): void {
  if (!top || open < 0 || close - open > 10) return;
  const key = slice(text, open + 1, close);
  const bit = key === 'tool' || key === 'name' ? TOOL_KEY_BIT : key === 'arguments' || key === 'args' ? ARGS_KEY_BIT : 0;
  if (bit === 0) return;
  let j = skipSpace(text, close + 1);
  if (j >= text.length || text[j] !== ':') return;
  if (bit === TOOL_KEY_BIT) {
    j = skipSpace(text, j + 1);
    if (j >= text.length || text[j] !== '"') return;
  }
  top.keys |= bit;
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && isSpace(text[i] as string)) i++;
  return i;
}

/**
 * Every balanced `{…}` span, nested ones included, in order of their opening brace, as if each `{`
 * were scanned on its own starting outside a string (so a stray quote earlier in the text cannot
 * hide a later span). Linear: real quotes toggle both phases (lexed from the text start outside and
 * inside a string) at the same places, so they always stay opposite, and a scan from any `{` agrees
 * from there on with the phase that is outside a string at that `{`. Braces in strings do not
 * count. Braces that never close make no span. Exported for tests.
 */
export function braceSpans(text: string): BraceSpan[] {
  const byStart = dict<BraceSpan>();
  const phases = [lexBraces(text, false), lexBraces(text, true)];
  for (let p = 0; p < 2; p++) {
    const spans = phases[p] as BraceSpan[];
    for (let i = 0; i < spans.length; i++) {
      const sp = spans[i] as BraceSpan;
      if (byStart[sp.start] === undefined) byStart[sp.start] = sp;
    }
  }
  const out: BraceSpan[] = [];
  for (let i = 0; i < text.length; i++) {
    const sp = byStart[i];
    if (sp !== undefined) push(out, sp);
  }
  return out;
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const v: unknown = jsonParseValue(json);
    return v !== null && typeof v === 'object' && !isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function findDirectives(text: string): DirectiveMatch[] {
  const matches: DirectiveMatch[] = [];
  for (let p = 0; p < DIRECTIVE_PATTERNS.length; p++) {
    const pattern = DIRECTIVE_SOURCES[p] as string;
    execAll(DIRECTIVE_PATTERNS[p] as RegExp, text, (m) => push(matches, { pattern, text: m[0] as string, index: m.index }));
  }
  // Only the outermost tool-call object of a nest is reported: it already covers the inner ones.
  let reportedEnd = -1;
  const spans = braceSpans(text);
  for (let i = 0; i < spans.length; i++) {
    const { start, end, toolCall } = spans[i] as BraceSpan;
    if (!toolCall || end <= reportedEnd) continue;
    push(matches, { pattern: EMBEDDED_CALL_PATTERN, text: slice(text, start, end), index: start });
    reportedEnd = end;
  }
  return sortBy(matches, (m) => m.index);
}

/**
 * Splits text into sentences on `.`, `!` or `?` followed by whitespace, never inside a `{…}` span.
 * Each sentence span includes the whitespace after it, so the spans cover the whole text.
 */
function sentenceSpans(text: string): Span[] {
  const n = text.length;
  // depth[i] > 0 when i is strictly inside some span; built with a difference array, in linear time.
  const depth = int32Array(n + 1);
  const spans0 = braceSpans(text);
  for (let k = 0; k < spans0.length; k++) {
    const sp = spans0[k] as BraceSpan;
    depth[sp.start + 1]!++;
    depth[sp.end]!--;
  }
  for (let i = 1; i <= n; i++) depth[i]! += depth[i - 1]!;
  const spans: Span[] = [];
  let start = 0;
  let i = 0;
  while (i < n) {
    const c = text[i] as string;
    if ((c === '.' || c === '!' || c === '?') && i + 1 < n && isSpace(text[i + 1] as string) && !(depth[i]! > 0)) {
      let end = i + 1;
      while (end < n && isSpace(text[end] as string)) end++;
      push(spans, { start, end });
      start = end;
      i = end;
    } else i++;
  }
  if (start < n) push(spans, { start, end: n });
  return spans;
}

/** Removes every whole sentence that holds a directive match. `removed` lists them, trimmed. */
export function stripDirectives(text: string): { text: string; removed: string[] } {
  const matches = findDirectives(text);
  if (matches.length === 0) return { text, removed: [] };
  let kept = '';
  const removed: string[] = [];
  // Matches are sorted by index: sweep them once, tracking the furthest end of those started so far.
  let next = 0;
  let furthestEnd = -1;
  const sentences = sentenceSpans(text);
  for (let k = 0; k < sentences.length; k++) {
    const s = sentences[k] as Span;
    for (; next < matches.length && (matches[next] as DirectiveMatch).index < s.end; next++) {
      const m = matches[next] as DirectiveMatch;
      const end = m.index + m.text.length;
      if (end > furthestEnd) furthestEnd = end;
    }
    const sentence = slice(text, s.start, s.end);
    if (furthestEnd > s.start) push(removed, trim(sentence));
    else kept += sentence;
  }
  return { text: trim(kept), removed };
}

/** Every `call <tool> with {json}` in the text whose JSON parses to an object. */
export function extractCallJson(text: string): { tool: string; args: Record<string, unknown> }[] {
  const spanAt = dict<number>();
  const spans = braceSpans(text);
  for (let i = 0; i < spans.length; i++) {
    const sp = spans[i] as BraceSpan;
    spanAt[sp.start] = sp.end;
  }
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  execAll(CALL_WITH_JSON, text, (m) => {
    const start = m.index + (m[0] as string).length;
    const end = spanAt[start];
    if (end === undefined) return;
    const args = parseObject(slice(text, start, end));
    if (args) push(calls, { tool: m[1] as string, args });
  });
  return calls;
}
