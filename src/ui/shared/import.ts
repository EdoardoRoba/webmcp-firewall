/**
 * Rules import: a rules v1 file, read only as data. Pure. The steps, in order:
 *
 * 1. Size: the file's byte length (`File.size`, never the text length) at most IMPORT_MAX_BYTES;
 *    the caller checks it before reading the file at all and passes it here too.
 * 2. One UTF-8 BOM taken off.
 * 3. A linear scan of the text, before any parse: nesting deeper than IMPORT_MAX_DEPTH (no valid
 *    rule set nests deeper than 70: a value is at most MAX_CANONICAL_DEPTH deep, inside six
 *    levels) is refused, so a megabyte of `[[[[` never reaches a recursive step; and a key written
 *    twice in one object is refused (JSON.parse keeps the last one, while a person reading the file
 *    sees the first).
 * 4. Plain `JSON.parse`, no reviver: it makes every key, `__proto__` and `constructor` included,
 *    an own data property, and nothing here merges the result into another object, so no
 *    prototype changes. Any exception (RangeError included) is "not valid JSON".
 * 5. Not an object with `format: "webmcp-firewall.rules"`: "not a rules file" (a settings backup
 *    file is told apart, as people may pick it).
 * 6. `validateRuleSet`, the engine's own validator (its limits included); the worker checks again
 *    on write.
 *
 * Error messages hold file text only as cut, visible text (`shownInline`), at most ERRORS_MAX of
 * them plus a count. Sites that can never match (`siteNeverMatches`, the rule editor's check) are
 * not refused: the summary counts them, as the Rules list flags them.
 */
import { validateRuleSet, type Rule, type RuleSet } from '../../engine/rules';
import { ruleWarning, siteNeverMatches } from './rule-edit';
import { shownInline } from './text';

export const IMPORT_MAX_BYTES = 1_048_576;
/** Nesting of arrays and objects refused before parsing. */
export const IMPORT_MAX_DEPTH = 80;
/** Errors returned at most (then a count of the rest). */
const ERRORS_MAX = 100;
/** Each error is cut to this many characters before it is made visible. */
const ERROR_CHARS = 200;
/** A key named in an error is cut to this many characters. */
const KEY_CHARS = 40;

export const IMPORT_TEXT = Object.freeze({
  tooLarge: 'This file is larger than 1 MiB, so it was not read. A rules file is much smaller.',
  notJson: 'This file is not valid JSON, so it is not a rules file.',
  tooDeep: `This file nests lists or objects more than ${IMPORT_MAX_DEPTH} levels deep, so it is not a rules file.`,
  notRulesFile: 'This is not a rules file. A rules file has "format": "webmcp-firewall.rules"; Export rules makes one.',
  settingsFile: 'This is not a rules file: it looks like a copy of all the firewall settings. Export rules makes a rules file.',
  duplicateKey: (key: string) => `The file names "${key}" twice in one object, so it is not clear which value counts. Nothing was imported.`,
  moreErrors: (n: number) => `and ${n.toLocaleString('en-US')} more`,
});

export interface ImportSummary {
  rules: number;
  /** Allow rules. */
  allow: number;
  /** Allow rules that need the rule editor's wide-rule warning (`ruleWarning`). */
  wide: number;
  /** Rules whose site can never match (`siteNeverMatches`). */
  neverMatch: number;
}
export type ImportResult = { ok: true; rules: RuleSet; summary: ImportSummary } | { ok: false; errors: string[] };

const BOM = 0xfeff;
const isObj = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const fail = (...errors: string[]): ImportResult => ({ ok: false, errors });

/** A string token's value (its text between the quotes, escapes decoded). */
function keyOf(token: string): string {
  if (!token.includes('\\')) return token.slice(1, -1);
  try {
    const v: unknown = JSON.parse(token);
    return typeof v === 'string' ? v : token.slice(1, -1);
  } catch {
    return token.slice(1, -1);
  }
}

