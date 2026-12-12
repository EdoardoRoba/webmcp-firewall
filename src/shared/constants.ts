/** The hook lets a call through if the engine has not answered within this time (reset by each heartbeat). */
export const FAIL_OPEN_MS = 3000;
/** The engine sends a `pending` heartbeat this often while a call is undecided. */
export const HEARTBEAT_MS = 1000;
/** A grey-case approval nobody answers is denied after this time. */
export const APPROVAL_TIMEOUT_MS = 120_000;
/** Blocked calls return this prefix followed by the reason. */
export const BLOCK_PREFIX = 'Blocked by WebMCP Firewall: ';
/** The single reason text for an unanswered approval (engine timeout and hook cap). */
export const TIMEOUT_REASON = 'no answer in 2 minutes';
/** Block reasons when a tab's approval caps are reached (engine.ts), or no approval could be asked. */
export const TOO_MANY_PENDING = 'too many approvals are waiting on this tab';
export const APPROVALS_CANCELLED_REASON = 'approvals on this page were cancelled repeatedly';
export const APPROVALS_CAPPED_REASON = 'this page asked for approval too many times';
export const APPROVALS_RATE_REASON = 'too many approval requests from this tab; try again in a minute';
export const APPROVAL_FAILED_REASON = 'the firewall could not ask for approval';
export const LOG_RETENTION_DAYS_DEFAULT = 30;
/** The audit log keeps at most this many events; the oldest go first. */
export const LOG_MAX_EVENTS = 50_000;
/** Name of the runtime port between the relay and the engine. */
export const PORT_NAME = 'webmcp-firewall';
export const STORAGE_KEYS = {
  settings: 'settings.v1',
  pins: 'pins.v1',
  killSwitch: 'killswitch.v1',
  /** chrome.storage.session */
  lying: 'lying.v1',
  /** chrome.storage.session */
  grants: 'grants.v1',
  /** chrome.storage.session, one entry per tab (`${tabMemory}:${tabId}`): see engine/tab-memory.ts */
  tabMemory: 'tabmem.v1',
} as const;
/** `inactive.detail` the relay sends when its replay lost registrations past its caps. */
export const REPLAY_TRUNCATED_DETAIL = 'replay-truncated';
/** Approvals a tab may cancel (the page stopped waiting) per top navigation; then its asks block with no window. */
export const MAX_CANCELLED_APPROVALS_PER_TAB = 10;
/** Approval windows a tab may open per top navigation, answered ones included; then its asks block with no window. */
export const MAX_APPROVAL_WINDOWS_PER_TAB = 30;
/** Approval windows a tab may open in any 60 s, across top navigations (a self-reloading page). */
export const APPROVAL_WINDOWS_PER_TAB_PER_MINUTE = 20;
export const APPROVAL_RATE_WINDOW_MS = 60_000;
/** Arguments, schemas and outputs nested deeper than this are not copied or inspected (treated as unserialisable). */
export const MAX_INPUT_DEPTH = 256;
/** Arguments, schemas and outputs with more values than this are not copied or inspected (treated as unserialisable). */
export const MAX_INPUT_NODES = 100_000;
/**
 * Of LOG_MAX_EVENTS, page-caused events marked `keep` (warnings a page can cause: the first
 * `firewall_inactive` of each reason, `log-throttled` markers, unanswered approvals) kept at most;
 * the oldest of them go first past it. A person's own actions (`person`) are not counted here.
 */
export const LOG_MAX_PAGE_WARNINGS = 2000;
/**
 * Page-caused kept rows (see LOG_MAX_PAGE_WARNINGS) a tab may log in any KEPT_WINDOW_MS, across
 * navigations and worker restarts; past it they are ordinary page-budget rows. With the per-site
 * rule (one kept `firewall_inactive` per reason and one `log-throttled` per category per site and
 * window), one tab needs at least 2000 / 120 hours (about 16.7 h) to replace the whole kept class.
 */
export const KEPT_ROWS_PER_TAB_PER_HOUR = 120;
export const KEPT_WINDOW_MS = 3_600_000;
/** Sites remembered for the per-site kept rule; the least recently kept go first. */
export const MAX_KEPT_SITES = 500;
/** Of LOG_MAX_EVENTS, a person's own actions (`person`) kept at most; the oldest of them go first past it. */
export const LOG_MAX_PERSON_EVENTS = 10_000;
/**
 * Hook messages are kept under Chrome's extension-message limit (64 MiB of JSON text): arguments
 * whose JSON text is longer than this are sent as unread input (`argsUnserializable`), and an
 * output longer than this is sent as its first MAX_MESSAGE_CHARS characters with `truncated`.
 * Chrome writes a character in at most 6 bytes (as a six-character escape), so 8 Mi characters stay
 * under 48 MiB with room for the message around them. A message over the limit is not delivered.
 */
export const MAX_MESSAGE_CHARS = 8 * 1024 * 1024;
