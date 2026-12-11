import { APPROVAL_TIMEOUT_MS, BLOCK_PREFIX, FAIL_OPEN_MS, HEARTBEAT_MS, TIMEOUT_REASON } from '../../src/shared/constants';
test('timer constants match the spec', () => {
  expect(FAIL_OPEN_MS).toBe(3000);
  expect(HEARTBEAT_MS).toBeLessThan(FAIL_OPEN_MS);
  expect(APPROVAL_TIMEOUT_MS).toBe(120_000);
  expect(BLOCK_PREFIX).toBe('Blocked by WebMCP Firewall: ');
  expect(TIMEOUT_REASON).toBe('no answer in 2 minutes');
});
