/**
 * The store package check: what may ship in `release/webmcp-firewall-<version>.zip`, and what must.
 * `scripts/package.ts` runs it on the files it reads from `dist/` and again on the entries read
 * back from the zip it wrote, so the package is declared good only from its actual contents.
 */
import { isDeepStrictEqual } from 'node:util';
import { HOST_PERMISSIONS, manifest, manifestVersion, PERMISSIONS } from '../src/manifest';
import { decodeCharacterReferences, remoteTextProblems } from './remote-assets-check';
import { TEST_HOOKS_MARKERS } from './test-hooks-check';
import { MAX_ENTRY_BYTES, unsafePath, type ZipEntry } from './zip';

export { MAX_ENTRY_BYTES };

/** Every file the production build writes and the extension needs. */
export const REQUIRED_FILES: readonly string[] = Object.freeze([
  'manifest.json',
  'managed_schema.json',
  'sw.js',
  'hook.js',
  'relay.js',
  'popup.html',
  'approval.html',
  'dashboard.html',
  'welcome.html',
  'LICENSE',
  'THIRD_PARTY_NOTICES.txt',
  'icons/icon-16.png',
  'icons/icon-32.png',
  'icons/icon-48.png',
  'icons/icon-128.png',
  'icons/grey-16.png',
  'icons/grey-32.png',
]);

const escape = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The only paths a package may hold: the required files, and the Vite bundles `assets/<name>.js|css`
 * (one level, no sub-folder). A chunk name has letters, digits, `_`, `-` and dots (Vite names a
 * chunk after its module, which can hold a dot), but no empty part, so no `..` and no name that
 * starts or ends with a dot. No `.map`, no `.mjs`, and no name with a `test` or `spec` word
 * (`sw.test-AbC.js`: test code bundled by mistake), nothing else.
 */
export const ALLOWED_PATTERNS: readonly RegExp[] = Object.freeze([...REQUIRED_FILES.map((p) => new RegExp(`^${escape(p)}$`)), /^assets\/(?![\w.-]*\b(?:test|spec)\b)[\w-]+(?:\.[\w-]+)*\.(?:js|css)$/]);

/** At most this many bytes in all, uncompressed. */
export const MAX_PACKAGE_BYTES = 10_485_760;

/**
 * The manifest's permissions, exactly (Global Constraints), from src/manifest.ts: one list for the
 * build and the check. tests/unit/manifest.test.ts keeps its own literal copy as the independent pin.
 */
export const PINNED_PERMISSIONS: readonly string[] = PERMISSIONS;
export const PINNED_HOST_PERMISSIONS: readonly string[] = HOST_PERMISSIONS;
/** The manifest's top-level keys, exactly, for a release version (no `version_name`). */
export const PINNED_MANIFEST_KEYS: readonly string[] = Object.freeze([
  'manifest_version',
  'name',
  'description',
  'version',
  'minimum_chrome_version',
  'permissions',
  'host_permissions',
  'background',
  'icons',
  'action',
  'options_page',
  'storage',
  'content_scripts',
]);
/** Keys that must never be in the manifest: each one would open the extension to pages or loosen its rules. */
const FORBIDDEN_KEYS = ['content_security_policy', 'web_accessible_resources', 'externally_connectable', 'version_name'];

/** A path on a person's machine: `/Users/<name>`, `/home/<name>`, `C:\Users\<name>`. */
const LOCAL_PATH = /(?:\/Users\/|\/home\/|[A-Za-z]:\\{1,2}Users\\{1,2})[\w.-]+/;
/** A file type byte of a Unix mode: regular file. */
const S_IFMT = 0o170000;
const S_IFREG = 0o100000;

const list = (v: unknown): string => JSON.stringify(v);

/** Every file path the manifest names. */
function namedFiles(m: Record<string, unknown>): string[] {
  const out: string[] = [];
  const add = (v: unknown): void => {
    if (typeof v === 'string') out.push(v);
  };
  const obj = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null ? (v as Record<string, unknown>) : {});
  Object.values(obj(m.icons)).forEach(add);
  const action = obj(m.action);
  add(action.default_popup);
  Object.values(obj(action.default_icon)).forEach(add);
  add(obj(m.background).service_worker);
  add(m.options_page);
  add(obj(m.storage).managed_schema);
  for (const cs of Array.isArray(m.content_scripts) ? m.content_scripts : []) for (const f of [...(obj(cs).js as unknown[] ?? []), ...(obj(cs).css as unknown[] ?? [])]) add(f);
  return out;
}

