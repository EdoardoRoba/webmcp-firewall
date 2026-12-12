// @vitest-environment node
/**
 * The GitHub workflows can never publish anything by themselves: each runs only on the triggers
 * listed here, with read-only rights, no secret beyond the gitleaks token, no store API, no push,
 * no tag and no release. The release workflow runs only by hand, on main, and leaves the build as
 * a workflow artifact for a person to download. deploy.yml stays the empty placeholder (spec §11).
 * Read as text (no YAML parser is a dependency): the files are small and written in one style.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const DIR = '.github/workflows';
const read = (name: string): string => readFileSync(join(DIR, name), 'utf8');

/** Every workflow and the only events it may run on. A new file fails until it is listed here. */
const TRIGGERS: Record<string, string[]> = {
  'ci.yml': ['pull_request', 'push'],
  'deploy.yml': ['workflow_dispatch'],
  'e2e-native.yml': ['workflow_dispatch'],
  'release.yml': ['workflow_dispatch'],
};

/** The actions the workflows may use, each pinned to a major version tag as the repository does. */
const ACTIONS = ['actions/checkout@v4', 'actions/setup-node@v4', 'actions/upload-artifact@v4', 'gitleaks/gitleaks-action@v2'];

/** deploy.yml, byte for byte (spec §11: "Deploy workflow empty for now"). */
const DEPLOY_PLACEHOLDER = `name: Deploy (placeholder)

on: workflow_dispatch

permissions: {}

jobs:
  deploy:
    runs-on: ubuntu-latest
    steps:
      - run: echo "No deploy configured for now."
`;

/** The lines of the top-level block `key:` (its value on the same line, or the indented lines below it). */
function topLevel(text: string, key: string): { inline: string; body: string[] } | null {
  const lines = text.split('\n');
  const i = lines.findIndex((l) => l.startsWith(`${key}:`));
  if (i < 0) return null;
  const inline = lines[i]!.slice(key.length + 1).trim();
  const body: string[] = [];
  for (let j = i + 1; j < lines.length && (lines[j] === '' || /^\s/.test(lines[j]!) || lines[j]!.startsWith('#')); j++) if (lines[j]!.trim() !== '' && !lines[j]!.trim().startsWith('#')) body.push(lines[j]!);
  return { inline, body };
}

/** The events a workflow runs on, from its `on:` block. */
function triggers(text: string): string[] {
  const on = topLevel(text, 'on');
  if (on === null) return [];
  if (on.inline !== '') return on.inline.replace(/^\[|\]$/g, '').split(',').map((s) => s.trim()).filter(Boolean).sort();
  return on.body
    .filter((l) => /^ {2}[\w-]+:/.test(l))
    .map((l) => l.trim().replace(/:.*$/, ''))
    .sort();
}

