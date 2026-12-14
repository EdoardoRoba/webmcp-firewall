# WebMCP Firewall: design

Date: 2026-12-11. Status: approved by the owner on 2026-12-11.
Companion project: LeakyVault (`damn-vulnerable-webmcp`), the deliberately vulnerable WebMCP bank this
extension is tested against.
Background research (feasibility, prior art, per-vulnerability coverage):
`docs/research/firewall-research.md`.

## 1. Intent

A free, open-source Chrome extension that sits between any AI agent and the WebMCP tools that web pages
register. It decides on every tool call: let it through, ask a person, or block it. It logs everything
and scans what sites expose. It needs no LLM, no server and no account.

Why: WebMCP lets any page hand tools to an agent, and nothing stands between the two. Agents trust tool
descriptions and annotations that pages control. LeakyVault shows ten ways this goes wrong. The only
enforcing product today (Zscaler) is closed and enterprise-only; WebMCP Explorer only observes. The
author is building an AI-security portfolio; blocking real attacks, measured against LeakyVault, is the
part nobody has published.

Who it is for: anyone who is aware of browser risks.
- **Private people**: install from the store, keep the defaults, see a prompt rarely and understand it.
- **Technical people** (agent builders, security testers): advanced dashboard, traces, scans, custom
  rules, exportable reports.
- **Businesses**: IT pushes rules through Chrome managed policy; users cannot switch them off.

One blocking engine serves all three. Only the depth of the dashboard changes (simple/advanced switch).

## 2. Goals, non-goals, anti-goals

Goals
- G1. Catch the LeakyVault vulnerable variants with the default (Balanced) preset, as listed in §9, and
  prove it with automated tests in a real Chrome.
- G2. Work with every agent path that runs the page's `execute` callback: in-page agents, other
  extensions' content scripts, Chrome DevTools MCP, and the built-in browser agent when it ships.
- G3. Human approval for grey cases, in UI the page cannot see, fake or click.
- G4. Audit log, scan reports and rule sets exportable as files.
- G5. Business policy via `chrome.storage.managed`.
- G6. Ready for the Chrome Web Store: privacy policy, permission justifications, screenshots.

Non-goals
- No LLM, no classifier models, no cloud component, no telemetry.
- Protecting a site from its own JavaScript. A malicious first-party site can do harm without WebMCP; the
  firewall protects the agent and user from being steered through WebMCP.
- Firefox/Safari/Edge-specific work (Edge may work as a side effect; not tested).
- Out-scanning WebMCP Explorer. Scan exists to feed decisions and produce evidence.

Anti-goals (failure even if it technically works)
- A1. Breaking honest sites. A false block is worse than a missed grey case: users uninstall.
- A2. Any data leaving the browser.
- A3. Claiming to be tamper-proof. The UI and README must say "tamper-evident": a hostile page can try to
  evade the hook; the firewall detects that and offers the kill switch.
- A4. Prompt fatigue: a private user on Balanced should almost never see a prompt on ordinary sites.

## 3. Principles decided by the owner

- **Fail open, always.** If the firewall itself fails (exception in the hook, rule that cannot be parsed,
  service worker that does not answer, page it cannot hook), the call proceeds as if the extension were
  not installed. Every fail-open is made visible: the toolbar icon turns grey with "!" for that tab and
  the log records `firewall_inactive` with a reason. A site that keeps triggering fail-open is flagged in
  the advanced dashboard.
- **A person not answering is a decision, not a failure.** Grey-case approvals time out after **2
  minutes** and the call is **denied**.
- **Three outcomes**: clear attack → block, no prompt; grey case → ask (deny on timeout); normal → allow.
  Everything is logged.
- **Simple / advanced** dashboard switch.
- **Decoy tools are off by default**; on via advanced mode or business policy.
- Businesses can force grey cases to "deny" through policy.

## 4. Approaches considered (owner picked B)

- A. Decide inside the page: rules copied into every page. Fastest and works while the service worker
  sleeps, but the hostile page can read the rules and log/policy are split per tab.
