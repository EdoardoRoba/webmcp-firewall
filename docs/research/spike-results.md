# Spike results (milestone 0)

Date: 2026-12-11. Throwaway spike code was kept outside the repo and is not published.
Everything below was observed in a Playwright-launched browser on macOS arm64 (Darwin 27.2), against a
tiny local test page served from `http://localhost:5191` (fake data only). LeakyVault was not built or
run; none of the questions needed it. The user's Chrome and Chrome DevTools MCP were not used. CDP calls
were made from a Playwright `CDPSession`, using the same `WebMCP.*` methods that Puppeteer and DevTools MCP
send (checked in their source, see Q1).

Spike layout: `ext/` (MV3 extension: `main.js` MAIN-world hook, `isolated.js` relay, `sw.js` service
worker), `site/` (test pages), `lib.mjs` (launcher), `q*.mjs` (one script per question), `server.mjs`.

"Verified" means seen in output quoted here. "Not verified" says why.

## Summary

| Q | Verdict | Answer |
|---|---|---|
| Q0 | Verified | Chrome for Testing 158.0.8127.107 (also Playwright Chromium 159.0.8154.6) + `--enable-features=WebMCP` + `--load-extension`; new headless and headed both work. The headless *shell* has native WebMCP but no extensions. |
| Q1 | Verified | CDP `WebMCP.invokeTool` and ISOLATED-world `executeTool` both run the wrapper. A 150 s hold completed on both paths. |
| Q2 | Verified | Prototype patch catches `.call`. about:blank frames get the hook synchronously. Two real bypasses remain: sandboxed `allow-same-origin` frames and `srcdoc` frames, reached through `window[n]`. `getTools()` reveals them. |
| Q3 | Verified | Capture listener sees `agentInvoked: true`. `preventDefault` + `respondWith` denies, stops autosubmit navigation, and can hold then allow. |
| Q4 | Verified | A DNR `modifyHeaders` rule (append or set) with `Permissions-Policy: tools=()` disables WebMCP: `registerTool`/`getTools` reject with `NotAllowedError`, and CDP sees no tools. |
| Q5 | Partly | No agent ran in the spike. Chrome 158 has Gemini-in-Chrome actor flags (`#glic-actor-script-tools`), but Glic is not usable in Chrome for Testing. |
| Q6 | Verified | A detached DOM node handed over in a synchronous `MouseEvent.relatedTarget` handshake at document_start gives a private, unforgeable channel. |
| Q7 | Verified (with caveat) | Warm p50 0.1 ms, p95 0.3 ms. Cold (worker stopped) about 56 ms. The 3 s fail-open has plenty of headroom. |

## Q0. Browser, flags, headless

Verified.

- **Builds:** Chrome for Testing **158.0.8127.107** (downloaded with
  `npx @puppeteer/browsers install chrome@158`; Chrome for Testing 158 is the "nearest available" Chrome 158) and
  Playwright 1.65.2's bundled **Chromium 159.0.8154.6** (`chromium-1255`, a Chrome for Testing build).
- **Flag:** `chrome://flags/#enable-webmcp-testing` is labelled "WebMCP for testing: Enables the WebMCP
  API" (read from chrome://flags in CfT 158). Its feature name is **`WebMCP`**. Each of these turns on
  native `document.modelContext` + `ModelContext.prototype.registerTool`:
  `--enable-features=WebMCP`, `--enable-blink-features=WebMCP`,
  `--enable-experimental-web-platform-features`. With no flag, `document.modelContext` is undefined.
  `--enable-features=WebMCP` alone also enables declarative form tools: `toolsAdded` listed the
  `form[toolname]` tools. `DeclarativeWebMCP` did not need to be set separately.
