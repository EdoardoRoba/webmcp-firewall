/**
 * Plain-language text for Simple mode: why a call was blocked, in words a person without the
 * firewall's vocabulary understands. Pure. `plainBlock` builds its sentence from fixed texts only:
 * a log row's reasons and tool name come from pages and are never part of it (the caller shows the
 * tool name separately, as text). The row's reason is only compared, never shown.
 */
import { FINDING_ORDER, SITE_LIST_REASON } from '../../engine/decide';
import type { LogEvent } from '../../engine/log';
import { APPROVAL_FAILED_REASON, APPROVALS_CANCELLED_REASON, APPROVALS_CAPPED_REASON, APPROVALS_RATE_REASON, TOO_MANY_PENDING, USER_OVERRIDE_NOTE } from '../../shared/constants';
import type { DecidedBy, FindingKind } from '../../shared/types';

/**
 * A trap tool block, as history (Recent blocks; final wave B1): past tense and short, true after the
 * tab was reloaded too. True whoever called the trap tool (an assistant or another website's
 * script). The popup's live sentence is Popup.tsx DECOY_ALERT. The approval window never shows it:
 * a trap tool finding blocks without asking (decide.ts).
 */
const TRAP_USED = 'a trap tool was used on that page';

export const PLAIN_FINDING: Record<FindingKind, string> = Object.freeze({
  taint: 'it copied instructions from the page',
  'third-party-lookalike': "a script from another website added a tool that imitates one of this site's tools",
  'pin-changed-third-party': 'a script from another website changed this tool after it was first seen',
  'pin-changed-first-party': 'this site changed the tool since it was first seen',
  'foreign-url': 'it tried to send data to another website',
  'hidden-form': 'it tried to submit a hidden form or a form with private fields',
  'directive-description': "the tool's description tried to give the assistant orders",
  consequential: 'it looks like it could move money, change accounts, or send or delete things',
  'proven-liar': 'the tool said it only reads data but it changed something',
  'decoy-called': TRAP_USED,
  'canary-echo': 'it repeats a hidden marker from an earlier suspicious tool output',
  'unwrapped-tool': 'a tool got around the firewall',
  'incomplete-input': 'the firewall could not read the whole request',
});

/** Who or what decided a block, when that is the clearer answer than the first finding. */
export const PLAIN_DECIDED_BY: Partial<Record<DecidedBy, string>> = Object.freeze({
  person: 'you said no',
  timeout: 'nobody answered in 2 minutes',
  'user-rule': 'one of your rules',
  'site-list': 'your setting for this site',
  'managed-rule': "your organization's rule",
  // greyCaseAction 'deny' (milestone 3): the call would have asked; the organization blocks those.
  policy: 'your organization does not allow calls that need your approval',
  decoy: TRAP_USED,
});

/** A block with no decider text and no matching finding (a compact row, an old or odd row). */
export const PLAIN_FALLBACK = 'your protection level does not allow it';
/** An ask turned into a block by the approval caps (the row keeps the earlier decider and findings). */
export const CAP_TEXT = 'this page sent too many requests to ask you about';
/** An ask that became a block because no approval window could be opened. */
export const NOT_ASKED_TEXT = 'the firewall could not ask you about it';

/** A list (sites, recent blocks) whose read failed: never shown as an empty list. */
export const LIST_FAILED = 'This list could not be loaded. Try again.';

/** Words Simple mode never shows. */
export const JARGON: readonly RegExp[] = Object.freeze([/taint/i, /\bpin(ned)?\b/i, /heuristic/i, /eTLD/i, /regId/i, /canonical/i, /finding/i, /preset/i]);

type BlockRow = Extract<LogEvent, { type: 'verdict' | 'verdict-compact' }>;

const CAP_REASONS: ReadonlySet<string> = new Set([APPROVALS_RATE_REASON, APPROVALS_CAPPED_REASON, APPROVALS_CANCELLED_REASON, TOO_MANY_PENDING]);

const own = <T extends object>(table: T, key: unknown): key is keyof T => typeof key === 'string' && Object.hasOwn(table, key);

/**
 * The first finding kind in FINDING_ORDER among the findings that decided: the block's reason is
 * the "; "-joined reasons of the winning findings (decide.ts), so only a finding whose reason is in
 * it counts. Null when none does. Rows are stored data: any shape is tolerated.
 */
function decidingFinding(e: BlockRow, reason: string): FindingKind | null {
  const findings: unknown = e.type === 'verdict' ? e.findings : undefined;
  if (!Array.isArray(findings) || reason === '') return null;
  const kinds = new Set<unknown>();
  for (const f of findings as unknown[]) {
    if (typeof f !== 'object' || f === null) continue;
    const { kind, reason: r } = f as { kind?: unknown; reason?: unknown };
    if (typeof r === 'string' && r !== '' && reason.includes(r)) kinds.add(kind);
  }
  return FINDING_ORDER.find((k) => kinds.has(k)) ?? null;
}

/** Whether the decider's text names the block: the layers whose reason can be another layer's say so only for their own. */
function ownReason(by: DecidedBy, reason: string | null): boolean {
  if (by === 'site-list') return reason === SITE_LIST_REASON || reason === `${SITE_LIST_REASON}; ${USER_OVERRIDE_NOTE}`;
  return true;
}

function plainText(e: BlockRow): string {
  const reason = typeof e.reason === 'string' ? e.reason : null;
  if (reason !== null && CAP_REASONS.has(reason)) return CAP_TEXT;
  if (reason === APPROVAL_FAILED_REASON) return NOT_ASKED_TEXT;
  if (own(PLAIN_DECIDED_BY, e.decidedBy) && ownReason(e.decidedBy, reason)) return PLAIN_DECIDED_BY[e.decidedBy]!;
  const kind = reason === null ? null : decidingFinding(e, reason);
  return kind !== null ? PLAIN_FINDING[kind] : PLAIN_FALLBACK;
}

/** `Blocked because <text>.`: an approval cap, else the decider (person, timeout, rules, site setting, decoy), else the deciding finding. */
export function plainBlock(e: BlockRow): string {
  return `Blocked because ${plainText(e)}.`;
}
