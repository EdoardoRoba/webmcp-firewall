import { push } from '../shared/intrinsics';
import type { HookMessage } from '../shared/protocol';
import type { GuardedForm, GuardedFormNames } from './forms';
import { P, bare, dict, getterIn, methodIn } from './pristine';

/*
 * Reconciliation (spike item 5): tells the engine which tools native WebMCP lists for this
 * document, so it can find tools registered behind the hook's back (a realm the hook never reached,
 * e.g. a sandboxed or srcdoc frame through `window[n]`). On each `toolchange` on this document's
 * modelContext, and once at DOMContentLoaded, the hook sends `reconcile { ownToolNames }`: the names
 * of native getTools() entries whose `window` is this window (the LeakyVault listTools ownership
 * rule). The engine keys the list by the sender's documentId and compares per-tab counts by
 * (origin, name) (Task 13), so a frame realm registering on its parent raises no false alert.
 * Declarative form tools are listed by native too. `ownToolCount` is the uncapped count of own tools
 * (`truncated`: the name list is incomplete or has cut names). `guardedFormToolNames` lists the form
 * tools whose submits the hook's guard covers for sure (see ./forms), each name at most once and
 * only if native lists that exact (cut) name with the form's exact tooldescription
 * (`guardedTruncated`: the guarded list may be incomplete).
 *
 * Name collisions, checked in Chrome for Testing 158:
 *   - native lists at most one tool per name in a document. An imperative tool wins over a
 *     `<form toolname>` of the same name in either order (form parsed first, or appended after the
 *     imperative registration): getTools() lists only the imperative one, neither registration
 *     fails, and CDP invokeTool runs the imperative execute. Same when the imperative one was
 *     registered unwrapped through a window[n] srcdoc frame realm (its description came through
 *     unstripped, and it ran).
 *   - forms with toolname="" are not exposed; display:none, inert, and DOM-nested forms are.
 *   - the view of a form tool carries no declarative marker; its description is the tooldescription.
 * Rule for the engine (Task 13), per (document, name), with every name cut to 128 characters:
 *     unwrapped(name) = nativeCount(name) - seen(name) - guarded(name), clamped at 0,
 * where nativeCount is how many entries of ownToolNames have that cut name (native lists one tool
 * per full name, so this is 0 or 1 unless two long names share their first 128 characters; when
 * `truncated`, names past the list are unknown, so compare ownToolCount with the count the engine
 * can explain and alert on a surplus),
 * seen(name) is 1 if the hook saw a live registration of that name for that document (an
 * imperative tool the hook wrapped takes the name, so a same-name form cannot be what native
 * lists), and guarded(name) is 1 if the name is in guardedFormToolNames. A decoy form whose
 * description differs from the unwrapped imperative tool's is not credited. Residual: an unwrapped
 * imperative tool that copies a guarded form's name and exact description (the form being
 * shadowed by it) is credited as the guarded form; its calls then run unguarded. `guardedTruncated`
 * only means some guarded forms may be missing (extra unwrapped alerts, never fewer).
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
 * `isOwnDecoy(name, description)` (src/hook/decoys.ts `isListed`): true for a tool that is this
 * hook's own live decoy. Those are left out of the report altogether (not listed, not counted): the
 * engine does not count decoys as the site's tools (an otherwise empty tab stays idle) and credits
 * no registration for them. Only an entry with a held decoy's name, exact description and input
 * schema is left out; a page tool that took over a decoy's name behind the hook's back with other
 * values is reported as usual, and one that copied all three is found by the decoys' ownership
 * verification (decoys.ts), which then calls the returned `schedule` for a fresh report.
 * Returns that schedule function, or null when nothing was installed.
 */
