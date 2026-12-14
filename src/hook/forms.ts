import { BLOCK_PREFIX } from '../shared/constants';
import { push } from '../shared/intrinsics';
import type { HookMessage } from '../shared/protocol';
import type { InactiveReason } from '../shared/types';
import { P, bare, dict, getterIn, methodIn, newPromise, wrapNative } from './pristine';
import type { ClientResult, VerdictClient } from './verdict-client';

/*
 * Declarative (form) tools: the guard for agent-invoked submits, and the hidden-form check.
 *
 * Spike item 6. A window capture `submit` listener sees `agentInvoked: true` on an agent's submit.
 * The guard cancels it (preventDefault + stopImmediatePropagation), hands the browser a hook-made
 * promise through `respondWith`, asks the engine through the same VerdictClient.request as tool
 * calls, and then either submits with the pristine HTMLFormElement.prototype.submit (allow,
 * fail-open) or resolves with the block string and resets the form (block). For an autosubmit
 * navigation the agent's result is `[]`, not ''. Known limit (docs/limits.md): the page's own `submit`
 * listeners never run for an agent-invoked submit, so a form that relies on a JS handler
 * navigates through the pristine submit() on allow instead.
 *
 * Why the guard runs first. It is added at document_start, before any page script, as a capture
 * listener on window: window is the first node of the capture path and listeners of one node run
 * in the order they were added, so no page listener for this event runs before it. It then stops
 * propagation (no page listener runs at all) and cancels the default, which nothing can undo
 * (`returnValue = true` does not clear the canceled flag). The page holds no reference to the
 * listener, so it cannot remove it.
 *
 * Forged events. The guard acts only on events the browser fired (`isTrusted`, read through the
 * event's own non-configurable accessor, which no page can redefine) whose `agentInvoked` is true by
 * the native getter captured at installation. A synthetic SubmitEvent, or one whose agentInvoked was
 * forged with defineProperty or a subclass, is left untouched: the page's listeners run, and the
 * hook never submits or resets a form for it.
 *
 * Pristine rules (as ./register): every built-in used at call time is captured at installation from
 * `win`'s own prototypes and applied through the captured Reflect.apply; no live method or getter
 * lookups, no iteration protocols, arrays grown only with defineProperty. Captured methods applied
 * to the form are immune to DOM clobbering (a control named "submit" shadows `form.submit`, not the
 * captured prototype method). Verdicts are consumed only through P.promiseThen, never awaited; the
 * promise given to respondWith is a pristine newPromise. Page code (formdata/reset listeners run by
 * submit()/reset()) runs only in promise callbacks, never inside a channel listener.
 *
 * Shadow DOM (verified in Chrome for Testing 158): native getTools() lists `<form toolname>` inside
 * an open shadow root, a closed one, and a declarative `<template shadowrootmode>` root, and an
 * agent's submit of such a form never reaches window (`submit` is not composed). So the same
 * listener is also added, as a capture listener, to every shadow root:
 *   - roots made with Element.prototype.attachShadow (open or closed, any depth, custom elements
 *     included): attachShadow is wrapped, and the listener goes on before the page gets the root,
 *     so it is that root's first listener;
 *   - open declarative roots (parser, setHTMLUnsafe, parseHTMLUnsafe): found by a bounded scan of
 *     the document and its open roots at DOMContentLoaded and after each `toolchange` (debounced).
 *     A realm patched through the parent (`realm: 'child'`, frames.ts childRealmPatcher) gets the
 *     DOMContentLoaded scan only: its document.modelContext is never read, so no `toolchange`.
 *     Such a root may already carry page listeners that run before the guard's. Timing gaps: an
 *     open declarative root has no guard until DOMContentLoaded + SHADOW_SCAN_DELAY_MS, nor for
 *     SHADOW_SCAN_DELAY_MS after the toolchange that follows its insertion. A submit the page's
 *     own root listener already cancelled is left alone and reported (`inactive` hook-error with
 *     detail `form-raced:<toolName>`).
 *
 * respondWith (checked in Chrome 158, no extension): it throws InvalidStateError ("you must first
 * call preventDefault") when called before preventDefault, and on a submit that is not
 * agent-invoked; a second call does not throw, and the last call made during the dispatch wins.
 * The guard calls it only for a trusted agent-invoked submit, right after its own preventDefault
 * and stopImmediatePropagation, as the first listener on window or on a root guarded at creation,
 * so on those paths it does not throw. If it ever does, the guard reports `inactive` hook-error
 * with detail `form-respondwith:<toolName>` and does not submit; the default is already cancelled,
 * so unless something else answered, that agent submit is lost (fail closed, reported).
 * Not covered: closed declarative roots (no JS route to them except the custom element's own
 * ElementInternals); roots created by cloneNode/importNode of a host whose root is clonable (no
 * attachShadow call; open ones are picked up by the scan, closed ones never); roots attached from
 * an unpatched realm's attachShadow (e.g. one reached through window[n]); open declarative roots in
 * which the page's own listener answers first; any root past the scan bound (MAX_SHADOW_SCAN
 * elements). Reconciliation separates the two kinds: `guardedFormToolNames` (from
 * guardedFormToolNames() below) lists only forms in the document and in roots guarded at their
 * creation, so a form tool anywhere else is native but neither seen nor guarded, and the engine
 * reports it as unwrapped.
 *
 * Tool views carry no declarative marker (checked in Chrome 158: a form tool's view has the same
 * name/description/title/window/origin/inputSchema/annotations getters as an imperative one,
 * inputSchema built from the controls), so the hook lists guarded forms itself.
 *
 * Promise adoption (verified in Chrome 158): the browser adopts the promise given to respondWith
 * (and an execute's return value) without calling Promise.prototype.then, so a page that replaced
 * it cannot substitute its own text for the block string (`thenCalls 0`, the agent read the block).
 *
 * Fail open: an engine that does not answer (timer or channel) gets `inactive` + `cancel` and the
 * form is submitted as on allow; an internal error does the same with `inactive: hook-error`. Reads
 * of page-controlled data (attributes, control names, styles) are native and cannot throw on a real
 * form; the hidden check is wrapped and counts as "not hidden" if it fails, never as a hook error.
 */

