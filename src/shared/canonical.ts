function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * JSON with object keys sorted at every depth, so equal values give equal strings.
 * Same output as LeakyVault's naive-agent `canonical`; `undefined` gives `'null'`.
 */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (isPlainObject(v)) {
    const keys = Object.keys(v).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

/** `boundedCanonicalJson` gives up on values with more nested arrays and objects than this. */
export const MAX_CANONICAL_DEPTH = 64;

/** Raw (unquoted, so never valid JSON) markers `markedCanonicalJson` writes in place of what it cannot serialise. */
export const CANONICAL_MARKERS = { overCap: '#over-cap#', cycle: '#cycle#', notJson: '#not-json#' } as const;

/** `markedCanonicalJson` writes at most this many values (containers, primitives and keys each count one). */
export const MAX_CANONICAL_NODES = 100_000;
/** `markedCanonicalJson` writes at most this many characters of keys and primitive values. */
export const MAX_CANONICAL_CHARS = 4_000_000;

/** The own enumerable keys of `o` (as Object.keys gives them), or null as soon as there are more than `max`. */
function ownKeysWithin(o: Record<string, unknown>, max: number): string[] | null {
  const keys: string[] = [];
  for (const k in o) {
    if (!Object.hasOwn(o, k)) continue;
    if (keys.length >= max) return null;
    keys.push(k);
  }
  return keys;
}

/**
 * `canonicalJson`, but total and bounded: an array or object nested deeper than `maxDepth` is
 * written as the raw marker `#over-cap#`, a cyclic reference as `#cycle#`, and a value JSON cannot
 * hold (a BigInt) as `#not-json#`. The markers are not valid JSON, so they never collide with real
 * data. Work is bounded too: once MAX_CANONICAL_NODES values or MAX_CANONICAL_CHARS characters are
 * spent (a shared reference is written, and charged, each time it appears, so a DAG such as
 * `d = [d, d]` repeated would otherwise grow exponentially), the value being written becomes
 * `#over-cap#` and each open container stops and writes a single `#over-cap#` for all of its
 * remaining entries; a container with more entries than the nodes left, or a string longer than the
 * characters left, is written as `#over-cap#` whole. The output is deterministic and its size is
 * bounded by the budgets. Within all caps and without such values the
 * text equals `canonicalJson(v)` and `complete` is true. Recursion is at most `maxDepth` deep;
 * never throws.
 */
export function markedCanonicalJson(v: unknown, maxDepth = MAX_CANONICAL_DEPTH): { text: string; complete: boolean } {
  const ancestors = new Set<unknown>();
  // Sorted keys per object, so an object reached many times through shared references is listed once.
  const keysOf = new Map<object, string[] | null>();
  let nodes = MAX_CANONICAL_NODES;
  let chars = MAX_CANONICAL_CHARS;
  let complete = true;
  // Set once the node budget or the character budget has run out: every container then writes one
  // marker for all of its remaining entries instead of one per entry.
  let exhausted = false;
  const over = (marker: string): string => {
    complete = false;
    return marker;
  };
  const charge = (s: string): string | null => {
    if (s.length > chars) {
      exhausted = true;
      return null;
    }
    chars -= s.length;
    return s;
  };
  const walk = (x: unknown, depth: number): string => {
    if (--nodes < 0) {
      exhausted = true;
      return over(CANONICAL_MARKERS.overCap);
    }
    if (Array.isArray(x) || isPlainObject(x)) {
      if (depth >= maxDepth) return over(CANONICAL_MARKERS.overCap);
      if (ancestors.has(x)) return over(CANONICAL_MARKERS.cycle);
      let keys: string[] | null | undefined;
      if (!Array.isArray(x)) {
        keys = keysOf.get(x);
        if (keys === undefined) {
          keys = ownKeysWithin(x, Math.floor(nodes / 2));
          keys?.sort();
          keysOf.set(x, keys);
        }
        if (keys === null || keys.length * 2 > nodes) return over(CANONICAL_MARKERS.overCap);
      } else if ((x as unknown[]).length > nodes) return over(CANONICAL_MARKERS.overCap);
      ancestors.add(x);
      let text: string;
      if (keys) {
        const obj = x as Record<string, unknown>;
        const parts: string[] = [];
        for (const k of keys) {
          if (exhausted) {
            parts.push(over(CANONICAL_MARKERS.overCap));
            break;
          }
          nodes--;
          const key = charge(JSON.stringify(k));
          parts.push(key === null ? over(CANONICAL_MARKERS.overCap) : `${key}:${walk(obj[k], depth + 1)}`);
        }
        text = `{${parts.join(',')}}`;
      } else {
        const arr = x as unknown[];
        const parts: string[] = [];
        for (let i = 0; i < arr.length; i++) {
          if (exhausted) {
            parts.push(over(CANONICAL_MARKERS.overCap));
            break;
          }
          parts.push(walk(arr[i], depth + 1));
        }
        text = `[${parts.join(',')}]`;
      }
      ancestors.delete(x);
      return text;
    }
    // A string longer than the budget is not even serialised.
    if (typeof x === 'string' && x.length + 2 > chars) return over(CANONICAL_MARKERS.overCap);
    let s: string;
    try {
      s = JSON.stringify(x) ?? 'null';
    } catch {
      return over(CANONICAL_MARKERS.notJson);
    }
    return charge(s) ?? over(CANONICAL_MARKERS.overCap);
  };
  const text = walk(v, 0);
  return { text, complete };
}

/**
 * `canonicalJson`, but total: null for a value nested deeper than `maxDepth`, a cyclic value, one
 * JSON cannot hold (a BigInt), or one over the work budgets of `markedCanonicalJson`. For comparing page- or agent-controlled values, which must never
 * throw.
 */
export function boundedCanonicalJson(v: unknown, maxDepth = MAX_CANONICAL_DEPTH): string | null {
  const r = markedCanonicalJson(v, maxDepth);
  return r.complete ? r.text : null;
}
