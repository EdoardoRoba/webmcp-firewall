import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'vite';
import { manifest } from '../src/manifest';
import { contentScriptConfig, pagesConfig, type BuildOptions } from '../vite.config';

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

const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };
writeFileSync(join(options.outDir, 'manifest.json'), `${JSON.stringify(manifest(pkg.version), null, 2)}\n`);
console.warn(`Built ${options.outDir}/ (test hooks ${test ? 'on' : 'off'})`);
