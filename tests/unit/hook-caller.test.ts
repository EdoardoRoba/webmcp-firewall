import { describe, expect, it, vi } from 'vitest';
import { allowAll, ofKind, setupHook } from '../helpers/hook-harness';

// The only frames below the hook are URL-less (CDP / Playwright Runtime.evaluate): ownerScript gives null.
vi.mock('../../src/hook/attribution', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/hook/attribution')>();
  return { ...real, ownerScript: vi.fn(real.ownerScript) };
});
const attribution = await import('../../src/hook/attribution');

describe('caller with no attributable frame', () => {
  it('is external, not first party through the document URL', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool({ name: 'get_balance', description: 'b', execute: () => '1' });
    vi.mocked(attribution.ownerScript).mockReturnValueOnce(null);
    await h.mc.executeTool((await h.mc.getTools())[0]!, {});
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ caller: 'external', callerScript: null });
  });

  it('inline code of the document is a page caller with the document URL', async () => {
    const h = setupHook(allowAll);
    await h.mc.registerTool({ name: 'get_balance', description: 'b', execute: () => '1' });
    vi.mocked(attribution.ownerScript).mockReturnValueOnce('http://localhost:5190/');
    await h.mc.executeTool((await h.mc.getTools())[0]!, {});
    expect(ofKind(h.sent, 'call')[0]).toMatchObject({ caller: 'page', callerScript: 'http://localhost:5190/' });
  });
});
