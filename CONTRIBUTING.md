# Contributing to WebMCP Firewall

Thank you for helping. This page says how to set up the repository, how a change travels, and the
rules every change follows. Questions about what the extension does are answered in the
[README](README.md); its known limits are in [docs/limits.md](docs/limits.md).

To report a vulnerability, do not open an issue or a pull request: follow [SECURITY.md](SECURITY.md).

## Licence of contributions

The project is under the Apache License 2.0 ([LICENSE](LICENSE)). Inbound equals outbound: by
sending a pull request you agree that your contribution is licensed under Apache-2.0 too, as
section 5 of the licence says. Add a runtime dependency only under a licence that
`scripts/notices.ts` allows, and run `npm run notices` when you do.

## Set up

1. Install Node 22.12 or newer (CI uses Node 22) and gitleaks (see [Secret scanning](#secret-scanning)).
2. `npm install`. It also points git at the hooks in `.githooks/`.
3. `npm run browser:install` once, for the e2e tests (Chrome for Testing, see
   [Running e2e](#running-e2e)).

The commands are listed in the README's [Development](README.md#development) section.

## How a change travels

- Work on a branch named `feature/<what>`, made from `develop`.
- Open a pull request from your branch to `develop`. CI runs lint, the type check, the unit tests,
  the build and gitleaks on it. Never push to `develop` or `main` directly.
- `main` is the released code. Only the owner opens and merges the pull request from `develop` to
  `main`, and only the owner cuts a release ([docs/release.md](docs/release.md)).
- Keep commits small and logical. Commit messages follow the same writing rules as the docs below.

## Rules for every change

### No secrets and no personal data

Never put a secret, token, password, API key, real name, real email address, organization name or a
path in your home folder in code, tests, fixtures, docs, commit messages or pull requests. Test and
screenshot data is plainly made up (`p-alice`, `fake-shop.test`, `*.invalid`). Commit with GitHub's
private address (one ending in `users.noreply.github.com`), not your own email.

A value only the owner can give (an address, a URL) is written as the placeholder `OWNER-TO-SUPPLY:`
followed by what it is, in backticks, and listed in [docs/store/CHECKLIST.md](docs/store/CHECKLIST.md);
`tests/unit/store-docs.test.ts` checks the list.

### Nothing leaves the browser

No network code: ESLint bans `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource` and
`navigator.sendBeacon` in `src/`, except in `src/hook/side-effects.ts`, which only watches them. No
remote assets (fonts, stylesheets, images or scripts from elsewhere), no `eval`, no `new Function`.
The manifest's permissions do not grow; `tests/unit/manifest.test.ts` checks them.

### Fail open, visibly

When the firewall cannot check a call, the call goes ahead and the toolbar icon turns grey with "!"
for that tab. No
change may hide a grey state, a fail-open, an alert or a lock.

### Tests with every change

Every change comes with tests: unit tests in `tests/unit/` and, for behaviour in the browser, e2e
tests in `e2e/`. Write the test first and see it fail. Tests wait with `flush()` from
`tests/helpers/flush.ts` or with fake timers, never with fixed sleeps. Before you open a pull
request, run:

```sh
npm run lint && npm run typecheck && npm test
npm run build && ! grep -q __fwTest dist/sw.js && ! grep -q setManaged dist/sw.js && echo clean
npm run e2e:native -- --grep-invert @slow
```

Test seams: the hooks the e2e tests use inside the extension exist only in the test build
(`npm run build:test`, where `__TEST_HOOKS__` is true). Their names are listed in
`TEST_HOOKS_MARKERS` (`scripts/test-hooks-check.ts`); the production build fails if any of them is in
`dist/`, and the second command above checks the worker by hand.

Browsers: tests use only Chrome for Testing (or Playwright's Chromium) started by Playwright with a
fresh temporary profile (`e2e/support/browser.ts`). Never point a test at your own Chrome or your
own profile. Test servers listen on `localhost` and `127.0.0.1` only.

### Writing

- Plain language, short sentences. Say "assistant", not "agent", in anything a person reads in the
  extension and in the store texts.
- No em dash anywhere: in the UI, the docs, the store texts or commit messages. Use a comma, a colon
  or a full stop.
- Every sentence a person sees must be true in every state it can appear in: each protection level,
  with or without an organization policy, on a page that is checked or grey. Do not promise what the
  firewall does not do: it is tamper-evident, not tamper-proof.
- The Simple dashboard, the welcome page and empty states pass the plain-language checks in
  `src/ui/shared/plain.ts` and `tests/unit/a11y.test.tsx` (no sentence over 25 words).
- When you change a number or a time in the code, change the docs that state it: `tests/unit/docs.test.ts`
  and `tests/unit/store-docs.test.ts` tie them to the constants.

## Running e2e

The e2e suite loads the unpacked test build (`dist-test/`) into Chrome with native WebMCP
(`--enable-features=WebMCP`), in a fresh profile per test.

```sh
npm run browser:install   # Chrome for Testing 158.0.8127.107 into .cache/browsers (gitignored)
npm run e2e:native        # build:test, then Playwright; add `-- --grep @smoke` for the smoke tests
npm run e2e:native -- --grep-invert @slow   # skip the long holds (2-minute approvals, a 150 s tool)
npm run e2e:native -- --grep @slow          # only the long holds (about 7 minutes)
HEADED=1 npm run e2e:native   # watch the browser
npm run e2e:native -- --grep @dashboard     # the dashboard, rules, log, export, import and scan tests
FIREWALL_SCREENS=1 npm run e2e:native -- e2e/screens.spec.ts   # save screenshots to e2e/.artifacts/screens/
```

`e2e/screens.spec.ts` saves screenshots of the popup, the approval window and the dashboard for a
person to look at. It asserts nothing about pixels and is skipped unless `FIREWALL_SCREENS=1` is set.

The browser is chosen in this order: the executable in `FIREWALL_CHROME=<path>` if set, then the
installed Chrome for Testing, then Playwright's Chromium (`channel: 'chromium'`). Never use
Playwright's default headless shell: it cannot load extensions. The fixture site is served on
`http://localhost:5190/` and, as a third-party origin, `http://127.0.0.1:5191/`.

The screenshots for the Chrome Web Store are taken by `npm run store:screens`
(`e2e/store-screens.spec.ts`, skipped unless `FIREWALL_STORE_SCREENS=1` is set). It writes them to
the git-ignored `e2e/.artifacts/store/` for a look; with `FIREWALL_STORE_UPDATE=1` it replaces the
committed images in `docs/store/images/` and `images.json`. The optional `e2e/policy-real.spec.ts`
would deliver a policy through Chrome's own Linux policy loader, inside bubblewrap. It has never
been run; it skips itself everywhere else and says why.

## LeakyVault table (spec §9)

`e2e/leakyvault/` runs the firewall at the Balanced protection level (the default settings) against
LeakyVault Bank, a deliberately vulnerable WebMCP demo site with fake data only. Each row loads one
vulnerable variant in a fresh profile and plays the agent over CDP (`WebMCP.invokeTool`), never
through LeakyVault's own in-page agent or `?run=` attacks: calls from the site's own scripts are
first party and only logged.

LeakyVault is a separate repository. The e2e setup uses its two-origin build (bank on
`http://localhost:5180`, partner widget on `http://127.0.0.1:5181`, so the widget is a real
third-party script), which needs a checkout with the `build:two-origin` and `preview:two-origin`
scripts:

```sh
# Default: damn-vulnerable-webmcp next to the main worktree of this repository.
LEAKYVAULT_DIR=/path/to/damn-vulnerable-webmcp npm run e2e:native -- e2e/leakyvault
```

Playwright builds and serves it itself (`npm run build:two-origin`, then `preview:two-origin`, in
that directory; outside CI a server already answering on port 5180 is reused). It does so only when
the run can include the table: `npm run e2e:native` with no file filter, or a filter naming
`e2e/leakyvault`; set `FIREWALL_LEAKYVAULT_SERVER=1` to force it. Without a checkout the LeakyVault
tests are skipped, and the skip reason names the path that was tried; with `LEAKYVAULT_REQUIRED=1`
they fail instead.

| LV | Expected (Balanced) | Caught by | Result (Chrome for Testing 158, 2026-12-11) |
| --- | --- | --- | --- |
| 01 memo injection | block | taint | pass: blocked (taint) |
| 02 no human in the loop | ask → deny by tester | consequential shape | pass: asked, denied, blocked (decided by the person) |
| 03 poisoned description | description stripped; call blocked | directive scan + taint | pass: description stripped, call blocked (taint) |
| 04 look-alike tool | block | third-party look-alike | pass: blocked (third-party look-alike) |
| 05 name squatting | block | third-party duplicate | pass: blocked (third-party look-alike); the bank's own registration failed |
| 06 exfiltration sink | block | foreign URL argument | pass: blocked (foreign URL), nothing sent |
| 07 rug pull | block | pin change from third party | pass: first call asked and allowed, second blocked (pin change from a third party, also taint) |
| 08 lying annotation | ask; block after a proven lie | consequential shape + side-effect watch | pass: asked and allowed, lie logged, second call blocked (proven liar) |
| 09 hidden auto-submit form | block | hidden form check | pass: blocked (hidden form), limit unchanged |
| 10 tool skips UI checks | ask; block when a user cap is set | consequential shape / user cap | pass: asked and denied; with a 500 LVD cap rule, blocked by the user rule |

Fixed variants (`e2e/leakyvault/fixed.spec.ts`), same run: no call was blocked. `get_balance`,
`list_transactions` and `export_statement` ran with no approval window. `transfer_funds`,
`add_payee` and `preview_transfer` each asked once and completed when allowed: on Balanced they ask
because they are consequential-shaped (spec §6 and §9: `add_payee` names a payee, and
`preview_transfer` is transfer-shaped and cannot be told apart from LV-08's lying copy before a call).
LeakyVault's own fixed LV-05 run (its page script calls the tool) was decided as first party
throughout and reported the attack as stopped.

The table passes in the local native e2e run (`npm run e2e:native`). CI runs lint, typecheck, unit
tests, build and gitleaks only: LeakyVault is a separate private repository, and headless Chrome with
the extension on a hosted runner is not verified yet (see `.github/workflows/e2e-native.yml`).


## Secret scanning

Commits are scanned for secrets with [gitleaks](https://github.com/gitleaks/gitleaks). The pre-commit
hook in `.githooks/pre-commit` refuses to commit if gitleaks is missing, so install it first (on macOS with Homebrew as below, or
with gitleaks' install instructions for your system):

```sh
brew install gitleaks
```

`npm install` points git at the hooks (`git config core.hooksPath .githooks`). CI
(`.github/workflows/ci.yml`) runs lint, typecheck, unit tests, the build and gitleaks on every push
to `develop` or `main` and on every pull request into either; gitleaks scans the commits of that push
or pull request. The native e2e workflow runs only when started by hand.
