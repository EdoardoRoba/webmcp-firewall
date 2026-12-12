import { types } from 'node:util';

/*
 * The extension runs in Chrome, which has `Error.isError` (since Chrome 134); Node has it only
 * from 24, and the project supports Node 22 for its tooling. On a Node without it, the tests get
 * Node's own brand check, which answers the same: true for a genuine Error object of any realm or
 * subclass, false for a Proxy or an object that only inherits from Error.prototype. It is defined
 * like the built-in (writable, configurable, not enumerable) and only when missing.
 */
if (typeof (Error as { isError?: unknown }).isError !== 'function') {
  const isError = (value: unknown): boolean => types.isNativeError(value);
  Object.defineProperty(Error, 'isError', { value: isError, writable: true, configurable: true, enumerable: false });
}
