import { KEPT_ROWS_PER_TAB_PER_HOUR, MAX_KEPT_SITES } from '../../src/shared/constants';
import { describe, expect, it, vi } from 'vitest';
import { storedTabMemory } from '../../src/engine/tab-memory';
import { fakeStorageArea } from '../helpers/fake-chrome';

describe('storedTabMemory: batched claims', () => {
  it('concurrent claims are batched', async () => {
    const session = fakeStorageArea();
    const get = vi.spyOn(session.area, 'get');
    const set = vi.spyOn(session.area, 'set');
    const mem = storedTabMemory(session.area);
    const claims = Array.from({ length: 100 }, (_, i) => mem.claim(7, 'doc-a', `reg|d|r${i}`));
    expect(await Promise.all(claims)).toEqual(Array.from({ length: 100 }, () => 'new'));
    expect(get).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledTimes(1);
    expect(await mem.claim(7, 'doc-a', 'reg|d|r42')).toBe('seen');
  });

  it('a repeated key in one batch is new once, then seen', async () => {
    const mem = storedTabMemory(fakeStorageArea().area);
    const [a, b] = await Promise.all([mem.claim(7, 'doc-a', 'k'), mem.claim(7, 'doc-a', 'k')]);
    expect([a, b]).toEqual(['new', 'seen']);
    expect(await mem.claim(7, 'doc-a', 'k')).toBe('seen');
  });

  it('a failing set answers unknown for the whole batch', async () => {
    const session = fakeStorageArea();
    const mem = storedTabMemory(session.area);
    expect(await mem.claim(7, 'doc-a', 'old')).toBe('new');
    vi.spyOn(session.area, 'set').mockRejectedValue(new Error('quota'));
    const out = await Promise.all([mem.claim(7, 'doc-a', 'old'), mem.claim(7, 'doc-a', 'k1'), mem.claim(7, 'doc-a', 'k2')]);
    expect(out).toEqual(['unknown', 'unknown', 'unknown']);
  });

  it('claims of different tabs are batched apart; each tab keeps its own keys', async () => {
    const session = fakeStorageArea();
    const mem = storedTabMemory(session.area);
    const out = await Promise.all([mem.claim(7, 'doc-a', 'k'), mem.claim(8, 'doc-b', 'k'), mem.claim(7, 'doc-a', 'k')]);
    expect(out).toEqual(['new', 'new', 'seen']);
    expect(session.data.size).toBe(2);
  });

  it('a batch applies its claims in order: another top document clears the keys, the cap still holds', async () => {
    const mem = storedTabMemory(fakeStorageArea().area, 2);
    const out = await Promise.all([
      mem.claim(7, 'doc-a', 'k1'),
      mem.claim(7, 'doc-a', 'k2'),
      mem.claim(7, 'doc-a', 'k3'),
      mem.claim(7, 'doc-b', 'k1'),
      mem.claim(7, null, 'k1'),
    ]);
    expect(out).toEqual(['new', 'new', 'unknown', 'new', 'seen']);
    expect(await mem.claim(7, 'doc-b', 'k2')).toBe('new');
    expect(await mem.claim(7, 'doc-b', 'k3')).toBe('unknown');
  });

  it('a tab removed right after a claim stays removed', async () => {
    const session = fakeStorageArea();
    const mem = storedTabMemory(session.area);
    const claimed = mem.claim(7, 'doc-a', 'k');
    const dropped = mem.dropTab(7);
    await Promise.all([claimed, dropped]);
    expect(session.data.size).toBe(0);
  });
});

describe('storedTabMemory: kept-row state (Task 6 fix round 1)', () => {
  it('kept times survive a navigation claim and a new instance; dropTab forgets them', async () => {
    const session = fakeStorageArea();
    const mem = storedTabMemory(session.area);
    await mem.setKeptTimes(3, [1, 2, 3]);
    await mem.claim(3, 'doc-2', 'inactive|hook-error');
    await mem.setKeptSites([['bank.test', { 'inactive|hook-error': 5 }]]);
    const state = await storedTabMemory(session.area).keptState();
    expect(state.tabs.get(3)).toEqual([1, 2, 3]);
    expect(state.sites).toEqual([['bank.test', { 'inactive|hook-error': 5 }]]);
    await mem.dropTab(3);
    expect((await mem.keptState()).tabs.has(3)).toBe(false);
    expect(await mem.allTimes()).toEqual(new Map());
  });

  it('stored state is bounded and checked', async () => {
    const session = fakeStorageArea();
    const mem = storedTabMemory(session.area);
    await mem.setKeptTimes(3, Array.from({ length: KEPT_ROWS_PER_TAB_PER_HOUR + 50 }, (_, i) => i));
    await mem.setKeptSites(Array.from({ length: MAX_KEPT_SITES + 20 }, (_, i) => [`s${i}.test`, { k: i }] as [string, Record<string, number>]));
    let state = await mem.keptState();
    expect(state.tabs.get(3)).toHaveLength(KEPT_ROWS_PER_TAB_PER_HOUR);
    expect(state.sites).toHaveLength(MAX_KEPT_SITES);
    expect(state.sites[0]![0]).toBe('s20.test');
    await session.area.set({ 'tabmem.v1:sites': [['a.test', { k: 'x', j: 2 }], 'junk', [7, {}], ['b.test', null]] });
    state = await mem.keptState();
    expect(state.sites).toEqual([['a.test', { j: 2 }]]);
  });
});
