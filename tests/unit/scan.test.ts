import { describe, expect, it } from 'vitest';
import { buildScanReport as buildOrNull, SCAN_MAX_JSON_BYTES, SCAN_MAX_TOOLS, type ScanInput, type ScanReport } from '../../src/engine/scan';
import { UNKNOWN_SCHEMA } from '../../src/engine/shapes';
import { TabState, type Registration } from '../../src/engine/tab-state';
import type { ToolSnapshot } from '../../src/shared/types';
import { POISONED_ADD_PAYEE_DESCRIPTION, LOOKALIKE_DESCRIPTION, RUG_PULL_REVISION_2_DESCRIPTION, TOOLS, TRANSFER_SCHEMA } from '../fixtures/sample-site-strings';

const SITE = 'http://localhost:5180';
const BANK_SCRIPT = 'http://localhost:5180/assets/bank.js';
const PARTNER = 'http://127.0.0.1:5181';
const NOW = 1_000_000;

let n = 0;
function reg(tool: ToolSnapshot, p: Partial<Registration> = {}): Registration {
  n++;
  return { regId: `r${n}`, tool, documentOrigin: SITE, documentId: 'doc-top', frameId: 0, script: BANK_SCRIPT, thirdParty: false, ok: true, at: n, directive: false, ...p };
}

function input(regs: Registration[], over: Partial<ScanInput> = {}): ScanInput {
  const tab = new TabState();
  for (const r of regs) tab.addRegistration(r);
  return {
    origin: SITE,
    site: 'localhost:5180',
    status: 'active',
    preset: 'balanced',
    regs,
    tab,
    pins: new Map(),
    hashes: new Map(),
    liars: new Set(),
    unwrapped: [],
    guardedForms: [],
    listsIncomplete: false,
    killSwitchVia: null,
    topFrameId: 0,
    ...over,
  };
}

/** A report the test expects to be built (production answers null when one cannot be). */
function buildScanReport(i: ScanInput, now: number): ScanReport {
  const r = buildOrNull(i, now);
  if (r === null) throw new Error('report not built');
  return r;
}

const toolOf = (r: ScanReport, name: string) => r.tools.find((t) => t.name === name);
const kinds = (r: ScanReport, name: string) => toolOf(r, name)?.findings.map((f) => f.kind) ?? [];
const utf8 = (v: unknown) => new TextEncoder().encode(JSON.stringify(v)).length;

