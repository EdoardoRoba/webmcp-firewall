import type { DecidedBy, InactiveReason, ToolSnapshot, Verdict } from './types';

/** hook → worker, via the relay. */
export type HookMessage =
  | {
      kind: 'register';
      regId: string;
      /** As the page registered it: the description before directive stripping. */
      tool: ToolSnapshot;
      stripped: string[];
      script: string | null;
      ok: boolean;
      error?: string;
      /** True: the page's inputSchema could not be copied, so `tool.inputSchema` is null. */
      schemaUnserializable?: boolean;
      /** True: `script` is another extension's MAIN-world script; the engine treats it as third party. */
      scriptForeignExtension?: boolean;
      /** True: re-sent by the relay after a reconnect or a bfcache restore (not a new registration). */
      replayed?: boolean;
      /**
       * True: the hook's own decoy (src/shared/decoys.ts). The engine trusts it only from frame 0, for
       * a name in DECOY_NAMES, while decoys are on; otherwise the tool is an ordinary one.
       */
      decoy?: boolean;
    }
  | { kind: 'unregister'; regId: string }
  /** The engine resolves 'page' to page-first-party / page-third-party. */
  | {
      kind: 'call';
      callId: string;
      regId: string;
      /** The tool's name, cut to 128 characters: shown, and looked up, when the engine lacks `regId`. */
      name: string;
      args: unknown;
      caller: 'external' | 'page';
      callerScript: string | null;
      /** True: the arguments could not be copied (cycle, throwing getter, BigInt...), so `args` is null; the engine asks. */
      argsUnserializable?: boolean;
    }
  /**
   * `truncated`: the output was too long to send (MAX_MESSAGE_CHARS), so `output` is its first
   * MAX_MESSAGE_CHARS characters (of its JSON text, for an output that is not text).
   */
  | { kind: 'result'; callId: string; output: unknown; threw: boolean; truncated?: boolean }
  /** The hook stopped waiting for this call (it failed open by timer); the engine can drop a pending approval. */
  | { kind: 'cancel'; callId: string }
  | {
      kind: 'side-effect';
      regId: string;
      callId: string;
      effect: 'storage' | 'fetch' | 'xhr' | 'beacon';
      /** True: more than one read-only call was in flight, so the write cannot be pinned on this call. */
      ambiguous: boolean;
    }
  | {
      kind: 'form-submit';
      callId: string;
      toolName: string;
      /** The form's tooldescription attribute, '' if absent. */
      toolDescription: string;
      agentInvoked: boolean;
      /** Why the form counts as hidden, or null. */
      hidden: string | null;
      autosubmit: boolean;
      fieldNames: string[];
      /** True: something was cut (field names past the cap or the control scan cap, a long tool name or description). */
      truncated: boolean;
    }
  /**
   * One document's own native names; the engine keys it by the sender's documentId. The list is
   * capped; `ownToolCount` is the uncapped number of own tools. `guardedFormToolNames`: toolnames
   * of connected forms the hook's submit guard covers for sure (the document and shadow roots it
   * guarded at creation), so native minus seen registrations minus these is what runs unguarded.
   * `truncated` is about the own-tool list only; `guardedTruncated` about the guarded list.
   */
  | {
      kind: 'reconcile';
      ownToolNames: string[];
      ownToolCount: number;
      guardedFormToolNames: string[];
      /** True: the guarded list may miss forms (registry or scan bound, a cut name, an error). */
      guardedTruncated: boolean;
      /** True: the own-tool list is incomplete or has cut names. */
      truncated: boolean;
      /** True: re-sent by the relay after a reconnect or a bfcache restore. */
      replayed?: boolean;
    }
  /** Sent by the hook, or by the relay itself when the hook never connected (reason 'channel'). */
  | { kind: 'inactive'; reason: InactiveReason; detail?: string; replayed?: boolean };

/** worker → hook. */
export type EngineMessage =
  | { kind: 'verdict'; callId: string; verdict: Verdict }
  | { kind: 'pending'; callId: string }
  | { kind: 'output'; callId: string; output: string }
  /** Sent once per top-frame connect: whether the hook registers decoys on this page. No callId. */
  | { kind: 'config'; decoys: boolean };

type Obj = Record<string, unknown>;

