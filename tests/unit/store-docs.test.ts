/**
 * The Chrome Web Store texts and the documents a listing needs (Task 10), kept true to the code:
 * docs/store/listing.md, docs/store/privacy-practices.md, docs/store/CHECKLIST.md, PRIVACY.md and
 * SECURITY.md. The store's own field limits below could not be checked from this repository; the
 * checklist tells the owner to verify them on the store's pages.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { HOST_PERMISSIONS, PERMISSIONS, manifest } from '../../src/manifest';
import { APPROVAL_TIMEOUT_MS, LOG_MAX_EVENTS, LOG_RETENTION_DAYS_DEFAULT, STORAGE_KEYS } from '../../src/shared/constants';
import { LOG_RETENTION_MAX_DAYS, LOG_RETENTION_MIN_DAYS } from '../../src/engine/settings';
import { MAX_SCANS_PER_SITE } from '../../src/engine/log';
import { PIN_LIMITS } from '../../src/engine/pins';

const ROOT = resolve(__dirname, '../..');
const read = (p: string): string => readFileSync(join(ROOT, p), 'utf8');

const LISTING = 'docs/store/listing.md';
const PRACTICES = 'docs/store/privacy-practices.md';
const CHECKLIST = 'docs/store/CHECKLIST.md';
const PRIVACY = 'PRIVACY.md';
const SECURITY = 'SECURITY.md';
const NEW_DOCS = [LISTING, PRACTICES, CHECKLIST, PRIVACY, SECURITY];

/** The placeholder token: `OWNER-TO-SUPPLY: <what>`. */
const OWNER_TOKEN = 'OWNER-TO-SUPPLY:';

/** Store field limits (unverified here: the checklist asks the owner to check them). */
const NAME_MAX = 75;
const SUMMARY_MAX = 132;
const DESCRIPTION_MAX = 16_000;

const SINGLE_PURPOSE_TEXT =
  'WebMCP Firewall has one purpose: to check the calls that AI assistants and scripts from other websites make to the WebMCP tools of web pages, and to allow each call, ask the person about it, or block it.';

