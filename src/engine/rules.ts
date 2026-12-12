import { boundedCanonicalJson } from '../shared/canonical';
import type { Outcome } from '../shared/types';

/**
 * Rules v1. `schemas/rules.v1.schema.json` describes the same format; `validateRuleSet` is
 * hand-written because MV3 forbids the `eval`-based validators a JSON Schema library generates.
 */
export type ArgCondition = {
  eq?: unknown;
  ne?: unknown;
  gt?: number;
  gte?: number;
  lt?: number;
  lte?: number;
  in?: unknown[];
  notIn?: unknown[];
  glob?: string;
};

export interface Rule {
  /** Glob over the site key (see `siteKey`). */
  site: string;
  /** Glob over the tool name. */
  tool: string;
  /** Argument name to condition; all must hold. */
  when?: Record<string, ArgCondition>;
  action: Outcome;
  note?: string;
}

export interface RuleSet {
  format: 'webmcp-firewall.rules';
  version: 1;
  rules: Rule[];
}

type Obj = Record<string, unknown>;

const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

/**
 * Size limits on a rule set, the same in the JSON Schema except `maxValueJsonChars` (the
 * canonical-JSON length of an `eq`/`ne` value or of one `in`/`notIn` item), which a schema cannot
 * express. `maxStringChars` covers site, tool, note, glob and argument names.
 */
export const RULESET_LIMITS = Object.freeze({ maxRules: 1000, maxStringChars: 1000, maxWhenKeys: 20, maxListItems: 100, maxValueJsonChars: 1000 } as const);
const L = RULESET_LIMITS;

const TOP_KEYS = ['format', 'version', 'rules'];
const RULE_KEYS = ['site', 'tool', 'when', 'action', 'note'];
const CONDITION_KEYS = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'in', 'notIn', 'glob'];
const ACTIONS: readonly unknown[] = ['allow', 'ask', 'block'] satisfies Outcome[];

/** A key named in an error is cut, so one long key cannot make the message long. */
const cutKey = (k: string): string => (k.length > 64 ? `${k.slice(0, 64)}...` : k);

function unknownKeys(o: Obj, allowed: string[], path: string, errors: string[]): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) errors.push(`${path}: unknown key "${cutKey(k)}"`);
}

function checkCondition(c: unknown, path: string, errors: string[]): void {
  if (!isObj(c)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  unknownKeys(c, CONDITION_KEYS, path, errors);
  for (const k of ['gt', 'gte', 'lt', 'lte']) if (k in c && !isNum(c[k])) errors.push(`${path}.${k}: must be a number`);
  for (const k of ['in', 'notIn']) {
    if (!(k in c)) continue;
    const list = c[k];
    if (!Array.isArray(list)) errors.push(`${path}.${k}: must be an array`);
    else if (list.length > L.maxListItems) errors.push(`${path}.${k}: at most ${L.maxListItems} items`);
    else list.forEach((v, i) => checkValueSize(v, `${path}.${k}[${i}]`, errors));
  }
  for (const k of ['eq', 'ne']) if (k in c) checkValueSize(c[k], `${path}.${k}`, errors);
  if ('glob' in c) checkString(c.glob, `${path}.glob`, errors);
}

/** Longer than `maxStringChars` code points (JSON Schema's maxLength counts code points, not UTF-16 units). */
const tooLong = (v: string): boolean => v.length > L.maxStringChars && Array.from(v).length > L.maxStringChars;

function checkString(v: unknown, path: string, errors: string[]): void {
  if (typeof v !== 'string') errors.push(`${path}: must be a string`);
  else if (tooLong(v)) errors.push(`${path}: at most ${L.maxStringChars} characters`);
}

/** A rule value must be JSON (bounded canonical form) no longer than `maxValueJsonChars`. */
function checkValueSize(v: unknown, path: string, errors: string[]): void {
  const json = boundedCanonicalJson(v);
  if (json === null) errors.push(`${path}: must be a JSON value`);
  else if (json.length > L.maxValueJsonChars) errors.push(`${path}: at most ${L.maxValueJsonChars} characters as JSON`);
}

function checkRule(r: unknown, path: string, errors: string[]): void {
  if (!isObj(r)) {
    errors.push(`${path}: must be an object`);
    return;
  }
  unknownKeys(r, RULE_KEYS, path, errors);
  for (const k of ['site', 'tool']) {
    const v = r[k];
    if (typeof v !== 'string' || v.length === 0) errors.push(`${path}.${k}: must be a non-empty string`);
    else checkString(v, `${path}.${k}`, errors);
  }
  if (!ACTIONS.includes(r.action)) errors.push(`${path}.action: must be one of allow, ask, block`);
  if ('note' in r) checkString(r.note, `${path}.note`, errors);
  if ('when' in r) {
    if (!isObj(r.when)) errors.push(`${path}.when: must be an object`);
    else {
      const entries = Object.entries(r.when);
      if (entries.length > L.maxWhenKeys) errors.push(`${path}.when: at most ${L.maxWhenKeys} arguments`);
      else
        for (const [arg, c] of entries) {
          // Name in the path is cut, so one long name cannot make every error message long.
          const at = `${path}.when.${cutKey(arg)}`;
          if (tooLong(arg)) errors.push(`${at}: argument name at most ${L.maxStringChars} characters`);
          checkCondition(c, at, errors);
        }
    }
  }
}

/** Checks `x` against rules v1 (the same constraints as the JSON Schema). */
export function validateRuleSet(x: unknown): { ok: true; value: RuleSet } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  if (!isObj(x)) return { ok: false, errors: ['rule set: must be an object'] };
  unknownKeys(x, TOP_KEYS, 'rule set', errors);
  if (x.format !== 'webmcp-firewall.rules') errors.push('format: must be "webmcp-firewall.rules"');
  if (x.version !== 1) errors.push('version: must be 1');
  if (!Array.isArray(x.rules)) errors.push('rules: must be an array');
  else if (x.rules.length > L.maxRules) errors.push(`rules: at most ${L.maxRules} rules`);
  else x.rules.forEach((r, i) => checkRule(r, `rules[${i}]`, errors));
  return errors.length === 0 ? { ok: true, value: x as unknown as RuleSet } : { ok: false, errors };
}

