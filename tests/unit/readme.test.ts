// @vitest-environment node
/**
 * The README, CONTRIBUTING.md and docs/limits.md for a public reader (milestone 4, Task 11): the
 * limits moved out of the README are all in docs/limits.md, the README links the pages a reader
 * needs, keeps its true statements and claims no more than the store texts, every script a person
 * runs is documented, every relative link in the public docs resolves (headings included), and the
 * docs carry no personal data.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(__dirname, '../..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

/** The 26 limit headings of the README's old "Known limits" section, as they were moved. */
export const LIMIT_HEADINGS: readonly string[] = Object.freeze([
  'Organization policy.',
  'Declarative forms with a JavaScript `submit` handler.',
  'Declarative forms in shadow DOM.',
  'Frames reached through `window[n]`.',
  'Frames patched through their parent.',
  'A copied declarative form.',
  'Approval limits per tab.',
  'Audit log limits.',
  'Your own decisions in the log.',
  'Warnings a page can cause.',
  'A hostile page can make the firewall fail open.',
  'Who called or registered a tool is read from the JavaScript stack.',
  'Sandboxed pages and frames.',
  'Tool output.',
  'Very deep input.',
  'A background worker that keeps crashing.',
  'Look-alike names.',
  'Trap tools are visible.',
  'Trap tools and a page that copies them.',
  'Trap tools in frames.',
  'Prerendered pages.',
  'Remembered tool versions are capped.',
  'Remembered tool versions from an earlier version.',
  'Kill switch.',
  'Organization policy changes that wait for a page load.',
  'Stack trace hook.',
]);

/** package.json scripts no person runs by name (npm runs `prepare` on install). */
const INTERNAL_SCRIPTS: readonly string[] = Object.freeze(['prepare']);

/** Text with fenced blocks and inline code spans removed (preflight P32: "code" is both). */
const withoutCode = (md: string): string => md.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');

/** GitHub's heading anchor: lower case, punctuation but `_` and `-` dropped, spaces to `-`. */
const anchor = (h: string): string =>
  h
    .toLowerCase()
    .replace(/[^a-z0-9 _-]/g, '')
    .replace(/ /g, '-');
