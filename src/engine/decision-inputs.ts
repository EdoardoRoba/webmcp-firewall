/**
 * The decision-input builders: what the organization's policy, the person's settings and a
 * registration give a decision (`policyFor`, `decisionScope`, `decisionInputFor`), and the site
 * helpers they need. Pure; moved out of engine.ts, which re-exports the names it exported before.
 */
import type { DecisionInput } from './decide';
import type { Sender } from './engine';
import type { GreyCaseAction, ManagedPolicy } from './policy';
import { PRESETS } from './presets';
import { siteKey, type Rule } from './rules';
import type { Settings, SiteAction } from './settings';
import type { Registration } from './tab-state';
import type { CallerKind, Finding } from '../shared/types';

export const OPAQUE_PREFIX = 'opaque:';

export const isOpaque = (origin: string): boolean => origin.startsWith(OPAQUE_PREFIX);
/** The person's setting for a site key (exact match), or null. Opaque documents get none (as with grants). */
export const siteActionFor = (settings: Settings, site: string): SiteAction | null => settings.siteActions.find((s) => s.site === site)?.action ?? null;
/** The site key rules, pins, grants and liars use; an opaque document is its own site. */
export const siteOf = (origin: string): string => (isOpaque(origin) ? origin : siteKey(origin));

/** What the organization's policy gives a decision: its rules, and the two fields that change decisions. */
export interface PolicyInputs {
  managedRules: Rule[];
  /** `'ask'` when the policy does not set it. */
  greyCaseAction: GreyCaseAction;
  /** False only under `disableUserOverride: true`: the person's choices then never loosen a call. */
  userOverride: boolean;
}

/**
 * The decision inputs from one effective policy. A field the policy leaves unset (or a broken one
 * with no last valid value) gives today's behaviour: no rules, ask, the person may override. Pure.
 */
export function policyFor(policy: ManagedPolicy): PolicyInputs {
  return { managedRules: policy.rules?.rules ?? [], greyCaseAction: policy.greyCaseAction ?? 'ask', userOverride: policy.disableUserOverride !== true };
}

/** The deciding document as a decision needs it: its id and, for a sandboxed http(s) one, its URL's site. */
export type DecidingDocument = Pick<Sender, 'documentId' | 'urlSite'>;

/**
 * What a call or form submit is decided with, apart from its checks' findings and the grant read:
 * the one builder for `onCall`, `onFormSubmit` and `policyRecheck` (`decisionInputFor` completes it).
 */
export interface DecisionScope {
  site: string;
  grantKey: string;
  /** A session grant may be read (not for a stand-in or an opaque document). Under the lock it is read only so the reason can say it was not used. */
  grantReadable: boolean;
  /** No grant is offered or stored: a stand-in, an opaque document, or the policy's lock. */
  noGrant: boolean;
  /** The policy's lock (`disableUserOverride`) is why no grant is offered or used. */
  noGrantByPolicy: boolean;
  input: Omit<DecisionInput, 'findings' | 'args' | 'caller' | 'grants'>;
}

/**
 * Pure. The site and grant key are the registration's document's (`opaque:<id>` for an opaque one).
 * Rules match the document's URL site when the registration's document is opaque and is the deciding
 * document (the call's own document; a form's registration always is). An opaque document gets no
 * site setting and no grant; a stand-in tool no site allow and no grant (its site ask or block stays).
 */
export function decisionScope(o: { reg: Registration; document: DecidingDocument; standIn: boolean; inputs: PolicyInputs; settings: Settings }): DecisionScope {
  const { reg, document, standIn, inputs, settings } = o;
  const opaque = isOpaque(reg.documentOrigin);
  const site = siteOf(reg.documentOrigin);
  const action = opaque ? null : siteActionFor(settings, site);
  const ruleSite = opaque && document.documentId === reg.documentId ? document.urlSite : undefined;
  return {
    site,
    grantKey: `${site}|${reg.tool.name}`,
    grantReadable: !standIn && !opaque,
    noGrant: standIn || opaque || !inputs.userOverride,
    noGrantByPolicy: !inputs.userOverride,
    input: {
      preset: PRESETS[settings.preset],
      reg,
      site,
      ...inputs,
      userRules: settings.userRules.rules,
      siteAction: standIn && action === 'allow' ? null : action,
      ...(ruleSite === undefined ? {} : { ruleSite }),
    },
  };
}

/** The `DecisionInput` for a scope, with the checks' findings, the arguments, the caller and whether a grant was found. Pure. */
export function decisionInputFor(scope: DecisionScope, o: { findings: Finding[]; args: unknown; caller: CallerKind; granted: boolean }): DecisionInput {
  return { ...scope.input, findings: o.findings, args: o.args, caller: o.caller, grants: new Set(o.granted ? [scope.grantKey] : []) };
}