/** Every `src=` and `href=` value of a page (quoted or not), with character references decoded. */
export function pageReferences(html: string): string[] {
  const text = decodeCharacterReferences(html);
  return [...text.matchAll(/\b(?:src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)].map((m) => (m[1] ?? m[2] ?? m[3] ?? '').trim());
}

/**
 * The package path `ref` names from the page `page`: root-absolute (`/assets/x.js`) or relative to
 * the page's folder, without a query or fragment. Null for anything else (a scheme such as
 * `https:` or `data:`, a protocol-relative `//host`, an empty value, a `..` past the root).
 */
export function resolveReference(page: string, ref: string): string | null {
  const bare = ref.replace(/[?#].*$/, '');
  if (bare === '' || bare.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(bare)) return null;
  const parts = bare.startsWith('/') ? [] : page.split('/').slice(0, -1);
  for (const seg of bare.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join('/');
}

function manifestProblems(data: Buffer, pkgVersion: string, paths: ReadonlySet<string>): string[] {
  const out: string[] = [];
  let m: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(data.toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return ['manifest: not JSON object'];
    m = parsed as Record<string, unknown>;
  } catch {
    return ['manifest: not JSON'];
  }
  let want: ReturnType<typeof manifestVersion> | null = null;
  try {
    want = manifestVersion(pkgVersion);
  } catch (e) {
    out.push(`package.json version: ${(e as Error).message}`);
  }
  if (want?.version_name !== undefined) out.push(`package.json version ${pkgVersion} is a prerelease: a prerelease is never packaged for the store`);
  if (want !== null && m.version !== want.version) out.push(`manifest: version ${String(m.version)}, package.json gives ${want.version}`);
  for (const k of FORBIDDEN_KEYS) if (k in m) out.push(`manifest: ${k} must not be there (${k === 'version_name' ? 'a prerelease is never packaged for the store' : 'not in the pinned manifest'})`);
  const keys = Object.keys(m).sort();
  if (!isDeepStrictEqual(keys, [...PINNED_MANIFEST_KEYS].sort())) out.push(`manifest: keys ${list(keys)}, pinned ${list([...PINNED_MANIFEST_KEYS].sort())}`);
  if (!isDeepStrictEqual(m.permissions, PINNED_PERMISSIONS)) out.push(`manifest: permissions ${list(m.permissions)}, pinned ${list(PINNED_PERMISSIONS)}`);
  if (!isDeepStrictEqual(m.host_permissions, PINNED_HOST_PERMISSIONS)) out.push(`manifest: host_permissions ${list(m.host_permissions)}, pinned ${list(PINNED_HOST_PERMISSIONS)}`);
  // Every other key as the source makes it, for the version the package should carry.
  if (want !== null) {
    const source = manifest(want.version) as unknown as Record<string, unknown>;
    for (const k of Object.keys(source)) {
      if (['version', 'permissions', 'host_permissions'].includes(k)) continue;
      if (!isDeepStrictEqual(m[k], source[k])) out.push(`manifest: ${k} differs from the source manifest`);
    }
  }
  for (const f of namedFiles(m)) if (!paths.has(f)) out.push(`manifest: names a file that is not in the package: ${f}`);
  return out;
}

/**
 * Every reason `entries` is not a store package for `pkgVersion` (the package.json version);
 * empty when it is one. Reported: an unsafe path (`..`, a leading `/`, a backslash, a directory
 * entry); a non-regular file (a symlink); a path given twice; a file not matching ALLOWED_PATTERNS
 * (`.DS_Store`, `.env`, a source map, a test file, the SVG icon source, `icons.json`); a missing
 * required file; a source map or `sourceMappingURL`; any TEST_HOOKS_MARKERS string in any file; an
 * unreplaced `__TEST_HOOKS__`; a local path with a user name; a remote reference in a page or
 * stylesheet (scripts/remote-assets-check.ts); a manifest whose version is not the package's, with
 * `version_name` (a prerelease), with other keys, permissions, host permissions, a CSP,
 * `web_accessible_resources`, or any key unlike the source manifest, or naming a missing file; a
 * file over MAX_ENTRY_BYTES or a package over MAX_PACKAGE_BYTES; two paths equal ignoring case; a
 * page whose `src=` or `href=` names a file that is not in the package.
 */
export function checkPackage(entries: readonly ZipEntry[], pkgVersion: string): string[] {
  const out: string[] = [];
  const paths = new Set<string>();
  const folded = new Map<string, string>();
  let total = 0;
  for (const e of entries) {
    const why = unsafePath(e.path);
    if (why !== null) out.push(`unsafe path: ${why}: ${e.path}`);
    if (paths.has(e.path)) out.push(`twice: ${e.path}`);
    else {
      // Two names one case-insensitive file system (macOS, Windows) would write as one file.
      const other = folded.get(e.path.toLowerCase());
      if (other !== undefined) out.push(`twice ignoring case: ${other} and ${e.path}`);
      folded.set(e.path.toLowerCase(), e.path);
    }
    paths.add(e.path);
    if (e.mode !== undefined && (e.mode & S_IFMT) !== S_IFREG) out.push(`not a regular file: ${e.path} (mode ${e.mode.toString(8)})`);
    if (why === null && !ALLOWED_PATTERNS.some((re) => re.test(e.path))) out.push(`not an allowed file: ${e.path}`);
    if (e.path.endsWith('.map') || e.data.includes('sourceMappingURL')) out.push(`source map: ${e.path}`);
    for (const marker of TEST_HOOKS_MARKERS) if (e.data.includes(marker)) out.push(`test hooks: ${e.path} contains ${marker}`);
    if (e.data.includes('__TEST_HOOKS__')) out.push(`test build: ${e.path} contains __TEST_HOOKS__`);
    if (LOCAL_PATH.test(e.data.toString('latin1'))) out.push(`a local path: ${e.path} names a folder on a person's machine`);
    for (const p of remoteTextProblems(e.path, () => e.data.toString('utf8'))) out.push(`remote: ${p}`);
    if (e.data.length > MAX_ENTRY_BYTES) out.push(`too large: ${e.path} is ${e.data.length} bytes (at most ${MAX_ENTRY_BYTES})`);
    total += e.data.length;
  }
  if (total > MAX_PACKAGE_BYTES) out.push(`too large: the package is ${total} bytes uncompressed (at most ${MAX_PACKAGE_BYTES})`);
  for (const r of REQUIRED_FILES) if (!paths.has(r)) out.push(`missing: ${r}`);
  for (const e of entries) if (e.path.endsWith('.html')) for (const ref of pageReferences(e.data.toString('utf8'))) {
    const target = resolveReference(e.path, ref);
    if (target === null || !paths.has(target)) out.push(`page: ${e.path} names a file that is not in the package: ${ref}`);
  }
  const m = entries.find((e) => e.path === 'manifest.json');
  if (m !== undefined) out.push(...manifestProblems(m.data, pkgVersion, paths));
  return out;
}
