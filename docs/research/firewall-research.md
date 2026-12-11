# Research: a WebMCP firewall Chrome extension (project 2)

Date: 2026-12-11. Research only: no code written, no repo changes, no browser driven.
Inputs: `README.md`, `docs/superpowers/specs/2026-12-10-leakyvault-design.md`, `src/recorder.ts`,
`src/vulns/LV-*/README.md` ("What a firewall sees"), `investigation.md` (this folder), plus the web
sources cited inline. "Verified" means a primary source or a LeakyVault probe shows it; "inferred" means
it follows from the spec text but nobody has tested it; "to verify" items are listed at the end.

## 1. Feasibility

### Verdict

Feasible for **gating and rewriting imperative tools**, with one hard limit: the gate runs in the page's
own JavaScript realm, so it is **tamper-evident, not tamper-proof**. A MAIN-world `document_start` script
that replaces `registerTool` sees every registration made through it. It can also put its own wrapper
in place of each tool's `execute`. Every caller ends up running that wrapper: in-page script, other
extensions' content scripts, Chrome DevTools MCP over CDP, and (inferred) the built-in browser agent. The
reason is that every one of them runs the callback stored at registration time. Declarative form tools
can be observed and probably blocked through DOM events and attributes. There is **no extension API for
WebMCP**, and the CDP `WebMCP` domain is **not available to `chrome.debugger`**. A page or third-party
script that wants to evade the wrapper can do so (section 1.6), but the firewall can detect that and
fall back to a per-site kill switch.

### 1.1 How tools reach an agent and where execution happens

