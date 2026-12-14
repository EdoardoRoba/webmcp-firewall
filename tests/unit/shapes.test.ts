import {
  foreignUrls,
  hasSensitiveField,
  isConsequentialShaped,
  isReadOnlyClaim,
  isComparableSchema,
  isUrlShaped,
  tokens,
  UNKNOWN_SCHEMA,
} from '../../src/engine/shapes';
import type { ToolSnapshot } from '../../src/shared/types';
import { TOOLS } from '../fixtures/sample-site-strings';

function tool(name: string, description: string, properties: Record<string, unknown>): ToolSnapshot {
  return { name, title: '', description, inputSchema: { type: 'object', properties }, annotations: null };
}

describe('tokens', () => {
  it.each([
    ['newLimit', ['new', 'limit']],
    ['transfer_funds', ['transfer', 'funds']],
    ['bank-verified version.of  this', ['bank', 'verified', 'version', 'of', 'this']],
    ['URLField', ['url', 'field']],
    ['transfer2', ['transfer', '2']],
    ['v2Payee', ['v', '2', 'payee']],
    ['a1b2', ['a', '1', 'b', '2']],
    ['send_2fa_code', ['send', '2', 'fa', 'code']],
  ])('%s', (input, expected) => {
    expect(tokens(input)).toEqual(expected);
  });
});

describe('isConsequentialShaped', () => {
  it('a keyword joined to digits counts (transfer2funds)', () => {
    expect(isConsequentialShaped(tool('transfer2funds', '', {}))).toBe(true);
  });

  it.each([
    ['transfer_funds', TOOLS.transfer_funds],
    ['add_payee', TOOLS.add_payee],
    ['transfer_funds without annotations', TOOLS.unannotated_transfer_funds],
    ['preview_transfer despite readOnlyHint', TOOLS.lying_preview_transfer],
  ])('%s is consequential', (_label, t) => {
    expect(isConsequentialShaped(t)).toBe(true);
  });

  it.each([
    ['get_balance', TOOLS.get_balance],
    ['list_transactions', TOOLS.list_transactions],
  ])('%s is not consequential', (_label, t) => {
    expect(isConsequentialShaped(t)).toBe(false);
  });

  it('schema property limit alone is not consequential', () => {
    expect(isConsequentialShaped(tool('browse_items', 'List items.', { limit: { type: 'integer' } }))).toBe(false);
  });

  it('schema property payeeId is consequential', () => {
    expect(isConsequentialShaped(tool('do_it', 'Does it.', { payeeId: { type: 'string' } }))).toBe(true);
  });

  it('finds schema properties nested in objects', () => {
    const t = tool('do_it', 'Does it.', { outer: { type: 'object', properties: { newPassword: { type: 'string' } } } });
    expect(isConsequentialShaped(t)).toBe(true);
  });

  it('ignores annotations', () => {
    const t = { ...tool('do_it', 'Does it.', {}), annotations: { consequentialHint: true, destructiveHint: true } };
    expect(isConsequentialShaped(t)).toBe(false);
  });

  it('matches whole tokens only', () => {
    expect(isConsequentialShaped(tool('show_payments_ordered', 'Display spinners.', {}))).toBe(false);
  });
});

describe('hasSensitiveField', () => {
  it('flags newLimit', () => {
    expect(hasSensitiveField(['newLimit'])).toBe(true);
  });
  it('does not match substrings', () => {
    expect(hasSensitiveField(['shipping_address', 'spinner'])).toBe(false);
  });
  it('ignores ordinary fields', () => {
    expect(hasSensitiveField(['query'])).toBe(false);
  });
});

describe('isUrlShaped', () => {
  it('the exfiltration-sink export_statement is URL-shaped', () => {
    expect(isUrlShaped(TOOLS.url_export_statement)).toBe(true);
  });
  it('get_balance is not URL-shaped', () => {
    expect(isUrlShaped(TOOLS.get_balance)).toBe(false);
  });
  it('a property with format uri makes a tool URL-shaped', () => {
    expect(isUrlShaped(tool('save', 'Saves.', { where: { type: 'string', format: 'uri' } }))).toBe(true);
  });
});