- **Extension loading:** `chromium.launchPersistentContext(dir, { executablePath | channel: 'chromium',
  headless, args: ['--enable-features=WebMCP', '--disable-extensions-except=<ext>', '--load-extension=<ext>'] })`.
  Both Chrome for Testing 158 and Playwright's Chromium 159 loaded the unpacked extension. The service worker showed up in
  `ctx.serviceWorkers()`, and the MAIN and ISOLATED content scripts ran.

| Mode | Native WebMCP | Extension | Observed UA |
|---|---|---|---|
| CfT 158, new headless (`headless: true` with `executablePath`) | yes | yes | `HeadlessChrome/158.0.0.0` |
| CfT 158, headed | yes | yes | `Chrome/158.0.0.0` |
| PW Chromium 159, `channel: 'chromium'`, headless (new headless) | yes | yes | `HeadlessChrome/159.0.0.0` |
| PW Chromium 159, headed | yes | yes | `Chrome/159.0.0.0` |
| PW default headless (headless shell, no channel) | yes | **no** (no service worker, no hook) | `HeadlessChrome/159.0.8154.6` |

- **Not verified:** a hosted Linux runner (GitHub Actions). New headless worked locally on macOS, which
  is promising but proves nothing for Linux CI.

## Q1. Is the wrapper what runs? Long holds

Verified (`q1.mjs`, `q1hold.mjs`).

The hook patches `ModelContext.prototype.registerTool` and passes a copy of the definition whose `execute`
is a wrapper. Tools whose names start with `deny_` return a fixed string; `hold_tool` waits `args.ms`.

```
invokeTool returned {"invocationId":"EC23..."}
echo resp {"status":"Completed","output":"page-execute:echo_tool:{\"x\":\"hello\"}"}
deny resp {"status":"Completed","output":"Blocked by spike wrapper"}      <- page execute never ran
pageExec ["echo_tool"]
iso echo {"out":"page-execute:echo_tool:{\"x\":\"iso\"}"}                 <- ISOLATED-world executeTool
iso deny {"out":"Blocked by spike wrapper"}
log: wrapper-exec echo_tool {"x":"hello"} callerArgs=2 ... wrapper-exec deny_tool {"x":"iso"} callerArgs=2
```

- CDP `WebMCP.invokeTool` (the call DevTools MCP makes) and ISOLATED-world
  `document.modelContext.executeTool` both run the wrapper, so the hook can deny on either path. Same
  result in headed and headless mode, on 158 and on 159.
- `execute` receives **two** arguments (`args`, `client`). The wrapper must pass both through.
- `WebMCP.invokeTool` returns `{invocationId}` at once. The result comes later in the `WebMCP.toolResponded`
  event (`{invocationId, status, output}`).
- **150 s hold:** completed on both paths, with no timeout:
  ```
  ISO hold resp after 150008 ms {"out":"page-execute:hold_tool:{\"ms\":150000}"}
  CDP hold resp after 150014 ms {"status":"Completed","output":"page-execute:hold_tool:{\"ms\":150000}"}
  ```
- Agent-side timeouts, read in source. Puppeteer 26.1.0 `WebMCPTool.execute` awaits `toolResponded`
  with no timer. The CDP request returns at once, so the 180 s `protocolTimeout` does not apply.
  chrome-devtools-mcp 1.16.0 `execute_webmcp_tool` calls `tool.execute(input)` with no signal and no
  timeout, and picks `tools.find(t => t.name === toolName)` (first name match). An MCP *client* (the LLM
  host) may still apply its own per-tool-call timeout. That was not tested.
- Side finding: CDP `toolsAdded` carries `stackTrace`. Its **top frame is the extension's hook**
  (`chrome-extension://<id>/main.js`, function `registerTool`), with the page frame below it. Any CDP
  client can see that the firewall is installed. Tools that rely on the top frame for attribution will
  name the extension.

## Q2. Prototype patch, fresh realms, reconciliation

Verified (`q2.mjs`, `q2b.mjs`, `qextra.mjs`, page `site/bypass.html`).

