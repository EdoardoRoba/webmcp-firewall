/**
 * The approval window: one grey-case call, answered Deny / Allow once / Allow this tool on this site.
 *
 * Everything shown (site, tool, script URL, arguments, reasons) may come from the page: rendered as
 * Preact text nodes only, never as markup, links or attributes. The page cannot answer: Deny has
 * the initial focus, no allow button is a default, and clicks in the first CLICK_GUARD_MS after the
 * request is shown, or after the window is focused or becomes visible again, are ignored (a window
 * that pops up under the cursor). Invisible and bidi characters are shown as ⟨U+XXXX⟩ tokens. If the worker restarts or
 * stops answering, the page says so; the engine then denies at its timeout.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ApprovalRequest, Choice } from '../../engine/approvals';
import type { ApprovalNote } from '../../engine/engine';
import { headUnits } from '../../shared/args-text';
import type { PageResponses } from '../../shared/page-api';
import type { FirewallApi } from '../shared/api';
import { policyShown, userOverrideOff } from '../shared/policy';
import { descriptionDiff, type DescriptionDiff } from '../shared/diff';
import { DiffView } from '../shared/DiffView';
import { Icon } from '../shared/Icon';
import { ARGS_INCOMPLETE, ARGS_NOT_SHOWN, ARGS_TRUNCATED_BY_FIREWALL, countdown, cut, CUT_MARK, DESCRIPTION_CHARS, EXPIRED, findingText, NOT_RESPONDING, shown as safe, shownInline as safeInline, visible, visibleInline } from '../shared/text';
import { PLAIN_FINDING } from '../shared/plain';
import type { Finding, FindingKind } from '../../shared/types';

/** A defensive bound on the worker's rendering, which is already bounded (APPROVAL_ARGS_MAX_BYTES). */
const ARGS_VIEW_CHARS = 262_144;
/** The window's one heading: while the request waits (or is loading, or the worker is silent)... */
export const APPROVAL_TITLE = 'A tool call needs your approval';
/** ...once it was answered elsewhere or expired (EXPIRED says which may have happened)... */
/** Who registered the tool, as the badge beside its script says it. */
export const OWNER_BADGE = Object.freeze({ firstParty: "the site's own script", thirdParty: "another website's script" });
export const CLOSED_TITLE = 'This request is closed';
/** ...and after this window's answer was taken. */
export const ANSWERED_TITLE = 'Answer sent';
/** Clicks this soon after the request is shown are ignored. */
export const CLICK_GUARD_MS = 500;
/** Why "Allow this tool on this site" is not offered under the policy's `disableUserOverride`. */
export const NO_GRANT_BY_POLICY = "Your organization's policy does not let the firewall remember a choice for this site, so you are asked each time.";
/** Shown once the organization's policy changed while this window was open (a `policy-changed` broadcast). */
export const APPROVAL_POLICY_CHANGED = "Your organization's policy changed while this window was open. If it now blocks this call, Allow will not let it run.";
/** What the window says, after the answer, about the person's allow (the engine's `ApprovalNote`). */
export const APPROVAL_NOTE_TEXT: Readonly<Record<ApprovalNote, string>> = Object.freeze({
  'policy-blocked': "Your organization's policy changed while you were asked, and it now blocks this call. Your Allow was not used.",
  'not-remembered': "Allowed once. Your organization's policy does not let the firewall remember a choice for this site, so you will be asked again next time.",
});
export const CLOSE_WINDOW = 'Close';
/** The Why list when the call has no finding: it is asked by the level (Strict), a rule or a site setting. */
export const WHY_NONE = 'The firewall found nothing unusual. Your protection level, a rule or a site setting asks about calls like this one.';

/**
 * One Why line. A known finding shows its fixed plain sentence (PLAIN_FINDING), with no page-derived
 * text: the engine's reasons splice in the page-chosen tool name, which could read as the firewall's
 * own words; the Tool row above names the tool. An unknown kind falls back to its reason, on one line.
 */
function whyText(f: Finding): string {
  if (typeof f.kind === 'string' && Object.hasOwn(PLAIN_FINDING, f.kind)) {
    const t = PLAIN_FINDING[f.kind as FindingKind];
    return `${t.charAt(0).toUpperCase()}${t.slice(1)}.`;
  }
  return visibleInline(findingText(f));
}
const TICK_MS = 250;