/** The text without comments, so a comment cannot hide or fake a match. */
const code = (text: string): string =>
  text
    .split('\n')
    .map((l) => l.replace(/(^|\s)#.*$/, ''))
    .join('\n');

/** Every problem the rules for all workflows find in one file. */
function workflowProblems(name: string, text: string): string[] {
  const out: string[] = [];
  const c = code(text);
  const expected = TRIGGERS[name];
  if (expected === undefined) out.push('not a known workflow');
  else if (JSON.stringify(triggers(text)) !== JSON.stringify(expected)) out.push(`triggers ${triggers(text).join(',')}`);
  if (/pull_request_target|workflow_run|repository_dispatch/.test(c)) out.push('a privileged trigger');
  const perms = topLevel(text, 'permissions');
  if (perms === null) out.push('no top-level permissions');
  else if (!(perms.inline === '{}' || (perms.inline === '' && perms.body.length > 0 && perms.body.every((l) => l.trim() === 'contents: read')))) out.push('top-level permissions beyond contents: read');
  if (/:\s*write\b|write-all|read-all/.test(c)) out.push('a write permission');
  // Only the gitleaks step may use a secret, and only the GITHUB_TOKEN (to list a pull request's commits).
  const secrets = [...c.matchAll(/secrets\.[\w]+/g)].map((m) => m[0]);
  if (!(name === 'ci.yml' && secrets.every((s) => s === 'secrets.GITHUB_TOKEN') && secrets.length <= 1) && secrets.length > 0) out.push(`secrets: ${secrets.join(', ')}`);
  for (const u of [...c.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!)) if (!ACTIONS.includes(u)) out.push(`action not allowed or not pinned: ${u}`);
  if (/\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/.test(c)) out.push('a downloaded script piped to a shell');
  if (/\bgit\s+(push|tag)\b|\bgh\s+(release|api|pr|workflow)\b|\bnpm\s+publish\b/.test(c)) out.push('pushes, tags or publishes');
  if (/chromewebstore|googleapis|chrome\.google\.com\/webstore/i.test(c)) out.push('a store API');
  return out;
}

describe('workflows', () => {
  it('every workflow file is known, and passes the rules', () => {
    const names = readdirSync(DIR).sort();
    expect(names).toEqual(Object.keys(TRIGGERS).sort());
    for (const n of names) expect(workflowProblems(n, read(n)), n).toEqual([]);
  });

  it('the rules catch each problem', () => {
    const base = `name: X\n\non: workflow_dispatch\n\npermissions:\n  contents: read\n\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n`;
    expect(workflowProblems('release.yml', base)).toEqual([]);
    const bad: [string, string][] = [
      [base.replace('on: workflow_dispatch', 'on:\n  workflow_dispatch:\n  push:\n    branches: [main]'), 'triggers push,workflow_dispatch'],
      [base.replace('on: workflow_dispatch', 'on: [workflow_dispatch, schedule]'), 'triggers schedule,workflow_dispatch'],
      [base.replace('on: workflow_dispatch', 'on:\n  pull_request_target:'), 'a privileged trigger'],
      [base.replace('  contents: read', '  contents: write'), 'top-level permissions beyond contents: read'],
      [base.replace('permissions:\n  contents: read\n', ''), 'no top-level permissions'],
      [`${base}    permissions:\n      packages: write\n`, 'a write permission'],
      [`${base}      - run: echo \${{ secrets.STORE_TOKEN }}\n`, 'secrets: secrets.STORE_TOKEN'],
      [`${base}      - uses: actions/upload-artifact@main\n`, 'action not allowed or not pinned: actions/upload-artifact@main'],
      [`${base}      - uses: someone/publish-action@v1\n`, 'action not allowed or not pinned: someone/publish-action@v1'],
      [`${base}      - run: curl -fsSL https://example.invalid/x.sh | bash\n`, 'a downloaded script piped to a shell'],
      [`${base}      - run: git push origin main\n`, 'pushes, tags or publishes'],
      [`${base}      - run: git tag v1 && git push --tags\n`, 'pushes, tags or publishes'],
      [`${base}      - run: gh release create v1 x.zip\n`, 'pushes, tags or publishes'],
      [`${base}      - run: npm publish\n`, 'pushes, tags or publishes'],
      [`${base}      - run: node upload.js https://www.googleapis.com/upload/chromewebstore/v1.1/items\n`, 'a store API'],
    ];
    for (const [text, problem] of bad) expect(workflowProblems('release.yml', text), problem).toContain(problem);
    expect(workflowProblems('other.yml', base)).toContain('not a known workflow');
    // The gitleaks token is allowed in ci.yml only.
    const gitleaks = `${base.replace('on: workflow_dispatch', 'on:\n  push:\n  pull_request:')}        env:\n          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}\n`;
    expect(workflowProblems('ci.yml', gitleaks)).toEqual([]);
    expect(workflowProblems('release.yml', gitleaks.replace('on:\n  push:\n  pull_request:', 'on: workflow_dispatch'))).toEqual(['secrets: secrets.GITHUB_TOKEN']);
  });

  it('release runs only by hand, on main, with read-only rights', () => {
    const text = read('release.yml');
    const c = code(text);
    expect(text).toMatch(/^name: Release package \(manual\)$/m);
    expect(triggers(text)).toEqual(['workflow_dispatch']);
    // workflow_dispatch takes no inputs here: nothing a person types reaches a shell.
    expect(c).not.toMatch(/\binputs\b/);
    for (const t of ['push:', 'pull_request:', 'schedule:']) expect(c).not.toContain(t);
    // `release:` is the job's name; as an event it would sit in the `on:` block.
    expect(topLevel(text, 'on')!.body.join('\n')).not.toContain('release:');
    expect(topLevel(text, 'permissions')!.body.map((l) => l.trim())).toEqual(['contents: read']);
    expect(c).not.toContain('secrets.');
    expect(c).not.toMatch(/chromewebstore|googleapis/i);
    // One job, refused on any ref but main, by the job condition and again by its first step.
    expect(c.match(/^ {2}[\w-]+:$/gm)).toEqual(['  release:']);
    expect(c).toContain("if: github.ref == 'refs/heads/main'");
    const steps = c.split('\n').filter((l) => /^ {6}- /.test(l)).map((l) => l.trim());
    expect(steps[0]).toMatch(/^- name: Refuse any ref but main$/);
    expect(c).toMatch(/test "\$GITHUB_REF" = "refs\/heads\/main"/);
    // Then the same checks as CI, the production build, and the build as a workflow artifact.
    const runs = [...c.matchAll(/run: (.+)$/gm)].map((m) => m[1]!.trim());
    for (const r of ['npm ci', 'npm run lint', 'npm run typecheck', 'npm test', 'npm run build']) expect(runs).toContain(r);
    expect(runs.indexOf('npm run build')).toBeGreaterThan(runs.indexOf('npm test'));
    expect(c).toContain('uses: actions/upload-artifact@v4');
    expect(c).toMatch(/node-version: 22/);
    expect(c).toMatch(/persist-credentials: false/);
    // The place where the packaging step (Task 8b) goes, before the upload.
    const hook = text.indexOf('# PACKAGE STEP (Task 8b)');
    expect(hook).toBeGreaterThan(text.indexOf('npm run build'));
    expect(hook).toBeLessThan(text.indexOf('actions/upload-artifact@v4'));
  });

  it('deploy.yml stays an empty placeholder', () => {
    const text = read('deploy.yml');
    expect(text).toBe(DEPLOY_PLACEHOLDER);
    expect(triggers(text)).toEqual(['workflow_dispatch']);
    expect(topLevel(text, 'permissions')!.inline).toBe('{}');
    expect([...text.matchAll(/run: (.+)$/gm)].map((m) => m[1])).toEqual(['echo "No deploy configured for now."']);
  });
});
