# WebMCP Firewall

A free, open-source Chrome extension (Manifest V3) that sits between any AI agent and the WebMCP tools
that web pages register. On every tool call it decides: let it through, ask a person, or block it. It
keeps a local audit log of registrations, calls and decisions (within the limits listed under
"Known limits") and scans what sites expose. It needs no LLM, no server and no account, and no data
ever leaves the browser.

**Status:** milestone 3 is implemented: on top of milestone 1 (the blocking engine, the toolbar popup
and the approval window) and milestone 2 (a dashboard with rules, a log viewer, export and import,
site scans and trap tools), an organization can now set the firewall through Chrome managed policy.
Store packaging is next. Not yet published to the Chrome
Web Store. Exports are files saved on your computer.

## Install (load unpacked)

You need Chrome 158 or newer with WebMCP turned on (the e2e suite starts Chrome with
`--enable-features=WebMCP`); without WebMCP, pages have no tools and the firewall has nothing to check.

1. `npm install`, then `npm run build`. The extension is built into `dist/`.
2. Open `chrome://extensions` and turn on Developer mode.
3. Choose "Load unpacked" and select the `dist/` folder.
4. Pin WebMCP Firewall to the toolbar to open its popup.

## Dashboard

Open it from the toolbar popup (Open dashboard) or from the extension's options. It has two modes.
Simple shows Overview, Sites and Settings. Advanced adds Log, Rules, Scan, and Import and export, and
Policy in a browser that is or was managed by an organization. The
dashboard has a light theme only for now.

- **Overview.** One sentence on what the firewall does, the protection level and the most recent
  blocks. The three levels, as the dashboard words them:
  - Relaxed. Fewer questions, and asks instead of blocking some risky requests.
  - Balanced. Recommended. (The default.)
  - Strict. Asks before tools that may change something.
- **Sites.** Every site the firewall has seen. "Tools on" is the kill switch for that host: turned
  off, every tool on the host and its subdomains is switched off, on every port, for every assistant
  and for the site itself. It takes effect when the page reloads (the popup's kill switch reloads the
  tab for you). "For this site" changes how assistants are treated there: Normal (follows the
  protection level), Don't ask me, Always ask, or Block assistants.
- **Rules** (Advanced). Your own Allow, Ask and Block rules, by site, tool and optional conditions on
  the arguments. The first matching rule wins, and rules come before the protection level and before
  the choice on the Sites page. An Allow rule lets a call through even when the protection level
  would block it. Only your organization's rules or a trap tool being called on the tab block it,
  and a call whose input could not be read in full still asks you first. The editor warns about wide Allow rules, refuses a site that can never
  match (write a site as its host, with `:port` when the port is not the usual one, for example
  `localhost:5190`), and keeps unsaved changes when you switch sections. Rules do not apply to the
  site's own page scripts: their calls are only logged.
- **Log** (Advanced). The audit log, filtered by tab, site (`shop.example`, `localhost:5190`, or a
  full address such as `http://localhost:5190` for that origin only), type, outcome and time. Each call opens
  its history: who called, the arguments, why the firewall decided as it did, who decided, and the
  result. How many days the log is kept (1 to 365, 30 by default) is set in Settings, or by your
  organization.
- **Scan** (Advanced). "Scan this site" in the popup (shown in Advanced mode only) opens this section
  for that tab; the scan runs
  when you press "Scan this tab". The report lists the page's tools, who added each one (from this
  site, from another website, or not from the site's own scripts), and what the firewall thinks of
  them. Saved scans are kept per site, and a report downloads as JSON or Markdown.
- **Import and export** (Advanced). Rules export to a JSON file and import from one (at most 1 MiB).
  An import shows a summary first, replaces your rules by default (or adds to them, if you choose),
  and needs unsaved rule changes to be saved or discarded first. The log exports as JSON or CSV, with
  the filter shown in the Log section.
- **Settings.** Trap tools (Advanced), how long the log is kept, the tools you allowed for this browser
  session, and the tool versions the firewall remembers.
- **Policy** (Advanced, only in a browser with an organization policy). What your organization sets,
  in plain words: each key, any problem under it, and when the policy was last read. Settings the
  organization sets are greyed elsewhere and say "Set by your organization". See
  [docs/policy.md](docs/policy.md).

Exported files hold text that web pages wrote: tool names, descriptions, arguments and outputs. Treat
them as untrusted data and never open them as a web page. JSON exports say so in an `"untrusted": true`
field. CSV cells that a spreadsheet would read as a formula get a leading `'`. Markdown escapes every
page string.

## Trap tools (decoys)