export interface ApprovalProps {
  id: string;
  api: FirewallApi;
  now(): number;
  /** Closes the window after an answer; defaults to window.close(). */
  close?: () => void;
  /** Calls back when the organization's policy changed (the shell's `subscribePolicyChanges`); returns the unsubscribe. */
  subscribePolicy?(onChange: () => void): () => void;
}

/** What the page shows, as plain strings, computed once from the worker's (untrusted-text) request. */
interface Shown {
  site: string;
  tool: string;
  description: string;
  /** The registering script's address: its origin in full and the rest cut by length, or the whole value (`rest` null). */
  ownerScript: Address | null;
  badge: string;
  /** Who started the call. */
  caller: string;
  /** A third-party caller's script origin, or null. */
  callerOrigin: string | null;
  args: string;
  argsIncomplete: boolean;
  /** The worker cut the arguments before sending them (`ApprovalRequest.argsTruncated`). */
  argsTruncated: boolean;
  /** The reasons; `changed`: the tool's definition changed since it was first seen (said in weight). */
  why: { text: string; changed: boolean }[];
  diff: DescriptionDiff | null;
  standIn: boolean;
  /** No session grant possible (stand-in or sandboxed frame): no "Allow this tool on this site". */
  noGrant: boolean;
  /** No grant because the organization's policy turns the person's own choices off (not a sandboxed frame). */
  noGrantByPolicy: boolean;
  expiresAt: number;
}

const str = (x: unknown): string => (typeof x === 'string' ? x : '');

/** A page-written script address cut for the window: the path, query and fragment are cut to this length. */
const ADDRESS_REST_CHARS = 80;
/** A host longer than DNS allows (253) is cut in the middle: its first 40 and last 213 characters stay. */
const HOST_CHARS = 253;
const HOST_HEAD_CHARS = 40;
interface Address {
  origin: string;
  rest: string | null;
}

/** The middle of `s` cut out with the cut mark when it is over HOST_CHARS: the end (the registrable domain) stays. */
function middleCut(s: string): string {
  if (s.length <= HOST_CHARS) return s;
  // Hosts the URL parser returns are ASCII; a raw value may not be, so no surrogate pair is split.
  const head = headUnits(s, HOST_HEAD_CHARS);
  let start = s.length - (HOST_CHARS - HOST_HEAD_CHARS);
  const c = s.charCodeAt(start);
  if (c >= 0xdc00 && c <= 0xdfff) start += 1;
  return `${head}${CUT_MARK}${s.slice(start)}`;
}

/** An http(s) origin with a very long host bounded (scheme and port kept); any other origin as it is. */
function boundedOrigin(u: URL): string {
  return u.hostname.length > HOST_CHARS ? `${u.protocol}//${middleCut(u.hostname)}${u.port === '' ? '' : `:${u.port}`}` : u.origin;
}

/**
 * A caller origin as the worker sent it (page-written): in full, hidden characters as tokens, unless
 * its host is over HOST_CHARS, which is cut in the middle (the parsed form when it parses, else the
 * raw value after its scheme).
 */
function callerOriginText(raw: string): string {
  try {
    const u = new URL(raw);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.length > HOST_CHARS) return visibleInline(boundedOrigin(u));
  } catch {
    // not an address: bounded as raw text below
  }
  const at = raw.indexOf('://');
  const scheme = at === -1 ? '' : raw.slice(0, at + 3);
  return visibleInline(`${scheme}${middleCut(raw.slice(scheme.length))}`);
}

/**
 * An http(s) address as its origin (scheme, host in punycode, port), in full up to a host of
 * HOST_CHARS (a longer host is cut in the middle, keeping its end), and the rest
 * cut by length, so the real domain can never be cut off or hidden in a box that scrolls. Anything
 * else (blob:, data:, opaque, unparseable) is the whole value, cut at the usual limit.
 */