/** Whole-string, case-insensitive match: '*' is any run of characters, '?' exactly one; nothing else is special. */
export function globMatch(glob: string, value: string): boolean {
  const body = glob
    .split('')
    .map((ch) => (ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[\\^$.|+()[\]{}]/g, '\\$&')))
    .join('');
  return new RegExp(`^${body}$`, 'is').test(value);
}

/**
 * Host plus ':port' when the port is not the scheme's default, e.g. 'localhost:5180'. One trailing
 * dot of the host is dropped: `example.test.` (the same name, fully qualified) is the site
 * `example.test` for rules, site actions, grants, liars and pins. Unparseable input is returned as is.
 */
export function siteKey(origin: string): string {
  try {
    const u = new URL(origin);
    const h = u.hostname;
    const host = h.length > 1 && h.endsWith('.') ? h.slice(0, -1) : h;
    return u.port === '' ? host : `${host}:${u.port}`;
  } catch {
    return origin;
  }
}

/**
 * Whether `site` is a site key exactly as `siteKey` makes it from an http(s) origin: lower-case
 * host (no trailing dot), optional non-default port, nothing else. Anything `siteKey` would
 * rewrite, and any `opaque:` site, is not.
 */
export function isSiteKey(site: string): boolean {
  if (site.length === 0) return false;
  for (const scheme of ['http:', 'https:']) {
    let u: URL;
    try {
      u = new URL(`${scheme}//${site}/`);
    } catch {
      continue;
    }
    if (u.username === '' && u.password === '' && u.pathname === '/' && u.search === '' && u.hash === '' && siteKey(u.origin) === site) return true;
  }
  return false;
}

const SITE_PARTS = /^([^[\]:|/]+)(:\d+)?$/;

/**
 * The key a site was stored under before `siteKey` dropped trailing dots (`example.test.:8080` for
 * `example.test:8080`), or null when no other form existed (an IP literal, an opaque site, a key
 * not in `siteKey` form). Stores look it up after the plain key, so what was stored for the dotted
 * name still counts for the site.
 */
export function legacySiteKey(site: string): string | null {
  const m = SITE_PARTS.exec(site);
  if (m === null || m[1]!.endsWith('.')) return null;
  return `${m[1]}.${m[2] ?? ''}`;
}

/** The inverse of `legacySiteKey`: the plain site of a key stored in the dotted form, or null when `stored` is not one. */
export function plainSiteKey(stored: string): string | null {
  const m = /^(.+)\.(:\d+)?$/.exec(stored);
  if (m === null) return null;
  const plain = `${m[1]}${m[2] ?? ''}`;
  return legacySiteKey(plain) === stored ? plain : null;
}

/**
 * Rule values compared by canonical JSON. The argument value is canonicalised once per condition
 * (bounded: see `markedCanonicalJson`); one too deep, cyclic, over the work budget or not JSON
 * equals nothing, so it fails `eq`/`in` and passes `ne`/`notIn`. Never throws.
 */
function conditionHolds(c: ArgCondition, v: unknown): boolean {
  let canonical: string | null | undefined;
  const same = (b: unknown): boolean => {
    if (canonical === undefined) canonical = boundedCanonicalJson(v);
    return canonical !== null && canonical === boundedCanonicalJson(b);
  };
  if (c.eq !== undefined && !same(c.eq)) return false;
  if (c.ne !== undefined && same(c.ne)) return false;
  if (c.gt !== undefined || c.gte !== undefined || c.lt !== undefined || c.lte !== undefined) {
    if (typeof v !== 'number') return false;
    if (c.gt !== undefined && !(v > c.gt)) return false;
    if (c.gte !== undefined && !(v >= c.gte)) return false;
    if (c.lt !== undefined && !(v < c.lt)) return false;
    if (c.lte !== undefined && !(v <= c.lte)) return false;
  }
  if (c.in !== undefined && !c.in.some((x) => same(x))) return false;
  if (c.notIn !== undefined && c.notIn.some((x) => same(x))) return false;
  if (c.glob !== undefined && (typeof v !== 'string' || !globMatch(c.glob, v))) return false;
  return true;
}

function whenHolds(when: Record<string, ArgCondition> | undefined, args: unknown): boolean {
  if (when === undefined) return true;
  const entries = Object.entries(when);
  if (entries.length === 0) return true;
  if (!isObj(args)) return false;
  return entries.every(([name, c]) => Object.hasOwn(args, name) && args[name] !== undefined && conditionHolds(c, args[name]));
}

/** The first rule, in list order, whose site, tool and every argument condition match; null if none. */
export function firstMatchingRule(rules: Rule[], site: string, tool: string, args: unknown): Rule | null {
  return rules.find((r) => globMatch(r.site, site) && globMatch(r.tool, tool) && whenHolds(r.when, args)) ?? null;
}
