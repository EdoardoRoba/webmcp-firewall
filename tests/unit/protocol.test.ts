import { isHookMessage, type HookMessage } from '../../src/shared/protocol';

const tool = { name: 'get_balance', title: 'Balance', description: 'Reads the balance', inputSchema: {}, annotations: null };

const good: HookMessage[] = [
  { kind: 'register', regId: 'r1', tool, stripped: [], script: null, ok: true },
  { kind: 'register', regId: 'r1', tool, stripped: ['x'], script: 'https://a.test/s.js', ok: false, error: 'boom' },
  { kind: 'unregister', regId: 'r1' },
  { kind: 'call', callId: 'c1', regId: 'r1', args: { a: 1 }, caller: 'external', callerScript: null },
  { kind: 'call', callId: 'c1', regId: 'r1', args: undefined, caller: 'page', callerScript: 'https://a.test/s.js' },
  { kind: 'call', callId: 'c1', regId: 'r1', args: null, caller: 'external', callerScript: null, argsUnserializable: true },
  { kind: 'register', regId: 'r1', tool: { ...tool, inputSchema: null }, stripped: [], script: null, ok: true, schemaUnserializable: true },
  { kind: 'cancel', callId: 'c1' },
  { kind: 'register', regId: 'r1', tool, stripped: [], script: 'chrome-extension://other/x.js', ok: true, scriptForeignExtension: true },
  { kind: 'result', callId: 'c1', output: 'ok', threw: false },
  { kind: 'side-effect', regId: 'r1', callId: 'c1', effect: 'fetch', ambiguous: false },
  { kind: 'form-submit', callId: 'c1', toolName: 'f', toolDescription: '', agentInvoked: true, hidden: null, autosubmit: false, fieldNames: ['a'], truncated: false },
  { kind: 'form-submit', callId: 'c1', toolName: 'f', toolDescription: '', agentInvoked: true, hidden: 'off-screen', autosubmit: true, fieldNames: [], truncated: true },
  { kind: 'reconcile', ownToolNames: ['get_balance'], ownToolCount: 1, guardedFormToolNames: [], guardedTruncated: false, truncated: false },
  { kind: 'reconcile', ownToolNames: ['f'], ownToolCount: 501, guardedFormToolNames: ['f'], guardedTruncated: true, truncated: true },
  { kind: 'inactive', reason: 'channel' },
  { kind: 'inactive', reason: 'hook-error', detail: 'x' },
  { kind: 'inactive', reason: 'stack-tampered', detail: 'executeTool' },
];

const bad: unknown[] = [
  null,
  'register',
  {},
  { kind: 'nope' },
  { kind: 'unregister' },
  { kind: 'register', regId: 'r1', tool: { ...tool, annotations: 'x' }, stripped: [], script: null, ok: true },
  { kind: 'register', regId: 'r1', tool, stripped: [1], script: null, ok: true },
  { kind: 'call', callId: 'c1', regId: 'r1', args: {}, caller: 'page-first-party', callerScript: null },
  { kind: 'call', callId: 'c1', regId: 'r1', args: null, caller: 'external', callerScript: null, argsUnserializable: 'yes' },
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
  { kind: 'inactive', reason: 'other' },
  { kind: 'inactive', reason: 'timeout', detail: 5 },
];

test.each(good)('accepts %o', (m) => expect(isHookMessage(m)).toBe(true));
test.each(bad)('rejects %o', (m) => expect(isHookMessage(m)).toBe(false));
