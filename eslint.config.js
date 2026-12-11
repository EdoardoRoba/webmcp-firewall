// @ts-check
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const SRC = ['src/**/*.{ts,tsx}'];
/** The only file allowed to touch network APIs: it wraps them to watch side effects, it never calls out. */
const SIDE_EFFECT_WATCH = 'src/hook/side-effects.ts';

const NO_NETWORK = 'The extension sends nothing anywhere. Only src/hook/side-effects.ts may wrap network APIs.';
const NO_HTML_STRINGS = 'Build DOM with document.createElement and textContent (or Preact).';

const networkNames = ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource'];

const noHtmlStringSinks = ['innerHTML', 'outerHTML', 'insertAdjacentHTML'].map((property) => ({
  property,
  message: NO_HTML_STRINGS,
}));

const noNetworkProperties = [
  { object: 'navigator', property: 'sendBeacon', message: NO_NETWORK },
  ...['window', 'globalThis', 'self'].flatMap((object) =>
    networkNames.map((property) => ({ object, property, message: NO_NETWORK })),
  ),
];

export default tseslint.config(
  {
    ignores: ['node_modules/', '.claude/', 'dist/', 'dist-test/', '.cache/', 'e2e/.profiles/', 'test-results/', 'playwright-report/', '.superpowers/'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      'no-console': ['warn', { allow: ['warn', 'error'] }],
    },
  },
  {
    files: ['*.config.{js,ts}', 'scripts/**/*.ts'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['tests/**/*.{ts,tsx}', 'e2e/**/*.ts'],
    languageOptions: { globals: { ...globals.browser, ...globals.node, ...globals.vitest } },
  },
  {
    // Plain scripts the e2e fixture site serves to the browser.
    files: ['e2e/fixtures/site/**/*.js'],
    languageOptions: { sourceType: 'script', globals: globals.browser },
  },
  {
    files: SRC,
    languageOptions: { globals: { ...globals.browser, chrome: 'readonly' } },
    rules: {
      'no-restricted-globals': ['error', ...networkNames.map((name) => ({ name, message: NO_NETWORK }))],
      'no-restricted-properties': ['error', ...noHtmlStringSinks, ...noNetworkProperties],
    },
  },
  {
    // The existing property ban does not cover JSX props.
    files: ['src/ui/**'],
    rules: {
      'no-restricted-syntax': ['error', { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: 'Render page-provided text as text nodes only.' }],
    },
  },
  {
    // The side-effect watch may wrap network APIs, but the HTML-string ban still applies.
    files: [SIDE_EFFECT_WATCH],
    rules: {
      'no-restricted-globals': 'off',
      'no-restricted-properties': ['error', ...noHtmlStringSinks],
    },
  },
);