/** The body under a heading line (exactly `heading`), up to the next heading of the same or a higher level. */
function section(md: string, heading: string): string {
  const lines = md.split('\n');
  const at = lines.indexOf(heading);
  if (at < 0) throw new Error(`no heading ${JSON.stringify(heading)}`);
  const level = /^#+/.exec(heading)![0].length;
  const out: string[] = [];
  for (const line of lines.slice(at + 1)) {
    const h = /^(#+) /.exec(line);
    if (h && h[1]!.length <= level) break;
    out.push(line);
  }
  return out.join('\n');
}

/** The only paragraph of a section (its non-empty lines joined). */
const paragraph = (body: string): string =>
  body
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .join(' ');

/** The one fenced `text` block of a section. */
function fenced(body: string): string {
  const m = /```text\n([\s\S]*?)\n```/.exec(body);
  if (m === null) throw new Error('no fenced text block');
  return m[1]!;
}

/** Text with fenced blocks and inline code spans removed (P32: "code" is both). */
const withoutCode = (md: string): string => md.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');

const SUMMARY = (): string => paragraph(section(read(LISTING), '## Summary'));
const DESCRIPTION = (): string => fenced(section(read(LISTING), '## Detailed description'));

describe('the store listing', () => {
  it('the summary is the manifest description and fits', () => {
    expect(SUMMARY()).toBe(manifest('0.4.0').description);
    expect(SUMMARY().length).toBeLessThanOrEqual(SUMMARY_MAX);
  });

  it('the name is the manifest name and fits', () => {
    const name = paragraph(section(read(LISTING), '## Name'));
    expect(name).toBe(manifest('0.4.0').name);
    expect(name.length).toBeLessThanOrEqual(NAME_MAX);
  });

  it('the detailed description fits', () => {
    expect(DESCRIPTION().length).toBeGreaterThan(1000);
    expect(DESCRIPTION().length).toBeLessThanOrEqual(DESCRIPTION_MAX);
  });

  it('the detailed description says what the product does not do, and its limits', () => {
    const d = DESCRIPTION();
    for (const s of [
      'tamper-evident, not tamper-proof',
      'Nothing leaves your browser.',
      'needs Chrome with WebMCP turned on (Chrome 158 or newer)',
      'Apache-2.0',
      'fails open',
      'Trap tools',
      'off by default',
      'docs/policy.md',
      'Known limits',
    ])
      expect(d, s).toContain(s);
  });

  it('the listing and the README say early that WebMCP must be on (final wave C2)', () => {
    const SENTENCE = 'It works only in Chrome 158 or newer with WebMCP turned on; without WebMCP, pages offer no tools and there is nothing to check.';
    expect(manifest('0.4.0').minimum_chrome_version).toBe('158');
    expect(DESCRIPTION().split('\n\n')[0]).toContain(SENTENCE);
    const intro = read('README.md').split('\n\n')[1]!.replace(/\s+/g, ' ');
    expect(intro).toContain(SENTENCE);
  });

  it('the listing and the README say the same true things about blocks, instructions and failing open', () => {
    const flatReadme = read('README.md').replace(/\s+/g, ' ');
    const d = DESCRIPTION();
    for (const s of [
      'later calls to a tool that said it only reads data but was seen changing something. Your own Allow rules can change this.',
      'matches its list of instructions aimed at AI assistants (such as "ignore previous instructions")',
      'except in a few cases listed in the known limits (for example when the extension\'s background worker keeps crashing)',
      'Allow this tool on this site until you close the browser',
    ]) {
      expect(d, s).toContain(s);
      expect(flatReadme, s).toContain(s);
    }
    expect(d).toContain('whether calls that need approval are blocked without asking');
    expect(d).toContain('Scans the page you are on');
  });

  it('the listing names every store image in upload order, with the approved captions', () => {
    const images = JSON.parse(read('docs/store/images/images.json')) as { shots: { file: string; caption: string }[] };
    const body = section(read(LISTING), '## Images');
    const rows = [...body.matchAll(/^\| (\d+) \| `([^`]+)` \| ([^|]+) \| ([^|]*) \|$/gm)].map((m) => ({ n: Number(m[1]), file: m[2]!, field: m[3]!.trim(), caption: m[4]!.trim() }));
    const shots = rows.filter((r) => r.file.startsWith('docs/store/images/screenshot-'));
    expect(shots.map((r) => r.file)).toEqual(images.shots.map((s) => `docs/store/images/${s.file}`));
    expect(shots.map((r) => r.caption)).toEqual(images.shots.map((s) => s.caption));
    expect(rows.map((r) => r.n)).toEqual(rows.map((_, i) => i + 1));
    expect(rows.map((r) => r.file)).toEqual(expect.arrayContaining(['assets/icons/icon-128.png', 'docs/store/images/promo-440x280.png']));
    for (const r of rows) expect(existsSync(join(ROOT, r.file)), r.file).toBe(true);
  });
});

describe('the privacy practices', () => {
  it('the single purpose is the same in both files', () => {
    const inListing = paragraph(section(read(LISTING), '## Single purpose'));
    const inPractices = paragraph(section(read(PRACTICES), '## Single purpose'));
    expect(inListing).toBe(SINGLE_PURPOSE_TEXT);
    expect(inPractices).toBe(inListing);
    // Final wave C3: the site's own scripts are only logged (decide.ts: page-first-party is allowed), so
    // the purpose names who is checked; PRIVACY.md says the same.
    expect(read(PRIVACY).replace(/\s+/g, ' ')).toContain('checks the calls AI assistants and scripts from other websites make to');
    for (const p of [LISTING, PRACTICES, PRIVACY, 'README.md']) expect(read(p).replace(/\s+/g, ' '), p).not.toContain('AI assistants and other scripts');
  });

  it('one justification per permission, no other', () => {
    const body = section(read(PRACTICES), '## Permission justifications');
    const raw = [...body.matchAll(/^### (.+)$/gm)].map((m) => m[1]!);
    const m = manifest('0.4.0');
    expect(m.permissions).toEqual([...PERMISSIONS]);
    expect(m.host_permissions).toEqual([...HOST_PERMISSIONS]);
    expect(raw.map((h) => h.replace(/`/g, ''))).toEqual([...m.permissions!, ...m.host_permissions!.map((h) => `Host permission: ${h}`)]);
    for (const h of raw) expect(paragraph(section(body, `### ${h}`)).length, h).toBeGreaterThan(40);
  });

  it('answers remote code with no, and names the privacy policy', () => {
    const practices = read(PRACTICES);
    expect(paragraph(section(practices, '## Remote code'))).toMatch(/^No\. /);
    expect(section(practices, '## Privacy policy')).toContain('https://github.com/EdoardoRoba/webmcp-firewall/blob/main/PRIVACY.md');
  });
});