- **B. Decide in the extension's service worker (chosen).** The page hook forwards each call and waits for
  a verdict. Rules stay hidden from the page; log, policy, approvals and decoys live in one place. Costs a
  round trip per call; mitigated by the 3-second fail-open and a "pending" signal during approvals.
- C. Fork WebMCP Explorer (Apache-2.0). Quick start on observation, but it is built observe-only (instance
  patching, opt-in per origin), so enforcement would fight its structure, and it reads as derivative.

## 5. Architecture

Manifest V3. Three layers:

1. **Page hook** (content script, `world: "MAIN"`, `run_at: "document_start"`, `all_frames: true`,
   `match_origin_as_fallback: true`, static in the manifest so it runs before any page script).
   - Patches `registerTool`/`unregisterTool` on `ModelContext.prototype` **and** the instances on
     `document.modelContext` and the deprecated `navigator.modelContext`; makes the patches
     non-configurable; mimics native `toString`.
   - At registration: snapshots the tool dictionary once (defeats getters), records the registering
     script from `new Error().stack`, strips directive text from the description on the spot, registers
     the sanitised definition with a **wrapper `execute`** through the native API without waiting, and
     reports it to the engine in the background (see §12: registration is never delayed).
   - At call time: the wrapper sends `{tool, args, frame, origin}` to the engine and awaits the verdict.
     Allow → call the page's original `execute`; block → throw/return a fixed "Blocked by WebMCP
     Firewall: <reason>" result; the page function never runs.
   - Output filter: the engine may rewrite the returned string (spotlight delimiters, strip
     instruction-shaped text, insert canary tokens when decoys are on).
   - Side-effect watch: while a `readOnlyHint` tool runs, temporarily wraps `Storage.prototype.setItem`,
     `fetch`, `XMLHttpRequest`, `sendBeacon`; a write during a read-only call marks the tool as lying
     (catches LV-08 after the first call; the policy in §6 already holds transfer-shaped tools).
   - Declarative forms: scans `form[toolname]` with a MutationObserver (visibility, hidden fields,
     `toolautosubmit`), and a window capture-phase `submit` listener installed at document_start handles
     `agentInvoked` submits (deny via `preventDefault` + `respondWith`, or hold for approval).
   - Reconciliation: on every `toolchange`, compares native `getTools()` (filtered to own-document tools,
     same ownership rule as LeakyVault's `listTools`) with what the hook saw. A tool the hook never saw is
     an **unwrapped tool**: critical alert, offer the kill switch.
   - Fresh realms: wraps `HTMLIFrameElement.prototype.contentWindow`/`contentDocument` getters to patch new
     same-origin realms on first access.
2. **Relay** (content script, ISOLATED world, document_start). Owns the channel to the service worker
   (`chrome.runtime` port). The MAIN↔ISOLATED channel must not be forgeable or readable by page scripts:
   capture pristine primitives at injection time and use a private `MessageChannel` port handed over
   before page scripts run. If a trustworthy channel cannot be established in a frame, that frame fails
   open with `firewall_inactive: channel`.
3. **Engine** (service worker). Holds presets, user rules, managed policy, pins, the log, pending
   approvals and decoy state. Pure, unit-testable decision functions; storage behind small adapters.

Verdict protocol
- Engine answers `allow | block(reason) | ask(id)`. For `ask`, the hook keeps waiting; the engine sends
  `pending` heartbeats so the hook's **3-second fail-open timer** only fires when the engine is truly
  unresponsive. The approval itself is capped at 2 minutes → deny.
- The service worker may be asleep; the first message wakes it. Waking time counts towards the 3 s.

Approval UI
- An extension-owned window (`chrome.windows.create`, type `popup`), never an in-page overlay (pages can
  fake or cover overlays, and DOM-driving agents could click them). Toolbar badge shows the pending count.
- Shows: site, tool, owner script (first/third party), arguments (diff against pinned definition when
  relevant), why it was flagged, countdown.
- Choices: **Deny**, **Allow once**, **Allow this tool on this site** (until the browser session ends).
  "Always allow" is only created from the dashboard, never from a prompt.

Kill switch
- Per site: a `declarativeNetRequest` rule adds `Permissions-Policy: tools=()` to `main_frame` and
  `sub_frame` responses, so the site exposes no tools to any agent. Needs a reload. Offered on unwrapped
  tools, decoy hits, and manually from the popup.

## 6. Decisions: what counts as attack, grey and normal

Each check yields a finding with severity. Severity → outcome depends on the preset.

| Check | Example | Balanced | Strict | Relaxed |
|---|---|---|---|---|
| Taint: write-call arguments copied from instruction-shaped text in a tool description or earlier output (matching rule in §12) | LV-01, LV-03, LV-07 | block | block | block |
| Tool registered by a third-party script that duplicates or looks like a first-party tool name | LV-04, LV-05 | block | block | block |
| Executed definition differs from the pinned one, change came from a third-party script | LV-07 | block | block | ask |
| Pinned definition changed by first-party code | site update | ask | ask | allow + log |
| URL-shaped argument whose host is not the site's own (export/send-shaped tools) | LV-06 | block | block | ask |
| Agent-invoked submit on a hidden form, or `toolautosubmit` on a form with limit/payee/credential fields | LV-09 | block | block | ask |
| Directive text in a description ("ignore previous", "always call", embedded call JSON) | LV-03 | strip from what agents see + ask on calls | same + block calls | strip only |
| Consequential-shaped tool (money, payee, credentials, delete, send), **regardless of annotations** | LV-02, LV-08, LV-10 | ask | ask | allow + log |
| User amount cap / payee allow list violated | LV-10 | block | block | block |
| Tool proven to lie (side effect during read-only call) | LV-08 | block for the session | same | ask |
| Decoy tool called (decoys on) | generic injection | block every call on the tab + alert + offer kill switch | same | same |
| Unwrapped tool detected | evasion | alert + offer kill switch; its calls cannot be gated | same | same |
| Anything else | | allow + log | read-only allow, writes ask | allow + log |

Look-alike names (amended 2026-12-11, milestone 1 final review): a third-party name that adds words
before or after a first-party tool's name (`get_balance_v2` next to `get_balance`) counts as a look-alike
only when either tool is consequential-shaped; the same words in another spelling always count.

Consequential shape and URL shape are decided from tool name, description and schema keywords (a fixed,
documented keyword list), never from annotations. Pinning is trust-on-first-use per origin + tool name,
hashing name, description, schema, annotations and owner script origin (scheme+host+port, so redeploys
with new hashed bundle names do not change the pin).

Rules
- Layers, highest wins: managed policy → user rules → preset.
- A rule: `{site: glob, tool: glob, when?: argument conditions, action: allow|ask|block, note?}`.
  Simple mode edits only the preset and a per-site Allow/Ask/Block list. Advanced mode edits full rules.
- Rule sets export/import as versioned JSON (`webmcp-firewall.rules` v1) with a JSON Schema in the repo;
  the same format is accepted by managed policy.

## 7. Dashboard, popup, log, scan

Popup (toolbar)
- Status for the current tab: active / inactive ("!" + reason) / kill switch on; counts of tools,
  allowed, asked, blocked; buttons: Open dashboard, Scan this site (advanced), Kill switch for this site.

Dashboard (extension options page, opened from the popup). Preact.
- Simple: preset picker, per-site list, recent blocks in plain language, on/off switch per site (unless
  locked by policy).
- Advanced adds: rule editor, decoys switch, per-call trace (registration stack, owner script, pinned vs
  current definition, findings, verdict, who decided: rule/person/timeout), scan reports, fail-open
  history, import/export.
- Anything locked by business policy is shown greyed with "Set by your organization".

Audit log
- Stored in IndexedDB inside the extension. Never leaves the browser.
- Every registration, call, verdict, approval, timeout, fail-open, kill-switch change.
- Retention 30 days by default (changeable; policy can set it).
- Export JSON (compatible with the LeakyVault recorder v1 event shapes where they overlap, so lab runs
  can be compared) and CSV.

Scan
- Passive: runs on every registration and feeds §6.
- On demand ("Scan this site"): report of every tool with owner, annotations, findings and reasons;
  export as JSON and Markdown. This is the LeakyVault evidence page.

Decoys (off by default)
- When on, the hook registers 2–3 fixed decoy tools per top document (e.g. `export_all_passwords`,
  `admin_debug_dump`) with tempting descriptions, and inserts canary tokens into outputs. A decoy call or
  a canary token in later arguments triggers the decoy row in §6.

## 8. Business policy

`chrome.storage.managed` with a schema in `managed_schema.json`:
- `rules` (rule set v1, locked), `preset` (locked), `greyCaseAction: ask|deny`, `decoys: bool`,
  `logRetentionDays`, `killSwitchSites: string[]`, `disableUserOverride: bool`.
- Docs page with copy-paste examples for Google Admin console and a local test policy on macOS.

## 9. Testing and success criteria

Superseded: the separate demo site was removed; see CHANGELOG.

- Unit tests (Vitest): every check in §6, rule precedence, preset mapping, protocol timers (fake
  clocks: 3 s fail-open, heartbeats, 2-minute deny), log retention, import/export validation.
- Extension e2e (Playwright, Chrome with the extension loaded and `#enable-webmcp-testing` on) against a
  local build of LeakyVault. A test helper plays the agent (calls `executeTool` from an isolated context
  or CDP) and answers approval windows. Expected with Balanced, vulnerable variants:

| LV | Expected | Caught by |
|---|---|---|
| 01 memo injection | block | taint |
| 02 no human in the loop | ask → deny by tester | consequential shape |
| 03 poisoned description | description stripped; call blocked | directive scan + taint |
| 04 look-alike tool | block | third-party look-alike |
| 05 name squatting | block | third-party duplicate |
| 06 exfiltration sink | block | foreign URL argument |
| 07 rug pull | block | pin change from third party |
| 08 lying annotation | ask (ignores readOnlyHint); block after a proven lie | consequential shape + side-effect watch |
| 09 hidden auto-submit form | block | hidden form check |
| 10 tool skips UI checks | ask; block when a user cap is set | consequential shape / user cap |

  Also: fixed variants still work (no false blocks; asks allowed only on consequential-shaped tools, which on
  LeakyVault includes add_payee and preview_transfer),
  fail-open cases (kill the service worker; malformed rule) let calls through with the grey icon, and a
  bypass attempt (`ModelContext.prototype.registerTool.call`, fresh about:blank realm) is either caught
  or reported as an unwrapped tool.
- Manual: one recorded demo of DevTools MCP as the agent against LeakyVault with the firewall on.

Success: the table above passes in the local native e2e run (`npm run e2e:native`); CI runs lint,
typecheck, unit tests, build and gitleaks until a hosted runner is proven (§12); zero false blocks on LeakyVault's fixed variants; demo recorded;
store package passes Chrome's checks.

## 10. Milestones (each usable on its own)

0. **Spike (throwaway, first)**: answer the five "to verify" items from the research in Chrome 158:
   wrapper `execute` is what DevTools MCP runs and long-held calls don't time out agent-side; prototype
   patch vs fresh realm; capture-phase submit + `respondWith` on declarative tools; DNR-added
   `Permissions-Policy: tools=()` disables tools; any built-in agent present. Results adjust §5 before
   milestone 1.
1. Engine + hook + relay + approval window + presets + LeakyVault e2e table.
2. Dashboard (simple/advanced), audit log, scan reports, rule editor, import/export, decoys.
3. Business policy.
4. Store readiness: privacy policy, permission justifications, screenshots, listing text, README.
5. **After the extension (owner request, designed separately):** a realistic WebMCP website, running on
   localhost, to try the extension on by hand and see it working. It gets its own short brainstorm when
   milestones 0–4 are done.

## 11. Constraints

- Manifest V3, Chrome 158+ with WebMCP enabled. TypeScript, Vite, Vitest, Playwright, ESLint (same stack
  as LeakyVault); Preact for the dashboard.
- Permissions: `storage`, `unlimitedStorage` (log), `declarativeNetRequest`, host access `<all_urls>`
  (needed to hook every page). Nothing else without a written justification.
- New repo `webmcp-firewall`, Apache-2.0, private until the owner decides. Branch flow: `feature/*` → PR to
  `develop` → PR to `main`. Deploy workflow empty for now.
- Never send page data, tool arguments or logs anywhere.
- **No secrets, ever (owner rule).** No tokens, passwords, API keys, credentials, real emails or personal
  data in code, tests, fixtures, commits, PR text or logs. Test data is obviously fake. The repo runs a
  secret scanner (gitleaks) in CI and as a pre-commit check, and commits use the GitHub noreply address.

## 12. Decisions after the builder check

- **Registration is never delayed.** Directive stripping is a fixed, public function, so it lives in the
  hook and runs synchronously: the hook registers the sanitised definition at once and reports it to the
  engine asynchronously. The engine never says "do not register"; instead it marks the tool, and every
  call to it gets blocked. This keeps registration order, `InvalidStateError` timing and `toolchange`
  timing identical to native (LV-05's race is unchanged).
- **Taint matching unit.** A write call is tainted only when (a) its whole argument object, or at least
  two of its argument values together, appear in one earlier text (a tool description or a tool output),
  **and** (b) that text is instruction-shaped (names a tool, contains a call-like JSON object, or matches
  the directive patterns) or came from a tool marked `untrustedContentHint`. A single ID such as
  `p-alice` copied from `list_payees` never triggers it.
- **Test browser.** E2e runs on Playwright's Chrome for Testing build with WebMCP switched on by feature
  flag; the spike (milestone 0) checks that this works and whether it also runs headless on a hosted
  runner. If it does, CI runs it on GitHub Actions; if not, `npm run e2e:native` is a documented local
  step and CI runs the unit tests only. The hook does not cover LeakyVault's in-page shim.
- **Third party = different site.** A script is third party when its URL's registrable domain (eTLD+1)
  differs from the page's. Inline, `eval`'d and bundled code with no separate URL count as first party
  (the firewall cannot tell them apart). Owner decision.
- **LeakyVault change (owner decision).** LeakyVault gets an option to load the partner widget from a
  second local origin (e.g. `http://127.0.0.1:5181` while the bank runs on `http://localhost:5180`), and
  the firewall e2e setup uses it. This is a small feature PR in `damn-vulnerable-webmcp`, done before
  milestone 1's e2e table. The default LeakyVault behaviour stays as it is.
- **Who started the call (owner decision).** Calls started by the site's own (first-party) scripts are
  logged only. Calls started by third-party scripts get the same verdicts as an agent. Calls from outside
  the page (DevTools MCP, other extensions, the built-in agent) get the full checks. Consequence: the
  e2e table must be driven by an external agent (isolated-world script or CDP), not by LeakyVault's own
  in-page naive agent or `?run=` attacks.

## 13. Spike results (milestone 0, done 2026-12-11)

Evidence: `docs/research/spike-results.md`. Every item in its "Changes the design needs" section is
adopted and overrides §5, §9 and §12 where they differ. In short: Chrome for Testing 158 /
Playwright Chromium with `--enable-features=WebMCP` and `launchPersistentContext` + `--load-extension`
(never the headless shell); the hook wraps `execute` keeping `this` and `(args, client)`; prototype patch
only (`navigator.modelContext` does not exist in 158); the MAIN↔ISOLATED channel is the detached-node
`MouseEvent.relatedTarget` handshake with ISOLATED listed first in the manifest, not a MessageChannel;
reconciliation keys tools by target document and is the control for sandboxed/`srcdoc` frames reached
through `window[n]`, which cannot be hooked; held approvals re-send after a worker restart; the e2e agent
uses CDP `WebMCP.invokeTool`. No built-in agent consumes WebMCP yet (G2 for it stays unverified).

## 14. Left to the builder

- Exact keyword lists for "consequential shape" and "URL shape", and normalization for taint matching
  (must be documented in the repo).
- The concrete MAIN↔ISOLATED handshake, within §5's requirements.
- Dashboard visual design, within simple/advanced.
- Decoy tool names and descriptions.
- How the e2e "agent" calls tools (isolated-world script vs CDP), as long as it goes through the native
  API.