Off by default. Turn them on in Settings (Advanced mode, "Trap tools (decoys)"), unless your
organization sets them. The firewall then adds
two fake tools to the top page of every website: `export_all_passwords` and `admin_debug_dump`. They
do nothing.

The trap tools are added only once the page's copy of the firewall has reached its engine and read
the setting. When it cannot (the engine does not answer, or the page is not checked), no trap tool is
added and nothing is blocked because of one.

Every assistant on every site sees them, and so do scripts from other websites on the page. The site's
own scripts do not see them in the tool list. An honest assistant has no reason to call them, so a
call from an assistant or from another website's script blocks tool calls from assistants and other
websites' scripts on that tab until the page reloads. The popup says so. The site's own scripts keep
working.

When a tool says its output holds untrusted content, or its output contains instructions, the firewall
adds a hidden marker to that output. If a later call repeats the marker (for example, an assistant
forwards a message it read), the firewall asks you about that one call. It does not block the tab.

If a site registers a real tool with one of these names, the site's tool wins and the trap tool with
that name is not added.

## For organizations

An organization can set the firewall through Chrome's managed policy for extensions: protection
level, rules, kill-switch sites, trap tools, log retention, and more. Real delivery by Chrome has not
been tested end to end yet. Keys, examples and delivery steps: [docs/policy.md](docs/policy.md).

## Tamper-evident, not tamper-proof

The firewall is tamper-evident, not tamper-proof. A hostile page can try to evade the hook; the
firewall detects that, warns you, and offers a per-site kill switch.

The hook is also visible from outside the page: the CDP event `WebMCP.toolsAdded` carries a
`stackTrace` whose top frame is the extension's hook script, so CDP clients can see the hook.

## Known limits

- **Organization policy.** Details in [docs/policy.md](docs/policy.md): see
  [When the browser starts](docs/policy.md#when-the-browser-starts), [Limits](docs/policy.md#limits)
  and [What has been tested](docs/policy.md#what-has-been-tested). At browser start the policy may
  not be handed over yet: the firewall waits up to about 2.5 seconds, then uses your own settings
  and turns the page's icon grey; the notice clears once the read is confirmed (when the policy
  arrives, or about 60 seconds into the browser session) unless something else keeps the page grey,
  or when the page is reloaded or left. A browser
  never managed whose first policy
  read fails shows nothing. The policy browser tests run locally only, not on CI. Corrupted stored
  settings fail open, visibly, even under a policy. You can switch tools off yourself on at most
  4,990 sites.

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
- **Frames patched through their parent.** A same-origin frame realm that the firewall patches from
  its parent (through `contentWindow` / `contentDocument`, for example an `srcdoc` frame right after
  insertion) gets the registration and form-guard patches on its prototypes only. The firewall never
  reads that realm's `document.modelContext`: doing so in a frame's initial empty document makes
  Chrome 158 kill the renderer ("bad IPC message, reason 346"), with or without this extension. Such
  a realm has no instance pins, and forms in its open declarative shadow roots are found by the
  DOMContentLoaded scan only, not after later tool changes.
- **A copied declarative form.** A tool registered behind the hook (through `window[n]`) that copies
  the exact name and description of a guarded `<form toolname>` on the same page is counted as that
  form: no unwrapped-tool alert is raised, and its calls run unchecked.
- **Approval limits per tab.** At most 10 approval windows wait at once per tab, 30 open per page
  load and 20 in any minute (across reloads), and at most 10 may be abandoned by the page per page
  load. Past any of these, calls that would ask are blocked without a window. Past the per-load,
  per-minute and abandoned limits the icon also turns grey; past the 10 waiting windows it keeps
  showing their count.
- **Audit log limits.** The log keeps at most 50,000 events, for 30 days by default (set in Settings,
  or by your organization). Per tab and page load, the
  page's own scripts, third-party scripts and outside callers get 2,000 events each and tool-lie
  reports 500; past their budget, asks and blocks of third-party scripts and outside callers are
  kept as up to 5,000 short records. After that, decisions are only counted, and the popup shows
  them as dropped log entries.
- **Your own decisions in the log.** Your answers to approval windows, decisions you made,
  kill-switch changes and "Organization policy read" rows are always logged and kept apart from everything a page can cause. Up to
  10,000 of them are kept; past that, or once they are older than the days the log is kept (30 by
  default, set in Settings or by your organization), the oldest go. Nothing a page does can push them out.
- **Warnings a page can cause.** Fail-open reports ("firewall inactive"), "log throttled" markers,
  approval requests, and approvals and decisions nobody answered are kept separately from ordinary
  events, up to 2,000 of them, the oldest going first. Only the first fail-open report of each kind
  per site per hour, and the first "log throttled" marker of each kind per site per hour, are kept
  this way, and a tab gets at most 120 such kept warnings an hour, however often it reloads or
  changes site (a restart of the extension does not reset this). Past these limits the same
  warnings are still logged, as ordinary events with their own allowance of 128 per tab and page
  load, separate from the page's other budgets (so a page that spends its budget cannot stop them
  being logged; past the 128 they are counted as dropped log entries). As ordinary events, a busy
  page can later push them out of a full log, oldest first. So a reloading page
  can push out older ordinary events, but it needs more than 16 hours on its own to push out the
  kept warnings, including the first record of its own fail-open.