/** Every number a store text states about the log, the approval and the stores, with the code's value. */
describe("numbers in the store texts are the code's", () => {
  const fmt = (n: number): string => n.toLocaleString('en-US');
  const texts = (): [string, string][] => [
    [LISTING, read(LISTING)],
    [PRACTICES, read(PRACTICES)],
    [PRIVACY, read(PRIVACY)],
  ];
  const FACTS: { name: string; pattern: RegExp; value: string; in: string[] }[] = [
    { name: 'log entries', pattern: /([\d,]+) entries/g, value: fmt(LOG_MAX_EVENTS), in: [LISTING, PRACTICES, PRIVACY] },
    { name: 'log days by default', pattern: /(\d+) days by default/g, value: String(LOG_RETENTION_DAYS_DEFAULT), in: [LISTING, PRACTICES, PRIVACY] },
    { name: 'log days range', pattern: /from (\d+ to \d+) days/g, value: `${LOG_RETENTION_MIN_DAYS} to ${LOG_RETENTION_MAX_DAYS}`, in: [PRIVACY] },
    { name: 'approval timeout', pattern: /within (\d+) minutes/g, value: String(APPROVAL_TIMEOUT_MS / 60_000), in: [LISTING] },
    { name: 'scans per site', pattern: /last (\d+) scans/g, value: String(MAX_SCANS_PER_SITE), in: [PRIVACY] },
    { name: 'remembered tool versions', pattern: /up to (\d+) MiB/g, value: String(PIN_LIMITS.totalBytes / 2 ** 20), in: [PRACTICES, PRIVACY] },
  ];
  it.each(FACTS.map((f) => [f.name, f] as const))('%s', (_name, f) => {
    for (const [path, text] of texts()) {
      const found = [...text.matchAll(f.pattern)].map((m) => m[1]);
      if (f.in.includes(path)) expect(found.length, `${path} states ${f.name}`).toBeGreaterThan(0);
      for (const v of found) expect(v, `${path}: ${f.name}`).toBe(f.value);
    }
  });
});

describe('PRIVACY.md', () => {
  /** A phrase of PRIVACY.md for each stored key: a new key fails here until the policy says what it holds. */
  const KEY_SENTENCE: Record<keyof typeof STORAGE_KEYS, string> = {
    settings: 'your settings: the protection level, your rules, your choice for each site',
    pins: 'a copy of remembered tool versions from an earlier version of the firewall',
    pinSitePrefix: 'remembered tool versions: for each site, each tool as the firewall remembers it',
    pinIndex: 'a short index of the sites with remembered tool versions',
    killSwitch: 'the sites you switched off with the kill switch',
    lying: 'tools caught changing something while they said they only read data',
    grants: "tools you allowed until you close the browser (the site and the tool's name)",
    tabMemory: 'what the firewall knows about each open tab',
    policyLastValid: "a copy of your organization's last valid policy",
    policyEverManaged:
      'whether this browser profile has ever had a policy from an organization (yes or no). A settings reset leaves it. The extension removes it once it confirms that the policy is gone',
    policyLogged: 'a fingerprint of the policy last written to the log',
    policySessionStart: 'when this browser session started',
  };
  /** PRIVACY.md with every run of white space as one space, so a phrase may wrap. */
  const flat = (): string => read(PRIVACY).replace(/\s+/g, ' ');

  it('every storage key has its sentence, once', () => {
    expect(Object.keys(KEY_SENTENCE).sort()).toEqual(Object.keys(STORAGE_KEYS).sort());
    const privacy = flat();
    // Exactly once: deleting a key's bullet fails here even if the words recur elsewhere.
    for (const [key, phrase] of Object.entries(KEY_SENTENCE)) expect(privacy.split(phrase).length - 1, key).toBe(1);
  });

  it("says what the organization's policy and a blocked page can see", () => {
    const privacy = flat();
    for (const s of [
      'whether calls that need approval are blocked without asking',
      'it does not copy the values or the rules',
      'It does not read the page\'s text',
      '"Blocked by WebMCP Firewall: " followed by the reason',
      'The entries of the last day stay, and saved scans are not affected.',
    ])
      expect(privacy, s).toContain(s);
  });

  it('names every place data is kept, and that nothing is sent', () => {
    const privacy = read(PRIVACY);
    for (const s of [
      '## Extension storage on this computer',
      '## Session storage, until the browser closes',
      '## The log and saved scans (IndexedDB)',
      "## Chrome's network rules",
      "## Your organization's policy (managed storage, read only)",
      'tool arguments',
      'Nothing is sent',
      'never writes',
      'Questions about privacy: ',
    ])
      expect(privacy, s).toContain(s);
  });
});

