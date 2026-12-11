/**
 * The popup and approval pages' only channel to the engine: `chrome.runtime.sendMessage` with the
 * message kinds src/engine/sw.ts handles. A restarted or busy worker may reject or answer
 * undefined; callers handle both.
 */
import type { ApprovalRequest, Choice } from '../../engine/approvals';
import type { StatusView } from '../../engine/engine';

export interface FirewallApi {
  status(tabId: number): Promise<StatusView | null | undefined>;
  approvalGet(id: string): Promise<ApprovalRequest | null | undefined>;
  approvalAnswer(id: string, choice: Choice): Promise<boolean | undefined>;
  /** sw.ts finds the tab's origin itself. */
  killSwitch(tabId: number, on: boolean): Promise<void>;
}

const send = <T>(message: Record<string, unknown>): Promise<T> => chrome.runtime.sendMessage(message) as Promise<T>;

export const api: FirewallApi = {
  status: (tabId) => send({ kind: 'status', tabId }),
  approvalGet: (id) => send({ kind: 'approval-get', id }),
  approvalAnswer: (id, choice) => send({ kind: 'approval-answer', id, choice }),
  killSwitch: (tabId, on) => send({ kind: 'kill-switch', tabId, on }),
};
