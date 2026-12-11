import { describe, expect, it } from 'vitest';
import { TabState, type Registration } from '../../src/engine/tab-state';
import type { ToolSnapshot } from '../../src/shared/types';

const SITE = 'http://localhost:5180';
const OTHER = 'http://127.0.0.1:5181';

function reg(p: Partial<Registration> & { name: string }): Registration {
  const tool: ToolSnapshot = { name: p.name, title: '', description: `${p.name} tool`, inputSchema: { type: 'object' }, annotations: null };
  return {
    regId: `r-${p.name}`,
    tool,
    documentOrigin: SITE,
    documentId: 'doc-top',
    frameId: 0,
    script: null,
    thirdParty: false,
    ok: true,
    at: 0,
    directive: false,
    ...p,
  };
}

describe('TabState', () => {
  it('starts empty and active', () => {
    const t = new TabState();
    expect(t.registrations.size).toBe(0);
    expect(t.outputs).toEqual([]);
    expect(t.inactive).toBeNull();
    expect(t.counts).toEqual({ allowed: 0, asked: 0, blocked: 0 });
  });

  it('unwrapped merges per-document native lists by origin', () => {
    const t = new TabState();
    t.setNative('doc-a', SITE, ['x']);
    t.setNative('doc-b', SITE, ['x']);
    t.addRegistration(reg({ name: 'x', documentId: 'doc-a' }));
    expect(t.unwrapped(SITE)).toEqual(['x']);
  });

  it('frame realm registering on its parent raises no unwrapped', () => {
    const t = new TabState();
    t.addRegistration(reg({ name: 't', documentId: 'doc-frame-f', frameId: 3 }));
    t.setNative('doc-parent-p', SITE, ['t']);
    expect(t.unwrapped(SITE)).toEqual([]);
  });

  it('counts only ok registrations as seen', () => {
    const t = new TabState();
    t.addRegistration(reg({ name: 'x', ok: false }));
    t.setNative('doc-top', SITE, ['x']);
    expect(t.unwrapped(SITE)).toEqual(['x']);
  });

  it('setNative replaces a document\'s list', () => {
    const t = new TabState();
    t.setNative('doc-a', SITE, ['x', 'y']);
    t.setNative('doc-a', SITE, ['y']);
    expect(t.nativeByDoc.get('doc-a')).toEqual({ origin: SITE, names: ['y'] });
    expect(t.unwrapped(SITE)).toEqual(['y']);
  });

  it('clearDoc drops that document\'s names', () => {
    const t = new TabState();
    t.setNative('doc-a', SITE, ['x']);
    t.setNative('doc-b', SITE, ['y']);
    t.clearDoc('doc-a');
    expect(t.nativeByDoc.has('doc-a')).toBe(false);
    expect(t.unwrapped(SITE)).toEqual(['y']);
  });

  it('removeRegistration drops the name from its document\'s native list', () => {
    const t = new TabState();
    const r = reg({ name: 'x', documentId: 'doc-a' });
    t.addRegistration(r);
    t.setNative('doc-a', SITE, ['x', 'x', 'y']);
    t.removeRegistration(r.regId);
    expect(t.registrations.has(r.regId)).toBe(false);
    expect(t.nativeByDoc.get('doc-a')?.names).toEqual(['x', 'y']);
    expect(t.seen.get(`${SITE}|x`) ?? 0).toBe(0);
  });

  it('removeRegistration of an unknown id does nothing', () => {
    const t = new TabState();
    t.removeRegistration('nope');
    expect(t.registrations.size).toBe(0);
  });

  it('other origins are ignored', () => {
    const t = new TabState();
    t.setNative('doc-a', OTHER, ['x']);
    expect(t.unwrapped(SITE)).toEqual([]);
    expect(t.unwrapped(OTHER)).toEqual(['x']);
  });

  it('firstPartyNames holds ok and rejected first-party attempts of that origin only', () => {
    const t = new TabState();
    t.addRegistration(reg({ name: 'a' }));
    t.addRegistration(reg({ name: 'b', regId: 'r-b', ok: false }));
    t.addRegistration(reg({ name: 'c', thirdParty: true }));
    t.addRegistration(reg({ name: 'd', documentOrigin: OTHER }));
    expect([...t.firstPartyNames(SITE)].sort()).toEqual(['a', 'b']);
  });

  it('liveTools lists ok registrations of that origin', () => {
    const t = new TabState();
    t.addRegistration(reg({ name: 'a' }));
    t.addRegistration(reg({ name: 'b', ok: false }));
    t.addRegistration(reg({ name: 'c', documentOrigin: OTHER }));
    expect(t.liveTools(SITE).map((r) => r.tool.name)).toEqual(['a']);
  });

  it('textSources has original descriptions of live tools and outputs', () => {
    const t = new TabState();
    t.addRegistration(reg({ name: 'a', tool: { name: 'a', title: '', description: 'desc a', inputSchema: {}, annotations: { untrustedContentHint: true } } }));
    t.addRegistration(reg({ name: 'b', ok: false }));
    t.addOutput({ kind: 'output', tool: 'a', text: 'out', untrusted: true });
    expect(t.textSources()).toEqual([
      { kind: 'description', tool: 'a', text: 'desc a', untrusted: true },
      { kind: 'output', tool: 'a', text: 'out', untrusted: true },
    ]);
  });

  it('keeps the last 50 outputs, each capped at 65_536 characters', () => {
    const t = new TabState();
    for (let i = 0; i < 60; i++) t.addOutput({ kind: 'output', tool: 'a', text: `o${i}`, untrusted: false });
    expect(t.outputs).toHaveLength(50);
    expect(t.outputs[0]?.text).toBe('o10');
    t.addOutput({ kind: 'output', tool: 'a', text: 'z'.repeat(70_000), untrusted: false });
    expect(t.outputs.at(-1)?.text).toHaveLength(65_536);
  });
});
