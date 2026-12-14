import preact from '@preact/preset-vite';
import { defineConfig, type InlineConfig, type Plugin, type UserConfig } from 'vite';

export interface BuildOptions {
  outDir: string;
  testHooks: boolean;
}

/** Extension pages are emitted at the root of the build as `<name>.html`. */
const PAGES = {
  popup: 'src/ui/popup/index.html',
  approval: 'src/ui/approval/index.html',
  dashboard: 'src/ui/dashboard/index.html',
  welcome: 'src/ui/welcome/index.html',
} as const;

/** Moves `src/ui/<name>/index.html` to `<name>.html`. Asset URLs are root-absolute, so they still resolve. */
function flattenPages(): Plugin {
  return {
    name: 'webmcp-firewall:flatten-pages',
    enforce: 'post',
    generateBundle(_options, bundle) {
      for (const [name, input] of Object.entries(PAGES)) {
        const asset = bundle[input];
        if (asset) asset.fileName = `${name}.html`;
      }
    },
  };
}

function define(testHooks: boolean): UserConfig['define'] {
  return { __TEST_HOOKS__: String(testHooks) };
}

/** Build 1: extension pages (Preact) and the module service worker `sw.js`. Empties `outDir`. */
export function pagesConfig({ outDir, testHooks }: BuildOptions): InlineConfig {
  return {
    configFile: false,
    base: '/',
    publicDir: false,
    plugins: [preact(), flattenPages()],
    define: define(testHooks),
    build: {
      outDir,
      emptyOutDir: true,
      modulePreload: { polyfill: false },
      rollupOptions: {
        input: { ...PAGES, sw: 'src/engine/sw.ts' },
        output: {
          entryFileNames: (chunk) => (chunk.name === 'sw' ? 'sw.js' : 'assets/[name]-[hash].js'),
        },
      },
    },
  };
}

/** Builds 2 and 3: a content script as one self-contained IIFE file, no code splitting. */
export function contentScriptConfig(entry: string, fileName: string, { outDir, testHooks }: BuildOptions): InlineConfig {
  return {
    configFile: false,
    publicDir: false,
    define: define(testHooks),
    build: {
      outDir,
      emptyOutDir: false,
      lib: {
        entry,
        formats: ['iife'],
        // Required by Vite for IIFE; entries export nothing, so no global is created.
        name: 'webmcpFirewall',
        fileName: () => fileName,
      },
    },
  };
}

export default defineConfig(pagesConfig({ outDir: 'dist', testHooks: false }));