describe('SECURITY.md', () => {
  const security = (): string => read(SECURITY);
  it('names a private contact address and promises no response time or bounty', () => {
    expect(security()).toMatch(/- write to \S+@\S+;/);
    expect(security()).toContain('tamper-evident, not tamper-proof');
    expect(security()).toContain('Do not open a public issue');
    expect(security()).not.toMatch(/\b\d+\s+(business\s+)?(hours?|days?|weeks?)\b/i);
    expect(security()).not.toMatch(/\bwe will (reply|respond|answer)\b/i);
  });
});

describe('placeholders', () => {
  /** The docs a placeholder may sit in (docs/superpowers/ quotes the token in plans, so it is left out). Missing files are skipped. */
  function placeholderDocs(): string[] {
    const root = readdirSync(ROOT).filter((n) => n.endsWith('.md'));
    const store = readdirSync(join(ROOT, 'docs/store'))
      .filter((n) => n.endsWith('.md'))
      .map((n) => `docs/store/${n}`);
    return [...root, ...store, 'docs/limits.md', 'docs/release.md', 'docs/policy.md'].filter((p) => existsSync(join(ROOT, p)));
  }

  /** Each `OWNER-TO-SUPPLY: <what>`: ends at a backtick or the end of its line; a bare mention of the token in backticks is not one. */
  function placeholders(text: string): string[] {
    const out: string[] = [];
    for (const m of text.matchAll(/OWNER-TO-SUPPLY:( ?)([^`\n]*)/g)) {
      if (m[1] === '' && m[2] === '') continue;
      out.push(m[2]!.trim());
    }
    return out;
  }

  it('every owner placeholder is in the checklist', () => {
    const checklist = read(CHECKLIST);
    const supplied = section(checklist, '## Values to supply');
    const found = new Set<string>();
    for (const p of placeholderDocs())
      for (const what of placeholders(read(p))) {
        // One to five plain words: a placeholder written bare in a sentence would run on and fail here.
        expect(what, `${p}: ${OWNER_TOKEN} ${what}`).toMatch(/^[A-Za-z][A-Za-z0-9-]*( [A-Za-z0-9-]+){0,4}$/);
        found.add(what);
      }
    expect(found.has('store listing URL')).toBe(true);
    for (const what of found) expect(supplied, what).toMatch(new RegExp(`^- \\[ \\] \`${OWNER_TOKEN} ${what}\``, 'm'));
  });

  it('lists now the placeholders the README will add (preflight P6)', () => {
    const supplied = section(read(CHECKLIST), '## Values to supply');
    for (const what of ['store listing URL', 'security contact', 'privacy contact', 'privacy policy URL']) expect(supplied).toContain(`\`${OWNER_TOKEN} ${what}\``);
  });
});

describe('CHECKLIST.md', () => {
  it('every list item is a checkbox for the owner', () => {
    const items = read(CHECKLIST)
      .split('\n')
      .filter((l) => /^\s*([-*]|\d+\.) /.test(l));
    expect(items.length).toBeGreaterThan(20);
    for (const l of items) expect(l, l.slice(0, 80)).toMatch(/^\s*- \[ \] /);
  });

  it('has the sections the owner works through', () => {
    const checklist = read(CHECKLIST);
    for (const h of ['## Order', '## Decisions for the owner', '## Values to supply', '## Verify on the store', '## Package', '## Store listing tab', '## Privacy practices tab', '## Distribution', '## After approval'])
      expect(checklist, h).toContain(`\n${h}\n`);
    for (const s of ['npm run package', 'npm run store:screens', 'npm run store:images', 'sha256', 'Unlisted', 'DevTools MCP', 'prerelease']) expect(checklist, s).toContain(s);
    // The separate demo site was removed: no item waits on it.
    expect(checklist).not.toMatch(/leaky ?vault|damn-?vulnerable/i);
    const flatChecklist = checklist.replace(/\s+/g, ' ');
    for (const s of [
      // Final wave C5 (vi): was 'only the store listing URL may be left'; now names the file it is in.
      'only the store listing URL in `README.md` may be left',
      'load that folder unpacked',
      'How a person turns WebMCP on in stable Chrome 158',
      'confirm that the dashboard accepts the stored (uncompressed) zip',
      'Decisions are logged on your device, with the details',
      'no button that empties the log',
    ])
      expect(flatChecklist, s).toContain(s);
  });
});

describe('the new docs are plain and clean', () => {
  it.each(NEW_DOCS)('%s', (p) => {
    const text = read(p);
    const prose = withoutCode(text);
    expect(text.includes(String.fromCodePoint(0x2014)), 'an em dash').toBe(false);
    expect(text).not.toMatch(/\/(Users|home)\/[a-z]/);
    expect(text).not.toMatch(/\bTODO\b|\bTBD\b/);
    // The owner's contact address is the one address allowed, and only in the two policy files.
    const contactOk = p === PRIVACY || p === SECURITY;
    const emails = [...text.matchAll(/[\w.+-]+@[\w-]+\.[\w.]+/g)].map((m) => m[0]);
    expect(emails.length, 'an email address').toBe(contactOk ? 1 : 0);
    expect(prose.split('@').length - 1, 'an @ outside code').toBe(contactOk ? 1 : 0);
    for (const m of text.matchAll(/\bagents?\b/gi)) expect(text.slice(Math.max(0, m.index - 5), m.index).toLowerCase(), 'only "user agent"').toBe('user ');
  });

  it('the store texts promise nothing the product does not do', () => {
    const images = JSON.parse(read('docs/store/images/images.json')) as { shots: { caption: string }[] };
    const texts: [string, string][] = [
      [LISTING, read(LISTING)],
      [PRACTICES, read(PRACTICES)],
      [PRIVACY, read(PRIVACY)],
      ['captions', images.shots.map((s) => s.caption).join('\n')],
    ];
    for (const [p, t] of texts) {
      for (const banned of [/\bstops?\b/i, /\bprevents?\b/i, /\bprotect(s|ed)?\b/i, /\bguarantee/i, /\bsafe\b/i, /\bsecures?\b/i, /\b100 ?%/, /\bnever miss/i, /\bevery attack\b/i])
        expect(t, `${p}: ${banned}`).not.toMatch(banned);
      for (const m of t.matchAll(/tamper-proof/g)) expect(t.slice(Math.max(0, m.index - 4), m.index), `${p}: only "not tamper-proof"`).toBe('not ');
    }
  });

  it('relative links resolve, headings included', () => {
    const anchor = (h: string): string =>
      h
        .toLowerCase()
        .replace(/[^a-z0-9 -]/g, '')
        .replace(/ /g, '-');
    for (const p of [...NEW_DOCS, 'docs/release.md']) {
      const text = read(p);
      const links = [...withoutCode(text).matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]!).filter((l) => !/^https?:/.test(l));
      for (const l of links) {
        const [file, hash] = l.split('#') as [string, string | undefined];
        const target = file === '' ? join(ROOT, p) : resolve(dirname(join(ROOT, p)), file);
        expect(existsSync(target), `${p}: ${l}`).toBe(true);
        if (hash !== undefined) {
          const heads = [...readFileSync(target, 'utf8').matchAll(/^#{1,6} (.+)$/gm)].map((m) => anchor(m[1]!));
          expect(heads, `${p}: ${l}`).toContain(hash);
        }
      }
    }
    expect(read('docs/release.md')).toContain('](store/CHECKLIST.md)');
  });
});
