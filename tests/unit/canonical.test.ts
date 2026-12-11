import { canonicalJson } from '../../src/shared/canonical';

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
