import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'vite';
import { contentScriptConfig, pagesConfig, type BuildOptions } from '../vite.config';
import { packageVersion, writeExtensionFiles } from './extension-files';
import { remoteAssetProblems } from './remote-assets-check';
import { filesWithTestHooks, TEST_HOOKS_MARKERS } from './test-hooks-check';

const test = process.argv.includes('--test');
const options: BuildOptions = { outDir: test ? 'dist-test' : 'dist', testHooks: test };

await build(pagesConfig(options));
await build(contentScriptConfig('src/hook/main.ts', 'hook.js', options));
await build(contentScriptConfig('src/relay/main.ts', 'relay.js', options));

// Content scripts must define no page global and export nothing (an IIFE that returns no exports).
for (const file of ['hook.js', 'relay.js']) {
  const code = readFileSync(join(options.outDir, file), 'utf8');
  if (/\bwebmcpFirewall\b/.test(code) || !/^\(function\(\)\{/.test(code)) {
    throw new Error(`${file}: content script defines a global or exports something`);
  }
}

// The e2e-only worker hooks (stall, kill, boot id, the policy seam) must never ship.
if (!test) {
  const leaked = filesWithTestHooks(options.outDir);
  if (leaked.length > 0) throw new Error(`production build contains test hooks (${TEST_HOOKS_MARKERS.join(', ')}): ${leaked.join(', ')}`);
}

// Nothing leaves the browser: no built page or stylesheet loads anything from outside the extension.
const remote = remoteAssetProblems(options.outDir);
if (remote.length > 0) throw new Error(`built pages or stylesheets load something remote: ${remote.join(', ')}`);

// The version comes from package.json only (manifestVersion checks it is one Chrome takes).
writeExtensionFiles(options.outDir, packageVersion());
console.warn(`Built ${options.outDir}/ (test hooks ${test ? 'on' : 'off'})`);
