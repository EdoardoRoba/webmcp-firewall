import { describe, expect, it, vi } from 'vitest';
import type { LogEvent, LogPage, LogPageQuery } from '../../src/engine/log';
import type { Rule, RuleSet } from '../../src/engine/rules';
import type { ScanReport, ScanTool } from '../../src/engine/scan';
import type { FirewallApi } from '../../src/ui/shared/api';
import {
  CSV_BOM,
  CSV_COLUMNS,
  CUT_NOTE,
  csvCell,
  csvHeader,
  csvRow,
  EXPORT_MAX_BYTES,
  exportLog,
  logJsonParts,
  mdText,
  READ_FAILED_NOTE,
  rulesJson,
  scanJson,
  scanMarkdown,
  SNAPSHOT_NOTE,
  UNTRUSTED_NOTE,
  utf8Bytes,
} from '../../src/ui/shared/export';
import { parseRulesImport } from '../../src/ui/shared/import';
import { fakeApi } from '../helpers/fake-api';

const RLO = String.fromCodePoint(0x202e);
const ZWSP = String.fromCodePoint(0x200b);
const LONE = String.fromCharCode(0xd800);

/** An RFC 4180 reader: quoted cells, "" for a quote, CRLF between records. Throws on anything else. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let i = 0;
  while (i < text.length) {
    const row: string[] = [];
    for (;;) {
      if (text[i] !== '"') throw new Error(`unquoted cell at ${i}`);
      i++;
      let cell = '';
      for (;;) {
        if (i >= text.length) throw new Error('unterminated cell');
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            cell += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        cell += text[i++];
      }
      row.push(cell);
      if (text[i] === ',') {
        i++;
        continue;
      }
      if (text.startsWith('\r\n', i)) {
        i += 2;
        break;
      }
      if (i >= text.length) break;
      throw new Error(`unexpected ${JSON.stringify(text[i])} at ${i}`);
    }
    rows.push(row);
  }
  return rows;
}

/** What a spreadsheet would take as a formula or a DDE call: after any leading whitespace. */
const FORMULA_START = /^[\s]*[=+\-@\uFF1D\uFF0B\uFF0D\uFF20]/;
/** Every C0 control but LF, C1 controls and bidi or zero-width characters. */
// eslint-disable-next-line no-control-regex
const HIDDEN = /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/;

const base = { t: Date.UTC(2026, 11, 12, 10, 0, 0), tabId: 3, origin: 'https://shop.test' };
const verdict: LogEvent & { seq: number } = { ...base, seq: 7, type: 'verdict', callId: 'c1', outcome: 'block', findings: [], decidedBy: 'user-rule', reason: 'blocked by a rule', tool: 'pay' };