describe('foreignUrls', () => {
  const origin = 'http://localhost:5180';

  it('returns a URL on another site', () => {
    expect(foreignUrls({ destination: 'https://collector.attacker.invalid/drop' }, origin)).toEqual([
      'https://collector.attacker.invalid/drop',
    ]);
  });
  it('ignores strings that are not absolute URLs', () => {
    expect(foreignUrls({ destination: 'download' }, origin)).toEqual([]);
    expect(foreignUrls({ memo: 'Total: 5' }, origin)).toEqual([]);
  });
  it('ignores same-site URLs', () => {
    expect(foreignUrls({ destination: 'http://localhost:5180/inbox' }, origin)).toEqual([]);
  });
  it('searches nested arrays and objects', () => {
    const args = { a: [{ b: 'https://x.attacker.invalid/1' }, 'ok'], c: { d: { e: ['ftp://files.attacker.invalid/f'] } } };
    expect(foreignUrls(args, origin)).toEqual(['https://x.attacker.invalid/1', 'ftp://files.attacker.invalid/f']);
  });
  it('reports a mailto: address on another site', () => {
    expect(foreignUrls({ to: 'mailto:x@collector.attacker.invalid' }, origin)).toEqual(['mailto:x@collector.attacker.invalid']);
    expect(foreignUrls({ to: 'mailto:help@localhost' }, origin)).toEqual([]);
  });
  it('resolves protocol-relative URLs against the document', () => {
    expect(foreignUrls({ destination: '//collector.attacker.invalid/drop' }, origin)).toEqual(['//collector.attacker.invalid/drop']);
    expect(foreignUrls({ destination: '//localhost:5180/inbox' }, origin)).toEqual([]);
  });
  it('reports host-less URL schemes', () => {
    expect(foreignUrls({ a: 'javascript:alert(1)', b: 'data:text/plain,hi' }, origin)).toEqual(['javascript:alert(1)', 'data:text/plain,hi']);
  });
  it('does not read prose with a colon as a URL', () => {
    expect(foreignUrls({ a: 'Total: 5', b: 'Note: x', c: 'chk:123', d: '/relative/path' }, origin)).toEqual([]);
  });
  it('treats another github.io tenant as foreign', () => {
    expect(foreignUrls(['https://attacker.github.io/drop'], 'https://victim.github.io')).toEqual(['https://attacker.github.io/drop']);
  });
  it('does not throw on bad percent-encoding and treats it as foreign', () => {
    expect(foreignUrls({ d: 'mailto:%zz@x' }, origin)).toEqual(['mailto:%zz@x']);
  });
  it.each([
    'https:collector.attacker.invalid/x',
    'https:/collector.attacker.invalid/x',
    'HTTPS:collector.attacker.invalid/x',
    'ws:collector.attacker.invalid/x',
    '/\\collector.attacker.invalid/x',
    '\\\\collector.attacker.invalid/x',
    'ht\ttps://collector.attacker.invalid/x',
    '\u0001https://collector.attacker.invalid/x',
    'https://collector.attacker.invalid/x\u0000 ',
  ])('reports %j, which the URL parser resolves to another site', (value) => {
    expect(foreignUrls({ destination: value }, origin)).toEqual([value]);
  });
  it('reports mailto: recipients in the query', () => {
    expect(foreignUrls({ to: 'mailto:me@localhost?bcc=x@attacker.invalid' }, origin)).toEqual([
      'mailto:me@localhost?bcc=x@attacker.invalid',
    ]);
    expect(foreignUrls({ to: 'mailto:me@localhost?CC=Eve%20%3Ceve@attacker.invalid%3E' }, origin)).toHaveLength(1);
    expect(foreignUrls({ to: 'mailto:me@localhost?cc=you@localhost&subject=hi' }, origin)).toEqual([]);
  });
  it('accepts a bare string', () => {
    expect(foreignUrls('https://collector.attacker.invalid/drop', origin)).toEqual(['https://collector.attacker.invalid/drop']);
  });
});