const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string';
const isBool = (x: unknown): x is boolean => typeof x === 'boolean';
const isStrOrNull = (x: unknown): boolean => x === null || isStr(x);
const isStrArray = (x: unknown): boolean => Array.isArray(x) && x.every(isStr);
const isOptStr = (x: unknown): boolean => x === undefined || isStr(x);
const isOptBool = (x: unknown): boolean => x === undefined || isBool(x);
const isCount = (x: unknown): boolean => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

const EFFECTS: readonly unknown[] = ['storage', 'fetch', 'xhr', 'beacon'];
const INACTIVE_REASONS: readonly unknown[] = ['timeout', 'channel', 'rules', 'hook-error', 'stack-tampered'] satisfies InactiveReason[];

function isToolSnapshot(x: unknown): x is ToolSnapshot {
  return (
    isObj(x) &&
    isStr(x.name) &&
    isStr(x.title) &&
    isStr(x.description) &&
    'inputSchema' in x &&
    (x.annotations === null || isObj(x.annotations))
  );
}

/** Structural guard for messages arriving from the hook; used by the relay and the worker. */
export function isHookMessage(x: unknown): x is HookMessage {
  if (!isObj(x)) return false;
  switch (x.kind) {
    case 'register':
      return (
        isStr(x.regId) &&
        isToolSnapshot(x.tool) &&
        isStrArray(x.stripped) &&
        isStrOrNull(x.script) &&
        isBool(x.ok) &&
        isOptStr(x.error) &&
        isOptBool(x.schemaUnserializable) &&
        isOptBool(x.scriptForeignExtension) &&
        isOptBool(x.replayed) &&
        isOptBool(x.decoy)
      );
    case 'unregister':
      return isStr(x.regId);
    case 'call':
      return (
        isStr(x.callId) &&
        isStr(x.regId) &&
        isStr(x.name) &&
        (x.caller === 'external' || x.caller === 'page') &&
        isStrOrNull(x.callerScript) &&
        isOptBool(x.argsUnserializable)
      );
    case 'result':
      return isStr(x.callId) && isBool(x.threw) && isOptBool(x.truncated);
    case 'cancel':
      return isStr(x.callId);
    case 'side-effect':
      return isStr(x.regId) && isStr(x.callId) && EFFECTS.includes(x.effect) && isBool(x.ambiguous);
    case 'form-submit':
      return (
        isStr(x.callId) &&
        isStr(x.toolName) &&
        isStr(x.toolDescription) &&
        isBool(x.agentInvoked) &&
        isStrOrNull(x.hidden) &&
        isBool(x.autosubmit) &&
        isStrArray(x.fieldNames) &&
        isBool(x.truncated)
      );
    case 'reconcile':
      return (
        isStrArray(x.ownToolNames) &&
        isCount(x.ownToolCount) &&
        isStrArray(x.guardedFormToolNames) &&
        isBool(x.guardedTruncated) &&
        isBool(x.truncated) &&
        isOptBool(x.replayed)
      );
    case 'inactive':
      return INACTIVE_REASONS.includes(x.reason) && isOptStr(x.detail) && isOptBool(x.replayed);
    default:
      return false;
  }
}

/**
 * Every DecidedBy value a verdict may carry. src/hook/verdict-client.ts keeps its own switch (the
 * hook makes no Array method calls at call time); tests/unit/protocol.test.ts checks the two agree.
 */
export const DECIDED_BY: readonly unknown[] = Object.freeze([
  'preset',
  'user-rule',
  'managed-rule',
  'session-grant',
  'person',
  'timeout',
  'first-party',
  'fail-open',
  'site-list',
  'decoy',
  'policy',
] satisfies DecidedBy[]);

function isVerdict(x: unknown): x is Verdict {
  if (!isObj(x)) return false;
  switch (x.outcome) {
    case 'allow':
      return DECIDED_BY.includes(x.decidedBy);
    case 'block':
      return isStr(x.reason) && DECIDED_BY.includes(x.decidedBy);
    case 'ask':
      return isStr(x.approvalId);
    default:
      return false;
  }
}

/** Structural guard for messages arriving from the worker; the relay forwards only these to the hook. */
export function isEngineMessage(x: unknown): x is EngineMessage {
  if (!isObj(x)) return false;
  // The one message without a callId.
  if (x.kind === 'config') return isBool(x.decoys);
  if (!isStr(x.callId)) return false;
  switch (x.kind) {
    case 'verdict':
      return isVerdict(x.verdict);
    case 'pending':
      return true;
    case 'output':
      return isStr(x.output);
    default:
      return false;
  }
}
