import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** What a stylesheet, page or SVG must never hold: each would load something from outside the extension. */
const BANNED: [RegExp, string][] = [
  [/@import\b/i, '@import'],
  [/@font-face\b/i, '@font-face'],
  [/\burl\(/i, 'url('],
  [/\bhttps?:\/\//i, 'a remote URL'],
  [/\.(?:woff2?|ttf|otf|eot)\b/i, 'a web font file'],
  // `@\69mport`, `u\72l(`, `u\72 l(`: a CSS backslash escape in an at-rule name or a function name.
  [/@[\w-]*\\|\\[\w\\-]*\s?[\w\\-]*\(/, 'a CSS escape in an at-rule or function name'],
];

/** An attribute that loads a resource, quoted or not, whose value is remote or protocol-relative. */
const REMOTE_ATTRIBUTE = /\b(?:src|href|xlink:href|srcset|imagesrcset|action|formaction|poster|data)\s*=\s*["']?\s*(?:https?:|\/\/)/i;
/** A srcset whose later candidate is protocol-relative (`x.png 1x, //host/y.png 2x`). */
const REMOTE_CANDIDATE = /\b(?:srcset|imagesrcset)\s*=\s*["']?[^"'>]*,\s*\/\//i;
/** A refresh, in any attribute order, with or without `url=`: an extension page never reloads itself or goes elsewhere. */
const META_REFRESH = /<meta\b[^>]*\bhttp-equiv\s*=\s*["']?\s*refresh\b/i;
/** Any backslash in a stylesheet: a CSS escape can spell a property, a function or a URL (ui.css has none). */
const CSS_BACKSLASH = /\\/;

/** Named character references an attacker would use to spell a URL. */
const NAMED_REFS: Readonly<Record<string, string>> = Object.freeze({ colon: ':', sol: '/', period: '.', amp: '&', quot: '"', apos: "'", lpar: '(', rpar: ')', bsol: '\\', commat: '@', tab: '\t', newline: '\n' });

/** The text with HTML character references decoded (`&#104;`, `&#x2F;`, `&sol;`), so they cannot hide a URL. */
export function decodeCharacterReferences(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));?/gi, (whole, dec?: string, hex?: string, name?: string) => {
    // A code point above U+10FFFF is not a character: left as written, never thrown on.
    const code = dec !== undefined ? Number(dec) : hex !== undefined ? parseInt(hex, 16) : undefined;
    if (code !== undefined) return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
    return NAMED_REFS[name!.toLowerCase()] ?? whole;
  });
}

/**
 * Every CSS, HTML and SVG file under `dir` (any depth) that could load something from outside the
 * extension: `relative/path: what`. Pages and SVGs are read with character references decoded; an
 * SVG's namespace declarations (`xmlns="http://www.w3.org/2000/svg"`) are names, not loads, and are
 * dropped first. Scripts are not read: the bundles hold XML namespace URIs (SVG, MathML) as plain
 * strings, and no network code is allowed in them anyway (ESLint).
 */
export function remoteAssetProblems(dir: string): string[] {
  const found: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) found.push(...remoteTextProblems(relative(dir, path).split(sep).join('/'), () => readFileSync(path, 'utf8')));
    }
  };
  walk(dir);
  return found;
}

/**
 * The same check for one file: `name` is its relative path (forward slashes), `text` gives its
 * UTF-8 text. Only CSS, HTML and SVG files are read; any other name gives no problem.
 * Also used on the entries of the store zip (scripts/package-check.ts).
 */
export function remoteTextProblems(name: string, text: () => string): string[] {
  if (!/\.(?:css|html|svg)$/.test(name)) return [];
  const found: string[] = [];
  const markup = !name.endsWith('.css');
  let t = text();
  // Decoded, then without tab, newline and carriage return: the URL parser drops them (`ht&#9;tps:`).
  if (markup) t = decodeCharacterReferences(t).replace(/[\t\n\r]/g, '');
  if (name.endsWith('.svg')) t = t.replace(/\sxmlns(?::[\w-]+)?\s*=\s*(["'])[^"']*\1/g, '');
  for (const [re, what] of BANNED) if (re.test(t)) found.push(`${name}: ${what}`);
  if (!markup && CSS_BACKSLASH.test(t)) found.push(`${name}: a backslash (a CSS escape)`);
  if (markup && (REMOTE_ATTRIBUTE.test(t) || REMOTE_CANDIDATE.test(t))) found.push(`${name}: a remote src or href`);
  if (markup && META_REFRESH.test(t)) found.push(`${name}: a refresh to another address`);
  return found;
}
