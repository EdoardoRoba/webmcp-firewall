import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/** What a stylesheet or a page must never hold: each would load something from outside the extension. */
const BANNED: [RegExp, string][] = [
  [/@import\b/i, '@import'],
  [/@font-face\b/i, '@font-face'],
  [/\burl\(/i, 'url('],
  [/\bhttps?:\/\//i, 'a remote URL'],
  [/\.(?:woff2?|ttf|otf|eot)\b/i, 'a web font file'],
];

/** An attribute that loads a resource, with a remote or protocol-relative value. */
const REMOTE_ATTRIBUTE = /\b(?:src|href|srcset|action|poster|data)\s*=\s*["']\s*(?:https?:|\/\/)/i;

/**
 * Every CSS and HTML file under `dir` (any depth) that could load something from outside the
 * extension: `relative/path: what`. Scripts are not read: the bundles hold XML namespace URIs
 * (SVG, MathML) as plain strings, and no network code is allowed in them anyway (ESLint).
 */
export function remoteAssetProblems(dir: string): string[] {
  const found: string[] = [];
  const walk = (d: string): void => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      const path = join(d, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && /\.(?:css|html)$/.test(entry.name)) {
        const name = relative(dir, path).split(sep).join('/');
        const text = readFileSync(path, 'utf8');
        for (const [re, what] of BANNED) if (re.test(text)) found.push(`${name}: ${what}`);
        if (entry.name.endsWith('.html') && REMOTE_ATTRIBUTE.test(text)) found.push(`${name}: a remote src or href`);
      }
    }
  };
  walk(dir);
  return found;
}
