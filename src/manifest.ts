/** The managed storage schema's file at the extension root (copied from `schemas/managed_schema.json` by the build). */
export const MANAGED_SCHEMA_FILE = 'managed_schema.json';

type ContentScript = NonNullable<chrome.runtime.ManifestV3['content_scripts']>[number];

/** Every content script runs before page scripts, in every frame, including about:blank and srcdoc frames. */
function contentScript(file: string, world: 'ISOLATED' | 'MAIN'): ContentScript {
  return {
    js: [file],
    world,
    matches: ['<all_urls>'],
    run_at: 'document_start',
    all_frames: true,
    match_origin_as_fallback: true,
  };
}

/** A semver package version, with an optional prerelease tag. A part is 0 or has no leading zero. */
const PACKAGE_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?$/;
/** Chrome's limit for one part of `version`. */
const MAX_VERSION_PART = 65535;

/**
 * The manifest's `version` (and `version_name` for a prerelease) from the package.json version, the
 * one source of the version. Chrome takes 1 to 4 dot-separated integers from 0 to 65535 without
 * leading zeros; the package version is semver `X.Y.Z` or `X.Y.Z-tag`, so `version` is `X.Y.Z` and
 * a prerelease keeps its full name in `version_name`. Throws on anything else.
 */
export function manifestVersion(pkgVersion: string): { version: string; version_name?: string } {
  const m = PACKAGE_VERSION.exec(pkgVersion);
  if (m === null) throw new Error(`not a package version Chrome can take: ${JSON.stringify(pkgVersion)}`);
  const parts = [m[1]!, m[2]!, m[3]!];
  if (parts.some((p) => Number(p) > MAX_VERSION_PART)) throw new Error(`a version part is over ${MAX_VERSION_PART}: ${pkgVersion}`);
  const version = parts.join('.');
  return m[4] === undefined ? { version } : { version, version_name: pkgVersion };
}

/** The manifest's permissions, exactly as the design names them (the store package check pins them too). */
export const PERMISSIONS: readonly chrome.runtime.ManifestPermission[] = Object.freeze(['storage', 'unlimitedStorage', 'declarativeNetRequest']);
/** The manifest's host permissions, exactly. */
export const HOST_PERMISSIONS: readonly string[] = Object.freeze(['<all_urls>']);

/** Builds the extension manifest. Permissions are exactly those in the design; nothing else. */
export function manifest(pkgVersion: string): chrome.runtime.ManifestV3 {
  return {
    manifest_version: 3,
    name: 'WebMCP Firewall',
    // Also the store summary (docs/store/listing.md); at most 132 characters.
    description: 'Checks what AI assistants ask web page tools to do: allow, ask you, or block. Nothing leaves your browser.',
    ...manifestVersion(pkgVersion),
    minimum_chrome_version: '158',
    permissions: [...PERMISSIONS],
    host_permissions: [...HOST_PERMISSIONS],
    background: { service_worker: 'sw.js', type: 'module' },
    // The app icon (scripts/icons.ts draws it; the build copies assets/icons/*.png to icons/).
    icons: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png', 48: 'icons/icon-48.png', 128: 'icons/icon-128.png' },
    action: { default_popup: 'popup.html', default_title: 'WebMCP Firewall', default_icon: { 16: 'icons/icon-16.png', 32: 'icons/icon-32.png' } },
    // The dashboard. No web_accessible_resources and no externally_connectable: no page can frame or message it.
    options_page: 'dashboard.html',
    // The organization's policy (spec §8): the schema declares types only; src/engine/policy.ts checks values.
    storage: { managed_schema: MANAGED_SCHEMA_FILE },
    // Order matters: the ISOLATED relay must be in place before the MAIN-world hook runs.
    content_scripts: [contentScript('relay.js', 'ISOLATED'), contentScript('hook.js', 'MAIN')],
  };
}