export function installReconciler(
  win: Window,
  send: (m: HookMessage) => boolean,
  guardedForms: GuardedFormNames | null = null,
  isOwnDecoy: ((name: string, description: unknown, schema: () => unknown) => boolean) | null = null,
): (() => void) | null {
  const MC = ownValue(win, 'ModelContext');
  if (typeof MC !== 'function') return null;
  const getTools = methodIn(ownValue(MC as object, 'prototype') as object, 'getTools');
  if (getTools === null) return null;
  let mc: unknown;
  try {
    mc = (win.document as unknown as { modelContext?: unknown }).modelContext;
  } catch {
    return null;
  }
  if (typeof mc !== 'object' || mc === null) return null;
  // EventTarget.prototype.addEventListener, resolved now (document_start) through each target's chain.
  const addListener = methodIn(mc, 'addEventListener');
  const addWindowListener = methodIn(win, 'addEventListener');
  if (addListener === null || addWindowListener === null) return null;

  // Chrome 158's views are `Tool` platform objects (name, window, origin, ... getters; no `source`).
  const T = ownValue(win, 'Tool');
  const toolProto = typeof T === 'function' ? (ownValue(T, 'prototype') as object) : null;
  const viewName = toolProto === null ? null : getterIn(toolProto, 'name');
  const viewWindow = toolProto === null ? null : getterIn(toolProto, 'window');
  const viewDescription = toolProto === null ? null : getterIn(toolProto, 'description');
  const viewSchema = toolProto === null ? null : getterIn(toolProto, 'inputSchema');

  /** Name, description and (lazily) schema of a view this window owns, or null. Plain objects (no Tool interface): own data properties. */
  const ownTool = (view: unknown): { name: string; description: unknown; schema: () => unknown } | null => {
    if (typeof view !== 'object' || view === null) return null;
    let name: unknown;
    let owner: unknown;
    let description: unknown;
    if (viewName !== null && viewWindow !== null) {
      try {
        name = viewName(view);
        owner = viewWindow(view);
        description = viewDescription === null ? undefined : viewDescription(view);
      } catch {
        return null; // not a genuine view
      }
      if (owner !== win) return null;
    } else {
      name = ownValue(view, 'name');
      description = ownValue(view, 'description');
      if (ownValue(view, 'window') !== win && ownValue(view, 'source') !== win) return null;
    }
    const schema = (): unknown => (viewSchema !== null && viewName !== null ? viewSchema(view) : ownValue(view, 'inputSchema'));
    return typeof name === 'string' ? bare({ name, description, schema }) : null;
  };

  const report = (list: unknown): void => {
    if (!P.isArray(list)) return;
    const len = ownValue(list as object, 'length');
    const n = typeof len === 'number' ? len : 0;
    const names: string[] = [];
    /** Cut name → native description of every own tool (for matching guarded forms). */
    const nativeDescription = dict<unknown>();
    // Every own tool is counted (the engine compares counts); only the first names are listed.
    let count = 0;
    let truncated = n > MAX_SCANNED;
    for (let i = 0; i < n && i < MAX_SCANNED; i++) {
      const tool = ownTool(ownValue(list as object, `${i}`));
      if (tool === null) continue;
      const name = tool.name;
      if (isOwnDecoy !== null) {
        let own = false;
        try {
          own = isOwnDecoy(name, tool.description, tool.schema) === true;
        } catch {
          // reported as a tool
        }
        if (own) continue;
      }
      count++;
      const key = name.length > MAX_RECONCILE_NAME_CHARS ? P.slice(name, 0, MAX_RECONCILE_NAME_CHARS) : name;
      if (P.getOwnDescriptor(nativeDescription, key) === undefined) nativeDescription[key] = tool.description;
      if (names.length >= MAX_RECONCILE_TOOLS) {
        truncated = true;
        continue;
      }
      if (name.length > MAX_RECONCILE_NAME_CHARS) truncated = true;
      push(names, name.length > MAX_RECONCILE_NAME_CHARS ? P.slice(name, 0, MAX_RECONCILE_NAME_CHARS) : name);
    }
    // A guarded form counts only if native lists its exact (cut) name with its exact description,
    // once per name: a decoy form (a name native does not list, or one taken by an imperative tool
    // with another description) cannot cancel out a tool registered behind the hook's back.
    const guarded: string[] = [];
    let guardedTruncated = false;
    try {
      if (guardedForms !== null) {
        const g = guardedForms();
        if (g.truncated) guardedTruncated = true;
        const listed = dict<true>();
        const forms = g.forms;
        const m = forms.length;
        for (let i = 0; i < m; i++) {
          const f = forms[i] as GuardedForm;
          if (listed[f.name] === true) continue;
          const d = P.getOwnDescriptor(nativeDescription, f.name);
          if (d === undefined || d.value !== f.description) continue;
          if (guarded.length >= MAX_RECONCILE_TOOLS) {
            guardedTruncated = true;
            break;
          }
          listed[f.name] = true;
          push(guarded, f.name);
        }
      }
    } catch {
      // none listed: the engine then treats every form tool as unguarded
      guardedTruncated = true;
    }
    try {
      send({ kind: 'reconcile', ownToolNames: names, ownToolCount: count, guardedFormToolNames: guarded, guardedTruncated, truncated });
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
  return schedule;
}
