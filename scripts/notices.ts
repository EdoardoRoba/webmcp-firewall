/**
 * `npm run notices`: writes THIRD_PARTY_NOTICES.txt from the packages bundled into the extension.
 *
 * The bundled packages are the bare imports of `src` (type-only imports are erased by the build)
 * and, transitively, what they depend on in package-lock.json. Each is listed with its name, its
 * installed version, its licence and the licence text from its own LICENSE file in node_modules.
 * The Public Suffix List data that tldts compiles into its code has a section of its own.
 * The output is sorted and holds no timestamp and no local path, so it only changes when a
 * bundled package does; tests/unit/notices.test.ts fails when the committed file is stale.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface RuntimePackage {
  name: string;
  version: string;
  /** The SPDX id from the package's package.json `license` field, or '' when it has none. */
  licence: string;
  /** The package's own licence file, line endings normalised; '' when it has none. */
  licenceText: string;
  /** The package's source repository as an https URL, or null when package.json names none. */
  repository: string | null;
}

/** The licences a bundled package may carry. */
export const ALLOWED_LICENCES: readonly string[] = Object.freeze(['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD']);

/** The committed notices file at the repository root (the build copies it into the extension). */
export const NOTICES_PATH = 'THIRD_PARTY_NOTICES.txt';

/** The licence of the Public Suffix List data (https://publicsuffix.org/list/). */
export const PSL_LICENCE = 'MPL-2.0';

const LICENCE_FILE = /^(licen[cs]e|copying)(\.(md|txt))?$/i;
const SOURCE_FILE = /\.(ts|tsx|js|mjs|jsx)$/;
const RULE = '='.repeat(72);
const THIN = '-'.repeat(72);

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir)
    .sort()
    .flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? sourceFiles(p) : SOURCE_FILE.test(n) ? [p] : [];
    });
}

/** `preact/hooks` → `preact`; `@scope/pkg/sub` → `@scope/pkg`. */
function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!;
}

/**
 * The package names `src` imports (sorted, unique): static `import`/`export ... from` (also after a
 * block comment on the same line), side-effect imports, dynamic `import()` and `require()` with a
 * quoted or plain template-literal name. Relative imports, `node:` built-ins and `import type` /
 * `export type` statements (erased by the build) are left out. Throws on a dynamic `import()` or a
 * `require()` whose name is not a literal (a template with `${`, a variable): the bundled package
 * cannot be told from the text, so the notices could miss it.
 */
