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

/**
 * `canonicalJson`, but total: null for a value nested deeper than `maxDepth`, a cyclic value, or one
 * JSON cannot hold (a BigInt). For comparing page- or agent-controlled values, which must never
 * throw.
 */
export function boundedCanonicalJson(v: unknown, maxDepth = MAX_CANONICAL_DEPTH): string | null {
  const ancestors = new Set<unknown>();
  const walk = (x: unknown, depth: number): string | null => {
    if (Array.isArray(x) || isPlainObject(x)) {
      if (depth >= maxDepth || ancestors.has(x)) return null;
      ancestors.add(x);
      const parts: string[] = [];
      if (Array.isArray(x)) {
        for (const item of x) {
          const s = walk(item, depth + 1);
          if (s === null) return null;
          parts.push(s);
        }
      } else {
        for (const k of Object.keys(x).sort()) {
          const s = walk(x[k], depth + 1);
          if (s === null) return null;
          parts.push(`${JSON.stringify(k)}:${s}`);
        }
      }
      ancestors.delete(x);
      return Array.isArray(x) ? `[${parts.join(',')}]` : `{${parts.join(',')}}`;
    }
    try {
      return JSON.stringify(x) ?? 'null';
    } catch {
      return null;
    }
  };
  return walk(v, 0);
}
