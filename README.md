# WebMCP Firewall

A free, open-source Chrome extension (Manifest V3) that sits between any AI agent and the WebMCP tools
that web pages register. On every tool call it decides: let it through, ask a person, or block it. It
logs everything and scans what sites expose. It needs no LLM, no server and no account, and no data
ever leaves the browser.

**Status:** milestone 1 in progress (the blocking engine). Not yet published to the Chrome Web Store.

## Tamper-evident, not tamper-proof

The firewall is tamper-evident, not tamper-proof. A hostile page can try to evade the hook; the
firewall detects that, warns you, and offers a per-site kill switch.

## Known limits

- **Declarative forms with a JavaScript `submit` handler.** When an agent submits a declarative
  WebMCP form (`<form toolname=…>`), the firewall holds the submit before any of the page's own
  `submit` listeners run. If the call is allowed, the firewall submits the form with the browser's
  native `form.submit()`, which navigates to the form's `action`. The page's JavaScript handler for
  that submit does not run, so a form that relies on it (for example one that sends the data with
  `fetch` and calls `respondWith` itself) behaves differently while the firewall is active.
- **Declarative forms in shadow DOM.** Forms in shadow roots made with `attachShadow` (open or
  closed) are guarded from the moment the root exists. Other open shadow roots (declarative
  `<template shadowrootmode="open">` roots, and open roots copied with `cloneNode`/`importNode`) are
  found by a scan that looks at up to 50,000 elements, so they have no guard until shortly after the
  page has loaded (DOMContentLoaded plus 50 ms) and, for roots added later, until 50 ms after the
  page's tools change; a page listener already on such a root can answer first. The firewall
  reports form tools in scan-found roots to its engine as unguarded. Not guarded at all: closed
  declarative shadow roots, closed roots copied with `cloneNode`/`importNode`, roots past the scan
  limit, and roots attached through the `attachShadow` of a frame realm the firewall never reached
  (`window[n]`). Form tools there are also reported as tools the firewall does not cover.
- **Frames reached through `window[n]`.** A same-origin frame realm that gets no content script
  (a sandboxed frame without `allow-scripts`, or an `srcdoc` frame before it commits) is patched
  only when the page reaches it through `contentWindow` / `contentDocument`. Indexed access
  (`window[0]`, `frames[0]`) cannot be intercepted. A tool registered that way is still listed by
  the browser, and the firewall reports it as a tool it never saw registered.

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

## Running e2e

The e2e suite loads the unpacked test build (`dist-test/`) into Chrome with native WebMCP
(`--enable-features=WebMCP`), in a fresh profile per test.

```sh
npm run browser:install   # Chrome for Testing 158.0.8127.107 into .cache/browsers (gitignored)
npm run e2e:native        # build:test, then Playwright; add `-- --grep @smoke` for the smoke tests
npm run e2e:native -- --grep-invert @slow   # skip the long holds (2-minute approvals, a 150 s tool)
npm run e2e:native -- --grep @slow          # only the long holds (about 7 minutes)
HEADED=1 npm run e2e:native   # watch the browser
```

The browser is chosen in this order: the executable in `FIREWALL_CHROME=<path>` if set, then the
installed Chrome for Testing, then Playwright's Chromium (`channel: 'chromium'`). Never use
Playwright's default headless shell: it cannot load extensions. The fixture site is served on
`http://localhost:5190/` and, as a third-party origin, `http://127.0.0.1:5191/`.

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
