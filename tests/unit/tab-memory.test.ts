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
    expect(get.mock.calls.length).toBeLessThanOrEqual(2);
    expect(set.mock.calls.length).toBeLessThanOrEqual(2);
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
