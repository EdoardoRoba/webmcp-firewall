// @vitest-environment node
/**
 * Keeps docs/policy.md in step with the code: every policy key, accepted value and limit is named;
 * every JSON example parses, and the policy examples pass the extension's own checks; only
 * placeholder ids and `.test` hosts; each platform section says it is not tested end to end;
 * relative links point at files in the repository.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parsePolicy, POLICY_FIELD_LABELS, POLICY_FIELDS, POLICY_LIMITS } from '../../src/engine/policy';
import { PRESETS } from '../../src/engine/presets';
import { RULESET_LIMITS, validateRuleSet } from '../../src/engine/rules';
import { LOG_RETENTION_MAX_DAYS, LOG_RETENTION_MIN_DAYS } from '../../src/engine/settings';

const ROOT = resolve(__dirname, '../..');
const DOC_PATH = join(ROOT, 'docs/policy.md');
const doc = readFileSync(DOC_PATH, 'utf8');
const PLACEHOLDER_ID = 'abcdefghijklmnopabcdefghijklmnop';

interface Block {
  lang: string;
  body: string;
  /** The `<!-- docs-test: ... -->` marker on the line before the fence, if any. */
  marker: string | null;
}

function blocks(text: string): Block[] {
  const out: Block[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = /^```(\S*)\s*$/.exec(lines[i]!);
    if (open === null) continue;
    const prev = i > 0 ? /^<!-- docs-test: (.+) -->$/.exec(lines[i - 1]!) : null;
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && lines[j] !== '```') body.push(lines[j++]!);
    out.push({ lang: open[1]!, body: body.join('\n'), marker: prev === null ? null : prev[1]! });
    i = j;
  }
  return out;
}
const all = blocks(doc);
const marked = (m: string): Block => {
  const b = all.find((x) => x.marker === m);
  if (b === undefined) throw new Error(`no block marked "${m}"`);
  return b;
};
/** The document without its fenced code blocks. */
const prose = doc.replace(/^```[\s\S]*?^```$/gm, '');

/** The text of one `## ` section, from its heading to the next `## `. */
function section(heading: string): string {
  const start = doc.indexOf(`\n## ${heading}\n`);
  if (start < 0) throw new Error(`no section "${heading}"`);
  const end = doc.indexOf('\n## ', start + 1);
  return doc.slice(start, end < 0 ? undefined : end);
}

const numberForms = (n: number): string[] => [String(n), n.toLocaleString('en-US')];