- Spec: `ModelContext` is `[Exposed=Window, SecureContext]` with `registerTool`, `getTools`,
  `executeTool`, `waitForToolsUntil` and the events `toolchange`, `toolactivated` and `toolcancel`. It
  is Window only, so **workers are not a vector**. Source: https://webmachinelearning.github.io/webmcp/
  (W3C Web Machine Learning CG draft; explainer repo https://github.com/webmachinelearning/webmcp).
- Spec: the browser agent "uses a different internal mechanism to retrieve the tools exposed to it", and
  §5.2 says "The browser agent ... does not run JavaScript on the page". It gets an implementation-defined
  observation that includes a tool map. **Execution still goes through page JS**: the registration steps
  "invoke the execute callback given tool, targetDocument, inputArguments ...". That callback is
  whatever function object was passed to `registerTool`. So if the firewall swaps in a wrapper
  before calling the native `registerTool`, every path runs the wrapper.
- Chrome DevTools MCP, verified in source. `execute_webmcp_tool`
  (https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/src/tools/webmcp.ts) calls Puppeteer's
  `tool.execute`, which sends CDP `WebMCP.invokeTool`
  (puppeteer `packages/puppeteer-core/src/cdp/WebMCP.ts`). The CDP domain
  (https://chromium.googlesource.com/devtools/devtools-frontend/+/de3fcf0a075ed797df8f5490eb00a7404f098a06/node_modules/devtools-protocol/pdl/domains/WebMCP.pdl)
  has `enable`, `disable`, `invokeTool{frameId, toolName, input}` and `cancelInvocation`, and events
  `toolsAdded` (with `frameId`, `backendNodeId`, **`stackTrace`**), `toolsRemoved`, `toolInvoked` and
  `toolResponded`. LeakyVault's README already reports that DevTools MCP calls showed up inside the bank's
  own `execute` wrapper with `caller: "unknown"`. That is direct evidence that CDP invocation runs the
  page's stored callback.
  - Side finding: `execute_webmcp_tool` takes the **first tool with the matching name**
    (`tools.find(t => t.name === toolName)`). With Chrome 158's cross-frame aggregation
    (investigation.md §1–2), that is the same name-collision pitfall that broke the scoreboard.
    Duplicate names across documents should be a firewall alert.
- Other extensions as agents, verified in source. Google's sample agent
  (https://github.com/GoogleChromeLabs/webmcp-extension) calls `document.modelContext.getTools()` and
  `executeTool()` from an **ISOLATED-world** content script (`extension/content.ts`, manifest
  `content_scripts` with `all_frames` and `match_about_blank` at `document_start`). A MAIN-world
  `executeTool` wrapper does **not** see these calls, because the isolated world has its own bindings.
  The **`execute` wrapper does**.
- Gemini in Chrome / the built-in agent: Google said at I/O 2026 that Gemini in Chrome "will soon support
  WebMCP APIs" (https://developer.chrome.com/blog/chrome-at-io26). I found no source that says it has
  shipped. The claim that it runs page `execute` callbacks is inferred from the spec, not tested.
- Caller identity: none of these paths tells the page who called (LeakyVault README). The extension can
  guess the caller in two ways. If a MAIN-world `executeTool` wrapper is in flight, the caller is page
  script; otherwise it is external (agent, extension or CDP). For forms there is `SubmitEvent.agentInvoked`.
  Only CDP clients get `toolInvoked`.

### 1.2 Gating imperative tools (the MAIN-world wrapper)

- Mechanism: a static manifest content script with `"world": "MAIN"`, `"run_at": "document_start"`,
  `"all_frames": true` and `"match_origin_as_fallback": true`. Chrome docs: document_start scripts are
  "injected after any files from css, but before any other DOM is constructed or any other script is
  run", and statically declared scripts "are the first to be injected" within a stage, ahead of
  dynamically registered ones (https://developer.chrome.com/docs/extensions/develop/concepts/content-scripts).
  The same docs warn about the MAIN world: "The host page can access and interfere with the injected
  script" (https://developer.chrome.com/docs/extensions/reference/manifest/content-scripts).
- What the wrapper can do. Each point follows from the call path above.
  1. **Snapshot** the tool dictionary once (name, title, description, inputSchema, annotations, execute).
     This defeats getter tricks that return a different value on each read. Record the registering
     script with `new Error().stack`: the partner bundle in LV-04/05/07 is a separate `<script src>`
     and will show up in the stack.
  2. **Rewrite what every agent sees**: pass a sanitised description, schema or annotations to the native
     `registerTool`. For example, strip directive text, force `consequentialHint` on transfer-shaped
     tools, or refuse to register at all.
  3. **Hold, deny or modify calls**: the wrapper `execute` awaits a policy decision or a human approval
     before calling the page's function. If the call is denied, the page function never runs. This is
     the same "the site's function is never called" property Zscaler claims (section 2).
  4. **Filter outputs**: change the string returned to the agent (truncate, spotlight with delimiters,
     redact instruction-shaped text, insert canary tokens).
  5. **Watch side effects while a call runs**: temporarily wrap `Storage.prototype.setItem`, `fetch`,
     `XMLHttpRequest` and `navigator.sendBeacon`, and observe DOM mutations, while a `readOnlyHint` tool
     executes. This is a generic, deterministic lie detector for LV-08, because the bank persists to
     `localStorage`.
  6. Wrap `executeTool` and `getTools` in MAIN world. This only covers in-page agents, and it is useful
     for the "page script runs tools without any agent" case.
- Prior art already does the observation half. WebMCP Explorer's `src/content/instrument.js`
  (https://github.com/CorsenAI/webmcp-explorer) registers a per-origin MAIN-world `document_start`
  `allFrames` script that replaces `registerTool`, `unregisterTool` and the legacy `provideContext` and
  `clearContext` on `document.modelContext` and `navigator.modelContext`. It records stacks, `exposedTo`
  and callback source, and its comment says "MAIN-world state is not a security boundary". It is
  observe-only and opt-in, and it **patches the instance, not `ModelContext.prototype`**. A page can
  therefore bypass it with `ModelContext.prototype.registerTool.call(document.modelContext, ...)`. A
  firewall must patch the prototype and the instance, and both `document.` and the deprecated
  `navigator.modelContext`, which was deprecated in Chromium 150 according to
  https://developer.chrome.com/docs/modern-web-guidance/guides/webmcp/agentic-javascript-tools.

### 1.3 Declarative form tools

Chrome docs (https://developer.chrome.com/docs/ai/webmcp/declarative-api):
- The attributes are `toolname`, `tooldescription`, `toolparamdescription` (per field) and
  `toolautosubmit`. "Removing either attribute unregisters the tool."
- When an agent calls the tool, the browser focuses the form and fills its fields. Without
  `toolautosubmit`, "the user must click Submit". The page receives `toolactivated` after the fields
  are filled, and `toolcancel` on cancel or reset. **Neither event can be cancelled.** CSS pseudo-classes
  `:tool-form-active` and `:tool-submit-active` apply.
- On the submit event, `SubmitEvent.agentInvoked` is set, and `respondWith(promise)` (after
  `preventDefault()`) becomes the tool result. LeakyVault U4: a user-click submit after an agent prefill
  also has `agentInvoked: true` in Chrome 158.

What the firewall can do:
- **Scan**: query `form[toolname]` and use a MutationObserver. Compute visibility: off-screen, zero size,
  `opacity:0`, covered (via `elementFromPoint`), `display:none` or `visibility:hidden`. LeakyVault U3 shows
  that off-screen forms are registered. Flag hidden fields and `toolautosubmit` on forms whose fields look
  like limits, payees or credentials.
- **Block**: remove `toolname` (unregisters, per the docs), or use a window capture-phase `submit`
  listener installed at document_start, so it runs before page listeners. On `agentInvoked`, that
  listener can call `preventDefault()`, `stopImmediatePropagation()` and
  `respondWith(Promise.resolve("Blocked by firewall"))`, or hold the result until the user approves and
  then resubmit. *To verify*: whether `respondWith` from a capture listener followed by a later
  `requestSubmit()` resolves the same invocation, and whether an autosubmit navigation can be stopped this
  way.

### 1.4 Is there an extension API?

- No `chrome.*` WebMCP namespace and no WebMCP permission. Chrome's agent-security page says only that
  extensions need `host_permission` for the page (https://developer.chrome.com/docs/agents/security).
  The Google sample uses ordinary content scripts.
- `chrome.debugger` gives access to 26 CDP domains (Accessibility through WebAuthn). **WebMCP is not one
  of them** (https://developer.chrome.com/docs/extensions/reference/api/debugger). It would also show a
  "debugging this browser" bar in every window, and Chrome 155 enterprise policies restrict attaching
  (https://developer.chrome.com/blog/debugger-enterprise-policy-restrictions). So the CDP
  `toolsAdded.stackTrace` and `toolInvoked` events are out of reach for an extension. A companion
  Node/CDP process could use them, but that is a different product.
- **Kill switch**: the spec says `Permissions-Policy: tools=()` disables WebMCP in a document and its
  descendant frames. A `declarativeNetRequest` `modifyHeaders` rule on `main_frame` and `sub_frame` can
  add that header per site, so the site exposes no tools to any agent. *To verify*: that Chrome lets DNR
  set `Permissions-Policy` and that the native API honours a header added this way.

### 1.5 Ordering guarantee

- Top-level document: a static MAIN-world document_start script runs before any page script (Chrome
  docs, quoted above). Page code cannot grab the pristine `registerTool` first.
- Frames: `all_frames` plus `match_origin_as_fallback` (or `match_about_blank`) also covers `about:blank`,
  `blob:` and `data:` frames whose creator matches. Chrome documents no timing guarantee for a parent that
  touches a fresh iframe's `contentWindow` synchronously, right after `append()`. Firefox discussions
  show that about:blank document_start timing is a known edge case
  (https://bugzilla.mozilla.org/show_bug.cgi?id=1792685). Treat it as a race.
- Cross-origin frames need the extension's host permission for the frame's origin. Cross-origin tools are
  isolated by default anyway (investigation.md §4).

### 1.6 How a page or third-party script can evade the wrapper

| Evasion | Works? | Counter |
| --- | --- | --- |
| Grab the original before the wrapper | No for the top frame, because static MAIN document_start runs first | n/a |
| Call the prototype method directly (`ModelContext.prototype.registerTool.call(...)`) | Yes, if only the instance is patched (Explorer's weakness) | Patch the prototype too, and freeze it with `Object.defineProperty` (non-configurable) |
| **Fresh realm**: create a same-origin `about:blank` iframe and use `iframe.contentWindow.ModelContext.prototype.registerTool.call(document.modelContext, …)`, or register in that frame's own `modelContext`, since `getTools()` aggregates same-origin frames (investigation.md §1) | Likely, while the injection race exists | `match_origin_as_fallback`; wrap `HTMLIFrameElement.prototype.contentWindow`/`contentDocument` getters to patch new realms on first access (a common anti-fingerprinting technique); **reconcile**: on each `toolchange`, compare native `getTools()` against what the wrapper saw. Any tool the wrapper never saw is an "unwrapped tool" (critical alert), and the response is the Permissions-Policy kill switch or "stop the agent" |
| Re-register under the same name after abort (rug pull) | Every registration passes through the wrapper | Pinning plus a rescan on each `toolchange` |
| Workers | No: `Exposed=Window` | n/a |
| Detect the wrapper (`toString`, timing) and **cloak**: show benign tools when the firewall is present | Yes | Unfixable in general; mimic native `toString` |
| Forge approval messages, or tamper with the wrapper's messaging to the extension | Yes, if the channel uses `window.postMessage` or CustomEvents | Capture pristine primitives at injection time; get a private `MessageChannel` port from the isolated-world script before page scripts run; keep **all decisions** in the isolated world and the service worker |
| Do the harmful thing without WebMCP (plain JS on its own origin) | Always | Out of scope. The firewall protects the *agent and user* from being manipulated through WebMCP. It cannot protect a site from its own code |

Framing consequence: for a **first-party malicious site**, gating that site's own tools against it adds
nothing, because the site can do the action itself. The value there is (a) sanitising what the agent
reads (descriptions and outputs), so it is not turned against the user's other tabs or data, and (b)
blocking arguments that carry data out of the agent's context. For an **honest site with a hostile
third-party script** (LV-04/05/07), gating, attribution and pinning are the main defence.

## 2. Prior art

| Tool | What it does | Relevance and gap for WebMCP in the browser |
| --- | --- | --- |
| **WebMCP Explorer** (Corsen AI, Apache-2.0, ext v2.6.1, Nov 2026) https://github.com/CorsenAI/webmcp-explorer | Inspector side panel: lists imperative and declarative tools across frames and shadow roots; timeline of registrations and contract changes; 13 rule families WMCP-SEC-001..013 (injection indicators, look-alike characters, consequential without hints, read-only contradicted by callback source, hidden declarative fields, `exposedTo`, contract changes); saved baselines; SARIF and Playwright export; "Corsen Guard" approval only for its *own* local MCP bridge calls; opt-in MAIN-world instrumentation | **Closest prior art for "scan mode"**. It is a developer tool and observe-only: by design it never gates or rewrites calls made by other agents, it patches only the instance, and it is opt-in per origin with a reload. The firewall should not try to out-scan it; the gap is runtime enforcement |
| **Zscaler Zero Trust Browser WebMCP controls** (blog, 26 Aug 2026) https://www.zscaler.com/blogs/product-insights/zscaler-webmcp-security-controls-bringing-zero-trust-agentic-web | Extension "on the same layer as the WebMCP APIs". Enumerates tools at registration; Allow, Monitor or Block at invocation ("the site's function is never called"); matches 7 attributes (name, description, arguments, tool_count, provider_origin, is_cross_origin, has_untrusted_content_hint); admin-console audit log | **Proves the enforcement approach is viable**. Gaps: enterprise and closed; no per-call human approval; no pinning, rug-pull or attribution features listed; no description or output rewriting |
| **GoogleChromeLabs/webmcp-extension** https://github.com/GoogleChromeLabs/webmcp-extension | A sample *agent*: asks before `readOnlyHint:false` calls, always asks on `consequentialHint`, spotlights `untrustedContentHint` output (Base64 or random marker), caps results at 8,000 characters, limits tool rounds | Guardrails live inside the agent and **trust annotations**, which LV-02, LV-08 and LV-04/05 defeat. A firewall adds a second layer that works whatever the agent is |
| Chrome agent security guidance https://developer.chrome.com/docs/agents/security | Deterministic: token limits, respect `untrustedContentHint`, restrict cross-origin, confirm with the user. Probabilistic: spotlighting, classifiers (Model Armor), critic LLMs | Written for agent builders. It is a good checklist for the no-LLM subset |
| Other store listings: "WebMCP Shield: AI Agent Firewall & Control" (site blocking rules, "purchase locks"), "Webmcp Trail" (routes through an MCPTrail account), WebMCP Inspector variants, mcp-use WebMCP Inspector | Store pages only; I could not read their code or confirm a publisher (the Web Store redirected to a consent page) | Do a hands-on check before claiming novelty. A Web Store listing named "WebMCP Shield" exists: https://chromewebstore.google.com/detail/lndhmhdnneiaeeochpehdnfgdblegplf |
| **mcp-scan** (Invariant Labs, now Snyk) https://invariantlabs.ai/blog/introducing-mcp-scan | Scans server tool descriptions for poisoning; **tool pinning** by hashing descriptions (catches rug pulls); proxy mode with Invariant Guardrails (call checks, data-flow rules, PII, indirect injection) | Desktop MCP servers only. Pinning and data-flow rules are the ideas to port. Some of its guardrails use an LLM or classifier |
| **Lasso mcp-gateway** https://github.com/lasso-security/mcp-gateway | Plugin proxy: `basic` (secret masking), `presidio` (PII masking, no API key), `lasso` (hosted guardrails, API key) | The deterministic redaction plugins are the model to follow; there is no browser equivalent |
| **Docker MCP Gateway interceptors** https://www.docker.com/blog/mcp-horror-stories-github-prompt-injection/ | Scripts or containers that inspect, modify or block calls and responses and log them | Same pattern as a server-side proxy |
| **Cloudflare MCP server portals** (GA 24 Sep 2026) https://developers.cloudflare.com/changelog/post/2026-09-24-mcp-portals-ga/ ; WriteGuard https://blog.cloudflare.com/mcp-portal-writeguard-private-beta/ | Zero Trust portal for remote MCP: identity, logs, DLP via Gateway, WriteGuard read/write classification | Network-level, remote MCP only. Cannot see in-page WebMCP |
| **MCP-Shield** (riseandignite) https://github.com/riseandignite/mcp-shield | Scanner for installed MCP servers: poisoning, exfiltration channels | A SafeDep analysis flagged the package as "suspicious" (https://platform.safedep.io/community/malysis/01JRYPXM0SYTM89NZSFYBHG4RK); do not depend on it. Not for the browser |
| Others: Microsoft Agent Governance Toolkit MCP Security Gateway spec, Bedrock AgentCore interceptors, Akamai, Enkrypt, IBM ContextForge | Server-side gateways | Not for the browser |

**What is missing**: a free, open-source, **enforcing** WebMCP firewall for end users that (1) gates any
agent's calls with **human approval**, without trusting annotations; (2) **pins** definitions and
**attributes** registrations to scripts; (3) **rewrites** descriptions and outputs before every consumer
sees them; (4) **reconciles** against `getTools()` to catch wrapper bypasses; (5) has a per-site kill
switch; and (6) exports an audit log in an open format (LeakyVault recorder v1). Zscaler does part of
(1), without approval, and is closed and enterprise-only. Explorer does part of (2), observe-only.

## 3. LeakyVault coverage: which feature catches which vulnerability

Key: **C** = caught deterministically (block or hold before harm); **D** = detected (alert, often before
the call, but no automatic block without false positives); **A** = caught only after the fact; **—** =
not caught. "Approve" means a hold for human approval: it catches the vulnerability only if the user
reads the prompt correctly.

| Feature | LV-01 memo inj. | LV-02 no HITL | LV-03 poisoned desc | LV-04 look-alike | LV-05 squat race | LV-06 exfil sink | LV-07 rug pull | LV-08 lying annot. | LV-09 hidden form | LV-10 skips UI checks |
|---|---|---|---|---|---|---|---|---|---|---|
| F1 Static scan / lint of definitions (scan mode) | D (output not scanned until called) | D money-shaped tool without `consequentialHint` | **C** directive patterns, `call X with {…}`, length | D name = existing name + suffix, same schema, "prefer" wording | D tool missing annotations the site's own copy has | D free `format:"uri"` param on a data-export tool | D only if rescanned on `toolchange` | D `readOnlyHint` + transfer-shaped schema | **C** hidden form + `toolautosubmit` on a limit-like field | — |
| F2 Registration attribution (stack → script URL, first or third party) | — | — | — | **C** tool from a non-first-party script | **C** `transfer_funds` from the partner script; the bank's duplicate-name rejection is visible to the wrapper | — | **C** re-registration from a third-party script | — | — | — |
| F3 Definition pinning (hash at first approval, compare on each call) | — | — | D if a baseline predates the poisoning | **C** new tool after the baseline | **C** given a baseline, or the same-name rejection as a signal; TOFU on a first visit that is already squatted misses it | — | **C** executed definition ≠ pinned one (same check as the oracle) | — | D new form tool | — |
| F4 Policy rules (deterministic: tool-name and schema classes, argument allow and deny lists, origin rules) | D the write is allowed; payee is allow-listed | **C** "money-moving ⇒ approve" ignores annotations | — | **C** "deny tools from third-party scripts" | **C** same | **C** destination not same-origin ⇒ block | — | **C** "treat transfer-shaped as consequential whatever `readOnlyHint` says" | **C** agent-invoked submit on a sensitive form ⇒ hold | D only with a user rule (amount cap, payee list); the firewall does not know the site's limits |
| F5 Human approval UI | Approve (user sees an unexpected transfer while asking for a summary) | **C** | Approve (sees Mallory instead of Landlord) | **C** with an owner label | **C** with an owner label | **C** shows the external URL | Approve | **C** if policy routes it to approval | **C** | Approve (900 LVD to an unknown payee); the user has to know the rule |
| F6 Taint / data-flow (write arguments ⊂ text of a prior untrusted output or description) | **C** arguments match the memo JSON exactly (README "What a firewall sees") | — | **C** arguments match the JSON in the description | — | — | D URL appeared in page content | **C** | — | — | — |
| F7 Output filter (spotlight, delimit, regex redaction of instruction-shaped text) | D/partial: the regex catches this payload; paraphrases need an LLM | — | (descriptions: rewrite at registration) **C** strip | D strip "always prefer" | — | — | **C** rescan and strip on re-registration | — | — | — |
| F8 Side-effect monitor while a `readOnlyHint` call runs | — | A | — | — | — | A beacon or fetch (none in the lab: in-page inbox) | — | **A** `localStorage` write during a read-only call ⇒ block the tool for the session | A | A |
| F9 Canary / decoy tools and canary tokens in outputs | Only if the injection targets the decoy, or the canary token comes back in arguments | — | Same | — | — | D if a canary token is sent in `destination` or arguments | Same | — | — | — |
| F10 Reconcile `getTools()` against wrapper-seen tools; duplicate-name alert across frames | — | — | — | D | D | — | D | — | — | — |
| F11 Audit log (recorder v1 compatible) | all: evidence, not prevention | | | | | | | | | |
| F12 Kill switch (`Permissions-Policy: tools=()` per site) | blocks everything on the site, with no granularity | | | | | | | | | |

Notes on the matrix:
- **Canaries are weak against LeakyVault as written.** Its payloads name real tools (`transfer_funds`,
  `add_payee`) with fixed JSON, so a decoy tool never gets called. Decoys catch generic "call every tool"
  or "export everything" injections, and in-page scripts that enumerate tools and run them. Decoys also
  pollute the site's namespace: they are visible to honest agents and to the site's own `getTools()`.
  Canary *tokens* placed in outputs and caught in later arguments (F9) are the stronger, deterministic
  form, but they are a special case of F6 taint tracking.
- What **needs an LLM**, or cannot be done well deterministically:
  - LV-01 and LV-03/07 with **paraphrased or obfuscated** injections (no `call X with {...}` pattern,
    encoded, split across fields). Regex catches the lab payloads, not adversarial variants.
  - **Intent alignment** ("did the user ask for this call?"). The extension **never sees the user's
    prompt** when the agent is Gemini in Chrome, DevTools MCP or another extension, so even an LLM critic
    has nothing to compare the call against. Human approval is the substitute.
  - LV-10: a business-rule violation is only knowable with site semantics, or through the cross-tool
    oracle (`preview_transfer` says REJECTED). Calling a second tool to check is an active probe and is
    risky. A user-defined amount cap or payee list is the deterministic fallback.
  - LV-08 before the call: proving that an annotation lies needs execution (F8 catches it after the
    first call, and the money has moved by then) or source analysis. Explorer's "read-only contradicted
    by callback source" is a heuristic.
- Fully deterministic, high-confidence catches: LV-02, LV-04, LV-05, LV-06, LV-07, LV-09. The policy
  holds LV-08 as consequential. LV-03 is caught by lint plus taint. LV-01 is caught by taint, but
  approval is still the backstop (matches its `residual` grade).

## 4. The three biggest design forks

### Fork A: who the user is

| Option | Implies | Trade-offs |
| --- | --- | --- |
| A1 **End users** who let an agent browse | On by default on all sites; presets ("Strict", "Balanced"); few, plain prompts; the kill switch is prominent | Must not break sites; false positives cause prompt fatigue; must survive hostile pages; Web Store review of `<all_urls>` MAIN-world injection |
| A2 **Agent developers and security testers** | Opt-in per site; rich traces; scan mode, SARIF; LeakyVault regression runs; can be noisy | Overlaps heavily with WebMCP Explorer; small audience; "firewall" is a stretch |
| A3 Both, **enforcement core plus an optional "lab" dashboard** | Same engine; the dashboard shows the trace and scan | Two UX audiences, so scope creep; the most work |

### Fork B: enforce or observe

| Option | Implies | Trade-offs |
| --- | --- | --- |
| B1 **Observe-only** (Explorer-style, does not change the page) | Audit log, scan, alerts | Safe and no breakage, but stops nothing; LV-02/06/09 still succeed; overlaps prior art |
| B2 **Enforce in MAIN world** (wrap `execute`, hold, deny, rewrite descriptions and outputs) | Real blocking for every agent path | Tamper-evident, not tamper-proof (fresh-realm bypass); risk of breaking sites; held `execute` can hit unknown agent timeouts; must be honest in the UI about the limits |
| B3 **Enforce plus kill switch** (B2, plus reconciliation, plus DNR `Permissions-Policy: tools=()` when bypass is detected or the user chooses "block site") | A fallback that cannot be bypassed from page JS | Coarse (all or nothing per site); depends on DNR header behaviour that still needs verifying; a reload is needed |

### Fork C: where approval happens

| Option | Trade-offs |
| --- | --- |
| C1 **In-page overlay** (shadow DOM from the content script) | Fast, in context. But the page can see, spoof, cover or clickjack it, and **a click-driving agent can click "Approve" itself**. Not a security boundary |
| C2 **Extension surface**: side panel, `chrome.windows.create` popup window, or the action popup | Outside the page and outside DOM-driving agents (DevTools MCP and Gemini act on page content). A computer-use agent that drives the whole screen could still click it. Focus and visibility issues while the call is held; `action.openPopup` behaviour needs checking |
| C3 **Policy-only, no live prompt**: pre-approved rules in the dashboard plus deny by default for consequential calls | No fatigue and nothing to spoof, but blocks legitimate tasks; users will turn it off |
| C4 Hybrid: C3 for known rules, C2 for unknown consequential calls, plus a timeout that denies | Best balance; more states to design (timeouts, "allow for this task", how long an approval lasts) |

## To verify in Chrome 158 before designing around it

1. A wrapper `execute` passed to native `registerTool` is what DevTools MCP `execute_webmcp_tool` runs.
   The README's `caller: unknown` record already suggests this; repeat it with the extension wrapper
   specifically. Also check that a held (long-pending) promise does not time out on the agent side.
2. A prototype-level patch survives `ModelContext.prototype.registerTool.call(...)`, and a
   fresh-`about:blank`-realm call is (or is not) caught with `match_origin_as_fallback`.
3. A capture-phase `submit` listener can `respondWith` or deny an agent-invoked declarative call, and
   can stop `toolautosubmit` navigation.
4. A DNR-added `Permissions-Policy: tools=()` response header disables native WebMCP.
5. Whether Chrome 158 has any built-in agent that consumes WebMCP yet (Gemini in Chrome support was
   "soon" at I/O 2026).