| Attempt | Hook saw it? | Wrapper ran on CDP invoke? | In native `getTools()`? |
|---|---|---|---|
| `ModelContext.prototype.registerTool.call(document.modelContext, …)` | yes (top hook) | yes | yes |
| `navigator.modelContext` | n/a: **`navigator.modelContext` is undefined in 158** | | |
| plain `about:blank` iframe, `f.contentWindow.ModelContext.prototype.registerTool.call(document.modelContext, …)` right after `append` | yes, **by the frame's hook** (content script was already in the frame: `hookInFrameAtOnce: "object"`, prototype non-configurable), even without getter wrapping | yes (frame-realm wrapper) | yes |
| same via `contentDocument.defaultView` or `window[n]` | yes (frame hook) | yes | yes |
| register in the frame's own `modelContext` (at once or later) | yes (frame hook) | yes | yes (aggregated into top's list) |
| `document.open()/write()` on the about:blank frame | yes (frame hook) | yes | yes |
| `window.open('')` popup realm | yes (popup hook) | n/a | yes |
| **`<iframe sandbox="allow-same-origin">`** (no scripts, so no content script) + `w.ModelContext.prototype.registerTool.call(document.modelContext, …)` | **no** (`hookInFrameAtOnce: "undefined"`) | **no** | **yes** |
| **`<iframe srcdoc>`** right after append | **no** | **no** | **yes** |
| the two above, with `contentWindow`/`contentDocument` getters wrapped, accessed via `f.contentWindow` | yes (getter patched the realm on access) | yes | yes |
| the two above, getters wrapped, accessed via **`window[window.length-1]`** | **no** | **no** | **yes** |

- With `all_frames` + `match_origin_as_fallback`, Chrome 158 injects the static MAIN script into a
  fresh about:blank frame **synchronously during `append()`**, before the parent can touch the realm. The
  race the research feared did not show up for plain about:blank frames.
- Real bypasses: realms with **no content script**, namely sandboxed frames without `allow-scripts`
  and `srcdoc` frames before their document commits. Wrapping the `contentWindow` getter closes these
  only when the attacker uses that getter. **`window[n]` (indexed frame access) skips the getter** and
  cannot be intercepted, because indexed access on `Window` is exotic.
- Reconciliation works. For the bypassed tool, `toolchange` fired on the top document (`toolchangeFired: 1`),
  native `getTools()` listed it with `window === top window`, and the hook had not seen it. That is
  exactly the "unwrapped tool" signal.
- Caveat for reconciliation: in the frame-realm case, the **frame's** hook sees a registration whose
  target (`this`) is the **top** document's `modelContext`. A reconciler that compares only the top
  hook's own seen-list raises **false** "unwrapped" alerts. Seen-sets must be merged per tab, keyed by
  the target document, or each hook must report `this`'s document rather than its own window.

## Q3. Declarative forms

Verified (`q3.mjs`, `q3b.mjs`). A window capture-phase `submit` listener, installed by the MAIN script at
document_start:

```
deny_auto_form (toolautosubmit) via CDP: output "Blocked by spike (form)", navigatedTo: [],
  log: submit-capture deny_auto_form agentInvoked=true hasRespondWith=function, respondWith-ok, pageExec: []
auto_form (toolautosubmit, not denied): navigated to /plain.html?limit=5, output []
deny_form (no autosubmit; harness clicks Send after the agent filled it): agentInvoked=true, output "Blocked by spike (form)", no navigation
allow_form: page's own listener respondWith -> output "page-allowed-form-result"
ISOLATED executeTool on deny_auto_form: "Blocked by spike (form)", no navigation
plain user click (no agent): agentInvoked=false, not blocked, navigated
```

- `preventDefault()` + `stopImmediatePropagation()` + `respondWith(Promise.resolve(...))` in the capture
  listener denies the call. It **stops `toolautosubmit` navigation**, and the page's own submit
  listeners never run.
