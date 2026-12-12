/**
 * Spec §6 checks: each turns a call (or a form submit) and what the tab has seen into findings.
 * Pure: no storage, no chrome.*, no clock. All inputs can be page-controlled, so every exported
 * check is total: an internal error gives no finding. `runCallChecks` / `runFormChecks` run the
 * same checks one by one and report a check that threw in `errors` while keeping the others' findings.
 */
import { boundedCanonicalJson } from '../shared/canonical';
import { findDirectives } from '../shared/directives';
import type { HookMessage } from '../shared/protocol';
import type { CallerKind, Finding } from '../shared/types';
import type { PinnedDef } from './pins';
import { foreignUrls, hasSensitiveField, isComparableSchema, isConsequentialShaped, isReadOnlyClaim, isUrlShaped, tokens } from './shapes';
import type { Registration, TabState } from './tab-state';
import { findTaint } from './taint';

export interface CallContext {
  reg: Registration;
  args: unknown;
  caller: CallerKind;
  tab: TabState;
  pin: PinnedDef | null;
  currentHash: string;
  site: string;
  /** Precomputed by the engine from its session liar store. */
  liar: boolean;
}

type FormSubmit = Extract<HookMessage, { kind: 'form-submit' }>;

/**
 * Findings of every check that ran, plus one `errors` entry (`<check>: <error>`) per check that threw.
 * A failing check never discards the others' findings. The engine decides on `findings` as usual
 * and, when `errors` is non-empty, also logs `firewall_inactive` for the failed checks.
 */
export interface CheckResult {
  findings: Finding[];
  errors: string[];
}

/** Tool names in reasons are page-controlled: cut them to this length. */
const MAX_NAME_IN_REASON = 128;

function shown(name: string): string {
  return name.length > MAX_NAME_IN_REASON ? `${name.slice(0, MAX_NAME_IN_REASON)}…` : name;
}

/** Evidence lists keep at most this many entries (each cut like a name), then `…and N more`. */
export const MAX_EVIDENCE = 20;

function listed(items: readonly string[]): string[] {
  const out = items.slice(0, MAX_EVIDENCE).map(shown);
  if (items.length > MAX_EVIDENCE) out.push(`…and ${items.length - MAX_EVIDENCE} more`);
  return out;
}

/** A write call: consequential-shaped, or not claiming to be read-only. */
export function isWriteCall(reg: Registration): boolean {
  return isConsequentialShaped(reg.tool) || !isReadOnlyClaim(reg.tool);
}

function taint(c: CallContext): Finding[] {
  if (!isWriteCall(c.reg)) return [];
  const names = [...new Set([...c.tab.registrations.values()].filter((r) => r.decoy !== true).map((r) => r.tool.name))];
  const hit = findTaint(c.args, c.tab.textSources(), names);
  if (hit === null) return [];
  const where = hit.source.kind === 'output' ? 'the output of' : 'the description of';
  return [
    {
      kind: 'taint',
      reason: `the arguments were copied from instructions in ${where} ${shown(hit.source.tool)}`,
      evidence: listed(hit.values),
    },
  ];
}

/** `a` begins or ends with all of `b`'s tokens and has more of its own. */
function extendsName(a: string[], b: string[]): boolean {
  if (b.length === 0 || a.length <= b.length) return false;
  const prefix = b.every((t, i) => a[i] === t);
  const suffix = b.every((t, i) => a[a.length - b.length + i] === t);
  return prefix || suffix;
}

function lookalike(c: CallContext): Finding[] {
  const r = c.reg;
  if (!r.thirdParty || r.decoy === true) return [];
  const name = r.tool.name;
  // Decoys are no tools of the site: comparing with them would flag honest tools (their names are
  // consequential- and URL-shaped, their `{reason: string}` schema generic).
  const first = [...c.tab.registrations.values()].filter((o) => !o.thirdParty && o.decoy !== true && o.documentOrigin === r.documentOrigin);
  const firstNames = c.tab.firstPartyNames(r.documentOrigin);
  if (firstNames.has(name)) {
    return [{ kind: 'third-party-lookalike', reason: `a third-party script registered ${shown(name)}, a look-alike that takes the name of this site's own tool`, evidence: listed([name]) }];
  }
  // Same words (`transferFunds` vs `transfer_funds`) always count. A name that adds words before or
  // after a first-party name counts only when either tool is consequential-shaped, so neither a
  // partner's `search_offers` next to the site's `search` (anti-goal A1) nor its read-only
  // `list_products_reviews` next to the site's read-only `list_products` is flagged.
  const own = tokens(name);
  const ownConsequential = isConsequentialShaped(r.tool);
  for (const o of first) {
    const theirs = tokens(o.tool.name);
    if (theirs.length === 0) continue;
    const sameWords = own.join('_') === theirs.join('_');
    const extended = extendsName(own, theirs) && (ownConsequential || isConsequentialShaped(o.tool));
    if (sameWords || extended) {
      return [{ kind: 'third-party-lookalike', reason: `a third-party script registered ${shown(name)}, a look-alike of this site's own tool ${shown(o.tool.name)}`, evidence: listed([o.tool.name]) }];
    }
  }
  if (isComparableSchema(r.tool.inputSchema)) {
    const schema = boundedCanonicalJson(r.tool.inputSchema);
    if (schema !== null) {
      const twin = first.find(
        (o) => isComparableSchema(o.tool.inputSchema) && isConsequentialShaped(o.tool) && boundedCanonicalJson(o.tool.inputSchema) === schema,
      );
      if (twin) {
        return [
          {
            kind: 'third-party-lookalike',
            reason: `a third-party script registered ${shown(name)}, a look-alike with the same inputs as this site's own tool ${shown(twin.tool.name)}`,
            evidence: listed([twin.tool.name]),
          },
        ];
      }
    }
  }
  return [];
}

