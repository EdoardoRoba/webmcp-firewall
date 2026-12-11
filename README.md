# WebMCP Firewall

A free, open-source Chrome extension (Manifest V3) that sits between any AI agent and the WebMCP tools
that web pages register. On every tool call it decides: let it through, ask a person, or block it. It
logs everything and scans what sites expose. It needs no LLM, no server and no account, and no data
ever leaves the browser.

**Status:** milestone 1 in progress (the blocking engine). Not yet published to the Chrome Web Store.

## Tamper-evident, not tamper-proof

The firewall is tamper-evident, not tamper-proof. A hostile page can try to evade the hook; the
firewall detects that, warns you, and offers a per-site kill switch.

## Commands

| Command | What it does |
| --- | --- |
| `npm install` | Install dependencies and enable the git hooks in `.githooks/` |
| `npm run build` | Build the extension |
| `npm run build:test` | Build the extension with test hooks enabled |
| `npm run typecheck` | Type-check with `tsc --noEmit` |
| `npm run lint` | Lint with ESLint |
| `npm test` | Run the unit tests (Vitest) |
| `npm run browser:install` | Install the Chrome for Testing build used by e2e |
| `npm run e2e:native` | Build for tests and run the Playwright e2e suite with native WebMCP |

Node 22.12 or newer is required. `@puppeteer/browsers` needs it, and so does the `overrides` entry in
`package.json`, which lifts `css-what` to 8.1 (a security fix) under `@preact/preset-vite`; that
version is ESM-only and is loaded through `require(esm)`.

## Secret scanning

Commits are scanned for secrets with [gitleaks](https://github.com/gitleaks/gitleaks). The pre-commit
hook in `.githooks/pre-commit` refuses to commit if gitleaks is missing, so install it first:

```sh
brew install gitleaks
```

`npm install` points git at the hooks (`git config core.hooksPath .githooks`). CI runs gitleaks over
the full history on every push and pull request.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