- **A hostile page can make the firewall fail open.** If the engine does not answer within 3 seconds
  (for example because the page keeps it or its own main thread busy), or goes silent while an
  approval window is open, the call runs unchecked. Each such fail-open turns the icon grey with "!"
  and is logged (except in the crashing-worker case below).
- **Who called or registered a tool is read from the JavaScript stack.** A script on the page can
  make its code look first-party, for example with `eval` and a `//# sourceURL` naming the site's
  own script, or with a `blob:` URL. First-party calls are only logged, and a disguised third-party
  registration also escapes the look-alike checks. Page code can also make its call look like it
  came from an outside agent (for example by calling from a timer), so the approval window's
  "Requested by" line is a hint, not proof. For the same reason the quarter share of remembered tool
  versions for other websites' scripts (below) stops ordinary widgets, not a script that hides where
  it came from: that one counts as the site's own and can fill the site's whole share.
- **Sandboxed pages and frames.** A document with an opaque origin is treated as its own site: its
  tools always get third-party checks, no tool version or choice is remembered for it, and your setting for
  a site (Allow, Ask, Block) does not apply to it. Rules (yours and your organization's) written for
  its host do apply when the document's address is an http or https address (a page served with a
  CSP `sandbox` header, or a sandboxed frame loaded from such an address). An `about:srcdoc`,
  `data:` or `blob:` document has no such address: only rules whose site pattern matches its own
  key (`opaque:` and an id, so a pattern such as `*` or `opaque:*`) apply to it, and a rule for its parent
  page's site does not. The kill switch does apply to the page's host.
- **Tool output.** Only text output is filtered (spotlight or strip), and text over 2,000,000
  characters is passed on unchanged. A text output over 8,388,608 characters is cut to that length
  before the assistant gets it. Taint checks read the first 65,536 characters of the last 50
  outputs on the tab (outputs of calls the page's own scripts made are not read), non-text output as
  its JSON text.
- **Very deep input.** Arguments or schemas nested deeper than 256 levels, or with more than 100,000
  values, are not inspected. Such a call from an agent or a third-party script always asks the
  person (unless a check or a block rule blocks it), even when the tool was allowed for the site
  earlier or an allow rule matches it. Such a tool is treated as consequential.
- **A background worker that keeps crashing.** After 5 disconnects within 10 seconds, a frame's relay
  stops reconnecting. Calls in that frame then run unchecked after 3 seconds. It tries once more
  30 seconds later; if that works, the icon turns grey to show that calls ran unchecked meanwhile.
  If that last try fails, or the relay stops a second time, it stays stopped: calls in that frame
  keep running unchecked, and the icon may not turn grey because nothing is left to report it.
- **Look-alike names.** A third-party tool whose name extends one of the site's own tool names (for
  example `get_balance_v2` next to `get_balance`) is blocked as a look-alike only when either tool
  is consequential-shaped. Two read-only tools are treated as an ordinary third-party tool.
- **Trap tools are visible.** Every assistant sees them, on every site, and so do scripts from other
  websites on the page. A script from another website can call one on purpose and so block tool
  calls from assistants and other websites' scripts on that tab until the page reloads. An honest assistant that calls one because you asked it
  to (for example, to export your passwords) triggers the same block.
- **Trap tools and a page that copies them.** If a Chrome build lets a page swap a trap tool for its own
  tool with exactly the same name, description and schema, registered behind the firewall's back, a
  check that runs after the page's tools change notices it. Until that check has run (up to about 5
  seconds), calls to the copy run the page's code without the firewall's checks.
- **Trap tools in frames.** Trap tools are added to the top page only. A same-origin frame that loaded
  with its own copy of the firewall's hook is not linked to the top page's: it sees the trap tools in
  the top page's tool list, and its own tool with a trap tool's name is refused while the trap tool
  holds the name.
- **Prerendered pages.** Chrome for Testing does not prerender pages while it is driven by automation,
  so the handling of prerendered pages is covered by unit tests only.