- **Hold, then allow:** `respondWith(promise)`, then after 3 s resolve and call
  `HTMLFormElement.prototype.submit.call(form)` (captured pristine). The invocation stayed pending for
  3 s, then navigation happened. The CDP result was `output: []` (the same as a native autosubmit
  navigation), not the resolved string. `form.submit()` fires no submit event, so there is no loop.
- After a deny, the agent's values **stay in the form fields** (`field: "99999"`). A later user click
  submits them, and per LeakyVault U4 that click also has `agentInvoked: true`, so it is blocked again.

## Q4. DNR kill switch

Verified (`q4.mjs`, `qextra.mjs`).

```
baseline: register ok, getTools [...9 tools]
server header tools=(): register error NotAllowedError ... disallowed by permissions policy
DNR append tools=(): register error NotAllowedError; getTools error NotAllowedError; featurePolicy.allowsFeature('tools') false
DNR append over existing server header "geolocation=()": still NotAllowedError
DNR set tools=() over server "tools=*": NotAllowedError
same-origin iframe under the rule: frame error NotAllowedError
other host (127.0.0.1, no rule): register ok
CDP with the rule: toolsAdded tools = []   (declarative forms are gone too)
page registerTool promise: rejected NotAllowedError (an async rejection, not a synchronous throw)
```

Rule used: `{action:{type:'modifyHeaders', responseHeaders:[{header:'Permissions-Policy', operation:'append'|'set',
value:'tools=()'}]}, condition:{requestDomains:[host], resourceTypes:['main_frame','sub_frame']}}` (dynamic
rule; needs a reload). Playwright's `response.allHeaders()` does not show the added header, but Blink
enforces it.

## Q5. Built-in browser agent

Partly verified.

