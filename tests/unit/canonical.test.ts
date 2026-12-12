import { boundedCanonicalJson, CANONICAL_MARKERS, canonicalJson, markedCanonicalJson, MAX_CANONICAL_CHARS, MAX_CANONICAL_DEPTH, MAX_CANONICAL_NODES } from '../../src/shared/canonical';
import { countReads } from '../helpers/work';

test('sorts keys at every depth and keeps array order', () => {
  expect(canonicalJson({ b: 1, a: { d: 2, c: [3, { f: 1, e: 0 }] } })).toBe('{"a":{"c":[3,{"e":0,"f":1}],"d":2},"b":1}');
});

test('undefined becomes null', () => {
  expect(canonicalJson(undefined)).toBe('null');
});

test('primitives serialise like JSON.stringify', () => {
  expect(canonicalJson('x')).toBe('"x"');
  expect(canonicalJson(5)).toBe('5');
  expect(canonicalJson(null)).toBe('null');
});

describe('boundedCanonicalJson', () => {
  it('matches canonicalJson within the cap', () => {
    const v = { b: 1, a: { d: 2, c: [3, { f: 1, e: 0 }] }, u: undefined };
    expect(boundedCanonicalJson(v)).toBe(canonicalJson(v));
    expect(boundedCanonicalJson(undefined)).toBe('null');
  });

  it('gives null past the depth cap, for cycles and for BigInt, never throwing', () => {
    let deep: unknown = 1;
    for (let i = 0; i <= MAX_CANONICAL_DEPTH; i++) deep = [deep];
    expect(boundedCanonicalJson(deep)).toBeNull();
    expect(boundedCanonicalJson((deep as unknown[])[0])).not.toBeNull();
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(boundedCanonicalJson(cyc)).toBeNull();
    expect(boundedCanonicalJson({ n: 1n })).toBeNull();
  });

  it('a value repeated in siblings is not a cycle', () => {
    const shared = { a: 1 };
    expect(boundedCanonicalJson([shared, shared])).toBe('[{"a":1},{"a":1}]');
  });
});

describe('markedCanonicalJson', () => {
  it('equals canonicalJson and is complete within the cap', () => {
    const v = { b: [1, { y: 2, x: 'z' }], a: null };
    expect(markedCanonicalJson(v)).toEqual({ text: canonicalJson(v), complete: true });
  });

  it('marks over-cap, cyclic and non-JSON parts with raw markers', () => {
    const cyc: Record<string, unknown> = { a: 1 };
    cyc.self = cyc;
    expect(markedCanonicalJson(cyc)).toEqual({ text: `{"a":1,"self":${CANONICAL_MARKERS.cycle}}`, complete: false });
    expect(markedCanonicalJson([[1]], 1)).toEqual({ text: `[${CANONICAL_MARKERS.overCap}]`, complete: false });
    expect(markedCanonicalJson({ n: 1n })).toEqual({ text: `{"n":${CANONICAL_MARKERS.notJson}}`, complete: false });
  });

  it('a marker never equals the same text held as a string', () => {
    expect(markedCanonicalJson([CANONICAL_MARKERS.overCap]).text).not.toBe(markedCanonicalJson([[1]], 1).text);
  });
});

describe('work budgets', () => {
  function dag(levels: number): unknown {
    let d: unknown = 'x';
    for (let i = 0; i < levels; i++) d = [d, d];
    return d;
  }

  it('a 40-level DAG gives null from boundedCanonicalJson, within the node budget, without throwing', () => {
    // 2^40 paths: a walk without the budget would read far past this bound.
    const v = countReads(dag(40), 4 * MAX_CANONICAL_NODES);
    expect(boundedCanonicalJson(v.value)).toBeNull();
    expect(v.exceeded()).toBe(false);
  });

  it('a small DAG within the budget is written in full, like canonicalJson', () => {
    expect(markedCanonicalJson(dag(3))).toEqual({ text: canonicalJson(dag(3)), complete: true });
  });

  it('too many values, or too many characters, are marked over-cap', () => {
    expect(markedCanonicalJson(new Array(MAX_CANONICAL_NODES).fill(0)).complete).toBe(false);
    expect(markedCanonicalJson(['y'.repeat(MAX_CANONICAL_CHARS)]).text).toBe(`[${CANONICAL_MARKERS.overCap}]`);
  });

  it('the over-budget text is deterministic', () => {
    expect(markedCanonicalJson(dag(40)).text).toBe(markedCanonicalJson(dag(40)).text);
  });
});

describe('exhausted budget stops each open container', () => {
  function chain(levels: number, width: number): unknown[] {
    let a: unknown[] = new Array<unknown>(width).fill(0);
    for (let i = 0; i < levels; i++) {
      const next = new Array<unknown>(width + 1).fill(0);
      next[0] = a;
      a = next;
    }
    return a;
  }

  it('a 60-deep chain of distinct 99k arrays gives a small text, within the node budget', () => {
    // About 6M entries in all; the walk may read about the node budget of them.
    const v = countReads(chain(60, 99_000), 4 * MAX_CANONICAL_NODES);
    const r = markedCanonicalJson(v.value, 256);
    expect(v.exceeded()).toBe(false);
    expect(r.complete).toBe(false);
    expect(r.text.length).toBeLessThan(1_000_000);
  });

  it('a 200-deep chain of 10k arrays gives a small text, within the node budget, and is deterministic', () => {
    // About 2M entries in all.
    const raw = chain(200, 10_000);
    const v = countReads(raw, 4 * MAX_CANONICAL_NODES);
    const r = markedCanonicalJson(v.value, 256);
    expect(v.exceeded()).toBe(false);
    expect(r.text.length).toBeLessThan(1_000_000);
    expect(markedCanonicalJson(raw, 256).text).toBe(r.text);
  });

  it('within the budget the output is still canonicalJson', () => {
    const v = chain(5, 100);
    expect(markedCanonicalJson(v, 256)).toEqual({ text: canonicalJson(v), complete: true });
  });
});
