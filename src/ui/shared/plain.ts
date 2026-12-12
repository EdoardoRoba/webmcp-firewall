/**
 * Plain-language text for Simple mode: why a call was blocked, in words a person without the
 * firewall's vocabulary understands. Pure. `plainBlock` builds its sentence from fixed texts only:
 * a log row's reasons and tool name come from pages and are never part of it (the caller shows the
 * tool name separately, as text).
 */
import { FINDING_ORDER } from '../../engine/decide';
import type { LogEvent } from '../../engine/log';
import type { DecidedBy, FindingKind } from '../../shared/types';

export const PLAIN_FINDING: Record<FindingKind, string> = Object.freeze({
  taint: 'it copied instructions from the page',
  'third-party-lookalike': "a script from another website added a tool that imitates one of this site's tools",
  'pin-changed-third-party': 'a script from another website changed this tool after it was first seen',
  'pin-changed-first-party': 'this site changed the tool since it was first seen',
  'foreign-url': 'it tried to send data to another website',
  'hidden-form': 'it tried to submit a hidden form',
  'directive-description': "the tool's description tried to give the assistant orders",
  consequential: 'it can move money, change accounts or delete things',
  'proven-liar': 'the tool said it only reads data but it changed something',
  'decoy-called': 'the assistant used a trap tool, a sign that the page is steering it',
  'unwrapped-tool': 'a tool got around the firewall',
  'incomplete-input': 'the firewall could not read the whole request',
});

/** Who or what decided a block, when that is the clearer answer than the first finding. */
export const PLAIN_DECIDED_BY: Partial<Record<DecidedBy, string>> = Object.freeze({
  person: 'you said no',
  timeout: 'nobody answered within 2 minutes',
  'user-rule': 'one of your rules',
  'site-list': 'your setting for this site',
  'managed-rule': "your organization's rule",
  decoy: 'a trap tool was used',
});

/** A block with no decider text and no known finding (a compact row, an old or odd row). */
export const PLAIN_FALLBACK = 'your protection level does not allow it';

/** A list (sites, recent blocks) whose read failed: never shown as an empty list. */
export const LIST_FAILED = 'This list could not be loaded. Try again.';

/** Words Simple mode never shows. */
export const JARGON: readonly RegExp[] = Object.freeze([/taint/i, /\bpin(ned)?\b/i, /heuristic/i, /eTLD/i, /regId/i, /canonical/i, /finding/i, /preset/i]);

type BlockRow = Extract<LogEvent, { type: 'verdict' | 'verdict-compact' }>;

const own = <T extends object>(table: T, key: unknown): key is keyof T => typeof key === 'string' && Object.hasOwn(table, key);

/** The first known finding kind of a row, in FINDING_ORDER; null when there is none. Rows are stored data: any shape is tolerated. */
function firstFinding(e: BlockRow): FindingKind | null {
  const findings: unknown = e.type === 'verdict' ? e.findings : undefined;
  if (!Array.isArray(findings)) return null;
  const kinds = new Set<unknown>(findings.map((f: unknown) => (typeof f === 'object' && f !== null ? (f as { kind?: unknown }).kind : undefined)));
  return FINDING_ORDER.find((k) => kinds.has(k)) ?? null;
}

/** `Blocked because <text>.` from the decider (person, timeout, rules, site setting, decoy) or else the first finding. */
export function plainBlock(e: BlockRow): string {
  const by = own(PLAIN_DECIDED_BY, e.decidedBy) ? PLAIN_DECIDED_BY[e.decidedBy] : undefined;
  const kind = by === undefined ? firstFinding(e) : null;
  const text = by ?? (kind !== null ? PLAIN_FINDING[kind] : PLAIN_FALLBACK);
  return `Blocked because ${text}.`;
}
