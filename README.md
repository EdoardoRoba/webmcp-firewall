# WebMCP Firewall

WebMCP Firewall is a free, open-source Chrome extension that checks each call an AI assistant, or
another website's script, makes to the tools web pages offer through WebMCP, and lets the call
through, asks you, or blocks it. WebMCP lets a web page hand tools to an AI assistant, such as "add
to cart" or "send payment". The extension is for people who use an AI assistant in Chrome, for developers who build or test assistants and web
pages, and for organizations that manage Chrome. It works only in Chrome 158 or newer with WebMCP
turned on; without WebMCP, pages offer no tools and there is nothing to check.

**Status:** version 0.4.0, not yet published to the Chrome Web Store. What changed in each version:
[CHANGELOG.md](CHANGELOG.md).

![The approval window over a made-up shop: an outside caller asks to use the tool send_payment, the window says why it asks, shows the arguments, and offers Deny, Allow once, and Allow this tool on this site until you close the browser](docs/store/images/screenshot-1-approval.png)

## What it does

At the default protection level, Balanced:

- It lets ordinary requests through without asking.
- It asks you before an assistant uses a tool that looks like it could move money, change your
  details, or send or delete something. It judges this from words in the tool's name, description
  and inputs ([docs/keywords.md](docs/keywords.md)). You choose Deny, Allow once, or Allow this tool
  on this site until you close the browser. If nobody answers within 2 minutes, the call is denied.
- It blocks, without asking, calls that look like an attack, and says why, for example: a tool
  added by another website's script that imitates one of the site's own tools; a call that gives a
  sending or sharing tool an address on another website; arguments copied from instructions in a
  tool's output or description; and later calls to a tool that said it only reads data but was seen
  changing something. Your own Allow rules can change this.
- It removes text from tool descriptions that matches its list of instructions aimed at AI
  assistants (such as "ignore previous instructions"), and asks you before an assistant uses such a
  tool.
- It keeps a log of tools, calls and decisions on this computer, shows in the toolbar popup what it
  did on the current page, and can scan a site to list each tool and who added it.

The Strict and Relaxed levels ask more or less often, and your organization can set what happens.

## What it does not do

- It does not send anything anywhere: no analytics, no account, no remote server, no remote code.
  Nothing leaves your browser. Exports are files you choose to save.
- It does not use an AI model. It decides by how a tool looks (keywords), by who added it, and by
  rules.
