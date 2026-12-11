/**
 * Tool shape: whether a tool looks consequential or URL-taking, decided from its name, description
 * and schema property names (never from annotations). Keyword lists are documented in
 * docs/keywords.md. All matching is whole-token.
 */
import type { ToolSnapshot } from '../shared/types';
import { registrableDomain } from './site';

/** Splits on camelCase boundaries, between letters and digits, and on every non-alphanumeric character, lowercased. */
export function tokens(s: string): string[] {
  return s
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .toLowerCase()
    .replace(/(?<=[a-z])(?=[0-9])|(?<=[0-9])(?=[a-z])/g, ' ')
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

/** A schema nested deeper than this is not walked further; the tool is then treated as consequential and URL-shaped. */
export const MAX_SCHEMA_DEPTH = 64;
/** A schema with more values than this (objects, arrays, primitives and keys each count one) is not walked further; same treatment. */
export const MAX_SCHEMA_NODES = 10_000;

interface SchemaWalk {
  props: { name: string; schema: unknown }[];
  /** The schema went past MAX_SCHEMA_DEPTH or MAX_SCHEMA_NODES: the property list is incomplete. */
  overCap: boolean;
}

/**
 * Walks are cached per schema object, because one call asks for the shape several times. The cache
 * is only sound because every schema passed to the exported shape functions is an engine-owned
 * snapshot that nobody changes afterwards (a registration's structured-cloned `inputSchema`, or a
 * synthetic form schema): never pass a page-owned reference that could be mutated later.
 */
const walkCache = new WeakMap<object, SchemaWalk>();

/**
 * Stands for a schema the engine could not see (the page's could not be copied, or the call names a
 * registration the engine never received). Matched by identity, so no page value can equal it; the
 * shape functions treat it like a schema over the walk caps: consequential and URL-shaped.
 */
export const UNKNOWN_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({ type: 'object', description: '(schema not available)' });

function schemaProperties(schema: unknown): SchemaWalk {
  if (schema === UNKNOWN_SCHEMA) return { props: [], overCap: true };
  if (schema === null || typeof schema !== 'object') return { props: [], overCap: false };
  let walk = walkCache.get(schema);
  if (walk === undefined) {
    walk = walkSchema(schema);
    walkCache.set(schema, walk);
  }
  return walk;
}

/**
 * Every property schema in a JSON schema, nested ones included, with its property name. Walked
 * iteratively with depth and work caps (page-controlled input must not overflow the stack or take
 * long). Property names are read from each object's `properties` when that object is walked,
 * whatever else points at the same `properties` object; `seen` only stops descending twice.
 */
function walkSchema(schema: object): SchemaWalk {
  const props: { name: string; schema: unknown }[] = [];
  const seen = new Set<unknown>();
  const recorded = new Set<object>();
  const stack: { node: object; depth: number }[] = [{ node: schema, depth: 0 }];
  // Every key and value visited is charged (and `seen` descends into a shared reference once), so
  // neither width nor shared references can make the walk large; enumeration stops when it runs out.
  let budget = MAX_SCHEMA_NODES;
  const over: SchemaWalk = { props: [], overCap: true };
  const visit = (child: unknown, depth: number): void => {
    if (child !== null && typeof child === 'object' && !seen.has(child)) stack.push({ node: child, depth });
  };
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (seen.has(node)) continue;
    if (depth > MAX_SCHEMA_DEPTH || --budget < 0) return over;
    seen.add(node);
    if (Array.isArray(node)) {
      if ((budget -= node.length) < 0) return over;
      for (const child of node) visit(child, depth + 1);
      continue;
    }
    const obj = node as Record<string, unknown>;
    const p = obj.properties;
    if (isRecord(p) && !recorded.has(p)) {
      recorded.add(p);
      for (const name in p) {
        if (!Object.hasOwn(p, name)) continue;
        if (--budget < 0) return over;
        props.push({ name, schema: p[name] });
      }
    }
    for (const k in obj) {
      if (!Object.hasOwn(obj, k)) continue;
      if ((budget -= 2) < 0) return over;
      visit(obj[k], depth + 1);
    }
  }
  return { props, overCap: false };
}

/**
 * Whether a schema is small enough to compare whole: within the walk caps and with at least one
 * property. Uses the cached walk, so it is cheap after the first shape question on that schema.
 * `schema` must be an engine-owned snapshot nobody mutates (see walkCache).
 */
export function isComparableSchema(schema: unknown): boolean {
  const walk = schemaProperties(schema);
  return !walk.overCap && walk.props.length > 0;
}

/**
 * Consequential-shaped by name, description or schema property names; a schema over the walk caps
 * counts as consequential. `tool` must be an engine-owned snapshot nobody mutates (see walkCache).
 */
export function isConsequentialShaped(tool: ToolSnapshot): boolean {
  if (anyToken([tool.name, tool.description], CONSEQUENTIAL_KEYWORDS)) return true;
  const walk = schemaProperties(tool.inputSchema);
  return walk.overCap || anyToken(walk.props.map((p) => p.name), CONSEQUENTIAL_SCHEMA_KEYWORDS);
}

/**
 * What the schema alone shows (for scan reports): `unavailable` when the engine could not see it
 * (UNKNOWN_SCHEMA) or it is over the walk caps; else whether a property name is a
 * CONSEQUENTIAL_SCHEMA_KEYWORDS word and whether a property has `format: 'uri'`. `schema` must be an
 * engine-owned snapshot nobody mutates (see walkCache).
 */