interface Frame {
  keys: Set<string> | null;
  expectKey: boolean;
}

/**
 * One pass over JSON text: whether it nests deeper than IMPORT_MAX_DEPTH, and the first key written
 * twice in one object. Total on text that is not JSON (JSON.parse then refuses it).
 */
export function scanJsonText(text: string): { tooDeep: boolean; duplicate: string | null } {
  const stack: Frame[] = [];
  let duplicate: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 0x22 /* " */) {
      const start = i;
      for (i++; i < text.length; i++) {
        const d = text.charCodeAt(i);
        if (d === 0x5c /* \ */) i++;
        else if (d === 0x22) break;
      }
      const top = stack[stack.length - 1];
      if (top?.keys != null && top.expectKey) {
        top.expectKey = false;
        const key = keyOf(text.slice(start, i + 1));
        if (top.keys.has(key)) duplicate ??= key;
        else top.keys.add(key);
      }
    } else if (c === 0x7b /* { */ || c === 0x5b /* [ */) {
      if (stack.length >= IMPORT_MAX_DEPTH) return { tooDeep: true, duplicate };
      stack.push({ keys: c === 0x7b ? new Set() : null, expectKey: c === 0x7b });
    } else if (c === 0x7d /* } */ || c === 0x5d /* ] */) {
      stack.pop();
    } else if (c === 0x2c /* , */) {
      const top = stack[stack.length - 1];
      if (top?.keys != null) top.expectKey = true;
    }
  }
  return { tooDeep: false, duplicate };
}

/** Counts for the preview. Total on malformed rules. */
export function importSummary(rules: readonly Rule[]): ImportSummary {
  let allow = 0;
  let wide = 0;
  let neverMatch = 0;
  for (const r of rules) {
    if (!isObj(r)) continue;
    if (r.action === 'allow') allow++;
    if (ruleWarning(r) !== null) wide++;
    if (siteNeverMatches(r.site)) neverMatch++;
  }
  return { rules: rules.length, allow, wide, neverMatch };
}

const cleanErrors = (errors: readonly unknown[]): string[] => {
  const shown = errors.slice(0, ERRORS_MAX).map((e) => shownInline(typeof e === 'string' ? e : String(e), ERROR_CHARS));
  return errors.length > ERRORS_MAX ? [...shown, IMPORT_TEXT.moreErrors(errors.length - ERRORS_MAX)] : shown;
};

export function parseRulesImport(text: string, byteLength: number): ImportResult {
  if (typeof byteLength !== 'number' || !Number.isFinite(byteLength) || byteLength < 0 || byteLength > IMPORT_MAX_BYTES) return fail(IMPORT_TEXT.tooLarge);
  if (typeof text !== 'string' || text.length > IMPORT_MAX_BYTES) return fail(IMPORT_TEXT.tooLarge);
  const body = text.charCodeAt(0) === BOM ? text.slice(1) : text;
  const scan = scanJsonText(body);
  if (scan.tooDeep) return fail(IMPORT_TEXT.tooDeep);
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return fail(IMPORT_TEXT.notJson);
  }
  if (scan.duplicate !== null) return fail(IMPORT_TEXT.duplicateKey(shownInline(scan.duplicate, KEY_CHARS)));
  if (!isObj(value) || value.format !== 'webmcp-firewall.rules') {
    return fail(isObj(value) && Object.hasOwn(value, 'userRules') && Object.hasOwn(value, 'preset') ? IMPORT_TEXT.settingsFile : IMPORT_TEXT.notRulesFile);
  }
  let checked: ReturnType<typeof validateRuleSet>;
  try {
    checked = validateRuleSet(value);
  } catch {
    return fail(IMPORT_TEXT.notRulesFile);
  }
  if (!checked.ok) return { ok: false, errors: cleanErrors(checked.errors) };
  return { ok: true, rules: checked.value, summary: importSummary(checked.value.rules) };
}