- It does not check calls made by the site's own page scripts: they are only logged.
- It is tamper-evident, not tamper-proof (see [below](#tamper-evident-not-tamper-proof)).
- If the firewall itself fails on a page, it fails open: the call goes ahead. The toolbar icon then
  turns grey with "!" and the log records why, except in a few cases listed in the known limits (for
  example when the extension's background worker keeps crashing).
- It needs Chrome 158 or newer with WebMCP turned on. Without WebMCP, pages offer no tools to check.
- It adds no trap tools unless you or your organization turn them on: they are off by default.

The most likely limits are under [Limits](#limits); all of them are in
[docs/limits.md](docs/limits.md).

## Install

### From the Chrome Web Store

Not available yet: the extension has not been published. Once it is, its store page will be
`OWNER-TO-SUPPLY: store listing URL`.

### From source (load unpacked)

You need Chrome 158 or newer with WebMCP turned on (the e2e suite starts Chrome with
`--enable-features=WebMCP`); without WebMCP, pages have no tools and the firewall has nothing to
check. You also need Node 22.12 or newer.

1. `npm install`, then `npm run build`. The extension is built into `dist/`.
2. Open `chrome://extensions` and turn on Developer mode.
3. Choose "Load unpacked" and select the `dist/` folder.
4. Keep its icon on the toolbar: open the Extensions menu (the puzzle piece next to the address bar)
   and click the pushpin beside WebMCP Firewall. The icon opens the popup.

## Try it against LeakyVault

LeakyVault Bank is a deliberately vulnerable WebMCP demo site with fake data only, in a separate
repository that is not public yet: `OWNER-TO-SUPPLY: LeakyVault repository URL`. The e2e suite loads each of its ten
vulnerable variants in a fresh test browser at the Balanced level and plays the assistant over the
Chrome DevTools Protocol. With a LeakyVault checkout in a folder named `damn-vulnerable-webmcp` next
to this repository:

```sh
npm run browser:install
npm run e2e:native -- e2e/leakyvault
```

The expected result for each variant, the last local results, and how to point the tests at another
checkout are in [CONTRIBUTING.md](CONTRIBUTING.md#leakyvault-table-spec-9).

## Dashboard

Open it from the toolbar popup (Open dashboard) or from the extension's options. Light and dark
themes follow the system setting. It has two modes. Simple shows Overview, Sites and Settings.
Advanced adds Log, Rules, Scan, and Import and export, and Policy in a browser that is or was
managed by an organization.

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
  and a call whose input could not be read in full still asks you first. The editor warns about wide
  Allow rules, refuses a site that can never match (write a site as its host, with `:port` when the
  port is not the usual one, for example `localhost:5190`), and keeps unsaved changes when you switch
  sections. Rules do not apply to the site's own page scripts: their calls are only logged.
- **Log** (Advanced). The audit log, filtered by tab, site (`shop.example`, `localhost:5190`, or a
  full address such as `http://localhost:5190` for that origin only), type, outcome and time. Each
  call opens its history: who called, the arguments, why the firewall decided as it did, who decided,
  and the result. How many days the log is kept (1 to 365, 30 days by default) is set in Settings, or
  by your organization.
- **Scan** (Advanced). "Scan this site" in the popup (shown in Advanced mode only) opens this section
  for that tab; the scan runs when you press "Scan this tab". The report lists the page's tools, who
  added each one (from this site, from another website, or not from the site's own scripts), and what
  the firewall thinks of them. Saved scans are kept per site, and a report downloads as JSON or
  Markdown.
- **Import and export** (Advanced). Rules export to a JSON file and import from one (at most 1 MiB).
  An import shows a summary first, replaces your rules by default (or adds to them, if you choose),
  and needs unsaved rule changes to be saved or discarded first. The log exports as JSON or CSV, with
  the filter shown in the Log section.
- **Settings.** Trap tools (Advanced), how long the log is kept, the tools you allowed for this browser
  session, and the tool versions the firewall remembers.
- **Policy** (Advanced, only in a browser that is or was managed by an organization). What your
  organization sets, in plain words: each key, any problem under it, and when the policy was last read. Settings the
  organization sets are greyed elsewhere and say "Set by your organization".

Exported files hold text that web pages wrote: tool names, descriptions, arguments and outputs. Treat
them as untrusted data and never open them as a web page. JSON exports say so in an `"untrusted": true`
field. CSV cells that a spreadsheet would read as a formula get a leading `'`. Markdown escapes every
page string.

## Trap tools (decoys)

Off by default. Turn them on in Settings (Advanced mode, "Trap tools (decoys)"), unless your
organization sets them. The firewall then adds two fake tools to the top page of every website:
`export_all_passwords` and `admin_debug_dump`. They do nothing.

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

## Privacy

Everything the extension keeps stays in this browser, and nothing is sent anywhere. The log can hold
what you or an assistant typed into a tool, because it records tool arguments. What is kept, where,
and for how long: [PRIVACY.md](PRIVACY.md).

## Tamper-evident, not tamper-proof

The firewall is tamper-evident, not tamper-proof. A hostile page can try to evade the hook; the
firewall detects that, warns you, and offers a per-site kill switch.

The hook is also visible from outside the page: the CDP event `WebMCP.toolsAdded` carries a
`stackTrace` whose top frame is the extension's hook script, so CDP clients can see the hook.

## Limits

The five most likely to matter to you. All of them are in [docs/limits.md](docs/limits.md).

- Tools are judged by their words: a read-only tool named with a word such as `order` is asked about
  at Balanced, and a payment tool whose name, description and inputs use none of the keywords is not.
- Calls from the site's own page scripts are only logged, and a script can make its calls look like
  the site's own.
- A hostile page can make the firewall fail open: a call the engine does not answer within 3 seconds
  runs unchecked, and the icon turns grey with "!" (in almost every case; see
  [docs/limits.md](docs/limits.md)).
- The kill switch works per host, covers its subdomains and every port, and takes effect when the
  page reloads.
- The log keeps at most 50,000 entries, for 30 days by default; older entries are deleted.

## Development

How to build, test and send a change: [CONTRIBUTING.md](CONTRIBUTING.md).

| Command | What it does |
| --- | --- |
| `npm install` | Install dependencies and enable the git hooks in `.githooks/` |
| `npm run build` | Build the extension into `dist/` |
| `npm run build:test` | Build the extension with test hooks enabled into `dist-test/` |
| `npm run typecheck` | Type-check with `tsc --noEmit` |
| `npm run lint` | Lint with ESLint |
| `npm test` | Run the unit tests (Vitest) |
| `npm run browser:install` | Install the Chrome for Testing build used by e2e |
| `npm run e2e:native` | Build for tests and run the Playwright e2e suite with native WebMCP |
| `npm run package` | Build for production and write the store zip and its sha256 to `release/` |
| `npm run notices` | Write `THIRD_PARTY_NOTICES.txt` from the packages bundled into the extension |
| `npm run icons` | Write the app icon's SVG, drawn from `src/ui/shared/app-icon.ts`, and its PNGs into `assets/` (needs `npm run browser:install`; `-- --check` writes nothing and names any committed file that differs) |
| `npm run store:images` | Write the promo tile's SVG into `assets/store/` and its PNG into `docs/store/images/` (needs `npm run browser:install`; `-- --check` writes nothing and compares only the SVG and its hash in `images.json`, not the PNG) |
| `npm run store:screens` | Build for production and take the five store screenshots into the git-ignored `e2e/.artifacts/store/`; with `FIREWALL_STORE_UPDATE=1` they replace the committed ones in `docs/store/images/` and `images.json` (needs `npm run browser:install`) |

Node 22.12 or newer is required. `@puppeteer/browsers` needs it, and so does the `overrides` entry in
`package.json`, which lifts `css-what` to 8.1 (a security fix) under `@preact/preset-vite`; that
version is ESM-only and is loaded through `require(esm)`.

### Measured overhead

On the test machine (`e2e/latency.spec.ts`, 200 calls from the page's own script): about 0.6 ms
p50 and 1.0 ms p95 added to a first-party call, and about 33 ms for the first call after the
extension's background worker restarts.

## Security

To report a vulnerability, see [SECURITY.md](SECURITY.md). Do not open a public issue for it.

## Contributing

Changes are welcome by pull request: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

Apache License 2.0. See [LICENSE](LICENSE). The extension bundles third-party packages; their
licences are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt).
