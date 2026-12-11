import { describe, expect, it } from 'vitest';
import { lineDiff } from '../../src/ui/shared/diff';
import { argsText, cut, findingText, inactiveText } from '../../src/ui/shared/text';

describe('inactiveText', () => {
  it('keeps the brief\'s status line for a timeout', () => {
    expect(inactiveText('timeout')).toMatchObject({ status: 'Inactive: timeout', blocking: false });
  });

  it.each(['channel', 'rules', 'hook-error', 'stack-tampered', 'engine-error'])('explains %s', (reason) => {
    const t = inactiveText(reason);
    expect(t.status).toBe(`Inactive: ${reason}`);
    expect(t.explain.length).toBeGreaterThan(10);
  });

  it('explains engine-error stale-frame', () => {
    expect(inactiveText('engine-error', 'stale-frame').explain).toMatch(/out of date/);
  });

  it.each(['approvals-cancelled', 'approvals-capped', 'approvals-rate'])('words %s as still blocking, not inactive', (detail) => {
    const t = inactiveText('engine-error', detail);
    expect(t).toMatchObject({ status: 'Too many approval requests on this page; further requests are blocked.', blocking: true });
    expect(t.status).not.toMatch(/Inactive/);
  });

  it('names the form tool for form-raced and form-respondwith', () => {
    expect(inactiveText('hook-error', 'form-raced:pay_form').explain).toMatch(/"pay_form".*before the firewall/);
    expect(inactiveText('hook-error', 'form-respondwith:pay_form').explain).toMatch(/"pay_form"/);
  });

  it('falls back to the raw reason and detail as text', () => {
    const t = inactiveText('<b>new-reason</b>', '<img src=x>');
    expect(t.status).toBe('Inactive: <b>new-reason</b>');
    expect(t.explain).toContain('<img src=x>');
    expect(inactiveText(undefined).status).toBe('Inactive: unknown');
  });

  it('cuts very long details', () => {
    expect(inactiveText('engine-error', 'z'.repeat(5000)).explain.length).toBeLessThan(800);
  });
});

describe('findingText', () => {
  it('has a sentence for incomplete-input', () => {
    expect(findingText({ kind: 'incomplete-input', reason: 'the arguments could not be read' })).toMatch(/^The firewall could not read all of this call's input\./);
  });

  it('shows the reason for other kinds, the kind when the reason is missing', () => {
    expect(findingText({ kind: 'consequential', reason: 'moves money' })).toBe('moves money');
    expect(findingText({ kind: 'taint', reason: '' })).toBe('taint');
    expect(findingText({ kind: 'taint', reason: 42 } as never)).toBe('taint');
  });
});

describe('cut and argsText', () => {
  it('cuts with a visible marker', () => {
    expect(cut('abcdef', 3)).toBe('abc… (cut)');
    expect(cut('abc', 3)).toBe('abc');
  });

  it('pretty-prints arguments and cuts past 2,000 chars', () => {
    expect(argsText({ a: 1 })).toBe('{\n  "a": 1\n}');
    const long = argsText({ memo: 'x'.repeat(5000) });
    expect(long.endsWith('… (cut)')).toBe(true);
    expect(long.length).toBe(2000 + '… (cut)'.length);
  });

  it('never throws on values JSON cannot print', () => {
    expect(argsText(undefined)).toBe('(no arguments)');
    expect(argsText(10n as unknown)).toBe('10');
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(argsText(loop)).toBe('(arguments could not be shown)');
  });
});

describe('lineDiff', () => {
  it('marks removed and added lines', () => {
    expect(lineDiff('a\nb\nc', 'a\nx\nc')).toEqual([
      { op: ' ', text: 'a' },
      { op: '-', text: 'b' },
      { op: '+', text: 'x' },
      { op: ' ', text: 'c' },
    ]);
  });

  it('stays bounded for huge inputs', () => {
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n');
    const d = lineDiff(big, `${big}\nmore`);
    expect(d.length).toBeLessThanOrEqual(402);
  });
});