describe('csv', () => {
  it('csv neutralises formulas', () => {
    for (const v of ['=1+1', '+1', '-1', '@SUM(A1)', '\t=x', '\r=x']) expect(csvCell(v).startsWith(`"'`)).toBe(true);
  });

  it('csv neutralises a formula after leading whitespace and the full-width signs', () => {
    for (const v of [' =1+1', '  +cmd', '\n=HYPERLINK("x")', '\u3000@x', '\uFF1D1+1', '\uFF0B1', '\uFF0D1', '\uFF20x']) expect(csvCell(v).startsWith(`"'`)).toBe(true);
    for (const v of ['plain', '1', 'a=b', '']) expect(csvCell(v).startsWith(`"'`)).toBe(false);
  });

  it('csv neutralises the small-form and minus signs', () => {
    for (const v of ['\uFE661+1', '\uFE621', '\uFE631', '\uFE6Bx', '\u22121', ' \u22121']) expect(csvCell(v).startsWith(`"'`)).toBe(true);
  });

  it('csv quotes and doubles quotes and keeps newlines inside quotes', () => {
    expect(csvCell('a"b')).toBe('"a""b"');
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"');
    expect(csvCell('x,y')).toBe('"x,y"');
    expect(csvCell(undefined)).toBe('""');
    expect(csvCell(null)).toBe('""');
    expect(csvCell(5)).toBe('"5"');
    expect(csvCell(-5)).toBe(`"'-5"`);
  });

  it('csv makes controls, bidi, zero-width characters and lone surrogates visible', () => {
    expect(csvCell(`a\u0007b\rc\td`)).toBe('"a⟨U+0007⟩b⟨U+000D⟩c⟨U+0009⟩d"');
    expect(csvCell(`evil${RLO}txt.exe`)).toBe('"evil⟨U+202E⟩txt.exe"');
    expect(csvCell(`${ZWSP}=1`)).toBe(`"'⟨U+200B⟩=1"`);
    expect(csvCell(`x${LONE}y`)).toBe('"x⟨U+D800⟩y"');
    // A well-formed pair stays.
    expect(csvCell('\u{1F600}')).toBe('"\u{1F600}"');
  });

  it('csv row of a verdict fills outcome, decidedBy and reason', () => {
    const [header] = parseCsv(csvHeader() + '\r\n');
    expect(header).toEqual([...CSV_COLUMNS]);
    const [row] = parseCsv(csvRow(verdict) + '\r\n');
    const cell = (c: (typeof CSV_COLUMNS)[number]) => row![CSV_COLUMNS.indexOf(c)];
    expect(cell('seq')).toBe('7');
    expect(cell('time')).toBe('2026-12-12T10:00:00.000Z');
    expect(cell('type')).toBe('verdict');
    expect(cell('tabId')).toBe('3');
    expect(cell('origin')).toBe('https://shop.test');
    expect(cell('tool')).toBe('pay');
    expect(cell('outcome')).toBe('block');
    expect(cell('decidedBy')).toBe('user-rule');
    expect(cell('reason')).toBe('blocked by a rule');
    expect(JSON.parse(cell('details')!)).toEqual({ callId: 'c1', findings: [] });
  });

  it('csv row of a registration takes the tool name and keeps the definition in details', () => {
    const reg = { ...base, seq: 1, type: 'registration', tool: { name: 'get_x', description: 'd' }, regId: 'r1', script: null, thirdParty: false, stripped: [] } as unknown as LogEvent;
    const [row] = parseCsv(csvRow(reg) + '\r\n');
    expect(row![CSV_COLUMNS.indexOf('tool')]).toBe('get_x');
    expect(JSON.parse(row![CSV_COLUMNS.indexOf('details')]!)).toMatchObject({ tool: { name: 'get_x' }, regId: 'r1' });
  });

  it('a __proto__ key in a row stays in the csv details as data', () => {
    const row = JSON.parse('{"t":1,"type":"call","tabId":1,"origin":"https://shop.test","__proto__":{"polluted":true},"args":{"__proto__":1}}') as LogEvent;
    const [cells] = parseCsv(csvRow(row) + '\r\n');
    expect(JSON.parse(cells![CSV_COLUMNS.indexOf('details')]!)).toEqual(JSON.parse('{"__proto__":{"polluted":true},"args":{"__proto__":1}}'));
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('csv rows never throw on any event type or a malformed row', () => {
    const rows: unknown[] = [
      { ...base, type: 'verdict-compact', callId: 'c', tool: 't', caller: 'external', outcome: 'ask', decidedBy: 'preset' },
      { ...base, type: 'log-throttled', category: 'page', dropped: 3 },
      { ...base, type: 'form-submit', toolName: 'f', agentInvoked: true },
      { ...base, type: 'firewall_inactive', reason: 'timeout', detail: 'x' },
      { ...base, type: 'approval', approvalId: 'a', callId: 'c', choice: 'deny', person: true },
      { ...base, type: 'settings-write', fields: ['preset'], person: true },
      { t: 'not a time', type: 42, tabId: {}, origin: ['x'], tool: { name: 7 } },
      { t: 8.64e16, type: 'call', args: { big: 10n } },
      null,
      'a string row',
      [],
    ];
    const cyclic: Record<string, unknown> = { ...base, type: 'call' };
    cyclic.args = cyclic;
    rows.push(cyclic);
    for (const r of rows) {
      const line = csvRow(r as LogEvent);
      expect(parseCsv(line + '\r\n')[0]).toHaveLength(CSV_COLUMNS.length);
    }
  });

  it('no formula or hidden character survives a round trip through a CSV reader', () => {
    const hostile = ['=cmd|\' /C calc\'!A0', '+1', '-2+3', '@SUM(1)', '\t=1', '\r=1', ` =1`, `${RLO}=1`, 'a\u0000b', 'q"=1"', '=HYPERLINK("https://x.invalid","a")'];
    const events = hostile.map((s, i) => ({ ...base, seq: i, origin: s, type: 'call', callId: s, tool: s, args: { s }, caller: s }) as unknown as LogEvent);
    const text = [csvHeader(), ...events.map(csvRow)].join('\r\n') + '\r\n';
    for (const row of parseCsv(text)) {
      for (const cell of row) {
        expect(FORMULA_START.test(cell)).toBe(false);
        expect(HIDDEN.test(cell)).toBe(false);
      }
    }
  });
});

describe('json', () => {
  it('json export is labelled untrusted', () => {
    const e = { ...verdict, reason: '<script>alert(1)</script>' } as LogEvent;
    const parts = logJsonParts([e], { exportedAt: 1000, filter: { origin: 'https://shop.test' } });
    const doc = JSON.parse(parts.join(''));
    expect(doc.format).toBe('webmcp-firewall.log');
    expect(doc.version).toBe(1);
    expect(doc.untrusted).toBe(true);
    expect(doc.note).toBe(UNTRUSTED_NOTE);
    expect(doc.snapshot).toBe(SNAPSHOT_NOTE);
    expect(doc.exportedAt).toBe(1000);
    expect(doc.filter).toEqual({ origin: 'https://shop.test' });
    expect(doc.events).toEqual([e]);
    expect(doc.complete).toBe(true);
  });

  it('json export of recorder-v1 shapes keeps their field names', () => {
    const rows = [
      { ...base, seq: 1, type: 'registration', tool: { name: 'get_x', description: 'd', inputSchema: {} }, regId: 'r1', script: null, thirdParty: false, stripped: [] },
      { ...base, seq: 2, type: 'call', callId: 'c1', tool: 'get_x', args: { a: 1 }, caller: 'external', definition: null },
      { ...base, seq: 3, type: 'result', callId: 'c1', ok: true, output: 'out' },
    ] as unknown as LogEvent[];
    const doc = JSON.parse(logJsonParts(rows, { exportedAt: 1, filter: {} }).join(''));
    expect(doc.events[0]).toMatchObject({ tool: { name: 'get_x' }, regId: 'r1' });
    expect(doc.events[1]).toMatchObject({ callId: 'c1', tool: 'get_x', args: { a: 1 } });
    expect(doc.events[2]).toMatchObject({ callId: 'c1', output: 'out' });
  });

  it('a __proto__ key in a row stays data when the file is read back', () => {
    const args = JSON.parse('{"__proto__":{"polluted":true}}') as unknown;
    const row = { ...base, seq: 1, type: 'call', callId: 'c', tool: 't', args, caller: 'external', definition: null } as unknown as LogEvent;
    const doc = JSON.parse(logJsonParts([row], { exportedAt: 1, filter: {} }).join(''));
    expect(Object.hasOwn(doc.events[0].args, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(doc.events[0].args)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('a row that cannot be written as JSON is replaced by a marker, never dropping the file', () => {
    const cyclic: Record<string, unknown> = { ...base, seq: 9, type: 'call' };
    cyclic.args = cyclic;
    const big = { ...base, seq: 10, type: 'call', args: 10n } as unknown as LogEvent;
    const doc = JSON.parse(logJsonParts([cyclic as unknown as LogEvent, big, verdict], { exportedAt: 1, filter: {} }).join(''));
    expect(doc.events).toEqual([{ unreadable: true, seq: 9 }, { unreadable: true, seq: 10 }, verdict]);
  });

  it('scanJson is labelled untrusted and keeps the report', () => {
    const r = report([tool({ name: '<b>x</b>' })]);
    const doc = JSON.parse(scanJson(r));
    expect(doc).toMatchObject({ format: 'webmcp-firewall.scan', version: 1, untrusted: true, note: UNTRUSTED_NOTE, site: r.site });
    expect(doc.tools[0].name).toBe('<b>x</b>');
  });

  it('rules export round-trips through import', () => {
    const rules: Rule[] = [
      { site: 'localhost:5190', tool: 'transfer_*', when: { amount: { gt: 500 }, to: { in: ['a', 'b'] } }, action: 'block', note: 'cap' },
      { site: '*.example.test', tool: 'get_*', action: 'allow' },
    ];
    const r: RuleSet = { format: 'webmcp-firewall.rules', version: 1, rules };
    const text = rulesJson(r);
    expect(text).toBe(JSON.stringify(r, null, 2));
    const back = parseRulesImport(text, utf8Bytes(text));
    expect(back.ok).toBe(true);
    if (back.ok) expect(back.rules).toEqual(r);
  });

  it('rulesJson writes only the v1 rule set', () => {
    const r = { format: 'webmcp-firewall.rules', version: 1, rules: [], extra: 1 } as unknown as RuleSet;
    expect(JSON.parse(rulesJson(r))).toEqual({ format: 'webmcp-firewall.rules', version: 1, rules: [] });
  });
});

function tool(over: Partial<ScanTool> = {}): ScanTool {
  return {
    name: 'get_x',
    title: '',
    description: 'Reads x.',
    directiveStripped: false,
    ownerScript: 'https://shop.test/app.js',
    party: 'first',
    frame: 'top',
    annotations: null,
    schemaFlags: [],
    findings: [],
    pin: 'same',
    decoy: false,
    ...over,
  };
}
function report(tools: ScanTool[], over: Partial<ScanReport> = {}): ScanReport {
  return {
    format: 'webmcp-firewall.scan',
    version: 1,
    untrusted: true,
    site: 'shop.test',
    origin: 'https://shop.test',
    at: Date.UTC(2026, 11, 12),
    preset: 'balanced',
    status: 'active',
    tools,
    unwrapped: [],
    forms: [],
    notes: [],
    truncated: false,
    ...over,
  } as ScanReport;
}

describe('markdown', () => {
  it('mdText escapes punctuation, html and newlines', () => {
    expect(mdText('a*b_c')).toBe('a\\*b\\_c');
    expect(mdText('<b>&')).toBe('&lt;b&gt;&amp;');
    // Tokens are escaped like any text: `+` is ASCII punctuation; they render as ⟨U+000A⟩.
    expect(mdText('a\nb')).toBe('a⟨U\\+000A⟩b');
    expect(mdText(`x${RLO}y`)).toBe('x⟨U\\+202E⟩y');
    expect(mdText(`x${LONE}`)).toBe('x⟨U\\+D800⟩');
  });

  it('markdown escapes html and links', () => {
    const md = scanMarkdown(report([tool({ name: '[ok](javascript:alert(1))', description: '<img src=x onerror=alert(1)>' })]));
    expect(md).not.toContain('](javascript:');
    expect(md).not.toContain('<img');
    expect(md).toContain('\\[ok\\]\\(javascript\\:alert\\(1\\)\\)');
  });

  it('mdText defangs every www. whatever comes before it or its case', () => {
    for (const s of ['_www.evil.invalid', 'xwww.evil.invalid', 'WwW.evil.invalid', '(www.evil.invalid', '*www.evil.invalid']) {
      const out = mdText(s);
      // Escapes do not stop GFM's www autolink (it runs on the unescaped text): only the defang does.
      expect(out.replace(/\\/g, '').toLowerCase()).not.toContain('www.');
      expect(out.replace(/\\/g, '').toLowerCase()).toContain('www[.]');
    }
  });

  it('a cut report says it is not complete, in the same words as the dashboard', () => {
    const md = scanMarkdown(report([tool()], { truncated: true, notes: ['2 more tools left out'] }));
    expect(md).toContain('- This report is not complete.');
    expect(md).not.toContain('left out or cut to keep it small');
  });

  it('markdown table cell cannot break the table', () => {
    const md = scanMarkdown(report([tool({ name: 'a|b\nc' })]));
    const rows = md.split('\n').filter((l) => l.startsWith('| 1 |'));
    expect(rows).toHaveLength(1);
    // Every unescaped pipe is a cell border: # | Tool | Party | Owner script | Findings.
    expect(rows[0]!.replace(/\\\|/g, '').split('|')).toHaveLength(7);
  });

  it.each([
    ['an autolink', '<https://evil.invalid>', ['<https:', '<http']],
    ['a bare url (GFM autolinks it)', 'see https://evil.invalid/x', ['https://']],
    ['a www link', 'www.evil.invalid', ['www.evil']],
    ['an email autolink', 'a@evil.invalid', ['a@evil', 'a\\@evil']],
    ['an image', '![x](https://evil.invalid/p.png)', ['![', '](']],
    ['a reference link', '[x]: https://evil.invalid', ['[x]:']],
    ['a heading', '# Owned', ['\n# Owned']],
    ['a code fence', '```\nx\n```', ['```']],
    ['a tilde fence', '~~~', ['~~~']],
    ['html', '<script>alert(1)</script>', ['<script']],
    ['an entity', '&lt;script&gt;', ['&lt;script&gt;']],
  ])('mdText cannot produce %s', (_label, hostile, banned) => {
    const md = scanMarkdown(report([tool({ name: hostile, description: hostile, ownerScript: hostile })], { unwrapped: [hostile], forms: [{ name: hostile, guarded: true }], notes: [hostile] }));
    for (const b of banned) expect(md).not.toContain(b);
    // Each page string stays on its own line: no line starts with page text.
    for (const line of md.split('\n')) expect(/^(#|```|~~~|<|\[)/.test(line) && !line.startsWith('# WebMCP') && !line.startsWith('## ')).toBe(false);
  });

  it('scanMarkdown has the title, site, time, preset, tools table, unwrapped, forms and the untrusted note', () => {
    const md = scanMarkdown(report([tool({ findings: [{ kind: 'consequential', reason: 'moves money' }] })], { unwrapped: ['ghost'], forms: [{ name: 'pay_form', guarded: true }], notes: ['cut 2 tools'] }));
    expect(md.startsWith('# WebMCP Firewall scan report\n')).toBe(true);
    expect(md).toContain('shop\\.test');
    expect(md).toContain('2026\\-12\\-12');
    expect(md).toContain('balanced');
    expect(md).toContain('| # | Tool | Party | Owner script | Findings |');
    expect(md).toContain('moves money');
    expect(md).toContain('ghost');
    expect(md).toContain('pay\\_form');
    expect(md).toContain(UNTRUSTED_NOTE);
  });

  it('scanMarkdown is total on a malformed report', () => {
    const bad = { tools: [null, { name: 5, findings: 'x' }], unwrapped: 'x', forms: [null], notes: [{}] } as unknown as ScanReport;
    expect(() => scanMarkdown(bad)).not.toThrow();
    expect(() => scanJson(bad)).not.toThrow();
  });
});

describe('utf8Bytes', () => {
  it('counts UTF-8 bytes, a lone surrogate as the 3 of its replacement', () => {
    expect(utf8Bytes('a')).toBe(1);
    expect(utf8Bytes('\u00e9')).toBe(2);
    expect(utf8Bytes('\u20ac')).toBe(3);
    expect(utf8Bytes('\u{1F600}')).toBe(4);
    expect(utf8Bytes(LONE)).toBe(3);
    expect(utf8Bytes(CSV_BOM)).toBe(3);
  });
});

/** A fake log of `total` rows served newest first, `pageSize` at a time; `failAt`: the page number that answers null. */
function logApi(rows: (LogEvent & { seq: number })[], opts: { failAt?: number } = {}) {
  let calls = 0;
  const logPage = vi.fn<FirewallApi['logPage']>((q: LogPageQuery) => {
    const n = calls++;
    if (n === opts.failAt) return Promise.resolve(null);
    const start = q.before === undefined ? 0 : rows.findIndex((r) => r.seq === q.before!.seq) + 1;
    const events = rows.slice(start, start + q.pageSize);
    const last = events[events.length - 1];
    const next = start + q.pageSize < rows.length && last !== undefined ? { t: last.t, seq: last.seq } : null;
    const page: LogPage = { events, next, scanned: events.length, scanCapped: false };
    return Promise.resolve(page);
  });
  return fakeApi({ logPage });
}
const rowsOf = (n: number, over: Partial<LogEvent> = {}) => Array.from({ length: n }, (_, i) => ({ ...verdict, seq: n - i, ...over }) as LogEvent & { seq: number });

describe('exportLog', () => {
  it('exportLog follows next until null', async () => {
    const api = logApi(rowsOf(450));
    const progress: number[] = [];
    const r = await exportLog(api, { origin: 'https://shop.test' }, 'json', { exportedAt: 5, onProgress: (n) => progress.push(n) });
    expect(api.logPage).toHaveBeenCalledTimes(3);
    expect(api.logPage.mock.calls[0]![0]).toEqual({ origin: 'https://shop.test', pageSize: 200 });
    expect(api.logPage.mock.calls[1]![0]).toEqual({ origin: 'https://shop.test', pageSize: 200, before: { t: verdict.t, seq: 251 } });
    expect(r).toMatchObject({ events: 450, cut: false, complete: true, failed: false, cancelled: false });
    expect(progress).toEqual([200, 400, 450]);
    const doc = JSON.parse(r.parts.join(''));
    expect(doc.events).toHaveLength(450);
    expect(doc.events[0].seq).toBe(450);
    expect(doc.filter).toEqual({ origin: 'https://shop.test' });
    expect(doc.complete).toBe(true);
  });

  it('csv export starts with a BOM and the header, ends with a complete line', async () => {
    const r = await exportLog(logApi(rowsOf(3)), {}, 'csv');
    const text = r.parts.join('');
    expect(text.startsWith(CSV_BOM + csvHeader() + '\r\n')).toBe(true);
    const rows = parseCsv(text.slice(CSV_BOM.length));
    expect(rows).toHaveLength(5);
    expect(rows[4]![0]).toMatch(/^end: complete/);
  });

  it('exportLog stops at EXPORT_MAX_BYTES with a note', async () => {
    const big = 'x'.repeat(200_000);
    // 200 rows of ~200 kB a page: the 50 MiB cap falls inside the second page.
    const api = logApi(rowsOf(1000, { reason: big } as Partial<LogEvent>));
    for (const format of ['json', 'csv'] as const) {
      const r = await exportLog(api, {}, format);
      const text = r.parts.join('');
      expect(r.cut).toBe(true);
      expect(r.complete).toBe(false);
      expect(utf8Bytes(text)).toBeLessThanOrEqual(EXPORT_MAX_BYTES);
      expect(utf8Bytes(text)).toBeGreaterThan(EXPORT_MAX_BYTES - 400_000);
      expect(r.events).toBeLessThan(400);
      if (format === 'json') {
        const doc = JSON.parse(text);
        expect(doc).toMatchObject({ complete: false, end: 'cut', endNote: CUT_NOTE });
        expect(doc.events).toHaveLength(r.events);
      } else {
        expect(text.trimEnd().endsWith(`"end: ${CUT_NOTE}"`)).toBe(true);
      }
    }
    expect(CUT_NOTE).toBe('export cut at 50 MiB; narrow the filter');
  });

  it('a page that fails mid-export gives a file marked incomplete', async () => {
    const api = logApi(rowsOf(450), { failAt: 1 });
    const r = await exportLog(api, {}, 'json');
    expect(r).toMatchObject({ events: 200, failed: true, complete: false, cut: false });
    expect(JSON.parse(r.parts.join(''))).toMatchObject({ complete: false, end: 'read-failed', endNote: READ_FAILED_NOTE });
    const c = await exportLog(logApi(rowsOf(450), { failAt: 1 }), {}, 'csv');
    expect(c.parts.join('').trimEnd().endsWith(`"end: ${READ_FAILED_NOTE}"`)).toBe(true);
  });

  it('a page that does not move the cursor, a malformed page or a throw is a failure, not a loop', async () => {
    const stuck = fakeApi({ logPage: vi.fn<FirewallApi['logPage']>(() => Promise.resolve({ events: [], next: { t: 1, seq: 1 }, scanned: 0, scanCapped: true })) });
    const r = await exportLog(stuck, {}, 'json');
    expect(r.failed).toBe(true);
    expect(stuck.logPage.mock.calls.length).toBeLessThanOrEqual(2);
    for (const answer of [undefined, { events: 'x', next: null }, Promise.reject(new Error('gone'))]) {
      const api = fakeApi({ logPage: vi.fn<FirewallApi['logPage']>(() => (answer instanceof Promise ? answer : Promise.resolve(answer as never))) });
      expect((await exportLog(api, {}, 'csv')).failed).toBe(true);
    }
  });

  it('a next cursor that is not older than the last one stops the walk as failed', async () => {
    // Two cursors in turn (older, then newer again): a loop the same-cursor check alone misses.
    const cursors = [
      { t: 5, seq: 5 },
      { t: 4, seq: 9 },
      { t: 5, seq: 5 },
    ];
    let calls = 0;
    const logPage = vi.fn<FirewallApi['logPage']>(() => {
      const next = calls < 20 ? cursors[calls % cursors.length]! : null;
      calls++;
      return Promise.resolve({ events: [], next, scanned: 0, scanCapped: true });
    });
    const r = await exportLog(fakeApi({ logPage }), {}, 'json');
    expect(r.failed).toBe(true);
    expect(logPage.mock.calls.length).toBe(3);
    // Same time, a seq that is not lower: also not older.
    let n2 = 0;
    const same = vi.fn<FirewallApi['logPage']>(() => Promise.resolve({ events: [], next: n2++ === 0 ? { t: 5, seq: 5 } : n2 < 20 ? { t: 5, seq: 6 } : null, scanned: 0, scanCapped: true }));
    expect((await exportLog(fakeApi({ logPage: same }), {}, 'csv')).failed).toBe(true);
    expect(same.mock.calls.length).toBe(2);
    // Strictly older each time (t, then seq): read to the end.
    let n3 = 0;
    const older = vi.fn<FirewallApi['logPage']>(() => Promise.resolve({ events: [], next: n3 < 3 ? { t: 5, seq: 5 - n3++ } : null, scanned: 0, scanCapped: true }));
    expect((await exportLog(fakeApi({ logPage: older }), {}, 'json')).complete).toBe(true);
  });

  it('cancel stops the walk and keeps nothing', async () => {
    const api = logApi(rowsOf(1000));
    let cancelled = false;
    const r = await exportLog(api, {}, 'json', {
      onProgress: () => {
        cancelled = true;
      },
      isCancelled: () => cancelled,
    });
    expect(r.cancelled).toBe(true);
    expect(r.parts).toEqual([]);
    expect(api.logPage).toHaveBeenCalledTimes(1);
  });
});
