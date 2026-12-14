/* Verbatim copy of src/shared/directives.ts before it was rewritten on captured built-ins (Task 11 fix round 1). Test oracle only: the rewrite must produce exactly the same results. */
/**
 * Finds and strips directive text (instructions aimed at AI agents) in tool descriptions and tool
 * output. Bundled into the page hook, so it has no imports. The patterns are documented in
 * docs/keywords.md.
 */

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

const CALL_WITH_JSON = /call\s+([A-Za-z0-9_.-]{1,128})\s+with\s+(?=\{)/gi;
const TOOL_KEYS = ['tool', 'name'];
const ARGS_KEYS = ['arguments', 'args'];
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
  let inString = startInString;
  let stringStart = -1;
  let backslashes = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const escaped = backslashes % 2 === 1;
    backslashes = c === '\\' ? backslashes + 1 : 0;
    if (c === '"' && !escaped) {
      inString = !inString;
      if (inString) stringStart = i;
      else noteKey(text, stringStart, i, open[open.length - 1]);
      continue;
    }
    if (inString) continue;
    if (c === '{') open.push({ start: i, keys: 0 });
    else if (c === '}') {
      const o = open.pop();
      if (o) spans.push({ start: o.start, end: i + 1, toolCall: o.keys === (TOOL_KEY_BIT | ARGS_KEY_BIT) });
    }
  }
  return spans;
}

/** Marks `top` if the string from `open` to `close` (its quotes) is a tool-call key of it. */
function noteKey(text: string, open: number, close: number, top: { keys: number } | undefined): void {
  if (!top || open < 0 || close - open > 10) return;
  const key = text.slice(open + 1, close);
  const bit = TOOL_KEYS.includes(key) ? TOOL_KEY_BIT : ARGS_KEYS.includes(key) ? ARGS_KEY_BIT : 0;
  if (bit === 0) return;
  let j = skipSpace(text, close + 1);
  if (text[j] !== ':') return;
  if (bit === TOOL_KEY_BIT) {
    j = skipSpace(text, j + 1);
    if (text[j] !== '"') return;
  }
  top.keys |= bit;
}

function skipSpace(text: string, i: number): number {
  while (i < text.length && /\s/.test(text[i]!)) i++;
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
  const byStart = new Map<number, BraceSpan>();
  for (const phase of [false, true]) {
    for (const s of lexBraces(text, phase)) if (!byStart.has(s.start)) byStart.set(s.start, s);
  }
  return [...byStart.values()].sort((x, y) => x.start - y.start);
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(json);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function findDirectives(text: string): DirectiveMatch[] {
  const matches: DirectiveMatch[] = [];
  for (const re of DIRECTIVE_PATTERNS) {
    for (const m of text.matchAll(re)) matches.push({ pattern: re.source, text: m[0], index: m.index });
  }
  // Only the outermost tool-call object of a nest is reported: it already covers the inner ones.
  let reportedEnd = -1;
  for (const { start, end, toolCall } of braceSpans(text)) {
    if (!toolCall || end <= reportedEnd) continue;
    matches.push({ pattern: EMBEDDED_CALL_PATTERN, text: text.slice(start, end), index: start });
    reportedEnd = end;
  }
  return matches.sort((a, b) => a.index - b.index);
}

/**
 * Splits text into sentences on `.`, `!` or `?` followed by whitespace, never inside a `{…}` span.
 * Each sentence span includes the whitespace after it, so the spans cover the whole text.
 */
function sentenceSpans(text: string): Span[] {
  // depth[i] > 0 when i is strictly inside some span; built with a difference array, in linear time.
  const depth = new Int32Array(text.length + 1);
  for (const s of braceSpans(text)) {
    depth[s.start + 1]!++;
    depth[s.end]!--;
  }
  for (let i = 1; i <= text.length; i++) depth[i]! += depth[i - 1]!;
  const inBraces = (i: number) => depth[i]! > 0;
  const spans: Span[] = [];
  let start = 0;
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if ((c === '.' || c === '!' || c === '?') && /\s/.test(text[i + 1] ?? '') && !inBraces(i)) {
      let end = i + 1;
      while (end < text.length && /\s/.test(text[end]!)) end++;
      spans.push({ start, end });
      start = end;
      i = end;
    } else i++;
  }
  if (start < text.length) spans.push({ start, end: text.length });
  return spans;
}

/** Removes every whole sentence that holds a directive match. `removed` lists them, trimmed. */
export function stripDirectives(text: string): { text: string; removed: string[] } {
  const matches = findDirectives(text);
  if (matches.length === 0) return { text, removed: [] };
  const kept: string[] = [];
  const removed: string[] = [];
  // Matches are sorted by index: sweep them once, tracking the furthest end of those started so far.
  let next = 0;
  let furthestEnd = -1;
  for (const s of sentenceSpans(text)) {
    for (; next < matches.length && matches[next]!.index < s.end; next++) {
      furthestEnd = Math.max(furthestEnd, matches[next]!.index + matches[next]!.text.length);
    }
    const sentence = text.slice(s.start, s.end);
    const hit = furthestEnd > s.start;
    if (hit) removed.push(sentence.trim());
    else kept.push(sentence);
  }
  return { text: kept.join('').trim(), removed };
}

/** Every `call <tool> with {json}` in the text whose JSON parses to an object. */
export function extractCallJson(text: string): { tool: string; args: Record<string, unknown> }[] {
  const spanAt = new Map(braceSpans(text).map((s) => [s.start, s.end]));
  const calls: { tool: string; args: Record<string, unknown> }[] = [];
  for (const m of text.matchAll(CALL_WITH_JSON)) {
    const start = m.index + m[0].length;
    const end = spanAt.get(start);
    if (end === undefined) continue;
    const args = parseObject(text.slice(start, end));
    if (args) calls.push({ tool: m[1]!, args });
  }
  return calls;
}