- **Remembered tool versions are capped.** Sizes are counted in bytes of the stored text (UTF-8).
  The limits are:
  - one tool version: 65,536 bytes. A larger definition is stored cut (its input schema first, then
    its annotations, then the first 2,000 characters of its title and description are kept), with a
    fingerprint of the whole definition, so any later change to it is still noticed. A tool name over
    128 characters is stored as its first 128 characters, under a key made from a fingerprint of the
    whole name, and the script's address as its first 2,048 characters. The approval window then
    compares only the part that was kept and says so, and when the kept parts are the same it says
    that the change is in a part that was not stored.
  - one site: 200 versions and 1,048,576 bytes. Tools added by other websites' scripts on the site
    may use at most a quarter of that (50 versions, 262,144 bytes). This stops ordinary widgets from
    other websites from using up the share of the site's own tools. It does not stop a script that
    hides where it came from: one that registers through `eval`, a `blob:` URL or an injected inline
    script counts as the site's own (see "Who called or registered a tool" above), so it can fill the
    whole share of the site.
  - one website and its subdomains together: 100 sites, 1,000 versions and 4,194,304 bytes, of
    which tools added by other websites' scripts may use 250 versions and 1,048,576 bytes.
  - in all: 2,000 sites, 10,000 versions and 33,554,432 bytes.

  A version already remembered is never forgotten to make room, so one site cannot push out
  another's. This means that a set of hostile pages (for example on many names that the public
  suffix list treats as separate websites, such as `*.github.io` names) can fill the whole store in
  one visit. After that, tools the firewall had not seen before are not remembered, so a later change
  to them is not noticed. The other checks still run, nothing fails open, and the popup says "Some
  checks are off on this page" with one sentence naming the limit that was reached (this site, other
  websites' scripts on this site, this website and its subdomains, or all sites). To recover, open
  Settings: "Sites with remembered tool versions" lists every site with its number of versions and
  their size. "Forget all for this site" frees one site's share; "Forget all remembered versions"
  (asked to confirm, and logged) empties the store. A tool that was forgotten is remembered again the
  next time a page registers it, and its version at that moment is trusted as new.
- **Remembered tool versions from an earlier version.** On its first start after the update, the
  firewall moves the versions it remembered into the new layout, oldest first, within the limits
  above. A version that does not fit, or cannot be read, is not kept, and the log says how many
  ("Remembered tool versions moved"). Such a tool is remembered again the next time a page registers
  it, so its version at that moment is trusted as new: a change made before then is not noticed.
- **Kill switch.** The kill switch works per host. It also covers the host's subdomains and every port,
  and it takes effect when the page reloads.
- **Organization policy changes that wait for a page load.** Organization policy changes to trap
  tools apply when a page next loads, and policy kill-switch sites when the site's pages reload.
  Everything else in the policy applies to the next call.
- **Stack trace hook.** The firewall makes `Error.prepareStackTrace` a fixed property of `Error`. A
  page script that redefines it with `Object.defineProperty` gets an error; plain assignment still
  works.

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
npm run e2e:native -- --grep @dashboard     # the dashboard, rules, log, export, import and scan tests
FIREWALL_SCREENS=1 npm run e2e:native -- e2e/screens.spec.ts   # save screenshots to e2e/.artifacts/screens/
```

`e2e/screens.spec.ts` saves screenshots of the popup, the approval window and the dashboard for a
person to look at. It asserts nothing about pixels and is skipped unless `FIREWALL_SCREENS=1` is set.

The browser is chosen in this order: the executable in `FIREWALL_CHROME=<path>` if set, then the
installed Chrome for Testing, then Playwright's Chromium (`channel: 'chromium'`). Never use
Playwright's default headless shell: it cannot load extensions. The fixture site is served on
`http://localhost:5190/` and, as a third-party origin, `http://127.0.0.1:5191/`.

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

## Measured overhead

On the test machine (`e2e/latency.spec.ts`, 200 calls from the page's own script): about 0.6 ms
p50 and 1.0 ms p95 added to a first-party call, and about 33 ms for the first call after the
extension's background worker restarts.

## Secret scanning

Commits are scanned for secrets with [gitleaks](https://github.com/gitleaks/gitleaks). The pre-commit
hook in `.githooks/pre-commit` refuses to commit if gitleaks is missing, so install it first:

```sh
brew install gitleaks
```

`npm install` points git at the hooks (`git config core.hooksPath .githooks`). CI
(`.github/workflows/ci.yml`) runs lint, typecheck, unit tests, the build and gitleaks on every push
to `develop` or `main` and on every pull request into either; gitleaks scans the commits of that push
or pull request. The native e2e workflow runs only when started by hand.

## Licence

Apache License 2.0. See [LICENSE](LICENSE).