- Present in Chrome for Testing 158 (chrome://flags): `#glic` "Enables glic", `#glic-actor`, **`#glic-actor-script-tools` "Enables script
  tools for the Glic actor"**, `#glic-experimental-triggering-script-tools`, `#actor-script-tool-*`
  observation flags, and `#glic-actor-localhost-is-sensitive` ("treats localhost URLs as sensitive
  origins for the actor"). The binary has `kGlicActorEnableScriptTools`. "Script tools" appears to be
  Chromium's internal name for WebMCP tools (inferred from the name and the `WaitForScriptTools` metric).
- `chrome://glic/` in Chrome for Testing 158 shows only "Gemini si sta aggiornando…" ("Gemini is updating"), so the agent is not usable.
  Nothing invoked any tool on its own during the whole spike.
- Not verified: whether Gemini in Chrome in branded Chrome 158 calls WebMCP tools, and whether it runs
  the page's stored `execute`. That needs a signed-in branded Chrome, which the rules exclude. The code
  path exists behind flags. Shipping status is unknown.

## Q6. MAIN↔ISOLATED private channel

Verified (`q6.mjs`, page `site/chan.html` with a hostile first inline script).

Working approach, synchronous at document_start:

1. The ISOLATED script creates a **detached element** (`document.createElement('span')`, never attached).
   Only the two content scripts can ever hold a reference to it.
2. Handshake: the ISOLATED script dispatches `new MouseEvent('hs', { relatedTarget: node })` on `window`.
   The MAIN script's window capture listener takes `e.relatedTarget`, calls `stopImmediatePropagation`,
   removes itself and sends an ack on the node. If MAIN runs first, it dispatches an `hs-req` that the
   ISOLATED script answers synchronously. **The ISOLATED side must remove its `hs-req` listener after the
   ack.** In the leaky variant (`?leakyhs=1`) the hostile page re-triggered the handshake and stole the
   node (`stolenNodes: 2, node: "SPAN"`).
3. Messages: `node.dispatchEvent(new CustomEvent(type, { detail: JSONString }))` in both directions. A
   string `detail` crosses worlds intact. The calls are synchronous, so nothing is queued where a page
   could reach it.

Observed: both manifest orders work. **Content scripts run in manifest order**: ISOLATED listed first
gives `channel-after-sync-handshake true`; MAIN listed first connects when ISOLATED runs. Both finish
before the first page script. The hostile page's forged `hs` event (with its own node) and its forged
`hs-req` were ignored (`gotReq` unset, RPC still fine).

Rejected approach: `window.postMessage(msg, '*', [port])` from ISOLATED. It is delivered **after**
the first page script has run (`main-got-port readyState=loading`, after the hostile script installed
its listener). Without `stopImmediatePropagation` in a MAIN listener registered first, the page **stole
the port and received the reply** (`stolenPorts: 1, portMsg: "iso-echo:hello-from-main"`). With it, the
page saw nothing. This only works if the MAIN listener is registered first and the task queue is FIFO, so
it is more fragile than the node channel.

Limits: the channel is private, but MAIN-world code still shares a realm with the page. Prototypes the hook
uses later (`JSON`, `CustomEvent`, `EventTarget.prototype.dispatchEvent`, `Promise`) can be poisoned by
the page after document_start. The hook must capture what it needs at injection time. Pages can still
detect the hook (CDP stack, `toString`, timing).

## Q7. Service worker round trip

Verified, with a caveat (`q7.mjs`, `q7hold.mjs`). Measured path: MAIN → private node → ISOLATED
`chrome.runtime.sendMessage` → service worker → reply → MAIN, timed in MAIN with `performance.now()`.

```
first message after load: 11.7–19.9 ms
warm (200 calls): min 0, p50 0.1 ms, p95 0.2–0.3 ms, max 0.6–0.9 ms
cold (worker killed with browser CDP Target.closeTarget, 5 runs, boot timestamp changed each time): p50 56.5 ms, max 57.8 ms
worker holding sendMessage reply for 150 s: reply arrived after 150012 ms, same worker instance
```

- 3 s fail-open is realistic, with at least 50× headroom for a tiny worker. A real engine that loads
  rules and opens IndexedDB at startup will be slower. Measure again in milestone 1.
- Caveat: Playwright attaches to extension service workers. Neither a 45 s idle period nor the 150 s held
  reply stopped the worker. Natural idle shutdown and Chrome's per-event lifetime limits are therefore
  **not** verified here. The 2-minute approval hold in the worker is not proven to survive an
  unattached worker. The heartbeat design covers it: re-ask if the worker restarts.
- `ServiceWorker.stopAllWorkers` does not exist on a browser CDP session in 158. `Target.closeTarget` on
  the worker target does work and is the method e2e should use to simulate "worker asleep".

## Changes the design needs

§5 Architecture (page hook)
1. Drop "the instances on ... the deprecated `navigator.modelContext`": it is undefined in Chrome 158
   with WebMCP on. Patch it only if it exists. `document.modelContext` has no own `registerTool`, so
   the prototype patch covers it; patching the instance is optional.
2. The wrapper `execute` must forward both arguments `(args, client)` and keep `this`.
3. Attribution: drop the hook's own frames from `new Error().stack`. Note in the docs that CDP
   `toolsAdded.stackTrace` shows the extension's `main.js` as the top frame, so the hook is visible to
   CDP clients.
4. Fresh realms: replace "wraps contentWindow/contentDocument getters" with what was observed. Plain
   about:blank, `document.open`, and popup realms get the static hook synchronously, so no getter is
   needed. Keep the getter wrap for sandboxed (`sandbox` without `allow-scripts`) and `srcdoc` frames, but
   state that `window[n]` bypasses it and cannot be closed from JS. For those cases reconciliation is the
   control. Optional hardening: also patch on `HTMLIFrameElement` insertion (`append`/`appendChild`/
   `insertBefore`/`replaceChildren`, `srcdoc`/`sandbox` setters). This is partial and best effort.
5. Reconciliation: "seen" must be keyed by the **target document** of `this`, not by the realm whose hook
   ran. Merge seen-sets for the whole tab (in the service worker or the top frame's relay), because a frame
   realm's hook can register on the parent's `modelContext`. Without this, honest about:blank tricks
   cause false "unwrapped tool" alerts. Use `toolchange` on each document plus native `getTools()`
   `window`/`origin`.
6. Declarative forms: confirmed as written. Add: hold-and-allow means `respondWith(pending)`, then on allow
   `HTMLFormElement.prototype.submit.call(form)` (captured pristine). For autosubmit navigation, the
   agent's result is then `[]`, not the resolved string. On deny, optionally `form.reset()` so agent values
   do not stay in the fields.
7. Relay channel (§5 item 2): replace "a private `MessageChannel` port" with the verified mechanism. The
   ISOLATED script creates a detached element and hands it over with a synchronous
   `MouseEvent.relatedTarget` handshake at document_start. Messages are `CustomEvent` with a JSON string
   `detail` dispatched on that node. Both handshake listeners are one-shot and removed right after.
   List ISOLATED before MAIN in the manifest (order is honoured). `window.postMessage` with transfer is
   rejected: it is delivered after page scripts start. Capture `JSON`, `CustomEvent`, `dispatchEvent`,
   `addEventListener` and `Promise.prototype.then` at injection.
8. Kill switch: confirmed. Note that page `registerTool` calls then **reject** with `NotAllowedError`
   (honest sites may log errors) and that declarative tools disappear too.
9. Verdict protocol: measured warm about 0.1 ms and cold about 56 ms, so keep the 3 s fail-open. The worker's
   pending reply survived 150 s only while Playwright was attached. Keep the `pending` heartbeats, and
   have the hook re-send the request if the worker restarts mid-approval. Do not rely on one 2-minute
   `sendMessage` (use a `chrome.runtime` port with heartbeats, as written).

§9 Testing
10. Browser: Chrome for Testing 158.0.8127.107 (`npx @puppeteer/browsers install chrome@158`) or
    Playwright's bundled Chromium (159 with Playwright 1.65.2), launched with
    `launchPersistentContext(..., { headless: true, executablePath | channel: 'chromium',
    args: ['--enable-features=WebMCP', '--disable-extensions-except=…', '--load-extension=…'] })`. Never
    use the default headless shell: it has no extensions.
11. The test "agent": use CDP `WebMCP.enable` / `invokeTool{frameId, toolName, input}` and wait for
    `toolResponded{invocationId}`. Or use an ISOLATED-world `executeTool` driven through
    `chrome.tabs.sendMessage` from the worker. Both work.
12. Simulate a sleeping worker with browser-session CDP `Target.closeTarget` on the worker target.
    `ServiceWorker.stopAllWorkers` is unavailable.
13. Bypass tests: add `sandbox="allow-same-origin"` and `srcdoc` frames reached through `window[n]`. These
    must produce an "unwrapped tool" alert, because they cannot be caught. Plain about:blank
    `.call(...)` and `ModelContext.prototype.registerTool.call(...)` must be caught. Add a case where a
    frame realm registers on the parent, which must **not** raise a false alert.
14. Add "approval held for 150 s via CDP completes" (verified) and "kill switch hides declarative tools
    from CDP" (verified).

§12 Decisions
15. "Test browser": headless works locally on macOS (new headless, Chrome for Testing 158 and Chromium 159). Running on a
    hosted Linux runner is still **not verified**. Keep the fallback (`npm run e2e:native` local step)
    until one CI run proves it.
16. Built-in agent: Chrome 158 has Gemini-in-Chrome actor "script tools" flags
    (`#glic-actor-script-tools`). Treat the built-in agent as "code present behind flags, unverified".
    Keep G2's "when it ships" wording, and note the localhost-sensitive actor flag for the manual demo.