function address(raw: string): Address {
  try {
    const u = new URL(raw);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== 'null') {
      // The rest as the page gave it when the value starts with its origin (so hidden characters
      // show as tokens), else as the URL parser reads it (an IDN host given in Unicode).
      const raw0 = raw.slice(0, u.origin.length).toLowerCase() === u.origin.toLowerCase() ? raw.slice(u.origin.length) : `${u.pathname}${u.search}${u.hash}`;
      return { origin: visibleInline(boundedOrigin(u)), rest: safeInline(raw0, ADDRESS_REST_CHARS) };
    }
  } catch {
    // not an address: shown whole below
  }
  return { origin: safeInline(raw), rest: null };
}

/** Who started the call, in words (final review 3): not the tool's owner, which has its own row. */
export const CALLER_TEXT: Record<string, string> = {
  external: 'an outside caller (an AI assistant, or page code that hid where it came from)',
  'page-third-party': 'a script from another website',
  'page-first-party': "this site's own script",
};
const callerText = (c: unknown): string => (typeof c === 'string' && Object.hasOwn(CALLER_TEXT, c) ? CALLER_TEXT[c]! : 'unknown');

/**
 * Remembered vs current version, shown only with a pin finding (so the definitions differ). A
 * first-seen description stored cut (`fullBytes`: its full size) is compared with the same head of
 * the current one, and the notes say only part was compared. When the first-seen definition was
 * stored only in part (`storedCut`) and the compared parts are the same, the change is in a part
 * that was not stored, and the notes say so (never "no change").
 */
function pinnedDiff(before: string, after: string, fullBytes: unknown, storedCut: boolean): DescriptionDiff {
  if (typeof fullBytes !== 'number') {
    const d = descriptionDiff(before, after, storedCut ? { differ: true } : {});
    return storedCut && d.hidden ? { ...d, storedSame: true } : d;
  }
  const head = after.slice(0, before.length);
  const afterCut = head.length < after.length;
  const d = descriptionDiff(before, head, { differ: true, alreadyCut: true, beforeCut: true, afterCut, bothCut: afterCut });
  return d.hidden && head === before ? { ...d, storedSame: true } : d;
}

/** Null if the reply is not a usable request (another worker version, a corrupt reply). Never throws. */
function shownOf(req: ApprovalRequest): Shown | null {
  try {
    if (typeof req !== 'object' || req === null || typeof req.expiresAt !== 'number') return null;
    const tool = (typeof req.tool === 'object' && req.tool !== null ? req.tool : {}) as Partial<ApprovalRequest['tool']>;
    const findings = Array.isArray(req.findings) ? req.findings.filter((f) => typeof f === 'object' && f !== null) : [];
    const ownerScript = typeof req.ownerScript === 'string' ? address(req.ownerScript) : null;
    const isPinFinding = (f: { kind?: unknown }): boolean => f.kind === 'pin-changed-first-party' || f.kind === 'pin-changed-third-party';
    const pinFinding = findings.some(isPinFinding);
    const pinned = req.pinned;
    const diff = pinFinding && typeof pinned === 'object' && pinned !== null ? pinnedDiff(str(pinned.description), str(tool.description), req.pinnedDescriptionBytes, req.pinnedCut === true || typeof req.pinnedDescriptionBytes === 'number') : null;
    // Rendered by the worker (shared argsText); shown again through `visible`, and anything else
    // in its place is shown as the sentence, never as data.
    const view = req.argsShown as Partial<ApprovalRequest['argsShown']> | undefined;
    const usable = typeof view === 'object' && view !== null && typeof view.text === 'string';
    const args = usable ? { text: visible(cut(view.text!, ARGS_VIEW_CHARS)), incomplete: view.incomplete === true || view.text!.length > ARGS_VIEW_CHARS } : { text: ARGS_NOT_SHOWN, incomplete: true };
    return {
      site: safeInline(str(req.site)),
      tool: safeInline(str(tool.name)),
      description: safe(str(tool.description), DESCRIPTION_CHARS),
      ownerScript,
      badge: ownerScript === null ? 'inline or bundled code' : req.thirdParty === true ? OWNER_BADGE.thirdParty : OWNER_BADGE.firstParty,
      caller: callerText(req.caller),
      callerOrigin: req.caller === 'page-third-party' && typeof req.callerOrigin === 'string' ? callerOriginText(req.callerOrigin) : null,
      args: args.text,
      argsIncomplete: args.incomplete || req.argsTruncated === true,
      argsTruncated: req.argsTruncated === true,
      why: findings.map((f) => ({ text: whyText(f), changed: isPinFinding(f) })),
      diff,
      standIn: req.standIn === true,
      noGrant: req.standIn === true || req.noGrant === true || req.noGrantByPolicy === true,
      noGrantByPolicy: req.noGrantByPolicy === true,
      expiresAt: req.expiresAt,
    };
  } catch {
    return null;
  }
}

