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
import { parsePolicy, POLICY_FIELD_LABELS, POLICY_FIELDS, POLICY_LIMITS, POLICY_READ_WAIT_MS } from '../../src/engine/policy';
import { APPROVAL_TIMEOUT_MS, FAIL_OPEN_MS, LOG_MAX_EVENTS, LOG_RETENTION_DAYS_DEFAULT } from '../../src/shared/constants';
import { PRESETS } from '../../src/engine/presets';
import { RULESET_LIMITS, validateRuleSet } from '../../src/engine/rules';
import { LOG_RETENTION_MAX_DAYS, LOG_RETENTION_MIN_DAYS } from '../../src/engine/settings';
import { MAX_PERSON_KILL_SWITCHES } from '../../src/engine/killswitch';
import { POLICY_CONFIRM_AFTER_MS } from '../../src/engine/policy-sync';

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
    // The complete example, two smaller ones, the Admin console form and the Linux file.
    expect(seen).toBeGreaterThanOrEqual(5);
  });

  /** The cells of the table row whose first cell is `first`. */
  const row = (first: string): string[] => {
    const line = doc.split('\n').find((l) => l.startsWith(`| ${first} |`));
    if (line === undefined) throw new Error(`no table row "${first}"`);
    return line.split(' | ').map((c) => c.replace(/^\| | \|$/g, '').trim());
  };
  const n = (x: number): string => x.toLocaleString('en-US');

  it('each limit number is in its own table row (a wrong number fails)', () => {
    expect(row('`rules`')[3]).toContain(`at most ${n(POLICY_LIMITS.maxRulesJsonChars)} characters, at most ${n(RULESET_LIMITS.maxRules)} rules`);
    expect(row('`killSwitchSites`')[3]).toContain(`At most ${n(POLICY_LIMITS.maxKillSwitchSites)} hosts, each at most ${POLICY_LIMITS.maxHostChars} characters`);
    expect(row('`logRetentionDays`')[3]).toContain(`from ${LOG_RETENTION_MIN_DAYS} to ${LOG_RETENTION_MAX_DAYS}`);
    expect(row('Problems reported for one policy')[1]).toBe(String(POLICY_LIMITS.maxIssues));
    expect(row("One problem's text")[1]).toBe(`${POLICY_LIMITS.maxIssueChars} characters`);
    expect(row("The person's own kill switches")[1]).toBe(n(MAX_PERSON_KILL_SWITCHES));
    const rules = section('Rules in a policy').replace(/\s+/g, ' ');
    expect(rules).toContain(`at most ${n(RULESET_LIMITS.maxStringChars)} characters; at most ${RULESET_LIMITS.maxWhenKeys} argument conditions per rule; at most ${RULESET_LIMITS.maxListItems} items`);
    expect(rules).toContain(`each compared value at most ${n(RULESET_LIMITS.maxValueJsonChars)} characters as JSON`);
  });

  it("the schema's JSON types match the table's type column", () => {
    const schema = JSON.parse(readFileSync(join(ROOT, 'schemas/managed_schema.json'), 'utf8')) as { properties: Record<string, { type: string; items?: { type: string } }> };
    expect(Object.keys(schema.properties).sort()).toEqual([...POLICY_FIELDS].sort());
    for (const f of POLICY_FIELDS) {
      const p = schema.properties[f]!;
      const shown = p.type === 'array' ? `array of ${p.items!.type}s` : p.type;
      expect(row(`\`${f}\``)[2], f).toBe(shown);
    }
  });

  it('the rules strings of the macOS property list and the Windows .reg file are valid rules', () => {
    const plist = all.find((b) => b.lang === 'xml')!.body;
    const fromPlist = /<key>rules<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)![1]!;
    expect(validateRuleSet(JSON.parse(fromPlist.replace(/&lt;/g, '<').replace(/&amp;/g, '&'))).ok).toBe(true);
    const reg = all.find((b) => b.lang === 'reg')!.body;
    const fromReg = /^"rules"="(.*)"$/m.exec(reg)![1]!;
    // .reg strings escape `"` as `\"` and `\` as `\\`.
    expect(validateRuleSet(JSON.parse(fromReg.replace(/\\(["\\])/g, '$1'))).ok).toBe(true);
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

/**
 * Each time or number a doc states, built from the code's constant (preflight P5): a changed
 * constant fails here until the doc says the new value.
 */
describe("time values in the docs are the code's", () => {
  const fmt = (x: number): string => x.toLocaleString('en-US');
  // Each phrase is the words around the number in its sentence, so every place a doc states the value is tied.
  const VALUES: [file: string, phrase: string, constant: string][] = [
    ['docs/policy.md', `start, up to about ${POLICY_READ_WAIT_MS / 1000} seconds`, 'POLICY_READ_WAIT_MS'],
    ['docs/policy.md', `calls also wait up to about ${POLICY_READ_WAIT_MS / 1000} seconds for the new read`, 'POLICY_READ_WAIT_MS'],
    ['docs/policy.md', `denies the call after ${APPROVAL_TIMEOUT_MS / 60_000} minutes`, 'APPROVAL_TIMEOUT_MS'],
    ['docs/limits.md', `the firewall waits up to about ${POLICY_READ_WAIT_MS / 1000} seconds`, 'POLICY_READ_WAIT_MS'],
    ['docs/store/CHECKLIST.md', `usually about ${POLICY_CONFIRM_AFTER_MS / 1000} seconds into the browser session`, 'POLICY_CONFIRM_AFTER_MS'],
    ['docs/limits.md', `does not answer within ${FAIL_OPEN_MS / 1000} seconds`, 'FAIL_OPEN_MS'],
    ['docs/limits.md', `then run unchecked after ${FAIL_OPEN_MS / 1000} seconds`, 'FAIL_OPEN_MS'],
    ['docs/limits.md', `at most ${fmt(LOG_MAX_EVENTS)} events, for ${LOG_RETENTION_DAYS_DEFAULT} days by default`, 'LOG_MAX_EVENTS, LOG_RETENTION_DAYS_DEFAULT'],
    ['docs/limits.md', `older than the days the log is kept (${LOG_RETENTION_DAYS_DEFAULT} by default`, 'LOG_RETENTION_DAYS_DEFAULT'],
    ['README.md', `If nobody answers within ${APPROVAL_TIMEOUT_MS / 60_000} minutes`, 'APPROVAL_TIMEOUT_MS'],
    ['README.md', `does not answer within ${FAIL_OPEN_MS / 1000} seconds`, 'FAIL_OPEN_MS'],
    ['README.md', `at most ${fmt(LOG_MAX_EVENTS)} entries, for ${LOG_RETENTION_DAYS_DEFAULT} days by default`, 'LOG_MAX_EVENTS, LOG_RETENTION_DAYS_DEFAULT'],
    ['README.md', `(1 to 365, ${LOG_RETENTION_DAYS_DEFAULT} days by default)`, 'LOG_RETENTION_DAYS_DEFAULT'],
  ];
  it.each(VALUES)('%s states %s (%s)', (file, phrase) => {
    const text = readFileSync(join(ROOT, file), 'utf8').replace(/\s+/g, ' ');
    expect(text).toContain(phrase);
  });

  it('the README counts log items as "entries", as the listing does', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf8').replace(/\s+/g, ' ');
    expect(readme).not.toMatch(/\d events\b/);
  });
});

/** No em dash, no home path, no address, no placeholder words: the rules for every doc. */
function cleanProblems(text: string): string[] {
  const out: string[] = [];
  if (text.includes(String.fromCodePoint(0x2014))) out.push('an em dash');
  if (/\/(Users|home)\/[a-z]/.test(text)) out.push('a home path');
  if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(text)) out.push('an email address');
  if (/\bTODO\b|\bTBD\b/.test(text)) out.push('a TODO');
  return out;
}

type Version = { version: string; note: string };
const versionsOf = (changelog: string): Version[] => [...changelog.matchAll(/^## (\S+) \((.+)\)$/gm)].map((m) => ({ version: m[1]!, note: m[2]! }));
/** The milestones, last in the file, each with its note (they were never published). */
const MILESTONES = ['0.3.0', '0.2.0', '0.1.0'];

/**
 * What is wrong with the CHANGELOG's version headings (final wave A5: no hard-coded list of releases):
 * the first is package.json's version, `not yet released` or a date; the last three are the
 * milestones with their note; any heading between is a release, dated `YYYY-MM-DD`.
 */
function versionProblems(changelog: string, pkgVersion: string): string[] {
  const out: string[] = [];
  const vs = versionsOf(changelog);
  if (vs.length < MILESTONES.length + 1) return [`${vs.length} version headings, fewer than ${MILESTONES.length + 1}`];
  if (vs[0]!.version !== pkgVersion) out.push(`first heading ${vs[0]!.version} is not package.json's ${pkgVersion}`);
  if (!/^(not yet released|\d{4}-\d{2}-\d{2})$/.test(vs[0]!.note)) out.push(`first heading's note "${vs[0]!.note}"`);
  const tail = vs.slice(-MILESTONES.length);
  tail.forEach((v, i) => {
    if (v.version !== MILESTONES[i]) out.push(`heading ${v.version} where ${MILESTONES[i]} belongs`);
    if (v.note !== `development milestone ${MILESTONES.length - i}, never published`) out.push(`${v.version}'s note "${v.note}"`);
  });
  for (const v of vs.slice(1, -MILESTONES.length)) if (!/^\d{4}-\d{2}-\d{2}$/.test(v.note)) out.push(`${v.version} is not dated: "${v.note}"`);
  // Every `## ` heading is a version heading.
  if ((changelog.match(/^## /gm) ?? []).length !== vs.length) out.push('a `## ` heading that is not a version heading');
  return out;
}

describe('CHANGELOG.md', () => {
  const changelog = readFileSync(join(ROOT, 'CHANGELOG.md'), 'utf8');
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string };
  const versions = versionsOf(changelog);

  it("the CHANGELOG's first version is package.json's", () => {
    expect(versions[0]!.version).toBe(pkg.version);
    // Until the store publishes it; then the date it did (docs/release.md, last step).
    expect(versions[0]!.note).toMatch(/^(not yet released|\d{4}-\d{2}-\d{2})$/);
  });

  it('ends with the milestones as never published; any release between the first and them is dated', () => {
    expect(versionProblems(changelog, pkg.version)).toEqual([]);
  });

  it('the heading rule, probed: a later release on top of a dated one passes; an undated one between, a lost milestone or another version fails', () => {
    const ms = '## 0.3.0 (development milestone 3, never published)\n\n## 0.2.0 (development milestone 2, never published)\n\n## 0.1.0 (development milestone 1, never published)\n';
    expect(versionProblems(`# Changelog\n\n## 0.4.1 (not yet released)\n\n## 0.4.0 (2027-01-15)\n\n${ms}`, '0.4.1')).toEqual([]);
    expect(versionProblems(`## 0.4.1 (2027-02-01)\n\n## 0.4.0 (2027-01-15)\n\n${ms}`, '0.4.1')).toEqual([]);
    expect(versionProblems(`## 0.4.1 (not yet released)\n\n## 0.4.0 (not yet released)\n\n${ms}`, '0.4.1')).toEqual(['0.4.0 is not dated: "not yet released"']);
    expect(versionProblems(`## 0.4.1 (not yet released)\n\n${ms}`, '0.4.2')).toEqual(["first heading 0.4.1 is not package.json's 0.4.2"]);
    expect(versionProblems(`## 0.4.0 (soon)\n\n${ms.replace('0.2.0 (development milestone 2', '0.2.0 (development milestone 9')}`, '0.4.0')).toEqual(['first heading\'s note "soon"', '0.2.0\'s note "development milestone 9, never published"']);
    expect(versionProblems(`## 0.4.0 (not yet released)\n\n## Notes\n\n${ms}`, '0.4.0')).toEqual(['a `## ` heading that is not a version heading']);
  });

  it('makes no claim about the store', () => {
    expect(changelog).not.toMatch(/available (on|in|from)|now on the Chrome Web Store|published on|released on/i);
    for (const m of changelog.matchAll(/\bpublished\b/gi)) expect(changelog.slice(Math.max(0, m.index - 10), m.index), 'only "never published", "not published" or "not been published"').toMatch(/(never|not|not been) $/);
    expect(cleanProblems(changelog)).toEqual([]);
  });
});

describe('docs/release.md', () => {
  const path = join(ROOT, 'docs/release.md');
  const release = readFileSync(path, 'utf8');
  /** Numbered steps, each with its continuation lines. */
  const steps = release.split(/\n(?=\d+\. )/).filter((s) => /^\d+\. /.test(s));

  it('every step that touches the store, the developer account, main, a tag or publishing is a human step', () => {
    expect(steps.length).toBeGreaterThanOrEqual(6);
    const sensitive = steps.filter((s) => /\b(store|developer account|main|tag|publish|upload)/i.test(s));
    expect(sensitive.length).toBeGreaterThanOrEqual(4);
    for (const s of sensitive) expect(s, s.slice(0, 80)).toMatch(/^\d+\. \*\*By hand, by the owner\.\*\*/);
  });

  it('says that nothing publishes by itself, and how the workflow runs', () => {
    expect(release).toContain('Nothing in this repository publishes by itself.');
    expect(release).toContain('Release package (manual)');
    expect(release).toContain('.github/workflows/release.yml');
    expect(release).toContain('`main`');
    expect(release).toContain('sha256');
    expect(release).toContain('`v<version>`');
    expect(release).toContain('docs/store/CHECKLIST.md');
  });

  it('is clean, and its relative links resolve', () => {
    expect(cleanProblems(release)).toEqual([]);
    const links = [...release.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((l) => !/^(https?:|#)/.test(l));
    for (const l of links) expect(existsSync(resolve(dirname(path), l.split('#')[0]!)), l).toBe(true);
  });
});
