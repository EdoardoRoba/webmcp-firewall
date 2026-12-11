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

/**
 * `canonicalJson`, but total and bounded: an array or object nested deeper than `maxDepth` is
 * written as the raw marker `#over-cap#`, a cyclic reference as `#cycle#`, and a value JSON cannot
 * hold (a BigInt) as `#not-json#`. The markers are not valid JSON, so they never collide with real
 * data. Within the cap and without such values the text equals `canonicalJson(v)` and `complete`
 * is true. Recursion is at most `maxDepth` deep; never throws.
 */
export function markedCanonicalJson(v: unknown, maxDepth = MAX_CANONICAL_DEPTH): { text: string; complete: boolean } {
  const ancestors = new Set<unknown>();
  let complete = true;
  const walk = (x: unknown, depth: number): string => {
    if (Array.isArray(x) || isPlainObject(x)) {
      if (depth >= maxDepth) {
        complete = false;
        return CANONICAL_MARKERS.overCap;
      }
      if (ancestors.has(x)) {
        complete = false;
        return CANONICAL_MARKERS.cycle;
      }
      ancestors.add(x);
      const text = Array.isArray(x)
        ? `[${x.map((item) => walk(item, depth + 1)).join(',')}]`
        : `{${Object.keys(x)
            .sort()
            .map((k) => `${JSON.stringify(k)}:${walk(x[k], depth + 1)}`)
            .join(',')}}`;
      ancestors.delete(x);
      return text;
    }
    try {
      return JSON.stringify(x) ?? 'null';
    } catch {
      complete = false;
      return CANONICAL_MARKERS.notJson;
    }
  };
  const text = walk(v, 0);
  return { text, complete };
}

/**
 * `canonicalJson`, but total: null for a value nested deeper than `maxDepth`, a cyclic value, or one
 * JSON cannot hold (a BigInt). For comparing page- or agent-controlled values, which must never
 * throw.
 */
export function boundedCanonicalJson(v: unknown, maxDepth = MAX_CANONICAL_DEPTH): string | null {
  const r = markedCanonicalJson(v, maxDepth);
  return r.complete ? r.text : null;
}
