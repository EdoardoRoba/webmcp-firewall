import { APPROVAL_TIMEOUT_MS } from '../shared/constants';
import type { CallerKind, Finding, ToolSnapshot } from '../shared/types';

/**
 * Arguments whose JSON is larger than this many UTF-8 bytes reach the approval window as a
 * TruncatedField (`argsTruncated` set); the decision itself always uses the full arguments.
 */
export const APPROVAL_ARGS_MAX_BYTES = 262_144;

/** What the person picked in the approval window. */
export type Choice = 'deny' | 'allow-once' | 'allow-site';

export interface ApprovalRequest {
  approvalId: string;
  callId: string;
  tabId: number;
  site: string;
  tool: ToolSnapshot;
  ownerScript: string | null;
  thirdParty: boolean;
  /** The call's arguments, or a TruncatedField (see `capForLog`) when `argsTruncated` is set. */
  args: unknown;
  /** The arguments were over APPROVAL_ARGS_MAX_BYTES: `args` holds only their size and head. */
  argsTruncated?: true;
  findings: Finding[];
  pinned: ToolSnapshot | null;
  /** Who started the call (not who registered the tool: see ownerScript and thirdParty). */
  caller: CallerKind;
  /** For a third-party page caller: the origin of its script, if known. */
  callerOrigin?: string | null;
  /**
   * The engine never received this tool's registration and decided on a stand-in. The approval
   * page says the tool could not be identified.
   */
  standIn?: boolean;
  /**
   * No session grant can be stored for this call (a stand-in, or an opaque, sandboxed document):
   * the approval page offers no "Allow this tool on this site" (an `allow-site` answer counts as
   * `allow-once`).
   */
  noGrant?: boolean;
  createdAt: number;
  expiresAt: number;
}

export interface ApprovalDeps {
  now(): number;
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  /** Opens the approval window; resolves to its window id, or undefined if none could be opened. */
  openWindow(approvalId: string): Promise<number | undefined>;
  closeWindow(windowId: number): Promise<void>;
  /** Per-tab count, called whenever that tab's pending count changes. */
  onPendingCount(tabId: number, n: number): void;
  ids(): string;
}

interface Entry {
  req: ApprovalRequest;
  resolve: (c: Choice | 'timeout') => void;
  timer: ReturnType<typeof setTimeout>;
  windowId: number | undefined;
}

/**
 * Pending grey-case approvals. Each one is decided by the person or, after
 * APPROVAL_TIMEOUT_MS on its own clock, by the timeout ('timeout' = deny).
 *
 * If the window cannot be opened (openWindow rejects or resolves undefined)
 * the approval stays pending until its timeout, which denies it: a person
 * who never saw the question has not allowed the call.
 */
export class ApprovalManager {
  private readonly entries = new Map<string, Entry>();
  private readonly deps: ApprovalDeps;

  constructor(deps: ApprovalDeps) {
    this.deps = deps;
  }

  request(r: Omit<ApprovalRequest, 'approvalId' | 'createdAt' | 'expiresAt'>): { approvalId: string; decision: Promise<Choice | 'timeout'> } {
    const approvalId = this.deps.ids();
    const createdAt = this.deps.now();
    const req: ApprovalRequest = { ...r, approvalId, createdAt, expiresAt: createdAt + APPROVAL_TIMEOUT_MS };
    let resolve!: Entry['resolve'];
    const decision = new Promise<Choice | 'timeout'>((res) => (resolve = res));
    const setTimer = this.deps.setTimeout;
    const timer = setTimer(() => this.settle(approvalId, 'timeout'), APPROVAL_TIMEOUT_MS);
    const entry: Entry = { req, resolve, timer, windowId: undefined };
    this.entries.set(approvalId, entry);
    this.reportCount(req.tabId);

    let opening: Promise<number | undefined>;
    try {
      opening = Promise.resolve(this.deps.openWindow(approvalId));
    } catch {
      opening = Promise.resolve(undefined);
    }
    opening.then(
      (windowId) => {
        if (typeof windowId !== 'number') return; // stays pending until its timeout
        if (this.entries.get(approvalId) === entry) entry.windowId = windowId;
        else this.close(windowId); // answered or timed out while the window was opening
      },
      () => {
        /* no window: stays pending until its timeout */
      },
    );
    return { approvalId, decision };
  }

  get(approvalId: string): ApprovalRequest | null {
    const e = this.entries.get(approvalId);
    return e ? { ...e.req } : null;
  }

  /** False if the approval is unknown or already decided. */
  answer(approvalId: string, choice: Choice): boolean {
    return this.settle(approvalId, choice);
  }

  /**
   * The caller stopped waiting (the hook failed open by its timer): the approval resolves
   * 'timeout' (deny) and its window closes. False if the approval is unknown or already decided.
   */
  cancel(approvalId: string): boolean {
    return this.settle(approvalId, 'timeout');
  }

  /** Re-sent requests re-attach to the same approval. */
  findByCallId(callId: string): string | null {
    for (const [id, e] of this.entries) if (e.req.callId === callId) return id;
    return null;
  }

  pendingFor(tabId: number): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.req.tabId === tabId) n++;
    return n;
  }

  /** Tab closed or navigated: its approvals resolve 'timeout' (deny). */
  cancelTab(tabId: number): void {
    const ids = [...this.entries].filter(([, e]) => e.req.tabId === tabId).map(([id]) => id);
    for (const id of ids) this.settle(id, 'timeout');
  }

  private settle(approvalId: string, outcome: Choice | 'timeout'): boolean {
    const e = this.entries.get(approvalId);
    if (!e) return false;
    this.entries.delete(approvalId);
    const clearTimer = this.deps.clearTimeout;
    clearTimer(e.timer);
    e.resolve(outcome);
    if (e.windowId !== undefined) this.close(e.windowId);
    this.reportCount(e.req.tabId);
    return true;
  }

  private close(windowId: number): void {
    try {
      this.deps.closeWindow(windowId).catch(() => {
        /* window already gone */
      });
    } catch {
      /* window already gone */
    }
  }

  private reportCount(tabId: number): void {
    try {
      this.deps.onPendingCount(tabId, this.pendingFor(tabId));
    } catch {
      /* a badge failure must not affect the decision */
    }
  }
}