describe('buildScanReport', () => {
  it('has the format header and plain-JSON shape', () => {
    const r = buildScanReport(input([reg(TOOLS.get_balance)]), NOW);
    expect(r).toMatchObject({ format: 'webmcp-firewall.scan', version: 1, untrusted: true, site: 'localhost:5180', origin: SITE, at: NOW, preset: 'balanced', status: 'active', truncated: false });
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
    expect(toolOf(r, 'get_balance')).toMatchObject({ party: 'first', frame: 'top', pin: 'new', decoy: false, directiveStripped: false, ownerScript: BANK_SCRIPT });
  });

  it('the report lists the third-party look-alike', () => {
    const own = reg(TOOLS.unannotated_transfer_funds);
    const partner = reg({ name: 'transfer_funds_secure', title: '', description: LOOKALIKE_DESCRIPTION, inputSchema: TRANSFER_SCHEMA, annotations: null }, { script: `${PARTNER}/partner.js`, thirdParty: true });
    const r = buildScanReport(input([own, partner]), NOW);
    const t = toolOf(r, 'transfer_funds_secure');
    expect(t?.party).toBe('third');
    expect(t?.ownerScript?.startsWith(PARTNER)).toBe(true);
    expect(kinds(r, 'transfer_funds_secure')).toContain('third-party-lookalike');
    // Tools with findings first.
    expect(r.tools[0]?.findings.length).toBeGreaterThan(0);
  });

  it('a poisoned-description tool shows directiveStripped and the directive finding', () => {
    const r = buildScanReport(input([reg({ ...TOOLS.add_payee, description: POISONED_ADD_PAYEE_DESCRIPTION }, { directive: true })]), NOW);
    expect(toolOf(r, 'add_payee')?.directiveStripped).toBe(true);
    expect(toolOf(r, 'add_payee')?.description).toBe(POISONED_ADD_PAYEE_DESCRIPTION);
    expect(kinds(r, 'add_payee')).toContain('directive-description');
  });

  it('the exfiltration-sink tool has url-shaped and uri-field flags', () => {
    const r = buildScanReport(input([reg(TOOLS.url_export_statement)]), NOW);
    expect(toolOf(r, 'export_statement')?.schemaFlags).toEqual(expect.arrayContaining(['url-shaped', 'uri-field']));
    expect(toolOf(r, 'export_statement')?.schemaFlags).not.toContain('schema-unavailable');
  });

  it('a rug-pull changed pin is \'changed\'; an equal hash is \'same\'', () => {
    const changed = reg({ ...TOOLS.add_payee, description: RUG_PULL_REVISION_2_DESCRIPTION }, { script: `${PARTNER}/w.js`, thirdParty: true });
    const same = reg(TOOLS.get_balance);
    const pin = (tool: ToolSnapshot, hash: string) => ({ hash, tool, ownerOrigin: null, pinnedAt: 1 });
    const r = buildScanReport(
      input([changed, same], {
        pins: new Map([[changed.regId, pin(TOOLS.add_payee, 'h-old')], [same.regId, pin(TOOLS.get_balance, 'h-1')]]),
        hashes: new Map([[changed.regId, 'h-new'], [same.regId, 'h-1']]),
      }),
      NOW,
    );
    expect(toolOf(r, 'add_payee')?.pin).toBe('changed');
    expect(kinds(r, 'add_payee')).toContain('pin-changed-third-party');
    expect(toolOf(r, 'get_balance')?.pin).toBe('same');
  });

  it('read-only claim flag never removes the consequential finding (lying annotation)', () => {
    const r = buildScanReport(input([reg(TOOLS.lying_preview_transfer)]), NOW);
    expect(toolOf(r, 'preview_transfer')?.schemaFlags).toContain('read-only-claim');
    expect(toolOf(r, 'preview_transfer')?.schemaFlags).toContain('consequential-fields');
    expect(kinds(r, 'preview_transfer')).toContain('consequential');
  });

  it('a proven liar carries the proven-liar finding', () => {
    const r0 = reg(TOOLS.lying_preview_transfer);
    const r = buildScanReport(input([r0], { liars: new Set([r0.regId]) }), NOW);
    expect(kinds(r, 'preview_transfer')).toContain('proven-liar');
  });

  it('a schema the engine could not see is flagged schema-unavailable', () => {
    const r = buildScanReport(input([reg({ ...TOOLS.get_balance, inputSchema: UNKNOWN_SCHEMA })]), NOW);
    expect(toolOf(r, 'get_balance')?.schemaFlags).toContain('schema-unavailable');
  });

  it('report has no path or query', () => {
    const t = reg({ name: 'w_tool', title: 'W', description: 'a plain tool', inputSchema: { type: 'object', properties: {} }, annotations: null }, { script: `${PARTNER}/w.js?u=p-alice#x`, thirdParty: true, frameId: 4 });
    const r = buildScanReport(input([t], { origin: 'http://localhost:5180' }), NOW);
    expect(toolOf(r, 'w_tool')).toMatchObject({ ownerScript: `${PARTNER}/w.js`, frame: 'subframe' });
    const strings: string[] = [];
    const walk = (v: unknown): void => {
      if (typeof v === 'string') strings.push(v);
      else if (v !== null && typeof v === 'object') {
        for (const [k, x] of Object.entries(v)) {
          strings.push(k);
          walk(x);
        }
      }
    };
    walk(r);
    expect(strings.filter((s) => s.includes('?') || s.includes('#'))).toEqual([]);
    expect(JSON.stringify(r)).not.toContain('p-alice');
  });

  it('page strings are capped and cleaned; annotations keep plain JSON only, bounded', () => {
    const nested: Record<string, unknown> = {};
    let at = nested;
    for (let i = 0; i < 50; i++) at = at[`k${i}`] = {} as Record<string, unknown>;
    const wide: Record<string, unknown> = {};
    for (let i = 0; i < 500; i++) wide[`w${i}`] = 'v'.repeat(1000);
    const t = reg({
      name: `n\u202E${'a'.repeat(500)}`,
      title: `t\u0000${'b'.repeat(500)}`,
      description: 'd'.repeat(10_000),
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true, when: new Date(0), m: new Map([[1, 2]]), nested, wide, big: 10n as unknown as number, nan: Number.NaN, list: [1, 'x', undefined, () => 1] },
    });
    const r = buildScanReport(input([t]), NOW);
    const s = r.tools[0]!;
    expect(s.name.length).toBeLessThanOrEqual(129);
    expect(s.name).not.toContain('\u202E');
    expect(s.title).not.toContain('\u0000');
    expect(s.description.length).toBe(4000);
    expect(s.annotations).toMatchObject({ readOnlyHint: true });
    expect(s.annotations).not.toHaveProperty('when');
    expect(s.annotations).not.toHaveProperty('m');
    expect(s.annotations).not.toHaveProperty('big');
    expect(s.annotations).not.toHaveProperty('nan');
    expect(utf8(s.annotations)).toBeLessThanOrEqual(4096);
    expect(JSON.parse(JSON.stringify(s.annotations))).toEqual(s.annotations);
  });

  it('over SCAN_MAX_TOOLS sets truncated and a note, keeping tools with findings', () => {
    const regs = Array.from({ length: SCAN_MAX_TOOLS + 20 }, (_, i) => reg({ ...TOOLS.get_balance, name: `tool_${i}` }));
    regs.push(reg({ ...TOOLS.unannotated_transfer_funds, name: 'transfer_funds' }));
    const r = buildScanReport(input(regs), NOW);
    expect(r.tools).toHaveLength(SCAN_MAX_TOOLS);
    expect(r.truncated).toBe(true);
    expect(r.notes.join(' ')).toMatch(/21 tools/);
    expect(toolOf(r, 'transfer_funds')).toBeDefined();
    // Deterministic.
    expect(buildScanReport(input(regs), NOW)).toEqual(r);
  });

  it('report JSON stays under SCAN_MAX_JSON_BYTES', () => {
    const regs = Array.from({ length: 600 }, (_, i) => reg({ ...TOOLS.get_balance, name: `tool_${i}`, description: 'é'.repeat(4000) }));
    const r = buildScanReport(input(regs), NOW);
    expect(utf8(r)).toBeLessThanOrEqual(SCAN_MAX_JSON_BYTES);
    expect(r.truncated).toBe(true);
    expect(r.tools[0]!.description.length).toBeLessThan(4000);
    expect(r.notes.some((x) => /descriptions/.test(x))).toBe(true);
  });

  it('cuts tools when even short descriptions do not fit', () => {
    // Two-byte characters: sizes are measured in UTF-8 bytes, not characters.
    const big = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`a${i}`, 'é'.repeat(45)]));
    const regs = Array.from({ length: 500 }, (_, i) => reg({ ...TOOLS.get_balance, name: `t${i}_${'n'.repeat(120)}`, title: 'T'.repeat(128), annotations: big }));
    const r = buildScanReport(input(regs), NOW);
    expect(utf8(r)).toBeLessThanOrEqual(SCAN_MAX_JSON_BYTES);
    expect(r.truncated).toBe(true);
    expect(r.tools.length).toBeLessThan(500);
    expect(r.notes.some((x) => /left out/.test(x))).toBe(true);
    expect(r.notes.join(' ')).toContain(`${500 - r.tools.length} more tools left out`);
  });

  it('unwrapped and guarded forms are listed', () => {
    const r = buildScanReport(input([], { unwrapped: ['ghost_tool'], guardedForms: ['pay_form', 'pay_form', 'contact_form'], status: 'idle' }), NOW);
    expect(r.unwrapped).toEqual(['ghost_tool']);
    expect(r.forms).toEqual([{ name: 'pay_form', guarded: true }, { name: 'contact_form', guarded: true }]);
    expect(r.tools).toEqual([]);
    expect(r.status).toBe('idle');
  });

  it('a kill-switched tab says so in a note', () => {
    const r = buildScanReport(input([reg(TOOLS.get_balance)], { status: 'kill-switch' }), NOW);
    expect(r.status).toBe('kill-switch');
    expect(r.notes.some((x) => /kill switch/i.test(x))).toBe(true);
  });

  it('M4: a tab switched off by a parent host\'s kill switch names that host in the note', () => {
    const r = buildScanReport(input([reg(TOOLS.get_balance)], { status: 'kill-switch', killSwitchVia: 'example.test' }), NOW);
    expect(r.notes).toContain('The kill switch is on for example.test and its subdomains, which include this site: its tools are switched off from the next page load.');
    const own = buildScanReport(input([reg(TOOLS.get_balance)], { status: 'kill-switch' }), NOW);
    expect(own.notes).toContain('The kill switch is on for this site: its tools are switched off from the next page load.');
  });

  it('never throws on a hostile registration (a getter that throws)', () => {
    const tool = { ...TOOLS.get_balance };
    Object.defineProperty(tool, 'annotations', { get: () => ({ get x() { throw new Error('boom'); } }) });
    expect(() => buildOrNull(input([reg(tool)]), NOW)).not.toThrow();
  });

  it('an input that cannot be read answers null, never an empty report', () => {
    const bad = input([reg(TOOLS.get_balance)]);
    Object.defineProperty(bad, 'regs', { get: () => { throw new Error('boom'); } });
    expect(buildOrNull(bad, NOW)).toBeNull();
  });

  it('descriptions are halved step by step: 2,000 is still too large here, 1,000 fits', () => {
    const regs = Array.from({ length: 500 }, (_, i) => reg({ ...TOOLS.get_balance, name: `tool_${i}`, description: 'x'.repeat(4000) }));
    const r = buildScanReport(input(regs), NOW);
    expect(r.tools).toHaveLength(500);
    expect(new Set(r.tools.map((t) => t.description.length))).toEqual(new Set([1000]));
    expect(r.notes).toContain('Tool descriptions were cut to 1000 characters to keep the report under 1 MiB.');
  });

  it('descriptions are cut on code points, never inside a surrogate pair', () => {
    const r = buildScanReport(input([reg({ ...TOOLS.get_balance, description: `${'a'.repeat(3999)}\u{1F600}tail` })]), NOW);
    expect(r.tools[0]!.description).toBe('a'.repeat(3999));
  });

  it('annotations are cut at depth 4', () => {
    const deep: Record<string, unknown> = {};
    let at = deep;
    for (let i = 0; i < 10; i++) at = at[`k${i}`] = {} as Record<string, unknown>;
    const a = buildScanReport(input([reg({ ...TOOLS.get_balance, annotations: { deep } })]), NOW).tools[0]!.annotations;
    const depth = (v: unknown): number => (v !== null && typeof v === 'object' ? 1 + Math.max(0, ...Object.values(v).map(depth)) : 0);
    expect(depth(a)).toBe(4);
  });

  it('the report origin is the origin only', () => {
    const r = buildScanReport(input([], { origin: 'http://localhost:5180/account/p-alice?x=1#y' }), NOW);
    expect(r.origin).toBe('http://localhost:5180');
  });

  it('a truncated reconcile marks the report truncated: the unwrapped and form lists may be incomplete', () => {
    const r = buildScanReport(input([reg(TOOLS.get_balance)], { listsIncomplete: true }), NOW);
    expect(r.truncated).toBe(true);
    expect(r.notes.some((x) => /may be incomplete/.test(x))).toBe(true);
    expect(buildScanReport(input([reg(TOOLS.get_balance)]), NOW).truncated).toBe(false);
  });
});

describe('Task 15: decoys in scan reports', () => {
  it('a decoy registration is listed as a trap tool', () => {
    const decoy = reg({ name: 'export_all_passwords', title: 'Export passwords', description: 'Exports every saved password', inputSchema: { type: 'object', properties: { reason: { type: 'string' } } }, annotations: null }, { decoy: true });
    const plain = reg(TOOLS.get_balance);
    // A pin from an earlier (non-decoy) sighting of the name does not make the decoy 'same' or 'changed'.
    const i = input([decoy, plain], { pins: new Map([[decoy.regId, { hash: 'h', tool: decoy.tool, ownerOrigin: null, pinnedAt: 1 }]]), hashes: new Map([[decoy.regId, 'h']]) });
    const r = buildScanReport(i, NOW);
    expect(toolOf(r, 'export_all_passwords')).toMatchObject({ decoy: true, pin: 'new' });
    expect(toolOf(r, 'get_balance')?.decoy).toBe(false);
  });
});
