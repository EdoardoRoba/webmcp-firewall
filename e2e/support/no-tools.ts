import type { CdpAgent } from './agent';
import { expect } from './fixtures';

/** How long the agent must see no tools after a reload (tools are reported as the page registers them). */
export const NO_TOOLS_MS = 1500;

/**
 * Checks the agent sees no tools for `NO_TOOLS_MS`. Call it after a witness that the agent's
 * session saw the reload, so an empty list is not a dead session.
 */
export async function expectNoToolsSeen(agent: CdpAgent): Promise<void> {
  const deadline = Date.now() + NO_TOOLS_MS;
  while (Date.now() < deadline) {
    expect(agent.tools()).toEqual([]);
    await new Promise((r) => setTimeout(r, 50));
  }
}
