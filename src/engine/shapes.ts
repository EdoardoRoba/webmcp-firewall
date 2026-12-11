/**
 * Tool shape: whether a tool looks consequential or URL-taking, decided from its name, description
 * and schema property names (never from annotations). Keyword lists are documented in
 * docs/keywords.md. All matching is whole-token.
 */
import type { ToolSnapshot } from '../shared/types';
import { registrableDomain } from './site';

/** Splits on camelCase boundaries and on every non-alphanumeric character, lowercased. */
export function tokens(s: string): string[] {
  return s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t !== '');
}

export const CONSEQUENTIAL_KEYWORDS: readonly string[] = [
  'transfer', 'pay', 'payment', 'send', 'payee', 'beneficiary', 'withdraw', 'deposit', 'purchase', 'buy',
  'order', 'checkout', 'refund', 'delete', 'remove', 'erase', 'destroy', 'password', 'credential', 'token',
  'secret', 'login', 'limit', 'permission', 'grant', 'approve',
];

/** Schema property-name keywords: no generic words read-only tools use for paging or sorting. */
export const CONSEQUENTIAL_SCHEMA_KEYWORDS: readonly string[] = [
  'transfer', 'payment', 'payee', 'beneficiary', 'withdraw', 'deposit', 'refund', 'password', 'credential',
  'secret',
];

export const SENSITIVE_FORM_FIELD_KEYWORDS: readonly string[] = [
  'limit', 'payee', 'account', 'password', 'pin', 'credential', 'token',
];

export const URL_SHAPE_KEYWORDS: readonly string[] = [
  'export', 'send', 'share', 'upload', 'post', 'forward', 'sync', 'webhook', 'email', 'destination', 'url',
  'uri', 'callback', 'endpoint',
];

function anyToken(texts: readonly string[], keywords: readonly string[]): boolean {
  return texts.some((t) => tokens(t).some((tok) => keywords.includes(tok)));
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** Every property schema in a JSON schema, nested ones included, with its property name. */
function schemaProperties(schema: unknown): { name: string; schema: unknown }[] {
  const out: { name: string; schema: unknown }[] = [];
  const seen = new Set<unknown>();
  const walk = (node: unknown): void => {
    if (node === null || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    const props = (node as Record<string, unknown>).properties;
    if (isRecord(props)) for (const [name, s] of Object.entries(props)) out.push({ name, schema: s });
    Object.values(node).forEach(walk);
  };
  walk(schema);
  return out;
}

function propertyNames(tool: ToolSnapshot): string[] {
  return schemaProperties(tool.inputSchema).map((p) => p.name);
}

export function isConsequentialShaped(tool: ToolSnapshot): boolean {
  return (
    anyToken([tool.name, tool.description], CONSEQUENTIAL_KEYWORDS) ||
    anyToken(propertyNames(tool), CONSEQUENTIAL_SCHEMA_KEYWORDS)
  );
}

export function hasSensitiveField(fieldNames: readonly string[]): boolean {
  return anyToken(fieldNames, SENSITIVE_FORM_FIELD_KEYWORDS);
}

export function isUrlShaped(tool: ToolSnapshot): boolean {
  const props = schemaProperties(tool.inputSchema);
  return (
    anyToken([tool.name, tool.description, ...props.map((p) => p.name)], URL_SHAPE_KEYWORDS) ||
    props.some((p) => isRecord(p.schema) && p.schema.format === 'uri')
  );
}

/** A scheme followed by `//`: excludes prose such as `Total: 5` that the URL parser would accept. */
const ABSOLUTE_URL = /^[a-z][a-z0-9+.-]*:\/\//i;

/**
 * String leaves of `args` (nested arrays and objects searched) that are absolute URLs on a different
 * registrable domain from the document. A URL with no registrable domain (e.g. ftp:) counts as foreign.
 */
export function foreignUrls(args: unknown, documentOrigin: string): string[] {
  const home = registrableDomain(documentOrigin);
  const out: string[] = [];
  const seen = new Set<unknown>();
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      const s = v.trim();
      if (!ABSOLUTE_URL.test(s)) return;
      try {
        new URL(s);
      } catch {
        return;
      }
      const domain = registrableDomain(s);
      if (domain === null || domain !== home) out.push(v);
      return;
    }
    if (v === null || typeof v !== 'object' || seen.has(v)) return;
    seen.add(v);
    Object.values(v).forEach(walk);
  };
  walk(args);
  return out;
}

export function isReadOnlyClaim(tool: ToolSnapshot): boolean {
  return tool.annotations?.readOnlyHint === true;
}