export function schemaFacts(schema: unknown): { unavailable: boolean; consequentialFields: boolean; uriField: boolean } {
  const walk = schemaProperties(schema);
  if (walk.overCap) return { unavailable: true, consequentialFields: false, uriField: false };
  return {
    unavailable: false,
    consequentialFields: anyToken(walk.props.map((p) => p.name), CONSEQUENTIAL_SCHEMA_KEYWORDS),
    uriField: walk.props.some((p) => isRecord(p.schema) && p.schema.format === 'uri'),
  };
}

export function hasSensitiveField(fieldNames: readonly string[]): boolean {
  return anyToken(fieldNames, SENSITIVE_FORM_FIELD_KEYWORDS);
}

/**
 * URL-shaped by name, description, property names or a `format: 'uri'` property; a schema over the
 * walk caps counts as URL-shaped. `tool` must be an engine-owned snapshot nobody mutates (see walkCache).
 */
export function isUrlShaped(tool: ToolSnapshot): boolean {
  const walk = schemaProperties(tool.inputSchema);
  return (
    walk.overCap ||
    anyToken([tool.name, tool.description, ...walk.props.map((p) => p.name)], URL_SHAPE_KEYWORDS) ||
    walk.props.some((p) => isRecord(p.schema) && p.schema.format === 'uri')
  );
}

/**
 * Schemes read as URLs even without `//`: the special schemes (the URL parser turns `https:host/x`
 * and `https:/host/x` into `https://host/x`) and known opaque schemes. Any other `word:` prefix with
 * no `//` is prose (`Total: 5`, `Note: x`), not a URL.
 */
const SCHEMES_WITHOUT_SLASHES: readonly string[] = [
  'http', 'https', 'ws', 'wss', 'ftp',
  'mailto', 'tel', 'sms', 'sip', 'sips', 'xmpp', 'news', 'data', 'javascript', 'blob',
];

const SCHEME = /^([a-z][a-z0-9+.-]*):(\/\/)?/i;
/** Two leading slashes in any mix of `/` and `\`: protocol-relative for the URL parser. */
const PROTOCOL_RELATIVE = /^[/\\]{2}/;

/**
 * Parses a string that is written as a URL: `scheme://…`, a scheme from SCHEMES_WITHOUT_SLASHES, or
 * protocol-relative (`//host/…`, `/\host/…`, `\\host/…`) resolved against the document. As the URL
 * parser does, tabs and newlines are dropped and leading and trailing C0 controls and spaces are
 * stripped first. Anything else gives null.
 */
function parseUrlLike(raw: string, documentOrigin: string): URL | null {
  // eslint-disable-next-line no-control-regex
  const s = raw.replace(/[\t\n\r]/g, '').replace(/^[\u0000- ]+|[\u0000- ]+$/g, '');
  try {
    if (PROTOCOL_RELATIVE.test(s)) return new URL(s, documentOrigin);
    const m = SCHEME.exec(s);
    if (m === null || (m[2] === undefined && !SCHEMES_WITHOUT_SLASHES.includes(m[1]!.toLowerCase()))) return null;
    // No base: `http:host/x` is absolute here, as it is to a tool that calls `new URL(value)`.
    return new URL(s);
  } catch {
    return null;
  }
}

const MAILTO_RECIPIENT_PARAMS = ['to', 'cc', 'bcc'];

/** Domains of the comma-separated addresses in a `mailto:` part (`Name <a@b>` allowed). */
function addressDomains(list: string): string[] {
  return list
    .split(',')
    .map((addr) => addr.slice(addr.lastIndexOf('@') + 1).trim().replace(/[>\s].*$/, ''))
    .filter((host) => host !== '');
}

/**
 * The registrable domains a URL points at: its host for hierarchical URLs, every recipient domain
 * for `mailto:` (path and `to`/`cc`/`bcc`), the inner origin for `blob:`. Empty when it names no
 * host (`tel:`, `data:`, ...). Null entries are domains that could not be worked out.
 */
function urlDomains(u: URL): (string | null)[] {
  const ofHost = (host: string) => registrableDomain(`http://${host}/`);
  if (u.protocol === 'mailto:') {
    let path: string;
    try {
      path = decodeURIComponent(u.pathname);
    } catch {
      return [null];
    }
    const hosts = addressDomains(path);
    for (const [key, value] of u.searchParams) {
      if (MAILTO_RECIPIENT_PARAMS.includes(key.toLowerCase())) hosts.push(...addressDomains(value));
    }
    return hosts.map(ofHost);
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
  // Iterative, so deeply nested args cannot overflow the stack; linear in the number of nodes.
  const stack: unknown[] = [args];
  while (stack.length > 0) {
    const v = stack.pop();
    if (typeof v === 'string') {
      const u = parseUrlLike(v.trim(), documentOrigin);
      if (!u) continue;
      const domains = urlDomains(u);
      if (domains.length === 0 || domains.some((d) => d === null || d !== home)) out.push(v);
      continue;
    }
    if (v === null || typeof v !== 'object' || seen.has(v)) continue;
    seen.add(v);
    const children = Object.values(v);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return out;
}

export function isReadOnlyClaim(tool: ToolSnapshot): boolean {
  return tool.annotations?.readOnlyHint === true;
}
