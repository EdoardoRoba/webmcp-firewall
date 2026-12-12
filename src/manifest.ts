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

/** Builds the extension manifest. Permissions are exactly those in the design; nothing else. */
export function manifest(version: string): chrome.runtime.ManifestV3 {
  return {
    manifest_version: 3,
    name: 'WebMCP Firewall',
    description: 'Gates WebMCP tool calls: allow, ask a person, or block. No data leaves the browser.',
    version,
    minimum_chrome_version: '158',
    permissions: ['storage', 'unlimitedStorage', 'declarativeNetRequest'],
    host_permissions: ['<all_urls>'],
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