type Fn = (...a: never[]) => unknown;
type Getter = (self: unknown) => unknown;

/** At most this many distinct control names are reported (the engine re-validates). */
export const MAX_FIELD_NAMES = 200;
/** Tool and control names are cut to this many characters. */
export const MAX_NAME_CHARS = 128;
/** The tooldescription attribute is cut to this many characters. */
export const MAX_DESCRIPTION_CHARS = 1_000_000;
/** At most this many controls are looked at when collecting names (bounded work on huge forms). */
const MAX_CONTROLS_SCANNED = 10_000;
/** At most this many ancestors are styled when looking for display:none and opacity. */
const MAX_ANCESTORS = 1024;
/** Below this combined opacity (form and its ancestors) the form counts as transparent. */
const MIN_OPACITY = 0.05;
/** Delay between answering a blocked submit and resetting the form. */
const RESET_DELAY_MS = 0;
/** At most this many roots guarded at creation are remembered for guardedFormToolNames (past it: truncated). */
const MAX_REGISTERED_ROOTS = 10_000;
/** At most this many forms are looked at by guardedFormToolNames. */
const MAX_GUARDED_FORM_SCAN = 50_000;
/** At most this many elements are looked at per scan for open declarative shadow roots. */
const MAX_SHADOW_SCAN = 50_000;
/** Debounce for the shadow-root scan after toolchange bursts. */
const SHADOW_SCAN_DELAY_MS = 50;
/** A form box narrower or shorter than this (CSS px) counts as zero-size. */
const MIN_SIZE_PX = 2;

const WeakRefCtor = typeof WeakRef === 'function' ? WeakRef : null;
const weakRefDeref = WeakRefCtor === null ? null : WeakRefCtor.prototype.deref;
const WeakMapCtor = WeakMap;
const weakGet = WeakMapCtor.prototype.get;
const weakSet = WeakMapCtor.prototype.set;

/** The built-ins of one window the hidden-form check uses, captured from that window's prototypes. */
interface Natives {
  getComputedStyle: Fn | null;
  getPropertyValue: Fn | null;
  parentElement: Getter | null;
  getRootNode: Fn | null;
  shadowHost: Getter | null;
  shadowElementFromPoint: Fn | null;
  ownerDocument: Getter | null;
  documentElement: Getter | null;
  contains: Fn | null;
  elementFromPoint: Fn | null;
  checkVisibility: Fn | null;
  boundingRect: Fn | null;
  rectLeft: Getter | null;
  rectTop: Getter | null;
  rectWidth: Getter | null;
  rectHeight: Getter | null;
  scrollWidth: Getter | null;
  scrollHeight: Getter | null;
  innerWidth: Getter | null;
  innerHeight: Getter | null;
  scrollX: Getter | null;
  scrollY: Getter | null;
}

