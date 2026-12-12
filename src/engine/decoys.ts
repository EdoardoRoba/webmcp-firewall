/**
 * Decoys and canaries, engine side (Task 15): the pure part. What a call's trap findings are, and
 * how a canary is minted. The engine (engine.ts) keeps the per-tab state, its persistence and the
 * log rows. Everything here is total: no storage, no chrome.*, no clock; never throws.
 */
import { CANARY_PREFIX, DECOY_NAMES } from '../shared/decoys';
import type { CallerKind, Finding } from '../shared/types';
import { hasCanary } from './output-filter';

/** A non-first-party call used a decoy tool. */
export const DECOY_CALLED: Finding = Object.freeze({ kind: 'decoy-called', reason: 'an assistant used a trap tool' });
/** A non-first-party call after a decoy hit on the same top document. */
export const DECOY_EARLIER: Finding = Object.freeze({ kind: 'decoy-called', reason: 'an earlier call on this tab used a trap tool' });
/** The call's arguments repeat the top document's canary: that call asks (fix round 1 ruling). */
export const CANARY_ECHO: Finding = Object.freeze({ kind: 'canary-echo', reason: 'the call repeats a marker the firewall put in an earlier suspicious tool output' });

/** firewall_inactive detail (engine-error): a stored decoy hit was restored only after calls were decided without it. */
export const DECOY_RESTORE_LATE_DETAIL = 'decoy-restore-late';

/** A register's decoy flag may be trusted (decoys on is checked apart): top frame, one of the firewall's own names. */
export function decoyCandidate(flag: unknown, frameId: number, name: string): boolean {
  return flag === true && frameId === 0 && DECOY_NAMES.includes(name);
}

/** The canary for an id (`crypto.randomUUID()`): CANARY_PREFIX + its first 16 hex digits, or null with fewer. */
export function canaryFrom(id: unknown): string | null {
  if (typeof id !== 'string') return null;
  const hex = id.replace(/[^0-9a-f]/gi, '').toLowerCase();
  return hex.length < 16 ? null : `${CANARY_PREFIX}${hex.slice(0, 16)}`;
}

export interface TrapInput {
  caller: CallerKind;
  /** The called registration is one the engine accepted as a decoy. */
  decoyTool: boolean;
  /** The call comes from the decoy's own document, the tab's active top document. */
  fromDecoyDocument: boolean;
  /** The call is on a registered tool of the tab's active top document, from that document. */
  topTool: boolean;
  args: unknown;
  canary: string | null;
  hit: string | null;
}

/**
 * The trap findings of a call, and whether it is a new tab-wide hit. First-party page calls get
 * none. Only a real call on a decoy can hit (and only from the decoy's own visible document); an
 * earlier hit blocks later calls; a canary echo asks about that call only, and only on a tool of
 * the active top document (a subframe or a prerendered document cannot use it).
 */
export function trapFindings(i: TrapInput): { findings: Finding[]; hit: boolean } {
  if (i.caller === 'page-first-party') return { findings: [], hit: false };
  const findings: Finding[] = [];
  let hit = false;
  if (i.decoyTool) {
    findings.push(DECOY_CALLED);
    hit = i.fromDecoyDocument;
  } else if (i.hit !== null) findings.push(DECOY_EARLIER);
  if (!i.decoyTool && i.topTool && i.canary !== null && hasCanary(i.args, [i.canary])) findings.push(CANARY_ECHO);
  return { findings, hit };
}