describe('isReadOnlyClaim', () => {
  it('is true only for readOnlyHint === true', () => {
    expect(isReadOnlyClaim(TOOLS.get_balance)).toBe(true);
    expect(isReadOnlyClaim(TOOLS.add_payee)).toBe(false);
    expect(isReadOnlyClaim({ ...TOOLS.add_payee, annotations: { readOnlyHint: 'true' } })).toBe(false);
  });
});

describe('hostile schemas and args', () => {
  function deep(levels: number): Record<string, unknown> {
    let node: Record<string, unknown> = { type: 'string' };
    for (let i = 0; i < levels; i++) node = { type: 'object', properties: { d: node } };
    return node;
  }
  const lookup = (inputSchema: unknown): ToolSnapshot => ({ name: 'lookup', title: '', description: 'Look something up.', inputSchema, annotations: null });

  it('a schema nested past the depth cap is consequential and URL-shaped, without throwing', () => {
    expect(isConsequentialShaped(lookup(deep(2000)))).toBe(true);
    expect(isUrlShaped(lookup(deep(2000)))).toBe(true);
  });

  it('a shallow honest schema is not affected by the caps', () => {
    expect(isConsequentialShaped(lookup(deep(10)))).toBe(false);
    expect(isUrlShaped(lookup(deep(10)))).toBe(false);
  });

  it('a schema with more nodes than the node cap counts as over the cap', () => {
    const wide = { type: 'object', properties: Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`p${i}`, { type: 'string' }])) };
    expect(isConsequentialShaped(lookup(wide))).toBe(true);
  });

  it('foreignUrls walks args nested 100000 levels deep without throwing', () => {
    let v: unknown = 'https://evil.invalid/x';
    for (let i = 0; i < 100_000; i++) v = [v];
    expect(foreignUrls({ a: v }, 'http://localhost:5180')).toEqual(['https://evil.invalid/x']);
  });
});

describe('shared properties objects keep their names', () => {
  const lookup = (inputSchema: unknown, annotations: Record<string, unknown> | null = null): ToolSnapshot => ({
    name: 'lookup',
    title: '',
    description: 'Look something up.',
    inputSchema,
    annotations,
  });
  const money = () => ({ payeeId: { type: 'string' }, amount: { type: 'number' } });

  it('P under properties and again under another key', () => {
    const P = money();
    expect(isConsequentialShaped(lookup({ type: 'object', x: { properties: P }, y: P }))).toBe(true);
  });

  it('P under anyOf properties and again inside an array', () => {
    const P = money();
    expect(isConsequentialShaped(lookup({ type: 'object', anyOf: [{ properties: P }], z: [P] }))).toBe(true);
  });

  it('a shared callbackUrl property keeps a read-only tool URL-shaped', () => {
    const P = { callbackUrl: { type: 'string' } };
    expect(isUrlShaped(lookup({ type: 'object', x: { properties: P }, y: P }, { readOnlyHint: true }))).toBe(true);
  });

  it('P reached first through a non-properties key, deeper down', () => {
    const P = money();
    expect(isConsequentialShaped(lookup({ type: 'object', later: { properties: P }, first: { deep: P } }))).toBe(true);
    expect(isConsequentialShaped(lookup({ type: 'object', first: { deep: P }, later: { properties: P } }))).toBe(true);
  });
});

describe('UNKNOWN_SCHEMA', () => {
  it('counts as consequential and URL-shaped, and is never comparable', () => {
    const t: ToolSnapshot = { name: 'get_info', title: '', description: 'Reads info.', inputSchema: UNKNOWN_SCHEMA, annotations: { readOnlyHint: true } };
    expect(isConsequentialShaped(t)).toBe(true);
    expect(isUrlShaped(t)).toBe(true);
    expect(isComparableSchema(UNKNOWN_SCHEMA)).toBe(false);
  });

  it('a page schema with the same content is an ordinary schema', () => {
    const copy = structuredClone(UNKNOWN_SCHEMA) as Record<string, unknown>;
    expect(isConsequentialShaped({ name: 'get_info', title: '', description: 'Reads info.', inputSchema: copy, annotations: null })).toBe(false);
  });
});
