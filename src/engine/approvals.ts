import { argsText, argsTooLarge, type ArgsText } from '../shared/args-text';
import { APPROVAL_TIMEOUT_MS } from '../shared/constants';
import type { CallerKind, Finding, ToolSnapshot } from '../shared/types';

/**
 * The approval window is sent its arguments already rendered (`argsText`, shared with the UI): at
 * most ARG_MAX_NODES values, each string cut to its head and tail, ARGS_MAX_CHARS characters in
 * all. A rendering whose UTF-8 size is still over this is replaced by a sentence. The checks, the
 * decision and the log always use the full arguments.
 */
export const APPROVAL_ARGS_MAX_BYTES = 262_144;

/** What the approval window is sent for `args`: one walk, and one size check of bounded text. */
export function approvalArgs(args: unknown, maxBytes = APPROVAL_ARGS_MAX_BYTES): Pick<ApprovalRequest, 'argsShown' | 'argsTruncated'> {
  let shown: ArgsText = argsText(args);
  // A defensive bound: at the default caps it is not reachable (at most ARGS_MAX_CHARS units, each
  // at most a 12-byte ⟨U+XXXX⟩ token, is under 256 KiB); a smaller maxBytes or larger caps reach it.
  if (shown.text.length * 3 > maxBytes) {
    const bytes = new TextEncoder().encode(shown.text).length;
    if (bytes > maxBytes) shown = { text: argsTooLarge(bytes), incomplete: true };
  }
  return shown.incomplete ? { argsShown: shown, argsTruncated: true } : { argsShown: shown };
}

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
  /** The call's arguments as the window shows them (see `approvalArgs`); text from the page. */
  argsShown: ArgsText;
  /** Some of the arguments are not in `argsShown` (cut, past a cap, or not renderable). */
  argsTruncated?: true;
  findings: Finding[];
  pinned: ToolSnapshot | null;
  /**
   * The first-seen definition was stored cut (it was over the pin size cap): `pinned.description`
   * is then its first PIN_HEAD_CHARS characters, and this its full UTF-8 size.
   */
  pinnedDescriptionBytes?: number;
  /** Some part of the first-seen definition was not stored, so a change may be in a part no copy shows. */
  pinnedCut?: true;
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
  /**
   * With `noGrant`: no grant is offered because the organization's policy sets
   * `disableUserOverride` (the person's choices never loosen a call), not because of the page.
   */
  noGrantByPolicy?: boolean;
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
  /** Windows of answered approvals kept open until `closeAnswered` (at most one per answer being handled). */
  private readonly kept = new Map<string, number>();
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

  /**
   * False if the approval is unknown or already decided. `keepWindow`: the approval window answered
   * and may still have something to say (see `Engine.approvalOutcome`): its window is not closed now
   * but kept for `closeAnswered`, which the caller must call.
   */
  answer(approvalId: string, choice: Choice, opts: { keepWindow?: boolean } = {}): boolean {
    return this.settle(approvalId, choice, opts.keepWindow === true);
  }

  /** After `answer(..., { keepWindow: true })`: closes the kept window (`close`) or leaves it to the person, and forgets it. */
  closeAnswered(approvalId: string, close: boolean): void {
    const windowId = this.kept.get(approvalId);
    this.kept.delete(approvalId);
    if (close && windowId !== undefined) this.close(windowId);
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

  private settle(approvalId: string, outcome: Choice | 'timeout', keepWindow = false): boolean {
    const e = this.entries.get(approvalId);
    if (!e) return false;
    this.entries.delete(approvalId);
    const clearTimer = this.deps.clearTimeout;
    clearTimer(e.timer);
    e.resolve(outcome);
    if (e.windowId !== undefined) {
      if (keepWindow) this.kept.set(approvalId, e.windowId);
      else this.close(e.windowId);
    }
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
