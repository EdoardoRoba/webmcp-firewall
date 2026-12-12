import { P } from './pristine';

/*
 * Which script registered or called a tool, read from a V8 stack trace.
 *
 * Spike item 3: CDP `WebMCP.toolsAdded.stackTrace` shows the extension's hook as the top frame, so
 * the hook is visible to CDP clients (tamper-evident, not hidden).
 *
 * Runs in the page's MAIN world at call time, so it uses only captures from ./pristine (string
 * methods included). Limits, accepted by the design (inline code counts as first party): any page
 * script can run code without a URL of its own (an injected inline <script>, a string timer, eval
 * with a `sourceURL`), and that code is attributed to the document or to the URL it names. A page
 * that freezes `Error.stackTraceLimit` below STACK_LIMIT makes every capture untrusted
 * (`captureChecked`): the hook reports `stack-tampered` (the tab turns grey), a call then counts as
 * external (full checks) and a registration's script as unknown, which the engine treats as third
 * party for that document.
 */

const ErrorCtor = P.ErrorCtor;
const STACK_LIMIT = 100;

/** The `stack` accessor V8 may put on Error.prototype, captured before any page script ran. */
const protoStackDesc = P.getOwnDescriptor(ErrorCtor.prototype, 'stack');
const protoStackGet = protoStackDesc === undefined ? undefined : protoStackDesc.get;

let capturing = false;
let pagePrepare: unknown = undefined;
let guarded = false;

function readStack(e: Error): unknown {
  const own = P.getOwnDescriptor(e, 'stack');
  if (own !== undefined) return own.get === undefined ? own.value : P.apply(own.get, e, []);
  return protoStackGet === undefined ? undefined : P.apply(protoStackGet, e, []);
}

/** The V8 stack at this point, formatted by V8 itself: a page's Error.prepareStackTrace is not used. */
export function captureStack(): string {
  return capture().stack;
}

/**
 * A capture plus whether it can be trusted: false when the page froze Error.stackTraceLimit
 * below STACK_LIMIT (the capture is cut short) or when the capture lacks the hook's own frame.
 */
export function captureChecked(): { stack: string; tampered: boolean } {
  const c = capture();
  return { stack: c.stack, tampered: c.limited || stackTampered(c.stack) };
}

/** `limited`: the limit in force during the capture was not a data value of at least STACK_LIMIT. */
function capture(): { stack: string; limited: boolean } {
  const saved = P.getOwnDescriptor(ErrorCtor, 'stackTraceLimit');
  let raised: boolean;
  if (saved !== undefined && saved.get === undefined && saved.set === undefined && saved.writable === true) {
    raised = P.defineProperty(ErrorCtor, 'stackTraceLimit', { value: STACK_LIMIT });
  } else {
    raised = P.defineProperty(ErrorCtor, 'stackTraceLimit', { value: STACK_LIMIT, writable: true, enumerable: true, configurable: true });
  }
  const inForce = P.getOwnDescriptor(ErrorCtor, 'stackTraceLimit');
  const limited = !(
    inForce !== undefined &&
    inForce.get === undefined &&
    inForce.set === undefined &&
    typeof inForce.value === 'number' &&
    inForce.value >= STACK_LIMIT
  );
  capturing = true;
  try {
    const e = new ErrorCtor();
    // Own name and message: V8's header line reads them, and Error.prototype's could be page getters.
    P.defineProperty(e, 'name', { value: 'Error', writable: true, enumerable: false, configurable: true });
    P.defineProperty(e, 'message', { value: '', writable: true, enumerable: false, configurable: true });
    const stack = readStack(e);
    return { stack: typeof stack === 'string' ? stack : '', limited };
  } finally {
    capturing = false;
    if (raised) {
      if (saved === undefined) P.deleteProperty(ErrorCtor, 'stackTraceLimit');
      else P.defineProperty(ErrorCtor, 'stackTraceLimit', saved);
    }
  }
}

/**
 * Makes `Error.prepareStackTrace` an own accessor: the page reads back what it assigned and its
 * function formats every stack, except while captureStack() runs. Idempotent.
 */
export function installStackGuard(): void {
  if (guarded) return;
  guarded = true;
  const d = P.getOwnDescriptor(ErrorCtor, 'prepareStackTrace');
  if (d !== undefined) {
    if (d.configurable !== true) return;
    pagePrepare = d.get === undefined ? d.value : P.apply(d.get, ErrorCtor, []);
  }
  P.defineProperty(ErrorCtor, 'prepareStackTrace', {
    configurable: false,
    // Not enumerable: Object.keys(Error) stays as in a browser without the hook.
    enumerable: false,
    get(): unknown {
      return capturing ? undefined : pagePrepare;
    },
    set(v: unknown): void {
      pagePrepare = v;
    },
  });
}

function startsWith(s: string, prefix: string): boolean {
  return prefix !== '' && P.indexOf(s, prefix, 0) === 0;
}

function isDigits(s: string, from: number, to: number): boolean {
  if (from >= to) return false;
  for (let i = from; i < to; i++) {
    const c = s[i] as string;
    if (c < '0' || c > '9') return false;
  }
  return true;
}

/** Index of the '(' that the ')' at `close` closes, or -1. */
function openOf(s: string, close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    const c = s[i];
    if (c === ')') depth++;
    else if (c === '(' && --depth === 0) return i;
  }
  return -1;
}

