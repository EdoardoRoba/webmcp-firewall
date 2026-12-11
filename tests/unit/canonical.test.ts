import { boundedCanonicalJson, canonicalJson, MAX_CANONICAL_DEPTH } from '../../src/shared/canonical';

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