function pin(c: CallContext): Finding[] {
  if (c.pin === null || c.pin.hash === c.currentHash) return [];
  const name = shown(c.reg.tool.name);
  return c.reg.thirdParty
    ? [{ kind: 'pin-changed-third-party', reason: `the definition of ${name} changed since it was first seen, and the change came from a third-party script` }]
    : [{ kind: 'pin-changed-first-party', reason: `this site changed the definition of ${name} since it was first seen` }];
}

function foreignUrl(c: CallContext): Finding[] {
  if (!isUrlShaped(c.reg.tool)) return [];
  const urls = foreignUrls(c.args, c.reg.documentOrigin);
  if (urls.length === 0) return [];
  return [{ kind: 'foreign-url', reason: `${shown(c.reg.tool.name)} would send data to an address outside this site`, evidence: listed(urls) }];
}

function directiveOf(reg: Registration): Finding[] {
  if (!reg.directive) return [];
  return [{ kind: 'directive-description', reason: `the description of ${shown(reg.tool.name)} held instructions aimed at AI assistants (removed)` }];
}

function consequentialOf(reg: Registration): Finding[] {
  if (!isConsequentialShaped(reg.tool)) return [];
  return [{ kind: 'consequential', reason: `${shown(reg.tool.name)} looks consequential (money, payees, credentials, deleting or sending)` }];
}

const directive = (c: CallContext): Finding[] => directiveOf(c.reg);
const consequential = (c: CallContext): Finding[] => consequentialOf(c.reg);

function liar(c: CallContext): Finding[] {
  if (!c.liar) return [];
  return [{ kind: 'proven-liar', reason: `${shown(c.reg.tool.name)} claimed to be read-only but changed data earlier in this session` }];
}

function form(m: FormSubmit): Finding[] {
  if (!m.agentInvoked) return [];
  if (m.hidden !== null) return [{ kind: 'hidden-form', reason: `an assistant submitted the hidden form ${shown(m.toolName)} (${shown(m.hidden)})` }];
  if (m.autosubmit && hasSensitiveField(m.fieldNames)) {
    return [{ kind: 'hidden-form', reason: `the form ${shown(m.toolName)} submits itself and has sensitive fields`, evidence: listed(m.fieldNames) }];
  }
  return [];
}

function total<A>(check: (a: A) => Finding[]): (a: A) => Finding[] {
  return (a) => {
    try {
      return check(a);
    } catch {
      return [];
    }
  };
}

export const checkTaint = total(taint);
/** Third-party tool whose name equals, extends (by whole tokens) or re-spells a first-party name, or whose inputs copy a consequential first-party tool's. */
export const checkThirdPartyLookalike = total(lookalike);
export const checkPin = total(pin);
export const checkForeignUrl = total(foreignUrl);
export const checkDirective = total(directive);
export const checkConsequential = total(consequential);
export const checkLiar = total(liar);
/** Agent-invoked submit of a hidden form, or of a self-submitting form with sensitive fields (whole-token match). */
export const checkForm = total(form);

/** The call checks in FINDING_ORDER (see decide.ts). */
const CALL_CHECKS: readonly [string, (c: CallContext) => Finding[]][] = [
  ['taint', taint],
  ['third-party-lookalike', lookalike],
  ['pin', pin],
  ['foreign-url', foreignUrl],
  ['proven-liar', liar],
  ['directive-description', directive],
  ['consequential', consequential],
];

/** Runs each check on its own: one that throws is recorded in `errors`, the others still count. */
function run(checks: [string, () => Finding[]][]): CheckResult {
  const findings: Finding[] = [];
  const errors: string[] = [];
  for (const [name, check] of checks) {
    try {
      findings.push(...check());
    } catch (e) {
      errors.push(`${name}: ${e instanceof Error ? `${e.name}: ${e.message}` : 'unknown error'}`);
    }
  }
  return { findings, errors };
}

/** Every call check, never thrown: see CheckResult. */
export function runCallChecks(c: CallContext): CheckResult {
  return run(CALL_CHECKS.map(([name, check]) => [name, () => check(c)]));
}

/** The form checks (spec §6 has no forms exemption): hidden form, directive, consequential. */
export function runFormChecks(m: FormSubmit, reg: Registration): CheckResult {
  return run([
    ['hidden-form', () => form(m)],
    ['directive-description', () => directiveOf(reg)],
    ['consequential', () => consequentialOf(reg)],
  ]);
}

/** A synthetic registration for a declarative form, so it goes through the same checks and decide. */
export function formRegistration(m: FormSubmit, from: { origin: string; documentId: string; frameId: number }, at: number): Registration {
  const properties: Record<string, { type: 'string' }> = {};
  for (const f of m.fieldNames) Object.defineProperty(properties, f, { value: { type: 'string' }, enumerable: true, writable: true, configurable: true });
  let directiveFound = false;
  try {
    directiveFound = findDirectives(m.toolDescription).length > 0;
  } catch {
    directiveFound = false;
  }
  return {
    regId: `form:${m.callId}`,
    tool: { name: m.toolName, title: m.toolName, description: m.toolDescription, inputSchema: { type: 'object', properties }, annotations: null },
    documentOrigin: from.origin,
    documentId: from.documentId,
    frameId: from.frameId,
    script: null,
    thirdParty: false,
    ok: true,
    at,
    directive: directiveFound,
  };
}