/** Index of the ')' that closes the '(' at `open`, or -1. */
function closeOf(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    const c = s[i];
    if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

/** Drops one trailing `:<digits>`. */
function dropNumber(s: string): string {
  const colon = P.lastIndexOf(s, ':', s.length);
  return colon >= 0 && isDigits(s, colon + 1, s.length) ? P.slice(s, 0, colon) : s;
}

/**
 * The script URL of a frame location: `url:line:col`, or `eval at f (url:line:col), <anonymous>:1:1`
 * (the URL of the script that ran eval). Null for native and anonymous frames.
 */
function locationUrl(loc: string, depth: number): string | null {
  if (startsWith(loc, 'eval at ')) {
    if (depth > 20) return null;
    const open = P.indexOf(loc, '(', 0);
    if (open < 0) return null;
    const close = closeOf(loc, open);
    return close < 0 ? null : locationUrl(P.slice(loc, open + 1, close), depth + 1);
  }
  const url = dropNumber(dropNumber(loc));
  if (url === '' || url === '<anonymous>' || url === 'native') return null;
  // A URL has a scheme; an absolute path appears under Node (unit tests). `index 0` and the like are not locations.
  if (P.indexOf(url, ':', 0) < 0 && url[0] !== '/') return null;
  return url;
}

interface Frame {
  fn: string;
  url: string | null;
}

/** `    at fn (location)` or `    at location`; null for lines that are not frames. */
function parseFrame(line: string): Frame | null {
  let i = 0;
  while (i < line.length && line[i] === ' ') i++;
  if (P.indexOf(line, 'at ', i) !== i) return null;
  const rest = P.slice(line, i + 3, line.length);
  if (rest[rest.length - 1] !== ')') return { fn: '', url: locationUrl(rest, 0) };
  const open = openOf(rest, rest.length - 1);
  if (open < 0) return null;
  return { fn: P.slice(rest, 0, open), url: locationUrl(P.slice(rest, open + 1, rest.length - 1), 0) };
}

/** `async Object.name [as alias] ` → `name`. */
function bareName(fn: string): string {
  let s = fn;
  let end = s.length;
  while (end > 0 && s[end - 1] === ' ') end--;
  s = P.slice(s, 0, end);
  if (startsWith(s, 'async ')) s = P.slice(s, 6, s.length);
  if (startsWith(s, 'new ')) s = P.slice(s, 4, s.length);
  const alias = P.indexOf(s, ' [as ', 0);
  if (alias >= 0) s = P.slice(s, 0, alias);
  const dot = P.lastIndexOf(s, '.', s.length);
  return dot >= 0 ? P.slice(s, dot + 1, s.length) : s;
}

/** Calls `visit` for each frame, top first, until it returns true. */
function eachFrame(stack: string, visit: (f: Frame) => boolean): void {
  const n = stack.length;
  let pos = 0;
  while (pos <= n) {
    let nl = P.indexOf(stack, '\n', pos);
    if (nl < 0) nl = n;
    const frame = parseFrame(P.slice(stack, pos, nl));
    pos = nl + 1;
    if (frame !== null && visit(frame)) return;
  }
}

/** Directory URL of this file: every frame of the hook bundle starts with it. '' if unknown. */
const OWN_PREFIX = ((): string => {
  try {
    let url: string | null = null;
    eachFrame(captureStack(), (f) => {
      url = f.url;
      return true;
    });
    const u = url as string | null;
    if (u === null) return '';
    const slash = P.lastIndexOf(u, '/', u.length);
    return slash < 0 ? '' : P.slice(u, 0, slash + 1);
  } catch {
    return '';
  }
})();

/** Directory URL of the hook's own files (`chrome-extension://<own id>/` in the bundle); '' if unknown. */
export function ownPrefix(): string {
  return OWN_PREFIX;
}

/**
 * True when `stack` cannot be genuine: a capture always holds the hook's own frame (captureStack
 * itself), so a capture without one means the page froze Error.stackTraceLimit low. Always false
 * if the own prefix is unknown.
 */
export function stackTampered(stack: string): boolean {
  if (OWN_PREFIX === '') return false;
  let own = false;
  eachFrame(stack, (f) => {
    own = f.url !== null && startsWith(f.url, OWN_PREFIX);
    return own;
  });
  return !own;
}

/**
 * First frame URL not starting with `selfPrefix` (nor in the hook's own files); inline frames
 * report the document URL. Null when there is no such frame (only URL-less frames, such as code
 * run through CDP Runtime.evaluate).
 */
export function ownerScript(stack: string, selfPrefix: string): string | null {
  let found: string | null = null;
  eachFrame(stack, (f) => {
    const url = f.url;
    if (url === null || startsWith(url, selfPrefix) || startsWith(url, OWN_PREFIX)) return false;
    found = url;
    return true;
  });
  return found;
}

/** True if a frame of function `name` from the hook's own files is on `stack` (async frames included). */
export function hasOwnFrame(stack: string, name: string): boolean {
  let hit = false;
  eachFrame(stack, (f) => {
    if (f.url === null || !startsWith(f.url, OWN_PREFIX) || bareName(f.fn) !== name) return false;
    hit = true;
    return true;
  });
  return hit;
}

/**
 * True if a frame on `stack` comes from a script of `origin` (`<origin>/...`, inline code of a
 * document of that origin included, or a `blob:<origin>/` URL that origin made). The hook's own
 * files (chrome-extension: URLs) never match a page origin. False for an empty or opaque origin
 * ('null') and for a stack with
 * no URL frames (code run through CDP).
 */
export function hasOriginFrame(stack: string, origin: string): boolean {
  if (origin === '' || origin === 'null') return false;
  const plain = `${origin}/`;
  const blob = `blob:${origin}/`;
  let hit = false;
  eachFrame(stack, (f) => {
    const url = f.url;
    // (The hook's own frames are chrome-extension: URLs, never of a page origin: no skip needed.)
    if (url === null) return false;
    hit = url === origin || startsWith(url, plain) || startsWith(url, blob);
    return hit;
  });
  return hit;
}
