import { push } from '../shared/intrinsics';
import type { HookMessage } from '../shared/protocol';
import type { GuardedFormNames } from './forms';
import { P, getterIn, methodIn } from './pristine';

/*
 * Reconciliation (spike item 5): tells the engine which tools native WebMCP lists for this
 * document, so it can find tools registered behind the hook's back (a realm the hook never reached,
 * e.g. a sandboxed or srcdoc frame through `window[n]`). On each `toolchange` on this document's
 * modelContext, and once at DOMContentLoaded, the hook sends `reconcile { ownToolNames }`: the names
 * of native getTools() entries whose `window` is this window (the LeakyVault listTools ownership
 * rule). The engine keys the list by the sender's documentId and compares per-tab counts by
 * (origin, name) (Task 13), so a frame realm registering on its parent raises no false alert.
 * Declarative form tools are listed by native too. `guardedFormToolNames` lists the form tools
 * whose submits the hook's guard covers for sure (see ./forms), so the engine can compute native
 * minus seen registrations minus guarded forms; `ownToolCount` is the uncapped count of own tools.
 *
 * The page can dispatch forged `toolchange` events at will. That is harmless: the event only
 * schedules a report, and the report is always re-read from native getTools(). Bursts are debounced
 * (one report per RECONCILE_DELAY_MS at most), so a page firing thousands of events sends one.
 *
 * Pristine rules (as ./register): getTools, addEventListener and the `Tool` getters are captured at
 * installation and applied through Reflect.apply; getTools' promise is consumed with P.promiseThen;
 * the list is read through own descriptors only. Nothing is exposed to the page.
 */


/** At most this many names are listed (`ownToolCount` counts them all; `truncated` says so). */
export const MAX_RECONCILE_TOOLS = 500;
/** Each name is cut to this many characters. */
export const MAX_RECONCILE_NAME_CHARS = 128;
/** Debounce for toolchange bursts. */
export const RECONCILE_DELAY_MS = 50;
/**
 * Safety bound on the entries of the native list looked at (native holds every registered tool, so
 * this is far above any real page); past it the report says `truncated`.
 */
const MAX_SCANNED = 1_000_000;

function ownValue(o: object, key: string): unknown {
  const d = P.getOwnDescriptor(o, key);
  return d === undefined ? undefined : d.value;
}

/**
 * `guardedForms` (from installFormGuard; null when this window has no guard) gives the toolnames of
 * forms whose submits the guard covers for sure; it is read at report time.
 */
export function installReconciler(win: Window, send: (m: HookMessage) => boolean, guardedForms: GuardedFormNames | null = null): void {
  const MC = ownValue(win, 'ModelContext');
  if (typeof MC !== 'function') return;
  const getTools = methodIn(ownValue(MC as object, 'prototype') as object, 'getTools');
  if (getTools === null) return;
  let mc: unknown;
  try {
    mc = (win.document as unknown as { modelContext?: unknown }).modelContext;
  } catch {
    return;
  }
  if (typeof mc !== 'object' || mc === null) return;
  // EventTarget.prototype.addEventListener, resolved now (document_start) through each target's chain.
  const addListener = methodIn(mc, 'addEventListener');
  const addWindowListener = methodIn(win, 'addEventListener');
  if (addListener === null || addWindowListener === null) return;

  // Chrome 158's views are `Tool` platform objects (name, window, origin, ... getters; no `source`).
  const T = ownValue(win, 'Tool');
  const toolProto = typeof T === 'function' ? (ownValue(T, 'prototype') as object) : null;
  const viewName = toolProto === null ? null : getterIn(toolProto, 'name');
  const viewWindow = toolProto === null ? null : getterIn(toolProto, 'window');

  /** Name of a view this window owns, or null. Plain objects (no Tool interface): own data properties. */
  const ownName = (view: unknown): string | null => {
    if (typeof view !== 'object' || view === null) return null;
    let name: unknown;
    let owner: unknown;
    if (viewName !== null && viewWindow !== null) {
      try {
        name = viewName(view);
        owner = viewWindow(view);
      } catch {
        return null; // not a genuine view
      }
      if (owner !== win) return null;
    } else {
      name = ownValue(view, 'name');
      if (ownValue(view, 'window') !== win && ownValue(view, 'source') !== win) return null;
    }
    return typeof name === 'string' ? name : null;
  };

  const report = (list: unknown): void => {
    if (!P.isArray(list)) return;
    const len = ownValue(list as object, 'length');
    const n = typeof len === 'number' ? len : 0;
    const names: string[] = [];
    // Every own tool is counted (the engine compares counts); only the first names are listed.
    let count = 0;
    let truncated = n > MAX_SCANNED;
    for (let i = 0; i < n && i < MAX_SCANNED; i++) {
      const name = ownName(ownValue(list as object, `${i}`));
      if (name === null) continue;
      count++;
      if (names.length >= MAX_RECONCILE_TOOLS) {
        truncated = true;
        continue;
      }
      if (name.length > MAX_RECONCILE_NAME_CHARS) truncated = true;
      push(names, name.length > MAX_RECONCILE_NAME_CHARS ? P.slice(name, 0, MAX_RECONCILE_NAME_CHARS) : name);
    }
    let guarded: string[] = [];
    try {
      if (guardedForms !== null) {
        const g = guardedForms();
        guarded = g.names;
        if (g.truncated) truncated = true;
      }
    } catch {
      // none listed: the engine then treats every form tool as unguarded
      guarded = [];
    }
    try {
      send({ kind: 'reconcile', ownToolNames: names, ownToolCount: count, guardedFormToolNames: guarded, truncated });
    } catch {
      // no channel
    }
  };

  let scheduled = false;
  const run = (): void => {
    scheduled = false;
    try {
      const result = P.apply(getTools, mc, []);
      if (P.isNativePromise(result)) P.promiseThen(result, report, () => undefined);
    } catch {
      // WebMCP disabled for this document (kill switch): nothing to report
    }
  };
  const schedule = (): void => {
    if (scheduled) return;
    scheduled = true;
    P.setTimeout(run, RECONCILE_DELAY_MS);
  };

  P.apply(addListener, mc, ['toolchange' as never, schedule as never, false as never]);
  // Capture on window: added at document_start, it runs before any page listener could stop it.
  P.apply(addWindowListener, win, ['DOMContentLoaded' as never, schedule as never, true as never]);
}
