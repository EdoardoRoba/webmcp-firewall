# Known limits

What WebMCP Firewall does not do, or does only in part. The [README](../README.md) names the few
that matter most to a person; this page lists all of them. A limit listed here is known, so it is
not a vulnerability to report (see "What does not count" in [SECURITY.md](../SECURITY.md)).

## The limits

- **Organization policy.** Details in [docs/policy.md](policy.md): see
  [When the browser starts](policy.md#when-the-browser-starts), [Limits](policy.md#limits)
  and [What has been tested](policy.md#what-has-been-tested). At browser start the policy may
  not be handed over yet: the firewall waits up to about 2.5 seconds, then uses your own settings
  and turns the page's icon grey; the notice clears once the read is confirmed (when the policy
  arrives, or about 60 seconds into the browser session) unless something else keeps the page grey,
  or when the page is reloaded or left. A browser never managed whose first policy read fails shows
  nothing. The policy browser tests run locally only, not on CI. Corrupted stored settings fail
  open, visibly, even under a policy. You can switch tools off yourself on at most 4,990 sites.

- **Declarative forms with a JavaScript `submit` handler.** When an assistant submits a declarative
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
  came from an outside assistant (for example by calling from a timer), so the approval window's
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
  values, are not inspected. Such a call from an assistant or a third-party script always asks the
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

## Limits added in version 0.4.0

- **Tools are judged by their words.** Whether a tool looks consequential is decided from fixed
  keyword lists, matched against the tool's name and description and the names of its inputs (see
  [keywords.md](keywords.md)). The tool's own annotations, such as `readOnlyHint`, are not used for
  this. A schema too large to read counts as consequential. So an assistant's call to a tool that
  only reads data, but whose name or description holds a keyword such as `order` (for example
  `get_order_status`), is asked about at Balanced. A payment tool whose
  name, description and input names use none of the keywords is not asked about at Balanced, unless
  another check, a rule or a site setting applies.
- **The approval window's reasons are fixed sentences.** The "Why" list in the approval window
  shows one fixed sentence for each kind of finding and no text taken from the page, so it does not
  say, for example, which of the site's tools a look-alike imitates. The call's history in the Log
  (Advanced) gives the firewall's full reason.
