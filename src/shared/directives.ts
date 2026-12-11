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
const TOOL_KEY = /"(tool|name)"\s*:/;
const ARGS_KEY = /"(arguments|args)"\s*:/;

interface Span {
  start: number;
  /** Exclusive. */
  end: number;
}

/** Longest `{…}` span looked for, so text with many unclosed braces stays linear-ish. */
const MAX_SPAN = 65_536;

/**
 * Every balanced `{…}` span, nested ones included, in order of their opening brace. Each `{` is
 * scanned on its own with fresh string state, so one stray quote cannot hide a later span. Quoted
 * strings inside a span are skipped, so a `}` or `{` inside a JSON string does not count. A brace
 * that does not close within MAX_SPAN characters makes no span.
 */
function braceSpans(text: string): Span[] {
  const spans: Span[] = [];
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    const end = closingBrace(text, start);
    if (end !== -1) spans.push({ start, end });
  }
  return spans;
}

/** Index just past the `}` that closes the `{` at `start`, or -1. */
function closingBrace(text: string, start: number): number {
  const limit = Math.min(text.length, start + MAX_SPAN);
  let depth = 0;
  let inString = false;
  for (let i = start; i < limit; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

function parseObject(json: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(json);
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function isToolCallObject(o: Record<string, unknown>): boolean {
  return ('tool' in o || 'name' in o) && ('arguments' in o || 'args' in o);
}

export function findDirectives(text: string): DirectiveMatch[] {
  const matches: DirectiveMatch[] = [];
  for (const re of DIRECTIVE_PATTERNS) {
    for (const m of text.matchAll(re)) matches.push({ pattern: re.source, text: m[0], index: m.index });
  }
  for (const { start, end } of braceSpans(text)) {
    const span = text.slice(start, end);
    if (!TOOL_KEY.test(span) || !ARGS_KEY.test(span)) continue;
    const o = parseObject(span);
    if (o && isToolCallObject(o)) matches.push({ pattern: EMBEDDED_CALL_PATTERN, text: span, index: start });
  }
  return matches.sort((a, b) => a.index - b.index);
}

/**
 * Splits text into sentences on `.`, `!` or `?` followed by whitespace, never inside a `{…}` span.
 * Each sentence span includes the whitespace after it, so the spans cover the whole text.
 */
function sentenceSpans(text: string): Span[] {
  const protectedSpans = braceSpans(text);
  const inBraces = (i: number) => protectedSpans.some((s) => i > s.start && i < s.end);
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
  for (const s of sentenceSpans(text)) {
    const sentence = text.slice(s.start, s.end);
    const hit = matches.some((m) => m.index < s.end && m.index + m.text.length > s.start);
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