type Phase = { kind: 'loading' } | { kind: 'shown'; shown: Shown } | { kind: 'expired' } | { kind: 'not-responding' } | { kind: 'answered' } | { kind: 'answered-note'; note: ApprovalNote };

const isNote = (x: unknown): x is ApprovalNote => typeof x === 'string' && Object.hasOwn(APPROVAL_NOTE_TEXT, x);

export function Approval({ id, api, now, close = () => window.close(), subscribePolicy }: ApprovalProps) {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [, setTick] = useState(0);
  const [sent, setSent] = useState(false);
  const sentRef = useRef(false);
  const denyRef = useRef<HTMLButtonElement>(null);
  /** When the click guard was last armed; Infinity (never clickable) until the buttons are shown. */
  const guardFrom = useRef(Number.POSITIVE_INFINITY);
  const closeRef = useRef<HTMLButtonElement>(null);
  /** The organization's policy changed while this window was open (and the browser is managed). */
  const [policyChanged, setPolicyChanged] = useState(false);
  /** The policy in force now turns the person's own choices off: no "Allow this tool on this site". */
  const [lockedNow, setLockedNow] = useState(false);
  const allowOnceRef = useRef<HTMLButtonElement>(null);
  const allowSiteRef = useRef<HTMLButtonElement>(null);
  /** "Allow this tool on this site" had the focus when a policy change took it away: Allow once gets it. */
  const refocusAllow = useRef(false);
  useEffect(() => {
    if (!refocusAllow.current) return;
    refocusAllow.current = false;
    allowOnceRef.current?.focus();
  }, [lockedNow]);

  // A policy change while the window is open: read the policy again (never steals focus).
  useEffect(() => {
    if (subscribePolicy === undefined) return;
    let live = true;
    const reread = async (): Promise<void> => {
      try {
        const a = await api.settingsGet();
        const policy = typeof a === 'object' && a !== null && 'policy' in a ? a.policy : null;
        if (!live || !policyShown(policy)) return;
        setPolicyChanged(true);
        const off = userOverrideOff(policy);
        if (off && allowSiteRef.current !== null && document.activeElement === allowSiteRef.current) refocusAllow.current = true;
        setLockedNow(off);
      } catch {
        // what is shown stays; the engine checks the answer against the policy in force anyway
      }
    };
    const off = subscribePolicy(() => void reread());
    return () => {
      live = false;
      off();
    };
  }, []);

  useEffect(() => {
    let live = true;
    let reply: Promise<ApprovalRequest | null | undefined>;
    try {
      reply = Promise.resolve(api.approvalGet(id));
    } catch (e) {
      reply = Promise.reject(e);
    }
    reply.then(
      (req) => {
        if (!live) return;
        if (req === null) return setPhase({ kind: 'expired' });
        const shown = req === undefined ? null : shownOf(req);
        // Armed with the state that renders the buttons, not in an effect after paint.
        if (shown !== null) guardFrom.current = now();
        setPhase(shown === null ? { kind: 'not-responding' } : { kind: 'shown', shown });
      },
      () => live && setPhase({ kind: 'not-responding' }),
    );
    return () => {
      live = false;
    };
  }, [id]);

  const shown = phase.kind === 'shown' ? phase.shown : null;
  const left = shown === null ? 0 : shown.expiresAt - now();
  const expired = shown !== null && left <= 0;

  useEffect(() => {
    if (shown === null || expired) return;
    const t = setInterval(() => setTick((n) => n + 1), TICK_MS);
    return () => clearInterval(t);
  }, [shown, expired]);

  // preventScroll: Deny sits in the sticky answer bar, and the window must open on the site and the tool.
  useEffect(() => {
    if (shown !== null) denyRef.current?.focus({ preventScroll: true });
  }, [shown]);

  // The guard also restarts whenever the window gains focus or becomes visible again.
  useEffect(() => {
    if (shown === null) return;
    const restart = (): void => {
      if (document.visibilityState === 'visible') guardFrom.current = now();
    };
    window.addEventListener('focus', restart);
    document.addEventListener('visibilitychange', restart);
    return () => {
      window.removeEventListener('focus', restart);
      document.removeEventListener('visibilitychange', restart);
    };
  }, [shown]);

  const answer = (choice: Choice) => (): void => {
    if (phase.kind !== 'shown' || sentRef.current || now() - guardFrom.current < CLICK_GUARD_MS || phase.shown.expiresAt - now() <= 0) return;
    sentRef.current = true;
    setSent(true);
    let reply: Promise<PageResponses['approval-answer'] | undefined>;
    try {
      reply = Promise.resolve(api.approvalAnswer(id, choice));
    } catch (e) {
      reply = Promise.reject(e);
    }
    reply.then(
      (ok) => {
        // Taken, with something to say about it: the window stays open for the person to read.
        if (typeof ok === 'object' && ok !== null && ok.ok === true && isNote(ok.note)) {
          setPhase({ kind: 'answered-note', note: ok.note });
          return;
        }
        if (ok === true || (typeof ok === 'object' && ok !== null && ok.ok === true)) {
          setPhase({ kind: 'answered' });
          try {
            close();
          } catch {
            // the window stays open; the engine closes it too
          }
        } else setPhase(ok === false ? { kind: 'expired' } : { kind: 'not-responding' });
      },
      () => setPhase({ kind: 'not-responding' }),
    );
  };

  // Every phase has the page's one h1, saying the phase, beside the firewall's shield.
  const title = <Head title={APPROVAL_TITLE} />;
  if (phase.kind === 'loading') return <main class="approval">{title}<p>Loading…</p></main>;
  if (phase.kind === 'expired') return <main class="approval"><Head title={CLOSED_TITLE} /><p class="notice" data-testid="notice">{EXPIRED}</p></main>;
  if (phase.kind === 'not-responding') return <main class="approval">{title}<p class="grey-box" data-testid="notice">{NOT_RESPONDING}</p></main>;
  if (phase.kind === 'answered') return <main class="approval"><Head title={ANSWERED_TITLE} /></main>;
  if (phase.kind === 'answered-note') return <AnsweredNote note={phase.note} close={close} closeRef={closeRef} />;

  // The order (milestone 4, Task 5): who and what, why the firewall asks, the arguments, the
  // page-written description, what changed, then the choices in a bar that stays in view. The
  // site and the tool are isolated left to right (dir, unicode-bidi), wrap anywhere and clip what
  // they draw to their row, so page text cannot reorder, overflow or stack over the firewall's words.
  const s = phase.shown;
  return (
    <main class="approval">
      {expired ? <Head title={CLOSED_TITLE} /> : title}
      <dl class="facts">
        <dt>Site</dt>
        <dd class="value identity" dir="ltr" data-testid="approval-site">{s.site}</dd>
        <dt>Tool</dt>
        <dd class="value identity" dir="ltr">
          <span data-testid="approval-tool">{s.tool}</span>
          {s.standIn && <p class="warn">The firewall could not identify this tool.</p>}
          {!s.standIn && s.noGrant && !s.noGrantByPolicy && <p class="note">This page or frame is sandboxed, so the firewall cannot remember a choice for it.</p>}
          {!s.standIn && (s.noGrantByPolicy || (lockedNow && !s.noGrant)) && (
            <p class="note" data-testid="no-grant-by-policy">
              <Icon name="lock" />
              {NO_GRANT_BY_POLICY}
            </p>
          )}
        </dd>
        <dt>Requested by</dt>
        <dd class="value" data-testid="caller">
          {s.caller}
          {s.callerOrigin !== null && (
            <>
              {' '}
              <code dir="ltr" data-testid="caller-origin">{s.callerOrigin}</code>
            </>
          )}
        </dd>
        <dt>Tool registered by</dt>
        <dd class="value">
          {s.ownerScript !== null &&
            (s.ownerScript.rest === null ? (
              <code dir="ltr" data-testid="owner-script">{s.ownerScript.origin}</code>
            ) : (
              <span class="address" dir="ltr" data-testid="owner-script">
                <code class="origin" dir="ltr">{s.ownerScript.origin}</code>
                <code class="rest" dir="ltr">{s.ownerScript.rest}</code>
              </span>
            ))}{' '}
          <span class={s.badge === OWNER_BADGE.thirdParty ? 'badge third-party' : 'badge'} data-testid="owner-badge">{s.badge}</span>
        </dd>
      </dl>
      <h2>Why</h2>
      <ul class="value notice" data-testid="why">
        {s.why.map((w, i) => (
          <li key={i}>{w.changed ? <strong>{w.text}</strong> : w.text}</li>
        ))}
        {s.why.length === 0 && <li data-testid="why-none">{WHY_NONE}</li>}
      </ul>
      <h2>Arguments (sent by the caller)</h2>
      {s.argsIncomplete && (
        <p class="warn" data-testid="args-warning">
          {s.argsTruncated && <span data-testid="args-truncated">{ARGS_TRUNCATED_BY_FIREWALL}</span>}
          {s.argsTruncated && ' '}
          <span data-testid="args-incomplete">{ARGS_INCOMPLETE}</span>
        </p>
      )}
      <pre class="value" data-testid="args">{s.args}</pre>
      {s.description !== '' && (
        <>
          <h2>Description (written by the page)</h2>
          <div class="value boxed description" data-testid="description">{s.description}</div>
        </>
      )}
      {s.diff !== null && (
        <>
          <h2>What changed in the description</h2>
          <DiffView diff={s.diff} testId="pin-diff" />
        </>
      )}
      <div class="answer-bar">
        <p class="countdown">
          Denied automatically in <span data-testid="countdown">{countdown(left)}</span>
        </p>
        {/* Always in the page, so the note is announced when a policy change puts it there. */}
        <div role="status" data-testid="approval-policy-status">
          {policyChanged && !expired && <p class="notice" data-testid="approval-policy-changed">{APPROVAL_POLICY_CHANGED}</p>}
        </div>
        {expired ? (
          <p class="notice" data-testid="notice">{EXPIRED}</p>
        ) : (
          <div class="buttons answers">
            <button type="button" class="primary deny" ref={denyRef} data-testid="deny" disabled={sent} onClick={answer('deny')}>Deny</button>
            <button type="button" ref={allowOnceRef} data-testid="allow-once" disabled={sent} onClick={answer('allow-once')}>Allow once</button>
            {!s.noGrant && !lockedNow && (
              <button type="button" ref={allowSiteRef} data-testid="allow-site" disabled={sent} onClick={answer('allow-site')}>
                Allow this tool on this site
                <span class="sub">until you close the browser</span>
              </button>
            )}
          </div>
        )}
      </div>
    </main>
  );
}

/** The window's header: the firewall's shield (decorative: the heading says it all) and the one h1. */
function Head({ title }: { title: string }) {
  return (
    <header class="approval-head">
      <Icon name="shield" size={24} />
      <h1>{title}</h1>
    </header>
  );
}

/** The answer was taken, and the engine says what became of it: one sentence, and a Close button that takes focus. */
function AnsweredNote({ note, close, closeRef }: { note: ApprovalNote; close(): void; closeRef: { current: HTMLButtonElement | null } }) {
  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  return (
    <main class="approval">
      <Head title={ANSWERED_TITLE} />
      {/* Focus goes to Close at once, so the note is its description: a status mounted with its text is not announced. */}
      <p class="notice" id="answer-note" data-testid="answer-note">
        {APPROVAL_NOTE_TEXT[note]}
      </p>
      <button
        type="button"
        ref={closeRef}
        aria-describedby="answer-note"
        data-testid="answer-close"
        onClick={() => {
          try {
            close();
          } catch {
            // the person can close the window themselves
          }
        }}
      >
        {CLOSE_WINDOW}
      </button>
    </main>
  );
}