const nativesByWindow = new WeakMapCtor<object, Natives>();

function protoOf(win: Window, name: string): object | null {
  const d = P.getOwnDescriptor(win, name);
  const ctor = d === undefined ? undefined : d.value;
  if (typeof ctor !== 'function') return null;
  const pd = P.getOwnDescriptor(ctor as object, 'prototype');
  const proto = pd === undefined ? undefined : pd.value;
  return typeof proto === 'object' && proto !== null ? proto : null;
}

/** Captured once per window, at installation (document_start) for the hook's own windows. */
function natives(win: Window): Natives {
  const cached = P.apply(weakGet as Fn, nativesByWindow, [win]) as Natives | undefined;
  if (cached !== undefined) return cached;
  const element = protoOf(win, 'Element');
  const node = protoOf(win, 'Node');
  const doc = protoOf(win, 'Document');
  const rect = protoOf(win, 'DOMRectReadOnly');
  const n: Natives = bare({
    getComputedStyle: methodIn(win, 'getComputedStyle'),
    getPropertyValue: methodIn(protoOf(win, 'CSSStyleDeclaration'), 'getPropertyValue'),
    parentElement: getterIn(node, 'parentElement'),
    getRootNode: methodIn(node, 'getRootNode'),
    shadowHost: getterIn(protoOf(win, 'ShadowRoot'), 'host'),
    shadowElementFromPoint: methodIn(protoOf(win, 'ShadowRoot'), 'elementFromPoint'),
    ownerDocument: getterIn(node, 'ownerDocument'),
    documentElement: getterIn(doc, 'documentElement'),
    contains: methodIn(node, 'contains'),
    elementFromPoint: methodIn(doc, 'elementFromPoint'),
    checkVisibility: methodIn(element, 'checkVisibility'),
    boundingRect: methodIn(element, 'getBoundingClientRect'),
    rectLeft: getterIn(rect, 'left'),
    rectTop: getterIn(rect, 'top'),
    rectWidth: getterIn(rect, 'width'),
    rectHeight: getterIn(rect, 'height'),
    scrollWidth: getterIn(element, 'scrollWidth'),
    scrollHeight: getterIn(element, 'scrollHeight'),
    // Own accessors of the global in Chrome ([Replaceable]: the page can replace the property, not this getter).
    innerWidth: getterIn(win, 'innerWidth'),
    innerHeight: getterIn(win, 'innerHeight'),
    scrollX: getterIn(win, 'scrollX'),
    scrollY: getterIn(win, 'scrollY'),
  });
  P.apply(weakSet as Fn, nativesByWindow, [win, n]);
  return n;
}

/** A number from a captured getter; without one (jsdom data properties, plain rects) the own data value. */
function num(get: Getter | null, self: unknown, key: string): number {
  let v: unknown;
  try {
    if (get !== null) v = get(self);
  } catch {
    v = undefined; // not a DOMRect (jsdom returns plain objects)
  }
  if (v === undefined && typeof self === 'object' && self !== null) {
    const d = P.getOwnDescriptor(self, key);
    v = d === undefined ? undefined : d.value;
  }
  return typeof v === 'number' ? v : 0;
}

function styleOf(n: Natives, win: Window, el: unknown, name: string): string {
  if (n.getComputedStyle === null || n.getPropertyValue === null) return '';
  const style = P.apply(n.getComputedStyle, win, [el as never]);
  const v = P.apply(n.getPropertyValue, style, [name as never]);
  return typeof v === 'string' ? v : '';
}

/** The shadow root `el` is in, or null when it is in a document (brand-checked through the captured host getter). */
function shadowRootOf(n: Natives, el: unknown): unknown {
  if (n.getRootNode === null || n.shadowHost === null) return null;
  const root = P.apply(n.getRootNode, el, []);
  try {
    n.shadowHost(root);
    return root;
  } catch {
    return null; // a document (or a detached tree)
  }
}

/** The parent element, crossing from the top of a shadow tree to its host. */
function flatParent(n: Natives, el: unknown): unknown {
  const parent = n.parentElement === null ? null : n.parentElement(el);
  if (parent !== null) return parent;
  const root = shadowRootOf(n, el);
  return root === null || n.shadowHost === null ? null : n.shadowHost(root);
}

