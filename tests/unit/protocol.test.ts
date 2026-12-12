import { isDecidedBy } from '../../src/hook/verdict-client';
import { DECIDED_BY, isEngineMessage, isHookMessage, type HookMessage } from '../../src/shared/protocol';
import type { DecidedBy } from '../../src/shared/types';

const tool = { name: 'get_balance', title: 'Balance', description: 'Reads the balance', inputSchema: {}, annotations: null };

const good: HookMessage[] = [
  { kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: true },
  { kind: 'register', regId: 'r1', tool, stripped: ['x'], script: 'https://a.test/s.js', ok: false, error: 'boom' },
  { kind: 'unregister', regId: 'r1' },
  { kind: 'call', callId: 'c1', regId: 'r1', name: 'get_balance', args: { a: 1 }, caller: 'external', callerScript: null },
  { kind: 'call', callId: 'c1', regId: 'r1', name: 'get_balance', args: undefined, caller: 'page', callerScript: 'https://a.test/s.js' },
  { kind: 'call', callId: 'c1', regId: 'r1', name: 'get_balance', args: null, caller: 'external', callerScript: null, argsUnserializable: true },
  { kind: 'register', regId: 'r1', tool: { ...tool, inputSchema: null }, stripped: [], script: null, ok: true, schemaUnserializable: true },
  { kind: 'cancel', callId: 'c1' },
  { kind: 'register', regId: 'r1', tool, stripped: [], script: 'chrome-extension://other/x.js', ok: true, scriptForeignExtension: true },
  { kind: 'result', callId: 'c1', output: 'ok', threw: false },
  { kind: 'result', callId: 'c1', output: 'head', threw: false, truncated: true },
  { kind: 'side-effect', regId: 'r1', callId: 'c1', effect: 'fetch', ambiguous: false },
  { kind: 'form-submit', callId: 'c1', toolName: 'f', toolDescription: '', agentInvoked: true, hidden: null, autosubmit: false, fieldNames: ['a'], truncated: false },
  { kind: 'form-submit', callId: 'c1', toolName: 'f', toolDescription: '', agentInvoked: true, hidden: 'off-screen', autosubmit: true, fieldNames: [], truncated: true },
  { kind: 'reconcile', ownToolNames: ['get_balance'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false },
  { kind: 'reconcile', ownToolNames: ['f'], ownToolCount: 501, guardedFormToolNames: ['f'], guardedTruncated: true, truncated: true },
  { kind: 'inactive', reason: 'channel' },
  { kind: 'inactive', reason: 'hook-error', detail: 'x' },
  { kind: 'inactive', reason: 'stack-tampered', detail: 'executeTool' },
  { kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: true, replayed: true },
  { kind: 'reconcile', ownToolNames: [], ownToolCount: 0, guardedFormToolNames: [], guardedTruncated: false, truncated: false, replayed: true },
];

const bad: unknown[] = [
  null,
  'register',
  {},
  { kind: 'nope' },
  { kind: 'unregister' },
  { kind: 'register', regId: 'r1', tool: { ...tool, annotations: 'x' }, stripped: [], script: null, ok: true },
  { kind: 'register', regId: 'r1', tool, stripped: [1], script: null, ok: true },
  { kind: 'call', callId: 'c1', regId: 'r1', name: 'get_balance', args: {}, caller: 'page-first-party', callerScript: null },
  { kind: 'call', callId: 'c1', regId: 'r1', name: 'get_balance', args: null, caller: 'external', callerScript: null, argsUnserializable: 'yes' },
  { kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: true, schemaUnserializable: 1 },
  { kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: true, scriptForeignExtension: 'yes' },
  { kind: 'side-effect', regId: 'r1', callId: 'c1', effect: 'ws', ambiguous: false },
  { kind: 'form-submit', callId: 'c1', toolName: 'f', toolDescription: '', agentInvoked: true, hidden: 3, autosubmit: false, fieldNames: [], truncated: false },
  { kind: 'form-submit', callId: 'c1', toolName: 'f', toolDescription: '', agentInvoked: true, hidden: null, autosubmit: false, fieldNames: [] },
  { kind: 'form-submit', callId: 'c1', toolName: 'f', toolDescription: '', agentInvoked: true, hidden: null, autosubmit: false, fieldNames: [], truncated: 'no' },
  { kind: 'reconcile', ownToolNames: 'get_balance', ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false },
  { kind: 'reconcile', ownToolNames: [], ownToolCount: 0, truncated: false },
  { kind: 'reconcile', ownToolNames: [], ownToolCount: 0, guardedFormToolNames: 'f', guardedTruncated: false, truncated: false },
  { kind: 'reconcile', ownToolNames: [], ownToolCount: 0, guardedFormToolNames: [1], guardedTruncated: false, truncated: false },
  { kind: 'reconcile', ownToolNames: ['get_balance'] },
  { kind: 'reconcile', ownToolNames: [], ownToolCount: 0, guardedFormToolNames: [], truncated: false },
  { kind: 'reconcile', ownToolNames: [], ownToolCount: 0, guardedFormToolNames: [], guardedTruncated: 'no', truncated: false },
  { kind: 'reconcile', ownToolNames: [], ownToolCount: -1, guardedFormToolNames: [], guardedTruncated: false, truncated: false },
  { kind: 'reconcile', ownToolNames: [], ownToolCount: 1.5, guardedFormToolNames: [], guardedTruncated: false, truncated: false },
  { kind: 'reconcile', ownToolNames: [], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: 0 },
  { kind: 'call', callId: 'c1', regId: 'r1', args: {}, caller: 'external', callerScript: null },
  { kind: 'call', callId: 'c1', regId: 'r1', name: 5, args: {}, caller: 'external', callerScript: null },
  { kind: 'call', callId: 'c1', regId: 'r1', name: 'x', args: {}, caller: 'external', callerScript: 5 },
  { kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: true, replayed: 'yes' },
  { kind: 'register', regId: 'r1', tool: { ...tool, name: 5 }, stripped: [], script: null, ok: true },
  { kind: 'register', regId: 'r1', tool: { ...tool, description: null }, stripped: [], script: null, ok: true },
  { kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: 'true' },
  { kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: false, error: 3 },
  { kind: 'result', callId: 'c1', output: 'x', threw: 'no' },
  { kind: 'result', callId: 'c1', output: 'x', threw: false, truncated: 'yes' },
  { kind: 'side-effect', regId: 'r1', callId: 'c1', effect: 'fetch', ambiguous: 'no' },
  { kind: 'reconcile', ownToolNames: [], ownToolCount: 0, guardedFormToolNames: [], guardedTruncated: false, truncated: false, replayed: 1 },
  { kind: 'inactive', reason: 'other' },
  { kind: 'inactive', reason: 'timeout', detail: 5 },
];

test.each(good)('accepts %o', (m) => expect(isHookMessage(m)).toBe(true));
test.each(bad)('rejects %o', (m) => expect(isHookMessage(m)).toBe(false));

test('a hook cannot report engine-error (the fail-open history counts only the engine\'s own)', () => {
  expect(isHookMessage({ kind: 'inactive', reason: 'engine-error' })).toBe(false);
  expect(isHookMessage({ kind: 'inactive', reason: 'engine-error', detail: 'approvals-capped' })).toBe(false);
  expect(isHookMessage({ kind: 'inactive', reason: 'engine-error', detail: 'unknown-registration', replayed: true })).toBe(false);
});

describe('decidedBy guards', () => {
  /** Every DecidedBy value; the Record type fails typecheck when one is added or removed. */
  const ALL: Record<DecidedBy, true> = {
    preset: true,
    'user-rule': true,
    'managed-rule': true,
    'session-grant': true,
    person: true,
    timeout: true,
    'first-party': true,
    'fail-open': true,
    'site-list': true,
    decoy: true,
    policy: true,
  };

  it('isEngineMessage accepts verdicts decided by site-list and decoy', () => {
    for (const decidedBy of ['site-list', 'decoy']) {
      expect(isEngineMessage({ kind: 'verdict', callId: 'c1', verdict: { outcome: 'block', reason: 'r', decidedBy } })).toBe(true);
      expect(isEngineMessage({ kind: 'verdict', callId: 'c1', verdict: { outcome: 'allow', decidedBy } })).toBe(true);
    }
    expect(isEngineMessage({ kind: 'verdict', callId: 'c1', verdict: { outcome: 'block', reason: 'r', decidedBy: 'nobody' } })).toBe(false);
  });

  it('a block decided by the organization policy is accepted (milestone 3, Task 4)', () => {
    expect(isEngineMessage({ kind: 'verdict', callId: 'c1', verdict: { outcome: 'block', reason: 'your organization blocks calls that would need approval', decidedBy: 'policy' } })).toBe(true);
    expect(isDecidedBy('policy')).toBe(true);
  });

  it('the protocol list, the hook switch and the DecidedBy type do not drift apart', () => {
    expect([...DECIDED_BY].sort()).toEqual(Object.keys(ALL).sort());
    for (const v of Object.keys(ALL)) expect(isDecidedBy(v)).toBe(true);
    for (const v of ['nobody', '', 'Preset', 'toString', 'site list']) {
      expect(isDecidedBy(v)).toBe(false);
      expect(DECIDED_BY.includes(v)).toBe(false);
    }
  });
});

describe('Task 15: decoy messages', () => {
  it('config message accepted without callId', () => {
    expect(isEngineMessage({ kind: 'config', decoys: true })).toBe(true);
    expect(isEngineMessage({ kind: 'config', decoys: false })).toBe(true);
    expect(isEngineMessage({ kind: 'config' })).toBe(false);
    expect(isEngineMessage({ kind: 'config', decoys: 'yes' })).toBe(false);
  });

  it('register with decoy accepted', () => {
    expect(isHookMessage({ kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: true, decoy: true })).toBe(true);
    expect(isHookMessage({ kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: true, decoy: false })).toBe(true);
    expect(isHookMessage({ kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: true, decoy: 1 })).toBe(false);
  });
});
