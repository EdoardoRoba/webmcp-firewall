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

/**
 * Schemes without `//` that are read as URLs. Any other `word:` prefix with no `//` is prose
 * (`Total: 5`, `Note: x`), not a URL.
 */
const OPAQUE_URL_SCHEMES: readonly string[] = ['mailto', 'tel', 'sms', 'sip', 'sips', 'xmpp', 'news', 'data', 'javascript', 'blob'];

const SCHEME = /^([a-z][a-z0-9+.-]*):(\/\/)?/i;

/**
 * Parses a string that is written as a URL: `scheme://…`, a known opaque scheme (`mailto:` …), or a
 * protocol-relative `//host/…` resolved against the document. Anything else gives null.
 */
function parseUrlLike(s: string, documentOrigin: string): URL | null {
  const m = SCHEME.exec(s);
  const urlLike = s.startsWith('//') || (m !== null && (m[2] !== undefined || OPAQUE_URL_SCHEMES.includes(m[1]!.toLowerCase())));
  if (!urlLike) return null;
  try {
    return new URL(s, documentOrigin);
  } catch {
    return null;
  }
}

/**
 * The registrable domains a URL points at: its host for hierarchical URLs, every address domain for
 * `mailto:`, the inner origin for `blob:`. Empty when it names no host (`tel:`, `data:`, ...).
 */
function urlDomains(u: URL): (string | null)[] {
  const ofHost = (host: string) => registrableDomain(`http://${host}/`);
  if (u.protocol === 'mailto:') {
    return decodeURIComponent(u.pathname)
      .split(',')
      .map((addr) => addr.slice(addr.lastIndexOf('@') + 1).trim())
      .filter((host) => host !== '')
      .map(ofHost);
  }
  if (u.protocol === 'blob:') return [registrableDomain(u.pathname)];
  return u.hostname !== '' ? [ofHost(u.hostname)] : [];
}

/**
 * String leaves of `args` (nested arrays and objects searched) that are URLs (see parseUrlLike)
 * pointing anywhere but the document's registrable domain. A URL that names no host (`tel:`,
 * `data:`, `javascript:`) counts as foreign.
 */
export function foreignUrls(args: unknown, documentOrigin: string): string[] {
  const home = registrableDomain(documentOrigin);
  const out: string[] = [];
  const seen = new Set<unknown>();
  const walk = (v: unknown): void => {
    if (typeof v === 'string') {
      const u = parseUrlLike(v.trim(), documentOrigin);
      if (!u) return;
      const domains = urlDomains(u);
      if (domains.length === 0 || domains.some((d) => d === null || d !== home)) out.push(v);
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