/** A CSS opacity value as computed; anything unparsable (or empty, as in jsdom) is 1. */
function opacityValue(s: string): number {
  if (s === '') return 1;
  const v = +s;
  return v === v ? v : 1; // NaN check without a global
}

/**
 * Why `form` counts as hidden from a person, or null. Checks, in order: 'display-none' (the form or
 * an ancestor, or checkVisibility() false), 'visibility-hidden', 'zero-size', 'transparent' (combined
 * opacity of the form and its ancestors), 'off-screen' (box entirely outside the document's
 * scrollable area, at least the viewport), 'covered' (the element at the box centre is neither the
 * form nor inside it; only when the centre is in the viewport). Uses only built-ins captured from
 * `win` (at installation for the hook's windows), so page patches to getComputedStyle,
 * getBoundingClientRect, elementFromPoint and friends change nothing.
 *
 * What a page can still do to make a hidden form look visible (all CSS or layout the checks do not
 * model): clip-path / clip / mask / filter:opacity(0); an ancestor with overflow:hidden and a small
 * box (the form's own box stays large); an overlay with pointer-events:none (elementFromPoint skips
 * it) or one that covers everything but the box centre; a scrolled-away or off-viewport box that is
 * still inside the scrollable area; text the same colour as the background, tiny fonts, or
 * individually hidden controls in a visible form box; z-ordering against a frame of its own; and
 * hiding the whole frame from its parent document (this check sees only the form's own document).
 * Also: a position:fixed form placed above the viewport on a scrolled page (its document
 * coordinates land inside the scrolled-past area, so it is not off-screen, and its centre is not in
 * the viewport, so it is not checked for cover); a huge box with only a sliver on screen whose
 * centre lies outside the viewport (no cover check, not off-screen); and transform: scale() down
 * to just above MIN_SIZE_PX. getBoundingClientRect reflects transforms, so a scale that takes the
 * box below MIN_SIZE_PX is caught as zero-size, but a 3 x 3 px box is not (any small threshold can
 * be met from just above).
 */
export function formHiddenReason(form: HTMLFormElement, win: Window): string | null {
  const n = natives(win);
  let opacity = 1;
  let el: unknown = form;
  for (let depth = 0; el !== null && el !== undefined && depth < MAX_ANCESTORS; depth++) {
    if (styleOf(n, win, el, 'display') === 'none') return 'display-none';
    opacity *= opacityValue(styleOf(n, win, el, 'opacity'));
    el = flatParent(n, el);
  }
  // Also catches content-visibility:hidden ancestors and a display:none chain deeper than MAX_ANCESTORS.
  if (n.checkVisibility !== null && P.apply(n.checkVisibility, form, []) === false) return 'display-none';
  const visibility = styleOf(n, win, form, 'visibility');
  if (visibility === 'hidden' || visibility === 'collapse') return 'visibility-hidden';

  if (n.boundingRect === null) return opacity < MIN_OPACITY ? 'transparent' : null;
  const r = P.apply(n.boundingRect, form, []);
  const left = num(n.rectLeft, r, 'left');
  const top = num(n.rectTop, r, 'top');
  const width = num(n.rectWidth, r, 'width');
  const height = num(n.rectHeight, r, 'height');
  if (width < MIN_SIZE_PX || height < MIN_SIZE_PX) return 'zero-size';
  if (opacity < MIN_OPACITY) return 'transparent';

  const viewW = num(n.innerWidth, win, 'innerWidth');
  const viewH = num(n.innerHeight, win, 'innerHeight');
  const doc = n.ownerDocument === null ? null : n.ownerDocument(form);
  const root = doc === null || n.documentElement === null ? null : n.documentElement(doc);
  const scrollW = root === null ? 0 : num(n.scrollWidth, root, 'scrollWidth');
  const scrollH = root === null ? 0 : num(n.scrollHeight, root, 'scrollHeight');
  // Document coordinates; the scrollable area is never smaller than the viewport.
  const docLeft = left + num(n.scrollX, win, 'scrollX');
  const docTop = top + num(n.scrollY, win, 'scrollY');
  const areaW = scrollW > viewW ? scrollW : viewW;
  const areaH = scrollH > viewH ? scrollH : viewH;
  if (docLeft + width <= 0 || docTop + height <= 0 || docLeft >= areaW || docTop >= areaH) return 'off-screen';

  const cx = left + width / 2;
  const cy = top + height / 2;
  // In a shadow tree, ask its root: the document's answer is retargeted to the host.
  const shadow = shadowRootOf(n, form);
  const hitTest = shadow !== null ? n.shadowElementFromPoint : n.elementFromPoint;
  const hitScope = shadow !== null ? shadow : doc;
  if (hitTest !== null && hitScope !== null && cx >= 0 && cy >= 0 && cx < viewW && cy < viewH) {
    const hit = P.apply(hitTest, hitScope, [cx as never, cy as never]);
    if (hit !== null && hit !== form && (n.contains === null || P.apply(n.contains, form, [hit as never]) !== true)) return 'covered';
  }
  return null;
}

