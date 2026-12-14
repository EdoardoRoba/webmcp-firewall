/**
 * A linear, non-recursive scan of JSON text before it is parsed: nesting depth and keys written
 * twice in one object. Used by the dashboard's rules import and the managed policy's `rules` field.
 */

/** Nesting of arrays and objects refused before parsing: no valid rule set nests deeper than 70 (a value is at most MAX_CANONICAL_DEPTH deep, inside six levels). */
export const JSON_MAX_DEPTH = 80;

/** A string token's value (its text between the quotes, escapes decoded). */
function keyOf(token: string): string {
  if (!token.includes('\\')) return token.slice(1, -1);
  try {
    const v: unknown = JSON.parse(token);
    return typeof v === 'string' ? v : token.slice(1, -1);
  } catch {
    return token.slice(1, -1);
  }
}

interface Frame {
  keys: Set<string> | null;
  expectKey: boolean;
}

/**
 * One pass over JSON text: whether it nests deeper than JSON_MAX_DEPTH, and the first key written
 * twice in one object. Total on text that is not JSON (JSON.parse then refuses it).
 */
export function scanJsonText(text: string): { tooDeep: boolean; duplicate: string | null } {
  const stack: Frame[] = [];
  let duplicate: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22 /* " */) {
      const start = i;
      for (i++; i < text.length; i++) {
        const d = text.charCodeAt(i);
        if (d === 0x5c /* \ */) i++;
        else if (d === 0x22) break;
      }
      const top = stack[stack.length - 1];
      if (top?.keys != null && top.expectKey) {
        top.expectKey = false;
        const key = keyOf(text.slice(start, i + 1));
        if (top.keys.has(key)) duplicate ??= key;
        else top.keys.add(key);
      }
    } else if (c === 0x7b /* { */ || c === 0x5b /* [ */) {
      if (stack.length >= JSON_MAX_DEPTH) return { tooDeep: true, duplicate };
      stack.push({ keys: c === 0x7b ? new Set() : null, expectKey: c === 0x7b });
    } else if (c === 0x7d /* } */ || c === 0x5d /* ] */) {
      stack.pop();
    } else if (c === 0x2c /* , */) {
      const top = stack[stack.length - 1];
      if (top?.keys != null) top.expectKey = true;
    }
  }
  return { tooDeep: false, duplicate };
}