const headings = (md: string): string[] => [...md.matchAll(/^#{1,6} (.+)$/gm)].map((m) => anchor(m[1]!));

/** The public docs whose relative links must resolve. */
function publicDocs(): string[] {
  const store = readdirSync(join(ROOT, 'docs/store'))
    .filter((n) => n.endsWith('.md'))
    .map((n) => `docs/store/${n}`);
  return ['README.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'docs/limits.md', 'docs/keywords.md', 'docs/release.md', 'PRIVACY.md', 'SECURITY.md', ...store];
}

/** Every relative link of a document, as written: `[text](target)` and `![alt](target)`, outside code. */
const relativeLinks = (md: string): string[] =>
  [...withoutCode(md).matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((l) => !/^[a-z]+:/i.test(l));

/** The README section under `## <title>`, up to the next `## `. */
function section(md: string, title: string): string {
  const start = md.indexOf(`\n## ${title}\n`);
  if (start < 0) throw new Error(`no section "${title}"`);
  const end = md.indexOf('\n## ', start + 1);
  return md.slice(start, end < 0 ? undefined : end);
}

describe('docs/limits.md', () => {
  it('every limit heading is in docs/limits.md', () => {
    const limits = read('docs/limits.md');
    for (const h of LIMIT_HEADINGS) expect(limits, h).toContain(`\n- **${h}**`);
  });

  it('says "assistant", never "agent", like the extension, and the README says when Policy is shown (final wave C4)', () => {
    for (const p of ['README.md', 'docs/limits.md']) expect(withoutCode(read(p)), p).not.toMatch(/\bagents?\b/i);
    expect(read('README.md').replace(/\s+/g, ' ')).toContain('- **Policy** (Advanced, only in a browser that is or was managed by an organization).');
  });

  it('relative links in docs/limits.md resolve', () => {
    const limits = read('docs/limits.md');
    const links = relativeLinks(limits);
    expect(links.length).toBeGreaterThan(0);
    for (const l of links) expect(existsSync(resolve(join(ROOT, 'docs'), l.split('#')[0]!)), l).toBe(true);
  });

  it('the policy anchors it links are headings of docs/policy.md', () => {
    const policy = headings(read('docs/policy.md'));
    for (const a of ['limits', 'what-has-been-tested', 'when-the-browser-starts']) expect(policy, a).toContain(a);
  });
});

describe('README.md', () => {
  const readme = (): string => read('README.md');

  it('the README links the pages a public reader needs', () => {
    const links = relativeLinks(readme()).map((l) => l.split('#')[0]!);
    for (const p of ['docs/limits.md', 'PRIVACY.md', 'SECURITY.md', 'CONTRIBUTING.md', 'CHANGELOG.md', 'docs/policy.md', 'LICENSE', 'THIRD_PARTY_NOTICES.txt']) expect(links, p).toContain(p);
    expect(readme()).toContain('](docs/store/images/screenshot-1-approval.png)');
  });

  it('the README keeps its true statements', () => {
    const r = readme();
    for (const s of ['tamper-evident, not tamper-proof', 'Nothing leaves your browser', 'Chrome 158', '--enable-features=WebMCP', 'fails open', 'off by default', 'only logged'])
      expect(r, s).toContain(s);
    expect(r).not.toContain('light theme only');
    expect(r).toContain('Light and dark');
    // Placeholders, in backticks, and the store link said to be not yet available.
    expect(r).toContain('`OWNER-TO-SUPPLY: store listing URL`');
    // The separate demo site was removed: nothing points to it.
    expect(r).not.toMatch(/leaky ?vault|damn-?vulnerable/i);
    expect(r).toMatch(/\bnot (available|published) yet\b|\bnot yet (available|published)\b/i);
    // The status names package.json's version (the CHANGELOG's first heading is pinned to it too).
    const { version } = JSON.parse(read('package.json')) as { version: string };
    expect(r).toContain(`**Status:** version ${version}, not yet published to the Chrome Web Store.`);
    // WebMCP explained on the first screen, in the listing's words.
    expect(r.replace(/\s+/g, ' ')).toContain('WebMCP lets a web page hand tools to an AI assistant, such as "add to cart" or "send payment".');
    // store:screens leaves the tree clean unless asked to replace the committed images.
    expect(r).toContain('FIREWALL_STORE_UPDATE=1');
    expect(read('CONTRIBUTING.md')).toContain('FIREWALL_STORE_UPDATE=1');
  });

  it('the README claims no more than the store texts', () => {
    // Prose only: code and link targets (an anchor such as `#tamper-evident-not-tamper-proof`) are left out.
    const r = withoutCode(readme()).replace(/\]\([^)\s]+\)/g, ']()');
    for (const banned of [/\bstops?\b/i, /\bstopped\b/i, /\bprevents?\b/i, /\bprotect(s|ed)?\b/i, /\bguarantee/i, /\bsafe\b/i, /\bsecures?\b/i, /\b100 ?%/, /\bnever miss/i, /\bevery attack\b/i])
      expect(r, String(banned)).not.toMatch(banned);
    for (const m of r.matchAll(/tamper-proof/g)) expect(r.slice(Math.max(0, m.index - 4), m.index), 'only "not tamper-proof"').toBe('not ');
    // "assistant", as in the store texts (preflight P32).
    expect(r).not.toMatch(/\bagents?\b/i);
  });

  it('shows only committed images, by relative path, with alt text', () => {
    const r = readme();
    const images = [...r.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g)];
    expect(images.length).toBeGreaterThan(0);
    for (const [, alt, src] of images) {
      expect(src, 'a committed store image').toMatch(/^docs\/store\/images\/[\w-]+\.png$/);
      expect(existsSync(join(ROOT, src!)), src).toBe(true);
      expect(alt!.split(' ').length, `alt text for ${src}`).toBeGreaterThan(5);
    }
    expect(r).not.toMatch(/<img\b/i);
    expect(r, 'no remote image or badge').not.toMatch(/!\[[^\]]*\]\(https?:/);
  });

  it('every documented script exists, and every script is documented or internal', () => {
    const scripts = Object.keys((JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts);
    const table = section(readme(), 'Development');
    const documented = [...table.matchAll(/^\| `npm (?:run ([\w:-]+)|(test|install))(?: [^`]*)?` \|/gm)].map((m) => m[1] ?? m[2]!).filter((s) => s !== 'install');
    expect(documented.length).toBeGreaterThan(8);
    for (const s of documented) expect(scripts, s).toContain(s);
    for (const s of scripts) expect([...documented, ...INTERNAL_SCRIPTS], `package.json script "${s}"`).toContain(s);
    // Each documented script has one row.
    expect(new Set(documented).size).toBe(documented.length);
  });
});

describe('the public docs', () => {
  it('relative links resolve, headings included', () => {
    for (const p of publicDocs()) {
      for (const l of relativeLinks(read(p))) {
        const [file, hash] = l.split('#') as [string, string | undefined];
        const target = file === '' ? join(ROOT, p) : resolve(dirname(join(ROOT, p)), file);
        expect(existsSync(target), `${p}: ${l}`).toBe(true);
        if (hash !== undefined) expect(headings(readFileSync(target, 'utf8')), `${p}: ${l}`).toContain(hash);
      }
    }
  });

  it('nothing links the README section that moved', () => {
    for (const p of publicDocs()) expect(read(p), p).not.toContain('README.md#known-limits');
    expect(read('docs/store/listing.md')).toContain('](../limits.md)');
    expect(read('SECURITY.md')).toContain('](docs/limits.md)');
  });

  it.each(['README.md', 'CONTRIBUTING.md', 'docs/limits.md'])('%s is clean', (p) => {
    const text = read(p);
    expect(text.includes(String.fromCodePoint(0x2014)), 'an em dash').toBe(false);
    expect(text).not.toMatch(/\/(Users|home)\/[a-z]/);
    expect(text).not.toMatch(/\bTODO\b|\bTBD\b/);
    expect(text, 'an email address').not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
    expect(withoutCode(text).includes('@'), 'an @ outside code').toBe(false);
    // The repository's own address is only ever the placeholder: no link to a GitHub account or repository but gitleaks'.
    for (const m of text.matchAll(/https?:\/\/(?:www\.)?github\.com\/[^\s)]*/g)) expect(m[0], p).toBe('https://github.com/gitleaks/gitleaks');
    expect(text).not.toMatch(/https?:\/\/[^\s)]*webmcp-firewall/i);
  });
});

describe('CONTRIBUTING.md', () => {
  it('says how to contribute: branches, checks, secrets, wording, tests, licence', () => {
    const c = read('CONTRIBUTING.md');
    for (const s of ['`feature/', '`develop`', '`main`', 'pull request', 'gitleaks', 'brew install gitleaks', 'npm run lint && npm run typecheck && npm test', 'npm run e2e:native', 'npm run browser:install', '__TEST_HOOKS__', 'em dash', 'Apache-2.0', 'OWNER-TO-SUPPLY'])
      expect(c, s).toContain(s);
  });
});