export interface FormGuardDeps {
  client: VerdictClient;
  send(m: HookMessage): boolean;
  ids(): string;
}

function cut(s: string, max: number): string {
  return s.length > max ? P.slice(s, 0, max) : s;
}

/** A connected form the guard covers for sure: its toolname (cut to MAX_NAME_CHARS) and full tooldescription. */
export interface GuardedForm {
  name: string;
  description: string;
}

/**
 * The forms the guard covers for sure (see the header), for the reconcile report; `truncated`: some
 * could not be listed (registry full, scan bound, a cut name). Not deduplicated: the reconciler
 * keeps a name only if native lists it with the same description.
 */
export type GuardedFormNames = () => { forms: GuardedForm[]; truncated: boolean };

/**
 * Adds the guard to `win` (call at document_start, before any page script, so it is the first
 * window capture listener for `submit`). A window without declarative WebMCP (no
 * SubmitEvent.prototype.agentInvoked / respondWith) gets no guard, and null is returned.
 */
export function installFormGuard(win: Window, deps: FormGuardDeps, realm: 'own' | 'child' = 'own'): GuardedFormNames | null {
  const submitEventProto = protoOf(win, 'SubmitEvent');
  const agentInvoked = getterIn(submitEventProto, 'agentInvoked');
  const respondWith = methodIn(submitEventProto, 'respondWith');
  if (agentInvoked === null || respondWith === null) return null;
  const eventProto = protoOf(win, 'Event');
  const formProto = protoOf(win, 'HTMLFormElement');
  const elementProto = protoOf(win, 'Element');
  const collectionProto = protoOf(win, 'HTMLCollection');
  const preventDefault = methodIn(eventProto, 'preventDefault');
  const stopImmediate = methodIn(eventProto, 'stopImmediatePropagation');
  const target = getterIn(eventProto, 'target');
  const defaultPrevented = getterIn(eventProto, 'defaultPrevented');
  const isConnected = getterIn(protoOf(win, 'Node'), 'isConnected');
  const docQuery = methodIn(protoOf(win, 'Document'), 'querySelectorAll');
  const fragmentQuery = methodIn(protoOf(win, 'DocumentFragment'), 'querySelectorAll');
  const nodeListProto = protoOf(win, 'NodeList');
  const nodeListLength = getterIn(nodeListProto, 'length');
  const nodeListItem = methodIn(nodeListProto, 'item');
  const shadowRootOfElement = getterIn(elementProto, 'shadowRoot');
  const submit = methodIn(formProto, 'submit');
  const reset = methodIn(formProto, 'reset');
  const elements = getterIn(formProto, 'elements');
  const getAttribute = methodIn(elementProto, 'getAttribute');
  const hasAttribute = methodIn(elementProto, 'hasAttribute');
  const collectionLength = getterIn(collectionProto, 'length');
  const collectionItem = methodIn(collectionProto, 'item');
  const addListener = methodIn(win, 'addEventListener'); // EventTarget.prototype's, resolved now
  if (
    preventDefault === null ||
    stopImmediate === null ||
    target === null ||
    submit === null ||
    reset === null ||
    elements === null ||
    getAttribute === null ||
    hasAttribute === null ||
    collectionLength === null ||
    collectionItem === null ||
    addListener === null ||
    defaultPrevented === null ||
    isConnected === null ||
    docQuery === null ||
    fragmentQuery === null ||
    nodeListLength === null ||
    nodeListItem === null ||
    shadowRootOfElement === null
  ) {
    return null;
  }
  natives(win); // captured now, before any page script

  const client = deps.client;
  const ids = deps.ids;
  const send = (m: HookMessage): void => {
    try {
      deps.send(m);
    } catch {
      // no channel: the submit fails open by its own path
    }
  };
  const inactive = (reason: InactiveReason, detail?: string): void =>
    send(detail === undefined ? { kind: 'inactive', reason } : { kind: 'inactive', reason, detail });

  /**
   * True only for an event the browser fired. `isTrusted` is a [LegacyUnforgeable] own accessor of
   * every event (non-configurable: no page can redefine it); its getter differs per instance in
   * Chrome, so the event's own one is used, after checking it is still the non-configurable original.
   */
  const trusted = (e: Event): boolean => {
    const d = P.getOwnDescriptor(e, 'isTrusted');
    if (d === undefined || d.configurable !== false || typeof d.get !== 'function') return false;
    return P.apply(d.get as Fn, e, []) === true;
  };

  const attribute = (form: HTMLFormElement, name: string): string | null => {
    const v = P.apply(getAttribute, form, [name as never]);
    return typeof v === 'string' ? v : null;
  };

  /**
   * Distinct names of the form's named controls: the first MAX_FIELD_NAMES, each cut to
   * MAX_NAME_CHARS. `truncated`: a further distinct name exists, a name was cut, or the form has
   * more controls than MAX_CONTROLS_SCANNED.
   */
  const fieldNames = (form: HTMLFormElement): { names: string[]; truncated: boolean } => {
    const names: string[] = [];
    const seen = dict<true>();
    const list = elements(form);
    const len = collectionLength(list);
    const count = typeof len === 'number' ? len : 0;
    let truncated = count > MAX_CONTROLS_SCANNED;
    for (let i = 0; i < count && i < MAX_CONTROLS_SCANNED; i++) {
      const control = P.apply(collectionItem, list, [i as never]);
      if (control === null || control === undefined) continue;
      const raw = P.apply(getAttribute, control, ['name' as never]);
      if (typeof raw !== 'string' || raw === '') continue;
      const name = cut(raw, MAX_NAME_CHARS);
      if (seen[name] === true) continue;
      if (names.length >= MAX_FIELD_NAMES) {
        truncated = true;
        break;
      }
      if (name.length !== raw.length) truncated = true;
      seen[name] = true;
      push(names, name);
    }
    return { names, truncated };
  };

  const describe = (form: HTMLFormElement, callId: string): Extract<HookMessage, { kind: 'form-submit' }> => {
    const name = attribute(form, 'toolname');
    const description = attribute(form, 'tooldescription');
    let hidden: string | null = null;
    try {
      hidden = formHiddenReason(form, win);
    } catch {
      hidden = null; // the check could not run: not reported as hidden
    }
    const fields = fieldNames(form);
    const toolName = name === null ? '' : cut(name, MAX_NAME_CHARS);
    const toolDescription = description === null ? '' : cut(description, MAX_DESCRIPTION_CHARS);
    return {
      kind: 'form-submit',
      callId,
      toolName,
      toolDescription,
      agentInvoked: true,
      hidden,
      autosubmit: P.apply(hasAttribute, form, ['toolautosubmit' as never]) === true,
      fieldNames: fields.names,
      truncated:
        fields.truncated ||
        (name !== null && toolName.length !== name.length) ||
        (description !== null && toolDescription.length !== description.length),
    };
  };

  /** The form's toolname, cut, for an `inactive` detail ('' if absent). */
  const toolNameOf = (form: HTMLFormElement): string => {
    const name = attribute(form, 'toolname');
    return name === null ? '' : cut(name, MAX_NAME_CHARS);
  };

  const onSubmit = (e: Event): void => {
    let form: HTMLFormElement;
    try {
      if (!trusted(e) || agentInvoked(e) !== true) return;
      form = target(e) as HTMLFormElement;
      elements(form); // brand check: throws for anything but a form
    } catch {
      return; // not ours to judge: the event goes on untouched
    }
    // A page listener ran first (an open declarative root found late by the scan) and already
    // handled the submit: leave it alone, never submit or reset, and say so.
    if (defaultPrevented(e) === true) {
      inactive('hook-error', `form-raced:${toolNameOf(form)}`);
      return;
    }

    const { promise, resolve } = newPromise<string>();
    let decided = false;
    /** Set once the block string was handed over: from then on the form is never submitted. */
    let blocked = false;
    let callId = '';

    const allow = (): void => {
      if (blocked) return;
      resolve('');
      try {
        P.apply(submit, form, []);
      } catch {
        // a form that cannot navigate any more (detached): nothing to submit
      }
    };

    const failOpen = (reason: InactiveReason): void => {
      if (decided) return;
      decided = true;
      inactive(reason);
      if (callId !== '') send({ kind: 'cancel', callId });
      allow();
    };

    const onResult = (r: ClientResult): void => {
      if (decided) return;
      try {
        if (r.kind === 'fail-open') {
          failOpen(r.reason);
          return;
        }
        const v = r.verdict;
        decided = true;
        if (v.outcome === 'allow') {
          allow();
          return;
        }
        const text = BLOCK_PREFIX + v.reason;
        blocked = true;
        resolve(text);
        // The agent's values would otherwise stay in the fields for a later click (spike item 6).
        // Reset only after the browser has taken the block string: a reset while the invocation
        // is open cancels it ("Tool execution cancelled by a form reset"), and the agent would get
        // a cancellation instead of the reason (seen in Chrome 158).
        P.setTimeout(() => {
          try {
            P.apply(reset, form, []);
          } catch {
            // nothing to reset
          }
        }, RESET_DELAY_MS);
      } catch {
        decided = false;
        failOpen('hook-error');
      }
    };

    try {
      P.apply(preventDefault, e, []);
      P.apply(stopImmediate, e, []);
      P.apply(respondWith, e, [promise as never]);
    } catch {
      // Not expected on this path (see the header). The form is not submitted from here: if
      // nothing else answered, the agent's submit is lost, which is reported.
      decided = true;
      inactive('hook-error', `form-respondwith:${toolNameOf(form)}`);
      return;
    }

    try {
      callId = ids();
      P.promiseThen(client.request(describe(form, callId)), onResult, () => failOpen('hook-error'));
    } catch {
      // Submitting is deferred until this dispatch has returned (submit() inside a submit dispatch).
      P.queueMicrotask(() => failOpen('hook-error'));
    }
  };

  P.apply(addListener, win, ['submit' as never, onSubmit as never, true as never]);

  // ---- shadow roots (see the header) ------------------------------------------------------------
  /** Adds the guard to a shadow root; the same function and capture flag, so at most once per root. */
  const guardRoot = (root: unknown): void => {
    if (typeof root !== 'object' || root === null) return;
    P.apply(addListener, root, ['submit' as never, onSubmit as never, true as never]);
  };
  /**
   * Roots guarded at creation (first listener for sure), open or closed. Held through WeakRef when
   * the realm has it (a root lives as long as its host), so removed hosts do not leak. Bounded: when
   * full, dead and disconnected entries are dropped; only if it is still full is the new root left
   * out, and `guardedTruncated` is reported from then on.
   *
   * A root keeps its listener when its host is removed and put back, so a pruned root is still
   * guarded. `everGuarded` holds every root guarded at creation and is never pruned (weak, so it
   * does not keep removed hosts alive); `listed` holds those now in createdRoots. Once a prune
   * dropped a root, guardedFormToolNames also walks the open roots of the document (bounded as the
   * scan) and lists those in `everGuarded` but not in `listed` (a root left out of a full registry
   * is in `everGuarded` too, so after a prune it can be listed this way; the list stays truncated).
   * A pruned closed root that is put back is not found (no JS route to it) and is reported as
   * unwrapped; so is any root past the walk's bound, and the list then says it may be incomplete.
   */
  let createdRoots: unknown[] = [];
  let rootsOverflow = false;
  let rootsPruned = false;
  const everGuarded = P.newWeakSet();
  const listed = P.newWeakSet();
  const rootOf = (entry: unknown): unknown => (WeakRefCtor === null ? entry : P.apply(weakRefDeref as Fn, entry, []));
  const pruneRoots = (): void => {
    const kept: unknown[] = [];
    const n = createdRoots.length;
    for (let i = 0; i < n; i++) {
      const entry = createdRoots[i];
      const root = rootOf(entry);
      if (root !== undefined && isConnected(root) === true) push(kept, entry);
      else if (root !== undefined) {
        P.weakSetDelete(listed, root);
        rootsPruned = true;
      }
    }
    createdRoots = kept;
  };
  wrapNative(elementProto, 'attachShadow', 'method', (root) => {
    guardRoot(root);
    if (typeof root !== 'object' || root === null) return;
    P.weakSetAdd(everGuarded, root);
    if (createdRoots.length >= MAX_REGISTERED_ROOTS) pruneRoots();
    if (createdRoots.length >= MAX_REGISTERED_ROOTS) {
      rootsOverflow = true;
      return;
    }
    push(createdRoots, WeakRefCtor === null ? root : new WeakRefCtor(root));
    P.weakSetAdd(listed, root);
  });
  const doc = win.document;

  /**
   * Calls `visit` on every open shadow root in the document (nested ones too), looking at most at
   * MAX_SHADOW_SCAN elements; false if it stopped at that bound.
   */
  const walkOpenRoots = (visit: (root: unknown) => void): boolean => {
    const scopes: unknown[] = [];
    push(scopes, doc);
    let budget = MAX_SHADOW_SCAN;
    for (let s = 0; s < scopes.length && budget > 0; s++) {
      const list = P.apply(s === 0 ? docQuery : fragmentQuery, scopes[s], ['*' as never]);
      const len = nodeListLength(list);
      const count = typeof len === 'number' ? len : 0;
      for (let i = 0; i < count && budget > 0; i++) {
        budget--;
        const root = shadowRootOfElement(P.apply(nodeListItem, list, [i as never]));
        if (root === null || root === undefined) continue;
        visit(root);
        push(scopes, root);
      }
    }
    return budget > 0;
  };

  const guardedFormToolNames: GuardedFormNames = () => {
    const forms: GuardedForm[] = [];
    const state = bare({ truncated: rootsOverflow, budget: MAX_GUARDED_FORM_SCAN });
    /** Lists the guarded forms of one scope; false once the form budget is spent. */
    const collect = (scope: unknown, isDoc: boolean): boolean => {
      const list = P.apply(isDoc ? docQuery : fragmentQuery, scope, ['form[toolname]' as never]);
      const len = nodeListLength(list);
      const count = typeof len === 'number' ? len : 0;
      for (let i = 0; i < count; i++) {
        if (state.budget-- <= 0) return false;
        const form = P.apply(nodeListItem, list, [i as never]);
        if (isConnected(form) !== true) continue; // a detached root: its forms are no tools
        const raw = P.apply(getAttribute, form, ['toolname' as never]);
        if (typeof raw !== 'string' || raw === '') continue; // Chrome exposes no tool for toolname=""
        const name = cut(raw, MAX_NAME_CHARS);
        if (name.length !== raw.length) state.truncated = true;
        const description = P.apply(getAttribute, form, ['tooldescription' as never]);
        push(forms, bare({ name, description: typeof description === 'string' ? description : '' }));
      }
      return true;
    };
    const scopes = createdRoots.length + 1;
    for (let s = 0; s < scopes; s++) {
      const scope = s === 0 ? doc : rootOf(createdRoots[s - 1]);
      if (scope === undefined) continue; // collected with its host
      if (!collect(scope, s === 0)) return { forms, truncated: true };
    }
    if (rootsPruned) {
      let spent = false;
      try {
        const complete = walkOpenRoots((root) => {
          if (spent || !P.weakSetHas(everGuarded, root) || P.weakSetHas(listed, root)) return;
          if (!collect(root, false)) spent = true;
        });
        if (!complete) state.truncated = true;
      } catch {
        state.truncated = true; // best effort: some reattached roots may be missing
      }
      if (spent) return { forms, truncated: true };
    }
    return { forms, truncated: state.truncated };
  };

  /** Guards every open shadow root in the document (nested ones too), looking at most at MAX_SHADOW_SCAN elements. */
  const scanOpenRoots = (): void => {
    scanScheduled = false;
    try {
      walkOpenRoots(guardRoot);
    } catch {
      // best effort
    }
  };
  let scanScheduled = false;
  const scheduleScan = (): void => {
    if (scanScheduled) return;
    scanScheduled = true;
    P.setTimeout(scanOpenRoots, SHADOW_SCAN_DELAY_MS);
  };
  P.apply(addListener, win, ['DOMContentLoaded' as never, scheduleScan as never, true as never]);
  // A realm patched through the parent: its document.modelContext is never read (see
  // installRegistrationPatches in ./register), so no toolchange rescan there, DOMContentLoaded only.
  if (realm === 'child') return guardedFormToolNames;
  try {
    const mc = (doc as unknown as { modelContext?: unknown }).modelContext;
    const mcListen = typeof mc === 'object' && mc !== null ? methodIn(mc, 'addEventListener') : null;
    // A forged toolchange only schedules another bounded scan.
    if (mcListen !== null) P.apply(mcListen, mc, ['toolchange' as never, scheduleScan as never, false as never]);
  } catch {
    // no modelContext: DOMContentLoaded only
  }
  return guardedFormToolNames;
}
