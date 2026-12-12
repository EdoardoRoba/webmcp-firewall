import { defineConfig } from 'vitest/config';

export default defineConfig({
  define: { __TEST_HOOKS__: 'true' },
  // Preact's automatic JSX runtime for the UI tests (.tsx), as the pages are built.
  esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
  test: {
    environment: 'jsdom',
    include: ['tests/unit/**/*.test.ts?(x)'],
    globals: true,
    setupFiles: ['fake-indexeddb/auto', './tests/helpers/error-is-error.ts'],
  },
});
