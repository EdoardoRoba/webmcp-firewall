/** A tool definition as the page registered it (after the hook stripped directive text). */
export interface ToolSnapshot {
  name: string;
  title: string;
  description: string;
  inputSchema: unknown;
  annotations: Record<string, unknown> | null;
}

/** Who started a call: an outside agent, or page script from the document's own site or another one. */
export type CallerKind = 'external' | 'page-first-party' | 'page-third-party';

export type FindingKind =
  | 'taint'
  | 'third-party-lookalike'
  | 'pin-changed-third-party'
  | 'pin-changed-first-party'
  | 'foreign-url'
  | 'hidden-form'
  | 'directive-description'
  | 'consequential'
  | 'proven-liar'
  | 'unwrapped-tool'
  | 'decoy-called' /* milestone 2 */;

export interface Finding {
  kind: FindingKind;
  /** Plain-language text, shown in approval and block text. */
  reason: string;
  evidence?: string[];
}

export type Outcome = 'allow' | 'ask' | 'block';

export type DecidedBy =
  | 'preset'
  | 'user-rule'
  | 'managed-rule'
  | 'session-grant'
  | 'person'
  | 'timeout'
  | 'first-party'
  | 'fail-open';

export type Verdict =
  | { outcome: 'allow'; decidedBy: DecidedBy }
  | { outcome: 'block'; reason: string; decidedBy: DecidedBy }
  | { outcome: 'ask'; approvalId: string };

export type PresetName = 'relaxed' | 'balanced' | 'strict';

/** Why the firewall stopped gating a tab (it then fails open). */
/** 'stack-tampered': the page froze Error.stackTraceLimit, so callers and side effects cannot be attributed. */
export type InactiveReason = 'timeout' | 'channel' | 'rules' | 'hook-error' | 'stack-tampered';