export function srcImports(root: string = process.cwd()): string[] {
  const names = new Set<string>();
  const statement = /(?:^|[;\n}]|\*\/)\s*(?:import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s*)?['"]([^'"]+)['"]/g;
  const call = /\b(?:import|require)\s*\(\s*([^)]*?)\s*\)/g;
  for (const file of sourceFiles(join(root, 'src'))) {
    const code = readFileSync(file, 'utf8');
    const specifiers = [...code.matchAll(statement)].filter((m) => m[1] === undefined).map((m) => m[2]!);
    for (const m of code.matchAll(call)) {
      const literal = /^(['"`])([^'"`$]+)\1$/.exec(m[1]!);
      if (literal === null) throw new Error(`${relative(root, file)}: cannot tell which package ${m[0]} loads`);
      specifiers.push(literal[2]!);
    }
    for (const s of specifiers) if (!s.startsWith('.') && !s.startsWith('/') && !s.startsWith('node:')) names.add(packageName(s));
  }
  return [...names].sort();
}

/** A package.json `repository` field as an https URL (GitHub shorthands and git URLs), or null. */
export function repositoryUrl(field: unknown): string | null {
  const raw = typeof field === 'string' ? field : typeof field === 'object' && field !== null && typeof (field as { url?: unknown }).url === 'string' ? (field as { url: string }).url : null;
  if (raw === null) return null;
  if (/^(github:)?[\w.-]+\/[\w.-]+$/.test(raw)) return `https://github.com/${raw.replace(/^github:/, '')}`;
  const url = raw
    .replace(/^git\+/, '')
    .replace(/^(ssh:\/\/)?git@([^:/]+)[:/]/, 'https://$2/')
    .replace(/^git:\/\//, 'https://')
    .replace(/\.git$/, '');
  return /^https:\/\/[^\s]+$/.test(url) ? url : null;
}

interface LockEntry {
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}

/** The lock path a dependency of the package at `from` resolves to, as Node would find it. */
function resolveInLock(packages: Record<string, LockEntry>, from: string, name: string): string | null {
  let base = from;
  for (;;) {
    const candidate = base === '' ? `node_modules/${name}` : `${base}/node_modules/${name}`;
    if (packages[candidate] !== undefined) return candidate;
    if (base === '') return null;
    const up = base.lastIndexOf('/node_modules/');
    base = up < 0 ? '' : base.slice(0, up);
  }
}

function licenceOf(meta: { license?: unknown; licenses?: unknown }): string {
  if (typeof meta.license === 'string') return meta.license;
  if (typeof meta.license === 'object' && meta.license !== null && typeof (meta.license as { type?: unknown }).type === 'string') return (meta.license as { type: string }).type;
  return '';
}

function licenceText(dir: string): string {
  const file = readdirSync(dir)
    .filter((n) => LICENCE_FILE.test(n))
    .sort()[0];
  if (file === undefined) return '';
  return readFileSync(join(dir, file), 'utf8').replace(/\r\n?/g, '\n').replace(/\s+$/, '');
}

/**
 * The packages bundled into the extension, sorted by name: the bare imports of `<root>/src` and
 * their dependencies, transitively, from `<root>/package-lock.json`; version, licence and licence
 * text from `<root>/node_modules`. Throws when `src` imports a package that is not a runtime
 * dependency in package.json (a devDependency is never bundled on purpose) or that is not installed.
 */
export function runtimePackages(root: string = process.cwd()): RuntimePackage[] {
  const deps = Object.keys(readJson<{ dependencies?: Record<string, string> }>(join(root, 'package.json')).dependencies ?? {});
  const roots = srcImports(root);
  const stray = roots.filter((n) => !deps.includes(n));
  if (stray.length > 0) throw new Error(`src imports packages that are not runtime dependencies in package.json: ${stray.join(', ')}`);
  const packages = readJson<{ packages: Record<string, LockEntry> }>(join(root, 'package-lock.json')).packages;
  const seen = new Map<string, string>();
  const visit = (from: string, name: string): void => {
    const at = resolveInLock(packages, from, name);
    if (at === null) throw new Error(`${name} is not in package-lock.json`);
    if (seen.has(at)) return;
    seen.set(at, name);
    const entry = packages[at]!;
    for (const d of Object.keys({ ...entry.dependencies, ...entry.optionalDependencies }).sort()) {
      // An optional dependency that is not installed is not bundled.
      if (entry.optionalDependencies?.[d] !== undefined && resolveInLock(packages, at, d) === null) continue;
      visit(at, d);
    }
  };
  for (const name of roots) visit('', name);
  const out = [...seen.entries()].map(([at, name]): RuntimePackage => {
    const dir = join(root, ...at.split('/'));
    if (!existsSync(join(dir, 'package.json'))) throw new Error(`${name} is not installed (run npm ci)`);
    const meta = readJson<{ version: string; license?: unknown; repository?: unknown }>(join(dir, 'package.json'));
    return { name, version: meta.version, licence: licenceOf(meta), licenceText: licenceText(dir), repository: repositoryUrl(meta.repository) };
  });
  return out.sort((a, b) => (a.name === b.name ? (a.version < b.version ? -1 : 1) : a.name < b.name ? -1 : 1));
}

/** One line per package whose licence is not in ALLOWED_LICENCES or that has no licence file. */
export function licenceProblems(pkgs: readonly RuntimePackage[]): string[] {
  const out: string[] = [];
  for (const p of pkgs) {
    if (!ALLOWED_LICENCES.includes(p.licence)) out.push(`${p.name} ${p.version}: licence ${p.licence === '' ? '(none)' : p.licence} is not allowed`);
    if (p.licenceText === '') out.push(`${p.name} ${p.version}: no licence file`);
  }
  return out.sort();
}

/** The Public Suffix List section, present when tldts (which compiles the list into its code) is bundled. */
function pslSection(tldts: RuntimePackage): string {
  return [
    RULE,
    'Data: Public Suffix List',
    `Licence: ${PSL_LICENCE}`,
    'Source: https://publicsuffix.org/list/',
    THIN,
    `tldts ${tldts.version} compiles the Public Suffix List (https://publicsuffix.org/list/) into its`,
    'code; the extension bundles that data as part of tldts. The Public Suffix List is published',
    `under the Mozilla Public License, version 2.0 (${PSL_LICENCE}). The licence text is at`,
    'https://mozilla.org/MPL/2.0/.',
    '',
    `What the extension contains is a compiled form of the list: the generated file src/data/trie.ts`,
    `of the tldts ${tldts.version} package on npm. It is not the list's source form.`,
    'The source form is the list itself, published at https://publicsuffix.org/list/.',
    // Named in tldts's README, which links the list's change history there.
    "The list's repository: https://github.com/publicsuffix/list.",
    `tldts's repository, as its package.json names it: ${tldts.repository ?? '(none named)'}.`,
  ].join('\n');
}

/** The text of THIRD_PARTY_NOTICES.txt: deterministic (sorted, no time, no local path). */
export function noticesText(pkgs: readonly RuntimePackage[]): string {
  const sorted = [...pkgs].sort((a, b) => (a.name === b.name ? (a.version < b.version ? -1 : 1) : a.name < b.name ? -1 : 1));
  const head = [
    'Third-party notices for WebMCP Firewall',
    '',
    'WebMCP Firewall is licensed under the Apache License, version 2.0 (see LICENSE).',
    'It bundles the packages below. Each is listed with its version, its licence and the',
    'licence text from the package itself. This file is generated by `npm run notices`;',
    'do not edit it by hand.',
  ].join('\n');
  const sections = sorted.map((p) =>
    [RULE, `Package: ${p.name} ${p.version}`, `Licence: ${p.licence === '' ? '(none)' : p.licence}`, ...(p.repository === null ? [] : [`Source: ${p.repository}`]), THIN, p.licenceText === '' ? '(no licence file)' : p.licenceText].join('\n'),
  );
  const tldts = sorted.find((p) => p.name === 'tldts');
  return `${[head, ...sections, ...(tldts === undefined ? [] : [pslSection(tldts)])].join('\n\n')}\n`;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pkgs = runtimePackages();
  const problems = licenceProblems(pkgs);
  if (problems.length > 0) {
    console.error(problems.join('\n'));
    process.exit(1);
  }
  writeFileSync(NOTICES_PATH, noticesText(pkgs));
  console.warn(`Wrote ${NOTICES_PATH}: ${pkgs.map((p) => `${p.name} ${p.version}`).join(', ')}`);
}
