// @vitest-environment node
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MANAGED_SCHEMA_SOURCE, writeExtensionFiles } from '../../scripts/extension-files';
import { parsePolicy, POLICY_FIELDS } from '../../src/engine/policy';
import { MANAGED_SCHEMA_FILE } from '../../src/manifest';

type Node = Record<string, unknown>;
const schema = JSON.parse(readFileSync(MANAGED_SCHEMA_SOURCE, 'utf8')) as Node;
const props = schema.properties as Record<string, Node>;

/** The keywords Chrome's managed storage schema reads that this schema may use: types only (plan decision 5). */
const KEYS = new Set(['type', 'properties', 'items', 'title', 'description']);
const TYPES = new Set(['object', 'array', 'string', 'integer', 'number', 'boolean', 'null']);

function walk(node: Node, path: string, visit: (n: Node, path: string) => void): void {
  visit(node, path);
  if (typeof node.properties === 'object' && node.properties !== null) for (const [k, v] of Object.entries(node.properties as Record<string, Node>)) walk(v, `${path}.properties.${k}`, visit);
  if (typeof node.items === 'object' && node.items !== null) walk(node.items as Node, `${path}.items`, visit);
}

/** One valid sample per declared JSON type, as Chrome would hand it over. */
const SAMPLES: Record<string, Record<string, unknown>> = {
  preset: { string: 'strict' },
  rules: { string: JSON.stringify({ format: 'webmcp-firewall.rules', version: 1, rules: [] }) },
  greyCaseAction: { string: 'ask' },
  decoys: { boolean: true },
  logRetentionDays: { integer: 30 },
  killSwitchSites: { array: ['example.test'] },
  disableUserOverride: { boolean: false },
};

let dir = '';
afterEach(() => {
  if (dir !== '') rmSync(dir, { recursive: true, force: true });
  dir = '';
});

describe('managed storage schema', () => {
  it('schema uses only the Chrome policy subset', () => {
    expect(schema.type).toBe('object');
    expect(Object.keys(schema).sort()).toEqual(['properties', 'type']);
    walk(schema, 'schema', (n, path) => {
      for (const k of Object.keys(n)) expect(KEYS.has(k), `${path}: ${k}`).toBe(true);
      expect(TYPES.has(n.type as string), `${path}: type`).toBe(true);
      if (n.type === 'array') expect(n.items, `${path}: items`).toBeDefined();
      for (const k of ['title', 'description']) if (k in n) expect(typeof n[k], `${path}.${k}`).toBe('string');
    });
    for (const [k, p] of Object.entries(props)) {
      expect(typeof p.type, k).toBe('string');
      expect(typeof p.title, k).toBe('string');
      expect(typeof p.description, k).toBe('string');
      expect(`${p.title as string} ${p.description as string}`, k).not.toContain('—');
    }
  });

  it('schema properties are exactly POLICY_FIELDS', () => {
    expect(Object.keys(props).sort()).toEqual([...POLICY_FIELDS].sort());
  });

  it('schema types match the parser', () => {
    expect(Object.fromEntries(Object.entries(props).map(([k, p]) => [k, p.type]))).toEqual({
      preset: 'string',
      rules: 'string',
      greyCaseAction: 'string',
      decoys: 'boolean',
      logRetentionDays: 'integer',
      killSwitchSites: 'array',
      disableUserOverride: 'boolean',
    });
    expect(props.killSwitchSites!.items).toMatchObject({ type: 'string' });
    for (const field of POLICY_FIELDS) {
      const sample = SAMPLES[field]![props[field]!.type as string];
      expect(sample, field).toBeDefined();
      expect(parsePolicy({ [field]: sample }), field).toEqual({ policy: { [field]: field === 'rules' ? JSON.parse(sample as string) : sample }, errors: [] });
    }
  });

  it('the built manifest names the schema, and the file is there next to it', () => {
    dir = mkdtempSync(join(tmpdir(), 'fw-build-'));
    writeExtensionFiles(dir, '0.1.0');
    const built = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as { storage?: { managed_schema?: string } };
    expect(built.storage?.managed_schema).toBe(MANAGED_SCHEMA_FILE);
    const file = join(dir, built.storage!.managed_schema!);
    expect(existsSync(file)).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(readFileSync(MANAGED_SCHEMA_SOURCE, 'utf8'));
  });
});