describe('docs/policy.md', () => {
  it('policy docs name every field', () => {
    for (const f of POLICY_FIELDS) expect(doc, f).toContain(`\`${f}\``);
    for (const label of Object.values(POLICY_FIELD_LABELS)) expect(doc, label).toContain(label);
  });

  it('names every accepted value and every limit', () => {
    for (const p of Object.keys(PRESETS)) expect(doc, p).toContain(`\`${p}\``);
    for (const v of ['ask', 'deny']) expect(doc, v).toContain(`\`${v}\``);
    const numbers: [string, number][] = [
      ...Object.entries(POLICY_LIMITS),
      ['rules', RULESET_LIMITS.maxRules],
      ['strings', RULESET_LIMITS.maxStringChars],
      ['when', RULESET_LIMITS.maxWhenKeys],
      ['list', RULESET_LIMITS.maxListItems],
      ['value', RULESET_LIMITS.maxValueJsonChars],
      ['min days', LOG_RETENTION_MIN_DAYS],
      ['max days', LOG_RETENTION_MAX_DAYS],
    ];
    for (const [name, n] of numbers) expect(numberForms(n).some((s) => doc.includes(s)), `${name}: ${n}`).toBe(true);
  });

  it('every json block parses', () => {
    const json = all.filter((b) => b.lang === 'json');
    expect(json.length).toBeGreaterThan(5);
    for (const b of json) expect(() => JSON.parse(b.body), b.body.slice(0, 80)).not.toThrow();
  });

  it('the complete example is a valid policy with every field, and its rules match the rules document', () => {
    const raw = JSON.parse(marked('complete policy').body) as Record<string, unknown>;
    const { policy, errors } = parsePolicy(raw);
    expect(errors).toEqual([]);
    expect(Object.keys(policy).sort()).toEqual([...POLICY_FIELDS].sort());
    expect(typeof raw.rules).toBe('string');
    const rules: unknown = JSON.parse(raw.rules as string);
    expect(validateRuleSet(rules).ok).toBe(true);
    expect(rules).toEqual(JSON.parse(marked('rules document').body));
    // The escaped string shown for pasting is the same string.
    const pasted = all.find((b) => b.lang === 'text' && b.body.startsWith('"{'));
    expect(pasted).toBeDefined();
    expect(JSON.parse(pasted!.body)).toBe(raw.rules);
  });

  it('every policy example passes the policy check', () => {
    const fields = new Set<string>(POLICY_FIELDS);
    let seen = 0;
    for (const b of all.filter((x) => x.lang === 'json')) {
      const v = JSON.parse(b.body) as Record<string, unknown>;
      const keys = Object.keys(v);
      let raw: Record<string, unknown> | null = null;
      if (keys.length > 0 && keys.every((k) => fields.has(k))) {
        // The Admin console form wraps each value as { "Value": ... }.
        const wrapped = keys.every((k) => typeof v[k] === 'object' && v[k] !== null && !Array.isArray(v[k]) && Object.hasOwn(v[k] as object, 'Value'));
        raw = wrapped ? Object.fromEntries(keys.map((k) => [k, (v[k] as { Value: unknown }).Value])) : v;
      } else if (keys.length === 1 && keys[0] === '3rdparty') {
        const ext = (v['3rdparty'] as { extensions: Record<string, Record<string, unknown>> }).extensions;
        expect(Object.keys(ext)).toEqual([PLACEHOLDER_ID]);
        raw = ext[PLACEHOLDER_ID]!;
      }
      if (raw === null) continue;
      seen++;
      expect(parsePolicy(raw).errors, b.body.slice(0, 80)).toEqual([]);
    }
    expect(seen).toBeGreaterThanOrEqual(POLICY_FIELDS.length + 3);
  });

  it('each platform section says it is not tested end to end', () => {
    for (const h of ['Google Admin console', 'macOS', 'Windows', 'Linux']) {
      const body = section(h).split('\n').filter((l) => l.trim() !== '');
      // The first line after the heading.
      expect(body[1], h).toMatch(/^\*\*Not tested end to end\.\*\*/);
    }
  });

  it('policy docs use placeholders only', () => {
    for (const id of doc.match(/[a-p]{32}/g) ?? []) expect(id).toBe(PLACEHOLDER_ID);
    // Hosts in examples: every site, rule site and kill-switch entry ends in .test (or is an
    // IPv4 documentation address or a wildcard).
    const hosts: string[] = [];
    for (const b of all) {
      for (const m of b.body.matchAll(/(?:site\\?"\s*:\s*\\?"|<string>)([^"\\<]+)/g)) hosts.push(m[1]!);
      for (const m of b.body.matchAll(/"killSwitchSites"\s*:\s*(?:\{\s*"Value"\s*:\s*)?(\[[^\]]*\])/g)) hosts.push(...(JSON.parse(m[1]!) as string[]));
      for (const m of b.body.matchAll(/^"\d+"="([^"]+)"$/gm)) hosts.push(m[1]!);
    }
    expect(hosts.length).toBeGreaterThan(5);
    const isHostish = (h: string): boolean => /^[a-z0-9.*-]+$/.test(h) && h.includes('.');
    for (const h of hosts.filter(isHostish)) expect(h === '*' || h.endsWith('.test') || h.startsWith('192.0.2.'), h).toBe(true);
    expect(prose).not.toContain('@');
    expect(doc).not.toContain(String.fromCodePoint(0x2014));
    expect(doc).not.toMatch(/\bTODO\b|\bTBD\b/);
    expect(doc).not.toMatch(/\/(Users|home)\/[a-z]/);
  });

  it('relative links resolve to files in the repository', () => {
    const links = [...doc.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!);
    const relative = links.filter((l) => !/^(https?:|#)/.test(l));
    expect(relative.length).toBeGreaterThan(0);
    for (const l of relative) expect(existsSync(resolve(dirname(DOC_PATH), l.split('#')[0]!)), l).toBe(true);
    // In-page links name a heading of the document.
    const anchors = new Set(
      [...doc.matchAll(/^#{1,6} (.+)$/gm)].map((m) =>
        m[1]!
          .toLowerCase()
          .replace(/[^a-z0-9 -]/g, '')
          .replace(/ /g, '-'),
      ),
    );
    for (const l of links.filter((x) => x.startsWith('#'))) expect(anchors.has(l.slice(1)), l).toBe(true);
    // External links use https.
    for (const l of links.filter((x) => /^http:/.test(x))) expect.fail(`not https: ${l}`);
  });

  it('the README links the policy guide', () => {
    expect(readFileSync(join(ROOT, 'README.md'), 'utf8')).toContain('](docs/policy.md)');
  });
});
