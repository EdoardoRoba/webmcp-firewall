/**
 * The approval window: one grey-case call, answered Deny / Allow once / Allow this tool on this site.
 *
 * Everything shown (site, tool, script URL, arguments, reasons) may come from the page: rendered as
 * Preact text nodes only, never as markup, links or attributes. The page cannot answer: Deny has
 * the initial focus, no allow button is a default, and clicks in the first CLICK_GUARD_MS after the
 * request is shown are ignored (a window that pops up under the cursor). If the worker restarts or
 * stops answering, the page says so; the engine then denies at its timeout.
 */
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ApprovalRequest, Choice } from '../../engine/approvals';
import type { FirewallApi } from '../shared/api';
import { lineDiff, type DiffLine } from '../shared/diff';
import { argsText, countdown, cut, DESCRIPTION_CHARS, EXPIRED, findingText, NOT_RESPONDING, SHORT_CHARS } from '../shared/text';

/** Clicks this soon after the request is shown are ignored. */
export const CLICK_GUARD_MS = 500;
const TICK_MS = 250;

export interface ApprovalProps {
  id: string;
  api: FirewallApi;
  now(): number;
  /** Closes the window after an answer; defaults to window.close(). */
  close?: () => void;
}

/** What the page shows, as plain strings, computed once from the worker's (untrusted-text) request. */
interface Shown {
  site: string;
  tool: string;
  description: string;
  ownerScript: string | null;
  badge: string;
  args: string;
  why: string[];
  diff: DiffLine[] | null;
  standIn: boolean;
  expiresAt: number;
}

const str = (x: unknown): string => (typeof x === 'string' ? x : '');

/** Null if the reply is not a usable request (another worker version, a corrupt reply). Never throws. */
function shownOf(req: ApprovalRequest): Shown | null {
  try {
    if (typeof req !== 'object' || req === null || typeof req.expiresAt !== 'number') return null;
    const tool = (typeof req.tool === 'object' && req.tool !== null ? req.tool : {}) as Partial<ApprovalRequest['tool']>;
    const findings = Array.isArray(req.findings) ? req.findings.filter((f) => typeof f === 'object' && f !== null) : [];
    const ownerScript = typeof req.ownerScript === 'string' ? cut(req.ownerScript, SHORT_CHARS) : null;
    const pinFinding = findings.some((f) => f.kind === 'pin-changed-first-party' || f.kind === 'pin-changed-third-party');
    const pinned = req.pinned;
    const diff = pinFinding && typeof pinned === 'object' && pinned !== null ? lineDiff(cut(str(pinned.description), DESCRIPTION_CHARS), cut(str(tool.description), DESCRIPTION_CHARS)) : null;
    return {
      site: cut(str(req.site), SHORT_CHARS),
      tool: cut(str(tool.name), SHORT_CHARS),
      description: cut(str(tool.description), DESCRIPTION_CHARS),
      ownerScript,
      badge: ownerScript === null ? 'inline or bundled code' : req.thirdParty === true ? 'third party' : 'first party',
      args: argsText(req.args),
      why: findings.map(findingText),
      diff,
      standIn: req.standIn === true,
      expiresAt: req.expiresAt,
    };
  } catch {
    return null;
  }
}

type Phase = { kind: 'loading' } | { kind: 'shown'; shown: Shown; shownAt: number } | { kind: 'expired' } | { kind: 'not-responding' } | { kind: 'answered' };

export function Approval({ id, api, now, close = () => window.close() }: ApprovalProps) {
  const [phase, setPhase] = useState<Phase>({ kind: 'loading' });
  const [, setTick] = useState(0);
  const [sent, setSent] = useState(false);
  const sentRef = useRef(false);
  const denyRef = useRef<HTMLButtonElement>(null);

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
        setPhase(shown === null ? { kind: 'not-responding' } : { kind: 'shown', shown, shownAt: now() });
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

  useEffect(() => {
    if (shown !== null) denyRef.current?.focus();
  }, [shown]);

  const answer = (choice: Choice) => (): void => {
    if (phase.kind !== 'shown' || sentRef.current || now() - phase.shownAt < CLICK_GUARD_MS || phase.shown.expiresAt - now() <= 0) return;
    sentRef.current = true;
    setSent(true);
    let reply: Promise<boolean | undefined>;
    try {
      reply = Promise.resolve(api.approvalAnswer(id, choice));
    } catch (e) {
      reply = Promise.reject(e);
    }
    reply.then(
      (ok) => {
        if (ok === true) {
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

  if (phase.kind === 'loading') return <main class="approval"><p>Loading…</p></main>;
  if (phase.kind === 'expired') return <main class="approval"><p class="notice" data-testid="notice">{EXPIRED}</p></main>;
  if (phase.kind === 'not-responding') return <main class="approval"><p class="notice" data-testid="notice">{NOT_RESPONDING}</p></main>;
  if (phase.kind === 'answered') return <main class="approval"><p class="notice">Answer sent.</p></main>;

  const s = phase.shown;
  return (
    <main class="approval">
      <h1>A tool call needs your approval</h1>
      <dl class="facts">
        <dt>Site</dt>
        <dd class="value">{s.site}</dd>
        <dt>Tool</dt>
        <dd class="value">
          {s.tool}
          {s.standIn && <p class="warn">The firewall could not identify this tool.</p>}
        </dd>
        <dt>Script</dt>
        <dd class="value">
          {s.ownerScript !== null && <code data-testid="owner-script">{s.ownerScript}</code>}{' '}
          <span class="badge" data-testid="owner-badge">{s.badge}</span>
        </dd>
      </dl>
      {s.description !== '' && (
        <>
          <h2>Description</h2>
          <p class="value description">{s.description}</p>
        </>
      )}
      <h2>Arguments</h2>
      <pre class="value" data-testid="args">{s.args}</pre>
      <h2>Why</h2>
      <ul class="value" data-testid="why">
        {s.why.map((w, i) => (
          <li key={i}>{w}</li>
        ))}
      </ul>
      {s.diff !== null && (
        <>
          <h2>What changed in the description</h2>
          <pre class="value diff" data-testid="pin-diff">
            {s.diff.map((l, i) => (
              <span key={i} class={l.op === '-' ? 'del' : l.op === '+' ? 'add' : 'same'}>{`${l.op} ${l.text}\n`}</span>
            ))}
          </pre>
        </>
      )}
      <p class="countdown">
        Denied automatically in <span data-testid="countdown">{countdown(left)}</span>
      </p>
      {expired ? (
        <p class="notice" data-testid="notice">{EXPIRED}</p>
      ) : (
        <div class="buttons">
          <button type="button" ref={denyRef} data-testid="deny" disabled={sent} onClick={answer('deny')}>Deny</button>
          <button type="button" data-testid="allow-once" disabled={sent} onClick={answer('allow-once')}>Allow once</button>
          {!s.standIn && (
            <button type="button" data-testid="allow-site" disabled={sent} onClick={answer('allow-site')}>
              Allow this tool on this site
              <span class="sub">until you close the browser</span>
            </button>
          )}
        </div>
      )}
    </main>
  );
}
