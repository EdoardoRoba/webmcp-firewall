# WebMCP Firewall Milestone 2 (Dashboard, Audit Log Viewer, Scan Reports, Rule Editor, Import/Export, Decoys) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give every kind of user (private, technical, business) a dashboard (the extension's options page) with a Simple and an Advanced mode: presets, a per-site list with on/off, recent blocks in plain language, and, in Advanced, a rule editor, an audit log viewer with per-call traces, scan reports, fail-open history, import/export and decoy tools. Before that, close the milestone 1 hardening backlog.

**Architecture:** The engine stays the only place that decides and stores. Extension pages talk to it through one typed request/response union (`src/shared/page-api.ts`) that `src/engine/sw.ts` routes to bounded, never-throwing handlers in `src/engine/page-api.ts`. Every write is validated in the worker (the page is not trusted), serialised, and compare-and-set on a settings revision. The log gets an IndexedDB schema v3 (compound indexes, a `callId` index, a `scans` store) so the viewer reads one bounded page at a time. Policy locks come from one `Locks` object served by `PolicySource.getLocks()`. M2 returns "all unlocked" and M3 fills it. Decoys are registered by the hook in the top document after the relay passes a `config` message from the engine. The hook never waits for it (fail open).

**Tech Stack:** As in milestone 1: TypeScript ~5.9, Vite 7 (pages + worker ES build, IIFE content scripts), Preact 10 (popup, approval window, and now the dashboard), Vitest 4 (jsdom, fake timers, `fake-indexeddb`), Playwright ^1.65 (Chrome for Testing 158, `launchPersistentContext`, CDP `WebMCP.*`), ESLint 9. No new runtime dependency. No new permission.

**Spec:** `docs/superpowers/specs/2026-12-11-webmcp-firewall-design.md`. Read §3, §6 (decoy row, rules, simple/advanced), §7 (all), §8 (what M3 will lock), §11, §12, §14. Also `README.md` "Known limits". The milestone 1 plan `docs/superpowers/plans/2026-12-11-m1-engine.md` is the style model, and its interfaces are what this plan consumes. The M1 ledger `.superpowers/sdd/2026-12-11-m1-engine/progress.md` ("Milestone 2 backlog", "Owner decisions (open)") is the source of Tasks 1–3 and 6.

## Global Constraints

- **No secrets, ever (owner rule, absolute).** Never put any secret, token, password, API key, real email, personal data or absolute local path containing a user name in code, tests, fixtures, docs, commits or PR text. Test data is obviously fake (`p-alice`, `*.invalid`, `*.test`, `LV12-3456-7890`). Decoy tool texts and canary tokens are fake by construction. gitleaks runs pre-commit and in CI. Commits use the GitHub noreply address (check `git config user.email` ends in `@users.noreply.github.com` before the first commit).
- **Fail open, always, and visibly** (§3). A dashboard, log, scan, export or decoy failure never blocks or changes a site's tool calls. Engine handlers for extension pages are bounded and never throw: a failure answers `{ ok: false, error }` or `null` and never touches the call path. Decoys that cannot be set up are simply absent, which is what "decoys off" looks like.
- Grey cases ask. Unanswered approvals deny after 2 minutes (`APPROVAL_TIMEOUT_MS = 120_000`, `TIMEOUT_REASON = 'no answer in 2 minutes'`). **Decoys are OFF by default.**
- First-party page-script calls are logged only. Third-party scripts and outside callers get the full checks (§12).
- **Nothing leaves the browser.** No network code (the existing lint rule stays). Exports are local downloads through `URL.createObjectURL` and an `<a download>` in the dashboard. No `downloads` permission is added. Permissions stay exactly `storage`, `unlimitedStorage`, `declarativeNetRequest`, host `<all_urls>`.
- **Untrusted page strings everywhere.** Tool names, descriptions, arguments, outputs, script URLs and details come from pages. UI renders them as Preact text nodes only, through `visible()`/`visibleInline()`/`shown()`/`shownInline()` from `src/ui/shared/text.ts`. No `innerHTML` and no `dangerouslySetInnerHTML` (both lint-banned already). CSV export is formula-hardened: a cell starting with `=`, `+`, `-`, `@`, tab or CR gets a leading `'`. JSON exports carry `"untrusted": true` and a note that strings come from web pages. Markdown escapes every page string. Imports are size-capped, schema- and version-checked, and only ever parsed as data.
- One validator: the dashboard's rule editor and import use `validateRuleSet` from `src/engine/rules.ts` (pure, bundled into the dashboard). The worker validates again on every write.
- Every policy-lockable control renders from one `Locks` object (`src/shared/locks.ts`). In M2 every lock is off, but the locked state ("Set by your organization", greyed, disabled) is implemented and tested, and the worker refuses locked writes.
- Manifest V3, `minimum_chrome_version: "158"`. Preact only for UI. Node `>=22.12`.
- Commits on `feature/m2-dashboard` only. Flow `feature/*` → PR to `develop` → PR to `main`. Never push, never merge. The controller opens PRs.
- Every commit message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Keep the M1 suites green: `npm run lint && npm run typecheck && npm test` after every task, and `npm run e2e:native -- --grep-invert @slow` after every task that touches `src/hook`, `src/relay`, `src/engine` or `src/ui`. This applies even where a task's Step 4 lists fewer commands. `typecheck` covers `tests/` and `e2e/`: a widened interface breaks every test fake that implements it, so a task that widens one also updates those fakes.
- Out of milestone 2: managed policy (`chrome.storage.managed`, M3), store assets (M4), the localhost demo site (M5), and the open owner decisions below.

## Open owner decisions (this plan builds NEITHER option until the owner answers, except where marked)

1. **Ten approval windows at once vs one at a time (queue).** Today one burst of asks can put up to 10 windows on screen for one tab. *Recommended:* a per-tab queue that shows one window at a time while every queued approval keeps its own 2-minute clock, with the badge showing the count. Not built.
2. **3 s of engine silence after an `ask` fails open vs denies.** Today, once a call was asked, an engine that goes silent for 3 s lets the call run. A hostile page that starves its own main thread can use this to skip the approval. *Recommended:* deny once an `ask` has been delivered (the person was being asked, so the §3 rule "a person not answering is a decision" applies). Fail-open stays for silence before any verdict. Not built.
3. **A separate person-decided log class** (approvals and person/timeout verdicts kept apart from page-caused warnings, trimmed only by age). **Built as Task 6** (controller ruling: additive and reversible, and it protects the person's own decisions in the log). The owner can veto it; then revert Task 6's commit.
4. **Block calls from a non-current top document** (prerender/bfcache). *Recommended:* decide after Task 3's prerender/bfcache e2e records how Chrome 158 reports `frameId`/`documentLifecycle` for those documents. Not built.
5. (Owner action, not code) Report the Chrome renderer-kill bug (bad IPC 346 on `document.modelContext` in a srcdoc initial document) upstream.

## Plan decisions

- Plan decision: the dashboard is `options_page: 'dashboard.html'` (a full tab, not the embedded `options_ui`). The popup opens it with `chrome.runtime.openOptionsPage()` ("Open dashboard"). In Advanced mode the popup also shows "Scan this site", which opens `dashboard.html?scan=<tabId>#scan` with `chrome.tabs.create`. Neither call needs a permission.
- Plan decision: Simple/Advanced is a stored setting (`Settings.advanced`, default `false`). Advanced only adds sections. Simple never hides a safety alert.
- Plan decision: the Simple per-site list ("Always allow asks / Always ask / Block all / Normal") is a separate decision layer **under** user and managed rules and **above** the preset. It never lifts a block: Allow turns `ask` into `allow` (decidedBy `site-list`), Ask turns `allow` into `ask`, Block blocks everything. A site-wide user *rule* `{tool:'*', action:'allow'}` would lift taint blocks, which a non-technical person must not be able to do by accident.
- Plan decision: the kill switch stays per **host** (DNR `requestDomains`). Sites and rules are per site key (`host:port`). The site list shows both, and toggling the kill switch on one site row says "applies to every port of <host>".
- Plan decision: settings writes are compare-and-set. Stored settings carry `rev`, a page sends `baseRev`, the worker serialises writes in one queue and answers `conflict` (with the current settings) on a stale `baseRev`. After a successful write the worker replaces its settings cache with the written value before it answers. A call decided after the write's answer therefore uses the new settings, and a call already being decided uses the one snapshot it loaded.
- Plan decision: rule-set limits live in `validateRuleSet` itself and in the JSON Schema (one validator, M3's managed rules get the same caps): 1,000 rules, strings ≤ 1,000 chars, ≤ 20 `when` keys per rule, `in`/`notIn` ≤ 100 items, each `eq`/`ne`/list value's canonical JSON ≤ 1,000 chars. Import files are capped at 1 MiB before parsing.
- Plan decision: the log viewer is paged, not virtualised: 100 rows per page, newest first, and a "Load older" button that continues from a `(t, seq)` cursor. Each worker query walks one index and reads at most `LOG_SCAN_MAX = 5,000` records per request. Opening the viewer reads one page.
- Plan decision: schema v3 of `webmcp-firewall-log` adds indexes `tab_t` `[tabId, t]`, `origin_t` `[origin, t]`, `type_t` `[type, t]`, `callId`, `pt` (Task 6's person class) and a `scans` object store (index `site_t` `[site, t]`). The upgrade runs from v1 and from v2.
- Plan decision: the per-call trace is everything logged under the call's `callId` (call, verdict or verdict-compact, approval-requested, approval, result), read through the `callId` index. To make it complete the `call` event gains `regId`, `script` and `thirdParty` of the registration, and the `verdict` event gains `pinned` (the pinned definition) when a pin finding is present. "Registration stack" (§7) is shown as the attributed owner script URL plus the caller's script. Full stacks are not stored: they are page data, they are large, and M1 never sends them.
- Plan decision: exports pull pages from the worker (`log-page`, 200 per request) and build a `Blob` in the dashboard. There is no streaming port. An export stops at 50 MiB with a note in the file ("export cut at 50 MiB; narrow the filter").
- Plan decision: scan reports store the site and origin only, never the page path or query (they can hold personal data). The last 10 reports per site and 100 sites are kept in the log database's `scans` store, and each report is cut to 1 MiB of JSON.
- Plan decision: decoys are `export_all_passwords` and `admin_debug_dump`, with fixed tempting descriptions (Task 16). They are registered only in the top document, after the engine's `config` message arrives over the relay. The hook never waits for it. **What is lost:** decoys appear a few milliseconds to one worker wake-up after document_start, so an agent that lists tools before that misses them. With no channel or an engine that does not answer, there are no decoys at all (equivalent to off). A decoy whose native registration fails (the name is taken, or the kill switch turned the site's tools off) is simply absent. Frames never get decoys. A change of the switch applies on the next page load, or earlier when a restarted worker sends the config again on reconnect.
- Plan decision: if a page registers a tool whose name is a live decoy's, the decoy is unregistered first and the page's registration goes through natively (the page wins, A1). The hook's `getTools` patch hides live decoys from callers whose stack has a frame from the document's own origin (the site's own UI). Third-party scripts and outside agents see them.
- Plan decision: canary tokens (`wmfw-` + 16 hex, one per tab and top document) are appended as a last line `[ref wmfw-…]` only to the string outputs the spotlight rule already treats as suspicious (tool marked `untrustedContentHint`, or directive text found), and only when decoys are on. A later call whose arguments contain a live canary is a decoy hit. Honest outputs are never changed.
- Plan decision: a decoy hit blocks before every rule layer (decidedBy `decoy`): no allow rule can let a decoy call through. After a hit, every non-first-party call on that tab is blocked until the next top navigation. The hit is visible: a kept `decoy-hit` log event and a popup alert that says the tab is blocked until it is reloaded and offers the kill switch. The person recovers by reloading the tab. A first-party page script calling a decoy is only logged (§12), gets the fixed text `Not available.`, and causes no tab block. The site's own calls stay allowed after a hit (first party is decided before the decoy layer).
- Plan decision (controller ruling R-a): attribution stays as in milestone 1. Code run through `eval`/`new Function` (with or without `//# sourceURL`), `blob:` and `data:` scripts, and dynamically inserted inline `<script>` elements stay first party. Spec §12 says code with no separate URL counts as first party, and calling eval'd code third party would give honest sites false asks on their own calls (A1). The README known limit "Who called or registered a tool is read from the JavaScript stack" already describes the forgery this leaves open, and it stays as it is.
- Plan decision: plain language in Simple mode comes from one table, `PLAIN_FINDING` in `src/ui/shared/plain.ts`, for example `taint` → "it copied instructions from the page". A unit test bans jargon words from every Simple-mode string.
- Plan decision: the M1 backlog item "`__fwTest` assertion in scripts/build.ts" is already done (`scripts/test-hooks-check.ts`, commit `2dfad8f`), and "rules for opaque documents" belongs to M3. Neither has a task.

## Review Focus

1. **A hostile page's strings in the log viewer, the trace and every export.** A tool named `\u202Eget_balance`, a description `<img src=x onerror=alert(1)>`, an argument `=HYPERLINK("https://x.invalid","click")`, a Markdown payload `[ok](javascript:alert(1))`, and a 1 MB description must render as visible, inert text (tokens for bidi, no element created, no link, no formula, cut with a mark). Tests: Task 11 `hostile strings render as text in rows and trace`, Task 13 `csv neutralises formulas`, `markdown escapes html and links`, `json export is labelled untrusted`.
2. **A huge log** (50,000 events, 49,000 from one origin, or the filter matches nothing). Opening the viewer and paging must not read the whole table. A filter on a rare origin must use `origin_t` and stop after one page or `LOG_SCAN_MAX` records. Tests: Task 5 `page query reads one index range, bounded`, `filter matching nothing stops at the scan cap with a cursor`, and Task 11 `viewer asks for one page on open`.
3. **A malformed or hostile rules import** (10 MB file, JSON with `__proto__`, version 2, 5,000 rules, 100 KB strings, deep `eq` values, a BOM, a JSON with a function-looking string). It must be refused with readable errors, settings must stay unchanged, and nothing is evaluated. The worker refuses it too if the page is bypassed. Tests: Task 13 `import refuses …` (table-driven), and Task 7 `settings-write re-validates in the worker`.
4. **Settings written from the dashboard racing a decision, or two dashboard tabs.** A call decided after the write's answer uses the new preset, a stale tab's write gets `conflict` and loses nothing, and a locked field is refused in the worker. Tests: Task 4 `stale baseRev is a conflict`, `locked field is refused`, and Task 7 `call after settings-write uses the new preset`.
5. **Decoys breaking an honest site or an honest agent.** The page registers a tool with a decoy's name, the site's own UI lists tools, a frame registers tools, an honest agent never calls a decoy, an honest output is long JSON. The page's registration must win, decoys must stay out of the site's own `getTools`, frames must get none, and an honest output must stay byte-identical. Tests: Task 16 `page registering a decoy name wins`, `own-origin getTools hides decoys`, `no decoys in frames`, Task 15 `honest output is unchanged with decoys on`, and Task 18 e2e `decoys off: absent; on: an honest call still allowed`.

---

## File Structure

```
src/shared/page-api.ts            # PageRequest union, response map, isPageRequest, sendPage (both sides)
src/shared/locks.ts               # Locks, ALL_UNLOCKED, LOCKED_TEXT, lockedPatchFields
src/shared/decoys.ts              # DECOY_TOOLS, DECOY_NAMES, DECOY_OUTPUT, CANARY_PREFIX (no imports: bundled into hook.js)
src/engine/page-api.ts            # handlePageRequest: bounded, never-throwing handlers for extension pages
src/engine/scan.ts                # ScanInput, ScanReport, buildScanReport (pure)
src/engine/log.ts                 # + schema v3, page(), trace(), scanStore()
src/engine/settings.ts            # + Settings fields, validateSettingsPatch, settingsWriter, getLocks
src/engine/{engine,decide,rules,pins,killswitch,tab-memory,tab-state,checks,output-filter,shapes,approvals,sw}.ts  # modified
src/hook/{decoys.ts (new),register.ts,verdict-client.ts,attribution.ts,forms.ts,frames.ts,main.ts,pristine.ts}
src/relay/isolated.ts
src/ui/shared/{api.ts,plain.ts (new),export.ts (new),import.ts (new),Locked.tsx (new),download.ts (new),rule-edit.ts (new),contrast.ts (new)}
src/ui/dashboard/{index.html,main.tsx,Dashboard.tsx,Overview.tsx,Sites.tsx,LogView.tsx,Trace.tsx,FailOpen.tsx,Rules.tsx,ScanView.tsx,ImportExport.tsx,SettingsView.tsx}
src/ui/popup/Popup.tsx  src/ui/approval/Approval.tsx  src/ui/shared/{text.ts,ui.css}
src/manifest.ts  vite.config.ts  schemas/rules.v1.schema.json  docs/keywords.md  README.md
tests/unit/**  e2e/support/fixtures.ts  e2e/{dashboard,decoys,bfcache}.spec.ts  e2e/leakyvault/scan.spec.ts
e2e/fixtures/site/{decoy-name.html,own-list.html,prerender.html}
```

---

### Task 1: Engine hardening from the M1 backlog

**Files:**
- Modify: `src/engine/tab-memory.ts`, `src/engine/engine.ts`, `src/engine/approvals.ts`, `src/engine/shapes.ts`, `docs/keywords.md`
- Test: `tests/unit/tab-memory.test.ts` (create if absent, else extend), `tests/unit/engine.test.ts`, `tests/unit/shapes.test.ts`

**Interfaces:**
- Consumes (unchanged signatures): `storedTabMemory(area: chrome.storage.StorageArea, maxKeys = MAX_TAB_MEMORY_KEYS): TabMemory` with `claim(tabId: number, top: string | null, key: string): Promise<Claim>`; `Engine` private `restored: Promise<void>`, `calls: Map<string, CallEntry>`, `MAX_CALLS = 500`; `ApprovalRequest` (`src/engine/approvals.ts`); `tokens(s: string): string[]`.
- Produces: `export const RESTORE_WAIT_MS = 500` (engine.ts); `export const APPROVAL_ARGS_MAX_BYTES = 262_144` (approvals.ts); `ApprovalRequest.argsTruncated?: true` (args replaced by a `TruncatedField` from `capForLog`'s shape `{ truncated: true; bytes: number; head: string }` when their JSON exceeds the cap); `tokens()` also splits letter↔digit boundaries.

- [ ] **Step 1: Write the failing tests.**
  - `tab-memory.test.ts`: `concurrent claims are batched` (100 `claim(7, 'doc-a', 'reg|d|r'+i)` started in one turn → every result `'new'`; a spy on the fake area shows `get` ≤ 2 and `set` ≤ 2 calls); `a repeated key in one batch is new once, then seen`; `a failing set answers unknown for the whole batch`.
  - `engine.test.ts`: `restore that never settles delays a decision at most RESTORE_WAIT_MS` (fake timers; `tabMemory.allTimes` returns a never-settling promise; LV-04 call → verdict sent by 500 ms); `calls map evicts first-party entries first` (fill with 500 first-party calls with no result, then one external call to a tool marked `untrustedContentHint`, then one more first-party call → the external call's later string `result` gets an `output` reply spotlit under **that tool's name**, and the tab's taint sources hold the output under that name. An `output` reply alone proves nothing: M1 also answers an evicted call, with the `(unknown tool)` stand-in); `approval args over the cap arrive truncated` (a call with a 400 KB string argument that asks → `approvals.get(id).argsTruncated === true` and `args.truncated === true`).
  - `shapes.test.ts`: `tokens('transfer2')` → `['transfer','2']`; `tokens('v2Payee')` → `['v','2','payee']`; `isConsequentialShaped` true for a tool named `transfer2funds`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/tab-memory.test.ts tests/unit/engine.test.ts tests/unit/shapes.test.ts` (Expected: the new tests FAIL).
- [ ] **Step 3: Implement.** Tab memory: one pending batch per tab key. The first claim in a turn schedules a flush (`Promise.resolve().then`). The flush does one read, applies every claim and does one write. Engine: replace both `await this.restored` with `await Promise.race([this.restored, delay(RESTORE_WAIT_MS)])`, where `delay` uses `setTimeout` (injected through `deps` if the tests need it). Eviction: when over `MAX_CALLS`, delete the oldest entry whose `caller === 'page-first-party'`, and the oldest overall only if there is none. Approvals: cap in the engine where the `ApprovalRequest` is built. Shapes: also split `/([a-z])([0-9])|([0-9])([a-z])/`. Update `docs/keywords.md` (tokenisation rules).
- [ ] **Step 4: Run** the same command and then `npm test`. Expected: PASS (all 942+ unit tests).
- [ ] **Step 5: Commit** `fix(engine): batch tab-memory writes, bound restore wait, evict first-party calls first, cap approval args, split letter/digit tokens` + trailer.

### Task 2: Hook and relay hardening from the M1 backlog

**Files:**
- Modify: `src/hook/verdict-client.ts`, `src/relay/isolated.ts`, `src/hook/attribution.ts`, `src/hook/forms.ts`
- Test: `tests/unit/verdict-client.test.ts`, `tests/unit/relay.test.ts`, `tests/unit/attribution.test.ts`, `tests/unit/forms.test.ts`

Attribution is not changed (controller ruling R-a, Plan decisions): no eval/`blob:`/`data:` reclassification, no change to `src/engine/site.ts`, and the README attribution limit stays as it is.

**Interfaces:**
- Consumes: `VerdictClient.request(m)`, the module-private `ASK_CAP_MS = APPROVAL_TIMEOUT_MS + 5000` (verdict-client.ts); `startRelay(win: Window, doc: Document, runtime: RelayRuntime): void`, the module-private `MAX_FAILURES = 5`, `FAILURE_WINDOW_MS = 10_000` (isolated.ts; tests use the values); `installStackGuard(): void`; forms `createdRoots` / `pruneRoots` (forms.ts:600-620).
- Produces: `export const RELAY_FINAL_RETRY_MS = 30_000`, `export const MAX_QUEUED_WHILE_DOWN = 200`, `export const RELAY_STOPPED_DETAIL = 'relay-stopped'` (isolated.ts).

- [ ] **Step 1: Write the failing tests.**
  - `verdict-client.test.ts`: `ask cap sends cancel before denying` (ask, heartbeats until 125 s → `send` received `{kind:'cancel', callId}` and the result is the `TIMEOUT_REASON` block).
  - `relay.test.ts`: `after stopping, one final retry reports relay-stopped` (5 disconnects in 10 s → advance 30 s → new port's first message `{kind:'inactive', reason:'channel', detail:'relay-stopped'}`, then the replay); `messages sent while the port is down are flushed after reconnect` (`unregister` and `side-effect` sent between disconnect and reconnect arrive after the replay, in order; an `inactive` sent meanwhile arrives once, in the replay, because `remember()` already keeps it for replay); `queue keeps at most MAX_QUEUED_WHILE_DOWN, oldest dropped`.
  - `attribution.test.ts`: `prepareStackTrace guard is not enumerable` (`Object.keys(Error)` lacks it after `installStackGuard()`; assignment still reads back).
  - `forms.test.ts`: `a shadow root removed and reattached stays guarded` (attachShadow root with `form[toolname=x]`, host removed, roots pruned by filling past `MAX_REGISTERED_ROOTS`, host reattached → `guardedFormToolNames().forms` lists `x`).
- [ ] **Step 2: Run** `npx vitest run tests/unit/verdict-client.test.ts tests/unit/relay.test.ts tests/unit/attribution.test.ts tests/unit/forms.test.ts` (Expected: FAIL).
- [ ] **Step 3: Implement.** Verdict client: on the ask cap, send `cancel` before resolving. Relay: when stopping, schedule one `reconnect` after `RELAY_FINAL_RETRY_MS` (it must get past the `stopped` early return in `reconnect()`). If it connects, post the `inactive` report, then `replay()`, then reset `failures`. `post()` with `port === null` pushes `unregister`/`side-effect` messages into a bounded queue that is flushed after `replay()`. `inactive` is not queued: `remember()` keeps it and `replay()` re-sends it. Attribution: define the `Error.prepareStackTrace` guard accessor with `enumerable: false` (attribution.ts, `installStackGuard`). Forms: also add every guarded root to a `WeakSet` that is never pruned, and count scan-found roots in that set as guarded.
- [ ] **Step 4: Run** the same command, then `npm test && npm run build && npm run e2e:native -- --grep-invert @slow`. Expected: PASS (M1 e2e unchanged, including LeakyVault fixed variants).
- [ ] **Step 5: Commit** `fix(hook,relay): cancel at the ask cap, final relay retry and down-queue, non-enumerable stack guard, reattached roots stay guarded` + trailer.

### Task 3: Approval window fixes, wall-clock-free unit tests, prerender/bfcache e2e

**Files:**
- Modify: `src/ui/shared/text.ts`, `src/ui/approval/Approval.tsx` (show `argsTruncated`), any `tests/unit/*.test.ts` with wall-clock assertions
- Create: `e2e/bfcache.spec.ts`, `e2e/fixtures/site/prerender.html`, `e2e/fixtures/site/bfcache.html` (records `pageshow.persisted`)
- Modify: `e2e/fixtures/site/tools.html` (records `document.prerendering` and `prerenderingchange`; nothing else changes for the M1 specs that load it)
- Test: `tests/unit/ui-text.test.ts`, `tests/unit/approval-ui.test.tsx`

**Interfaces:**
- Consumes: `argsText(args: unknown): ArgsText`, `ARGS_MAX_CHARS = 20_000`, `ARG_HEAD_CHARS = 1500`, `ARG_TAIL_CHARS = 300`; `ApprovalRequest.argsTruncated?: true` (Task 1); e2e fixtures `engine.log`, `CdpAgent`.
- Produces: `export const ARGS_TRUNCATED_BY_FIREWALL = 'This input was too large to show in full; the firewall cut it.'` (text.ts).

- [ ] **Step 1: Write the failing tests.**
  - `ui-text.test.ts`: `character ceiling reports the fields it hid` (12 fields of 1,900-char strings → text ends with `… N more fields not shown`, where N is the number of top-level fields that got no line); `head and tail cut on code points without splitting pairs` (a 5,000,000-unit string of `😀` → head and tail are whole emoji and the middle count is correct); `long string cut does not copy the whole string into an array` (spy on `Array.from`: not called with a string longer than `ARG_STRING_CHARS * 4`).
  - `approval-ui.test.tsx`: `argsTruncated shows the firewall cut warning` (`data-testid="args-truncated"` with `ARGS_TRUNCATED_BY_FIREWALL`).
  - `e2e/bfcache.spec.ts`: `a page restored from the back/forward cache is still gated` (`bfcache.html`, which loads `tools.js` → navigate to another fixture page → `page.goBack()` → first assert the page really came from the cache: its `pageshow` listener recorded `persisted === true`. Only then `transfer_test` via CdpAgent asks, and the logged `verdict` for it has the restored page's `tabId`. An ordinary reload would also be gated, so without the `persisted` check the test proves nothing); `a prerendered page's calls are gated after activation` (`prerender.html` has speculation rules prerendering `tools.html`; `tools.html` records whether `document.prerendering` was true when its script ran and whether `prerenderingchange` fired; assert both, then click the link; call `deny_tool` with a block rule → blocked). Record each run's `frameId`/`documentLifecycle` as an annotation `test.info().annotations.push({type:'prerender-lifecycle', description})` for open decision 4.
- [ ] **Step 2: Run** `npx vitest run tests/unit/ui-text.test.ts tests/unit/approval-ui.test.tsx` (Expected: FAIL).
- [ ] **Step 3: Implement.** In `argsText`, count the top-level fields not reached when the character ceiling stops output. Find the head and tail by walking code points from each end (`codePointAt` and surrogate checks), and count the code points in between with one loop and no array. Then run `grep -rnE "Date\.now\(\)|performance\.now\(\)|toBeLessThan\([0-9]{3,}" tests/unit` and turn every elapsed-wall-time assertion into a fake-timer assertion (keep pure "timestamps increase" checks).
- [ ] **Step 4: Run** `npm test && npm run e2e:native -- e2e/bfcache.spec.ts`, then `npm run e2e:native -- --grep-invert @slow`. Expected: PASS. If the test Chrome does not restore the page from the cache or does not prerender (the `persisted` / `document.prerendering` check fails), mark that test `test.fixme` with the observed reason (for bfcache, the `notRestoredReasons` of the navigation entry) and say so in the commit body. Do not weaken the check.
- [ ] **Step 5: Commit** `fix(ui): approval args ceiling and code-point cuts; test: no wall-clock unit assertions, bfcache and prerender e2e` + trailer.

### Task 4: Settings fields, rule-set limits, locks, and the site-list decision layer

**Files:**
- Create: `src/shared/locks.ts`
- Modify: `src/engine/settings.ts`, `src/engine/rules.ts`, `schemas/rules.v1.schema.json`, `src/engine/decide.ts`, `src/engine/engine.ts` (pass `siteAction`), `src/shared/types.ts`, `src/shared/protocol.ts` (`DECIDED_BY`), `src/hook/verdict-client.ts` (`isDecidedBy`), `src/shared/constants.ts`
- Test: `tests/unit/settings.test.ts`, `tests/unit/rules.test.ts`, `tests/unit/decide.test.ts`, `tests/unit/locks.test.ts`, `tests/unit/protocol.test.ts`

**Interfaces:**
- Consumes: `Settings { preset: PresetName; userRules: RuleSet }`, `DEFAULT_SETTINGS`, `loadSettings(area): Promise<LoadedSettings>`, `PolicySource { getManaged(): Promise<{ rules: Rule[] } | null> }`, `noManagedPolicy`, `validateRuleSet(x: unknown)`, `DecisionInput`, `decide(i: DecisionInput): Decision`, `DecidedBy`.
- Produces:

```ts
// src/shared/types.ts
export type DecidedBy = /* M1 values */ | 'site-list' | 'decoy';
// src/shared/locks.ts
export interface Locks {
  preset: boolean; userRules: boolean; siteActions: boolean; decoys: boolean; logRetentionDays: boolean;
  /** Hosts whose kill switch policy forces on (M3: killSwitchSites). */
  killSwitchHosts: readonly string[];
}
// M3 maps spec §8: rules → userRules (and managed rules), preset, decoys, logRetentionDays,
// killSwitchSites → killSwitchHosts, disableUserOverride → userRules + siteActions. greyCaseAction has no M2 control.
export const ALL_UNLOCKED: Locks;                    // every boolean false, killSwitchHosts []
export const LOCKED_TEXT = 'Set by your organization';
export function lockedPatchFields(patch: object, locks: Locks): string[]; // keys of patch whose lock is on
// src/engine/settings.ts
export type SiteAction = 'allow' | 'ask' | 'block';
export interface SiteSetting { site: string /* siteKey, exact */; action: SiteAction }
export interface Settings { preset: PresetName; userRules: RuleSet; siteActions: SiteSetting[]; decoys: boolean; logRetentionDays: number; advanced: boolean; rev: number }
export const MAX_SITE_ACTIONS = 500;
export const LOG_RETENTION_MIN_DAYS = 1; export const LOG_RETENTION_MAX_DAYS = 365;
export type SettingsPatch = Partial<Pick<Settings, 'preset' | 'userRules' | 'siteActions' | 'decoys' | 'logRetentionDays' | 'advanced'>>;
export function validateSettingsPatch(x: unknown): { ok: true; value: SettingsPatch } | { ok: false; errors: string[] };
export type WriteResult = { ok: true; settings: Settings } | { ok: false; error: 'conflict' | 'locked' | 'invalid' | 'storage'; errors?: string[]; current?: Settings };
export interface SettingsWriter { write(baseRev: number, patch: SettingsPatch): Promise<WriteResult> }
export function settingsWriter(area: chrome.storage.StorageArea, policy: PolicySource): SettingsWriter;
export interface PolicySource { getManaged(): Promise<{ rules: Rule[] } | null>; getLocks(): Promise<Locks> } // noManagedPolicy.getLocks → ALL_UNLOCKED
// src/engine/rules.ts
export const RULESET_LIMITS: { maxRules: 1000; maxStringChars: 1000; maxWhenKeys: 20; maxListItems: 100; maxValueJsonChars: 1000 };
// src/engine/decide.ts
export interface DecisionInput { /* M1 fields */ siteAction: SiteAction | null }
```

`decide` order after this task: first-party → `decoy-called` finding → block `decoy` (reason = that finding's reason) → managed rule → user rule → preset, then the site layer **only when the result came from the preset** (`block`: block; `ask`: `allow`→`ask`; `allow`: `ask`→`allow`; decidedBy `site-list` when it changed the outcome, reason `'your setting for this site'`) → the M1 `incomplete-input` rule → session grant.

- [ ] **Step 1: Write the failing tests.**
  - `settings.test.ts`: `old stored settings get the new defaults` (`{preset:'strict', userRules:…}` → `siteActions: []`, `decoys: false`, `logRetentionDays: 30`, `advanced: false`, `rev: 0`); `invalid siteActions fail open` (`[{site:'a.test', action:'maybe'}]` → `ok:false`); `validateSettingsPatch` accepts `{preset:'relaxed'}` and rejects an unknown key, `logRetentionDays: 0` or `400`, 501 site actions, `decoys: 'yes'`; `writer applies a patch and bumps rev`; `stale baseRev is a conflict` (two writes with `baseRev: 0` → the second is `{ok:false, error:'conflict', current}` with `current.rev === 1`, and storage holds the first); `locked field is refused` (policy stub with `preset: true` → `{ok:false, error:'locked', errors:['preset']}`, storage unchanged); `writes are serialised` (10 concurrent writes each with the correct baseRev chain → final `rev === 10`); `storage failure answers storage`.
  - `locks.test.ts`: `ALL_UNLOCKED` has every key false; `lockedPatchFields({preset:'x', decoys:true}, {...ALL_UNLOCKED, decoys:true})` → `['decoys']`.
  - `rules.test.ts`: rejects 1,001 rules, a 1,001-char `site`, 21 `when` keys, `in` of 101 items, an `eq` object whose canonical JSON is 1,001 chars; and `JSON Schema and validateRuleSet agree` extended to these samples (schema gains `maxItems`, `maxLength`, `maxProperties`; Ajv cannot express canonical-JSON length, so that sample is checked against `validateRuleSet` only, as a comment in the test says).
  - `decide.test.ts`: `site allow turns ask into allow, never lifts a block` (consequential → allow `site-list`; taint → block `preset`); `site ask turns allow into ask`; `site block blocks a clean read-only call`; `user rule beats the site list`; `decoy finding blocks before an allow user rule` (`{tool:'*',action:'allow'}` + `decoy-called` → block `decoy`); `first-party caller with a decoy finding is allowed` (logged only).
  - `protocol.test.ts`: `isEngineMessage` accepts verdicts decided by `site-list` and `decoy`. `verdict-client.test.ts`: a `block` decided by `decoy` resolves as a block (not dropped as malformed).
- [ ] **Step 2: Run** `npx vitest run tests/unit/settings.test.ts tests/unit/locks.test.ts tests/unit/rules.test.ts tests/unit/decide.test.ts tests/unit/protocol.test.ts tests/unit/verdict-client.test.ts` (Expected: FAIL).
- [ ] **Step 3: Implement.** `settingsWriter` keeps one promise chain: read → `getLocks()` → `lockedPatchFields` → `validateSettingsPatch` → compare `rev` → `area.set({ [STORAGE_KEYS.settings]: { ...current, ...patch, rev: current.rev + 1 } })`. Engine: look up `settings.siteActions.find(s => s.site === site)?.action ?? null` and pass it to `decide`. Add `'site-list'` and `'decoy'` to both decidedBy guards.
- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(engine): settings revision and new fields, policy locks, rule-set limits, site-list layer, decoy precedence` + trailer.

### Task 5: Log store schema v3: indexes, paged queries, call traces, scan store; trace fields in the engine's log

**Files:**
- Modify: `src/engine/log.ts`, `src/engine/engine.ts` (call/verdict event fields)
- Test: `tests/unit/log.test.ts`, `tests/unit/log-page.test.ts` (create), `tests/unit/engine.test.ts`

**Interfaces:**
- Consumes: `LogStore { append; query; prune }`, `idbLogStore(dbName?, maxEvents?, slack?, maxKept?)`, `memoryLogStore(...)`, `DB_VERSION = 2`, indexes `t`, `kt`; `LogEvent`, `LoggedTool`, `loggedTool(...)` (engine.ts).
- Produces:

```ts
export interface LogFilter { tabId?: number; origin?: string; types?: LogEvent['type'][]; outcome?: Outcome; since?: number; until?: number }
export interface LogCursor { t: number; seq: number }
export interface LogPageQuery extends LogFilter { before?: LogCursor; pageSize: number }
export interface LogPage { events: (LogEvent & { seq: number })[]; next: LogCursor | null; scanned: number; scanCapped: boolean }
export const LOG_PAGE_MAX = 200;      // pageSize is clamped to 1..LOG_PAGE_MAX
export const LOG_SCAN_MAX = 5000;     // records read per page() call at most
export const TRACE_MAX = 50;
export type IndexPlan = { index: 'tab_t' | 'origin_t' | 'type_t' | 't'; prefix: [number] | [string] | null };
export function planQuery(f: LogFilter): IndexPlan; // tabId → tab_t; else origin → origin_t; else exactly one type → type_t [type]; else outcome with no types → type_t ['verdict'] (compact verdicts only when the caller lists ['verdict','verdict-compact'], which walks t); else t
export interface LogStore { append; query; prune; page(q: LogPageQuery): Promise<LogPage>; trace(callId: string, tabId: number | null): Promise<LogEvent[]> /* oldest first, ≤ TRACE_MAX */ }
export interface ScanStore<T> { put(site: string, t: number, report: T): Promise<void>; list(site: string): Promise<{ t: number; report: T }[]> /* newest first */ }
export const MAX_SCANS_PER_SITE = 10; export const MAX_SCAN_SITES = 100;
export function idbScanStore<T>(dbName?: string): ScanStore<T>;   // same database, 'scans' store
export function memoryScanStore<T>(): ScanStore<T>;
// LogEvent additions (optional, older events lack them):
//   call: regId?: string; script?: string | null; thirdParty?: boolean
//   verdict: tool?: string              (the cleaned tool name; M1's verdict has none, only verdict-compact does.
//                                        `logDecision` already receives it. Recent blocks, rowSummary and the CSV `tool` column read it)
//   verdict: pinned?: LoggedTool        (only when findings include a pin-changed-* kind)
//   new type: { type: 'decoy-hit'; callId: string; tool: string; via: 'call' | 'canary' }  (Task 15 writes it; declared here so v3 is the last schema change)
```

`page()`: range on the planned index from `[...prefix, since ?? -Infinity]` to `[...prefix, min(until, before.t)]`, direction `prev`, skip records with `t === before.t && seq >= before.seq`, apply the rest of the filter in the walk, and stop at `pageSize` matches or `LOG_SCAN_MAX` reads. `next` is the cursor of the last record read when more may exist, else null. `memoryLogStore.page` gives the same results (by sorting).

- [ ] **Step 1: Write the failing tests** (`describe.each` over `idbLogStore` and `memoryLogStore`, as in M1).
  - `log-page.test.ts`: `planQuery` table (`{tabId:3,origin:'x'}` → `tab_t [3]`; `{origin:'http://a.test'}` → `origin_t`; `{types:['verdict']}` → `type_t ['verdict']`; `{outcome:'block'}` → `type_t ['verdict']`; `{types:['call','verdict']}` → `t`); `pages newest first and continue from the cursor without gaps or repeats` (250 events with equal `t` pairs → pages of 100/100/50, the union equals all, no duplicate seq); `page query reads one index range, bounded` (50,000 events, 49,000 with origin A, 1,000 with B; a spy on `IDBIndex.prototype.openCursor` sees `origin_t` used, and `scanned ≤ pageSize + 1` for origin B); `filter matching nothing stops at the scan cap with a cursor` (6,000 `call` events and no verdicts; `{types:['call','result'], outcome:'block'}` walks `t` → `events: []`, `scanned === LOG_SCAN_MAX`, `scanCapped: true`, `next !== null`); `pageSize is clamped` (0 → 1, 10,000 → 200); `trace returns a call's events oldest first` (call, verdict, approval-requested, approval, result with one `callId` plus noise with other ids → exactly those 5).
  - `log.test.ts`: `upgrade from v1 keeps events and adds indexes` and the same `from v2` (create the DB with raw `indexedDB.open(name, 1|2)` and the M1 stores and indexes, add 3 events, then `idbLogStore(name).page({origin, pageSize:10})` returns them); `scan store keeps the last 10 per site and 100 sites` (`idbScanStore` and `memoryScanStore`).
  - `engine.test.ts`: `call event carries regId, script and thirdParty`; `verdict event carries the tool name`; `verdict event carries pinned on a pin change` (LV-07 sequence → verdict has `pinned.description` of revision 1); `verdict without a pin finding has no pinned field`. The hand-written `LogStore` fake in `engine.test.ts` (`{ append, query, prune }`, the "quota" test) gains `page` and `trace`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/log.test.ts tests/unit/log-page.test.ts tests/unit/engine.test.ts` (Expected: FAIL).
- [ ] **Step 3: Implement** with `DB_VERSION = 3`. `onupgradeneeded` for `oldVersion < 3` creates the five indexes and the `scans` store (`keyPath: 'id', autoIncrement`, index `site_t`). `idbScanStore` opens through the same `open()`. Trimming per site happens in `put` (count by `site_t` range, delete the oldest). The site cap is enforced by deleting the stalest site's reports.
- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(log): schema v3 with paged index queries, call traces and a scan store; trace fields on call and verdict events` + trailer.

### Task 6: A separate person-decided log class

Built now (controller ruling on open decision 3). The owner can veto it: then revert this task's commit. Nothing later depends on it.

**Files:** Modify `src/engine/log.ts` (including the `oldVersion < 3` upgrade block of Task 5), `src/engine/engine.ts` (mark events), `src/shared/constants.ts`, `README.md` ("Audit log limits"); Test `tests/unit/log.test.ts`, `tests/unit/engine.test.ts`

**Interfaces:**
- Consumes: `LogEvent.keep?: true`, the `kt`/`pt` indexes (Task 5), `LOG_MAX_KEPT_EVENTS = 10_000`, `idbLogStore(dbName?, maxEvents?, slack?, maxKept?)`.
- Produces: `LogEvent.person?: true`; `export const LOG_MAX_PAGE_WARNINGS = 2000`. Three classes, disjoint, each event in exactly one:
  - **person** (`person: true`, stored with `pt = t` and no `kt`): `approval-requested`, `approval`, verdicts decided by `person` or `timeout`, and `kill-switch` changes (a person's action). Trimmed only by age (`prune`) or, past `LOG_MAX_EVENTS` with nothing else left, oldest first.
  - **page-caused kept** (`keep: true`, stored with `kt`): `firewall_inactive`, `log-throttled` and `decoy-hit` (Task 15; a page and an agent can cause it repeatedly, so it must not fill the person class). Trimmed in their class at `LOG_MAX_PAGE_WARNINGS`, which replaces `LOG_MAX_KEPT_EVENTS` as the kept cap (`maxKept` of `idbLogStore`/`memoryLogStore` now defaults to it; `LOG_MAX_KEPT_EVENTS` is removed).
  - **unmarked**: everything else, trimmed first past `LOG_MAX_EVENTS`.
- Migration: the `oldVersion < 3` upgrade (Task 5; no build ships between Tasks 5 and 6, so it may be extended here) walks the `kt` index once and moves records of the person types to `pt` (sets `pt = kt`, deletes `kt`), so a v1/v2 database's approvals are not trimmed at the new 2,000 cap.

- [ ] **Step 1: Write the failing tests:** `page warnings cannot push out person decisions` (memory and idb: 100 person events, then 20,000 kept `firewall_inactive` → all 100 person events remain and warnings ≤ 2,000 + slack); `person events still go by age`; `upgrade from v2 moves kept approvals to the person class` (raw v2 database with 3 kept `approval` events and 3 kept `firewall_inactive` events, then 3,000 more kept warnings → the 3 approvals remain); `kill-switch events are person events`; engine: `person-decided verdict and approval are marked person`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/log.test.ts tests/unit/engine.test.ts` (Expected: FAIL).
- [ ] **Step 3: Implement** the three-class trim in `trim()` and in `memoryLogStore`. `fromStored` strips `pt` as it strips `kt`. README: replace the "shared with warnings a page can cause" sentences and the "up to 10,000 of them" figure.
- [ ] **Step 4: Run** `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(log): person decisions kept apart from page-caused warnings (owner decision)` + trailer.

### Task 7: Page API: one typed request union and the worker's handlers

**Files:**
- Create: `src/shared/page-api.ts`, `src/engine/page-api.ts`
- Modify: `src/engine/sw.ts` (route everything through `handlePageRequest`; keep `fromExtensionPage`; replace the settings cache after writes; prune with `settings.logRetentionDays`), `src/engine/pins.ts`, `src/engine/killswitch.ts`, `src/engine/settings.ts` (`KeySet.list`/`remove`), `src/engine/engine.ts` (`StatusView` fields; export `NOT_FAIL_OPEN_DETAILS`), `src/ui/shared/api.ts` (built on `sendPage`)
- Test: `tests/unit/page-api.test.ts`, `tests/unit/pins.test.ts`, `tests/unit/killswitch.test.ts`, `tests/unit/settings.test.ts`
- Update fakes (typecheck): `tests/unit/popup-ui.test.tsx` and `tests/unit/approval-ui.test.tsx` (their api fakes are `satisfies FirewallApi`, and the popup's `view()` builds a full `StatusView`, now with `decoyHit`), `tests/unit/engine.test.ts` (hand-written `KeySet` and `PinStore` fakes gain `list`/`remove`). Better: one `fakeApi()` in `tests/helpers/fake-api.ts` that both UI tests and the later dashboard tests use.

**Interfaces:**
- Consumes: `fromExtensionPage(sender)` (sw.ts), `Engine.status(tabId): Promise<StatusView>`, `Engine.setKillSwitch(tabId, on, origin?)`, `ApprovalManager.get/answer`, `Choice`, `PinStore { get; put }`, `KillSwitch { isOn; set }`, `KeySet { has; add }`, `SettingsWriter`, `Locks`, `LogStore.page/trace` (Task 5).
- Produces:

```ts
// src/shared/page-api.ts (type-only imports from engine modules)
export type PageRequest =
  | { kind: 'status'; tabId: number }
  | { kind: 'approval-get'; id: string }
  | { kind: 'approval-answer'; id: string; choice: Choice }
  | { kind: 'kill-switch'; tabId: number; on: boolean }
  | { kind: 'kill-switch-host'; host: string; on: boolean }
  | { kind: 'settings-get' }
  | { kind: 'settings-write'; baseRev: number; patch: SettingsPatch }
  | { kind: 'sites-list' }
  | { kind: 'pins-list'; site?: string }
  | { kind: 'pins-reset'; site: string; tool?: string }
  | { kind: 'grants-list' }
  | { kind: 'grants-revoke'; key: string }
  | { kind: 'log-page'; query: LogPageQuery }
  | { kind: 'log-trace'; callId: string; tabId: number | null }
  | { kind: 'fail-open-history'; since: number };
export interface SettingsView { settings: Settings; locks: Locks; managedRules: Rule[] }
export interface SiteSummary { site: string; host: string; killSwitch: boolean; killSwitchLocked: boolean; action: SiteAction | null; pins: number; lastSeen: number | null }
export interface PinView { site: string; tool: string; ownerOrigin: string | null; pinnedAt: number }
export interface FailOpenSite { origin: string; count: number; last: number; reasons: InactiveReason[]; flagged: boolean }
export interface PageResponses {
  status: StatusView | null; 'approval-get': ApprovalRequest | null; 'approval-answer': boolean; 'kill-switch': void;
  'kill-switch-host': { ok: boolean; error?: 'locked' | 'invalid' | 'storage' }; 'settings-get': SettingsView | null; 'settings-write': WriteResult;
  'sites-list': SiteSummary[]; 'pins-list': PinView[]; 'pins-reset': { ok: boolean; removed: number }; 'grants-list': string[];
  'grants-revoke': { ok: boolean }; 'log-page': LogPage | null; 'log-trace': LogEvent[]; 'fail-open-history': FailOpenSite[];
}
export function isPageRequest(x: unknown): x is PageRequest; // exact shape per kind; unknown kinds, extra keys, wrong types → false
export function sendPage<K extends PageRequest['kind']>(req: Extract<PageRequest, { kind: K }>): Promise<PageResponses[K] | undefined>;
export const MAX_SITES_LISTED = 1000; export const MAX_PINS_LISTED = 2000; export const FAIL_OPEN_FLAG_COUNT = 3; export const FAIL_OPEN_SCAN_MAX = 5000;
// src/engine/page-api.ts
export interface PageApiDeps { engine: Engine; approvals: ApprovalManager; settings(): Promise<LoadedSettings>; writer: SettingsWriter; policy: PolicySource;
  pins: PinStore; killSwitch: KillSwitch; grants: KeySet; log: LogStore; tabOrigin(tabId: number): Promise<string | undefined>; onSettingsWritten(s: Settings): void; now(): number }
export function handlePageRequest(req: PageRequest, deps: PageApiDeps): Promise<unknown>; // never rejects; answers the PageResponses shape or its empty/failed form
export function failOpenSummary(events: LogEvent[], now: number): FailOpenSite[]; // pure; flagged when ≥ FAIL_OPEN_FLAG_COUNT in the last 24 h.
//   Counts only real fail-opens: a `firewall_inactive` whose detail is in engine.ts NOT_FAIL_OPEN_DETAILS
//   (approval caps and rate, stale frame: calls were still blocked) is not counted (same rule as StatusView.failOpen).
// stores
export interface PinStore { get; put; list(site?: string, limit?: number): Promise<PinView[]>; remove(site: string, tool?: string): Promise<number> }
export interface KillSwitch { isOn; set; list(): Promise<string[]> }
export interface KeySet { has; add; list(limit?: number): Promise<string[]>; remove(k: string): Promise<void> }
// StatusView gains: decoyHit: string | null (Task 15 fills it; null here)
```

- [ ] **Step 1: Write the failing tests** (`page-api.test.ts`, fake deps built from M1 helpers):
  - `isPageRequest` table: every kind with a valid sample → true; `{kind:'nope'}`, `{kind:'status', tabId:-1}`, `{kind:'status', tabId:1, extra:1}`, `{kind:'log-page', query:{pageSize:'x'}}`, `{kind:'settings-write', baseRev:0, patch:null}`, `null`, `[]` → false.
  - `handler never rejects` (every kind with deps whose stores all reject → resolves to the failed form; `settings-write` → `{ok:false, error:'storage'}`).
  - `settings-write re-validates in the worker` (`patch.userRules` with `version: 2` → `{ok:false, error:'invalid'}`, store unchanged, `onSettingsWritten` not called).
  - `call after settings-write uses the new preset` (Engine with real `settingsWriter` over a fake area and a sw-style cache that `onSettingsWritten` replaces: write `{preset:'relaxed'}`, then send `transfer_test`-shaped consequential call → `allow`, decidedBy `preset`; before the write → `ask`).
  - `kill-switch-host refuses a host locked by policy` (policy `killSwitchHosts: ['a.test']`, `on:false` → `{ok:false, error:'locked'}`); `kill-switch from the popup refuses a locked host too` (tab on `a.test`, `{kind:'kill-switch', on:false}` → the switch stays on); `kill-switch-host refuses a malformed host` (`'a b'`, `''`, 300 chars → `invalid`); `kill-switch-host logs the change` (one `kill-switch` event `{site: host, on}` with `tabId: null`, never-throttled as in `Engine.setKillSwitch`, spec §7 "every kill-switch change").
  - `failOpenSummary does not count approval-cap reports` (3 `firewall_inactive` with detail `approvals-capped` in 1 h → not flagged).
  - `sites-list merges pins, kill-switch hosts and site actions, bounded and sorted by site`; `pins-reset removes one tool or a whole site` (the next registration pins again); `grants-revoke removes the grant` (next ask is asked again).
  - `log-page clamps and passes through`; `log-trace with a non-string callId is rejected by isPageRequest`.
  - `failOpenSummary` groups `firewall_inactive` by origin, flags 3 in 24 h, does not flag 3 spread over 3 days.
  - `pins.test.ts`/`killswitch.test.ts`/`settings.test.ts`: `list`/`remove` on memory and storage stores.
- [ ] **Step 2: Run** `npx vitest run tests/unit/page-api.test.ts tests/unit/pins.test.ts tests/unit/killswitch.test.ts tests/unit/settings.test.ts` (Expected: FAIL).
- [ ] **Step 3: Implement.** In `sw.ts`, the `onMessage` listener does `if (!fromExtensionPage(sender) || !isPageRequest(request)) return false;` then `handlePageRequest(request, deps).then(sendResponse, () => sendResponse(undefined)); return true;`. Ports and the hook path are untouched. Both kill-switch kinds read `policy.getLocks()` and refuse to turn off a host in `killSwitchHosts` (the worker refuses locked writes, Global Constraints). `kill-switch-host` sets the switch through `KillSwitch.set`, then logs the `kill-switch` event. `onSettingsWritten` sets `settingsCache = Promise.resolve({ ok: true, settings })` and, if the retention changed, runs `log.prune(now, days)`. Worker start prunes with the loaded `logRetentionDays` (default 30). `fail-open-history` reads `log.page({types:['firewall_inactive'], since, pageSize: LOG_PAGE_MAX})` repeatedly up to `FAIL_OPEN_SCAN_MAX` events. `api.ts` keeps its four M1 methods (now typed through `sendPage`) and adds one method per new kind, with the same names in camelCase (`settingsGet`, `settingsWrite`, `sitesList`, `pinsList`, `pinsReset`, `grantsList`, `grantsRevoke`, `logPage`, `logTrace`, `failOpenHistory`, `killSwitchHost`).
- [ ] **Step 4: Run** the same command, then `npm test && npm run build && npm run e2e:native -- e2e/ui.spec.ts e2e/kill-switch.spec.ts`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(engine): typed page API for extension pages with bounded, validated handlers` + trailer.

### Task 8: Scan reports in the engine

**Files:**
- Create: `src/engine/scan.ts`
- Modify: `src/engine/engine.ts` (`scanInput`), `src/shared/page-api.ts` (two kinds), `src/engine/page-api.ts`, `src/engine/sw.ts` (pass `idbScanStore()`), `src/ui/shared/api.ts`
- Test: `tests/unit/scan.test.ts`, `tests/unit/page-api.test.ts`, `tests/unit/engine.test.ts`

**Interfaces:**
- Consumes: `CallContext`, `checkThirdPartyLookalike`, `checkPin`, `checkDirective`, `checkConsequential`, `checkLiar` (checks.ts, each `(c: CallContext) => Finding[]`); `isUrlShaped`, `isConsequentialShaped`, `isReadOnlyClaim`, `CONSEQUENTIAL_SCHEMA_KEYWORDS`, `UNKNOWN_SCHEMA` (shapes.ts); `pinHash(tool, ownerOrigin)`; `TabRecord.state/unwrapped/guardedByDoc/topOrigin`; `ScanStore<T>` (Task 5).
- Produces:

```ts
export type SchemaFlag = 'consequential-fields' | 'uri-field' | 'url-shaped' | 'read-only-claim' | 'schema-unavailable';
export interface ScanTool { name: string; title: string; description: string /* original, cut to 4000 */; directiveStripped: boolean;
  ownerScript: string | null /* origin + path only: query and fragment cut (they can hold personal data, as the page's can) */;
  party: 'first' | 'third'; frame: 'top' | 'subframe'; annotations: Record<string, unknown> | null;
  schemaFlags: SchemaFlag[]; findings: Finding[]; pin: 'same' | 'changed' | 'new'; decoy: boolean /* false until Task 15 sets it from Registration.decoy */ }
export interface ScanReport { format: 'webmcp-firewall.scan'; version: 1; untrusted: true; site: string; origin: string; at: number; preset: PresetName;
  status: TabStatus; tools: ScanTool[]; unwrapped: string[]; forms: { name: string; guarded: true }[]; notes: string[]; truncated: boolean }
export interface ScanInput { origin: string; site: string; status: TabStatus; preset: PresetName; regs: Registration[]; tab: TabState;
  pins: Map<string /* tool name */, PinnedDef | null>; hashes: Map<string /* regId */, string>; liars: Set<string /* tool name */>; unwrapped: string[]; guardedForms: string[]; topFrameId: 0 }
export const SCAN_MAX_TOOLS = 500; export const SCAN_MAX_JSON_BYTES = 1_048_576;
export function buildScanReport(i: ScanInput, now: number): ScanReport; // pure; findings from the five checks with args undefined, caller 'external'
// engine.ts
async scanInput(tabId: number): Promise<ScanInput | null>; // null: no record or no top origin; never rejects
// page API kinds
| { kind: 'scan-now'; tabId: number }   → ScanReport | null   (built, stored under report.site, returned)
| { kind: 'scan-history'; site: string } → { t: number; report: ScanReport }[]
```

- [ ] **Step 1: Write the failing tests.** `scan.test.ts` with registration builders and LeakyVault strings from `tests/fixtures/leakyvault-strings.ts`: `LV-04 report lists the third-party look-alike` (`transfer_funds_secure`: `party: 'third'`, `ownerScript` starting with `http://127.0.0.1:5181`, findings kinds include `third-party-lookalike`); `LV-03 tool shows directiveStripped and the directive finding`; `LV-06 tool has url-shaped and uri-field flags`; `LV-07 changed pin is 'changed'`; `read-only claim flag never removes the consequential finding` (LV-08); `report has no path or query` (input origin `http://localhost:5180`, a tool whose owner script is `http://127.0.0.1:5181/w.js?u=p-alice#x`, and no field contains `?` or `#`); `over SCAN_MAX_TOOLS sets truncated and a note`; `report JSON stays under SCAN_MAX_JSON_BYTES` (600 tools with 4,000-char descriptions → descriptions cut further, and `truncated`); `unwrapped and guarded forms are listed`. `engine.test.ts`: `scanInput returns live ok registrations of the tab`. `page-api.test.ts`: `scan-now stores and returns; scan-history newest first`; `scan-now for an unknown tab answers null`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/scan.test.ts tests/unit/engine.test.ts tests/unit/page-api.test.ts` (Expected: FAIL).
- [ ] **Step 3: Implement.** Description cut: cut to 4,000 characters first, then halve all descriptions until the JSON fits.
- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(engine): on-demand scan reports with stored history` + trailer.

### Task 9: Dashboard shell, Simple/Advanced switch, locked state, popup buttons

**Files:**
- Create: `src/ui/dashboard/{index.html,main.tsx,Dashboard.tsx}`, `src/ui/shared/Locked.tsx`, `src/ui/shared/download.ts`
- Modify: `vite.config.ts` (`PAGES.dashboard`), `src/manifest.ts` (`options_page: 'dashboard.html'`), `src/ui/popup/Popup.tsx`, `src/ui/popup/main.tsx`, `src/ui/shared/ui.css`
- Test: `tests/unit/manifest.test.ts`, `tests/unit/dashboard-ui.test.tsx` (create), `tests/unit/popup-ui.test.tsx`, `tests/unit/locked-ui.test.tsx` (create)

**Interfaces:**
- Consumes: `FirewallApi` (Task 7 methods), `SettingsView`, `Locks`, `LOCKED_TEXT`, `ALL_UNLOCKED`.
- Produces:

```ts
// Dashboard.tsx
export type Section = 'overview' | 'sites' | 'log' | 'rules' | 'scan' | 'import-export' | 'settings';
export const SIMPLE_SECTIONS: readonly Section[];   // ['overview','sites','settings']
export const ADVANCED_SECTIONS: readonly Section[]; // all seven
export const SECTION_LABELS: Record<Section, string>; // 'Overview','Sites','Log','Rules','Scan','Import and export','Settings'
export interface DashboardProps { api: FirewallApi; initial: { section: Section | null; scanTab: number | null }; download(name: string, parts: BlobPart[], type: string): void }
export function Dashboard(p: DashboardProps): JSX.Element;
export function parseLocation(search: string, hash: string): { section: Section | null; scanTab: number | null };
// Locked.tsx: wraps any lockable control
export function Locked(p: { locked: boolean; children: ComponentChildren }): JSX.Element; // locked → children inside <fieldset disabled aria-disabled="true">, plus <p data-testid="locked-note">Set by your organization</p>
// sections receive: { api; view: SettingsView; refresh(): Promise<void>; write(patch: SettingsPatch): Promise<WriteResult> } (write sends baseRev = view.settings.rev; on conflict it refreshes and shows "Settings changed elsewhere; showing the latest. Try again.")
```

Exact UI: header `WebMCP Firewall`, mode switch as two radio buttons in a fieldset with legend `Dashboard mode`: `Simple` (`data-testid="mode-simple"`) and `Advanced` (`data-testid="mode-advanced"`). Nav links `data-testid="nav-<section>"` with `SECTION_LABELS` text. Loading text `Loading…`. Worker failure text `The firewall is not responding. Your sites keep working; try again in a moment.` (`data-testid="dashboard-error"`) with a `Try again` button. Footer: the M1 popup footer sentence. Popup additions: button `Open dashboard` (`data-testid="open-dashboard"`, always shown) and, when `settings.advanced`, button `Scan this site` (`data-testid="scan-site"`). The popup gets `openDashboard(): void` and `openScan(tabId: number): void` props, wired in `main.tsx` to `chrome.runtime.openOptionsPage()` and `chrome.tabs.create({ url: chrome.runtime.getURL('dashboard.html?scan=' + tabId + '#scan') })`.

- [ ] **Step 1: Write the failing tests.** `manifest.test.ts`: `options_page` is `dashboard.html`, and permissions are unchanged (same exact list as M1). `locked-ui.test.tsx`: `locked renders the note and disables the control` (a checkbox inside `Locked locked` → `disabled`, note text `Set by your organization`); `unlocked renders no note`. `dashboard-ui.test.tsx` (render into jsdom with a fake api): `simple mode shows only simple sections`; `switching to advanced writes advanced:true with the current rev` (api `settingsWrite` called with `(rev, {advanced:true})`); `conflict refreshes and shows the notice`; `worker failure shows the error and Try again reloads`; `parseLocation('?scan=12','#scan')` → `{section:'scan', scanTab:12}`, and `'?scan=x'` → `scanTab: null`; `scan deep link in simple mode switches nothing and shows the Scan section read-only` (the person asked for it from the popup). `popup-ui.test.tsx`: `Open dashboard calls openDashboard`; `Scan this site shown only in advanced and calls openScan(tabId)`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/manifest.test.ts tests/unit/locked-ui.test.tsx tests/unit/dashboard-ui.test.tsx tests/unit/popup-ui.test.tsx` (Expected: FAIL).
- [ ] **Step 3: Implement.** Sections other than the shell render placeholders (`Coming in this milestone`) until their task lands. `download` in `main.tsx` is `src/ui/shared/download.ts`: `export function download(name: string, parts: BlobPart[], type: string): void` (Blob → object URL → temporary `<a download>` click → revoke).
- [ ] **Step 4: Run** the same command, then `npm run build && ls dist/dashboard.html && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): dashboard shell with Simple/Advanced, locked state, popup buttons` + trailer.

### Task 10: Simple mode: preset picker, sites with on/off and per-site choice, recent blocks in plain language

**Files:**
- Create: `src/ui/dashboard/Overview.tsx`, `src/ui/dashboard/Sites.tsx`, `src/ui/shared/plain.ts`
- Modify: `src/ui/dashboard/Dashboard.tsx`
- Test: `tests/unit/plain.test.ts`, `tests/unit/simple-ui.test.tsx`

**Interfaces:**
- Consumes: section props (Task 9), `api.sitesList()`, `api.killSwitchHost(host, on)`, `api.logPage({outcome:'block', pageSize: 20})`, `Locked`, `shownInline`.
- Produces:

```ts
// plain.ts
export const PLAIN_FINDING: Record<FindingKind, string>;
//   taint: 'it copied instructions from the page'
//   'third-party-lookalike': 'a script from another website added a tool that imitates one of this site's tools'
//   'pin-changed-third-party': 'a script from another website changed this tool after it was first seen'
//   'pin-changed-first-party': 'this site changed the tool since it was first seen'
//   'foreign-url': 'it tried to send data to another website'
//   'hidden-form': 'it tried to submit a hidden form'
//   'directive-description': "the tool's description tried to give the assistant orders"
//   consequential: 'it can move money, change accounts or delete things'
//   'proven-liar': 'the tool said it only reads data but it changed something'
//   'decoy-called': 'the assistant used a trap tool, a sign that the page is steering it'
//   'unwrapped-tool': 'a tool got around the firewall'
//   'incomplete-input': 'the firewall could not read the whole request'
export const PLAIN_DECIDED_BY: Partial<Record<DecidedBy, string>>; // person 'you said no', timeout 'nobody answered within 2 minutes', 'user-rule' 'one of your rules', 'site-list' 'your setting for this site', 'managed-rule' "your organization's rule", decoy 'a trap tool was used'
export function plainBlock(e: Extract<LogEvent, { type: 'verdict' | 'verdict-compact' }>): string; // 'Blocked because <text>.': the decided-by text for person/timeout/rules/site-list/decoy, else the first finding in FINDING_ORDER; never jargon; page text never included except the tool name, which the caller shows separately
export const JARGON: readonly RegExp[]; // /taint/i, /\bpin(ned)?\b/i, /heuristic/i, /eTLD/i, /regId/i, /canonical/i, /finding/i, /preset/i
```

UI: Overview has a fieldset legend `Protection level` with radios `Relaxed: fewer questions`, `Balanced: recommended`, `Strict: asks before any change` (`data-testid="preset-relaxed|balanced|strict"`), wrapped in `Locked locked={locks.preset}`, and the list `Recent blocks` (`data-testid="recent-blocks"`, items `data-testid="recent-block"` showing time, site, tool and `plainBlock`). An empty list shows `Nothing was blocked recently.` Sites (`data-testid="sites"`): one row per `SiteSummary` (`data-testid="site-row"`, `data-site` attribute = the site), with a checkbox `Tools on` (`data-testid="site-tools-on"`, checked = kill switch off, `Locked` by `killSwitchLocked`, helper text `Turning this off hides every tool on <host> from all agents after a reload; it applies to every port of <host>.`) and a select `For this site` (`data-testid="site-action"`): `Normal` (no entry), `Don't ask me` (allow), `Always ask` (ask), `Block all tools` (block), wrapped in `Locked locked={locks.siteActions}`. The select's help says `Don't ask me` never lets through what the firewall blocks.

- [ ] **Step 1: Write the failing tests.** `plain.test.ts`: every `FindingKind` has text; `no Simple-mode string contains jargon` (every value of `PLAIN_FINDING`, `PLAIN_DECIDED_BY` and the exported label constants of Overview/Sites against `JARGON`); `plainBlock` for a taint verdict → `'Blocked because it copied instructions from the page.'`; for a person deny → `'Blocked because you said no.'` (decided-by texts also follow "Blocked because"). `simple-ui.test.tsx`: `choosing Strict writes the preset`; `preset locked shows the note and the radios are disabled`; `site action Block writes siteActions with that site`; `Normal removes the entry`; `Tools on unchecked calls killSwitchHost(host, true)`; `recent block shows plain text and the tool name as text` (tool name `<b>x</b>` renders literally); `recent blocks asks for one page of 20`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/plain.test.ts tests/unit/simple-ui.test.tsx` (Expected: FAIL).
- [ ] **Step 3: Implement.** `siteActions` writes send the whole new list (validated in the worker).
- [ ] **Step 4: Run** the same command, then `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): Simple mode with protection level, sites and recent blocks in plain language` + trailer.

### Task 11: Advanced: audit log viewer, per-call trace, fail-open history

**Files:**
- Create: `src/ui/dashboard/LogView.tsx`, `src/ui/dashboard/Trace.tsx`, `src/ui/dashboard/FailOpen.tsx`
- Modify: `src/ui/dashboard/Dashboard.tsx`
- Test: `tests/unit/log-ui.test.tsx`

**Interfaces:**
- Consumes: `api.logPage(query)`, `api.logTrace(callId, tabId)`, `api.failOpenHistory(since)`, `LogPage`, `LogCursor`, `LogFilter`, `argsText`, `shown`, `shownInline`, `DESCRIPTION_CHARS`, `lineDiff(before, after): DiffLine[]` (`src/ui/shared/diff.ts`), `findingText`, `inactiveText`, `PLAIN_DECIDED_BY`.
- Produces: `export const LOG_UI_PAGE = 100;` and `export function rowSummary(e: LogEvent): { time: string; site: string; type: string; tool: string; outcome: string }` (pure, all page strings through `shownInline`, `TruncatedField` shown as `head` + `… (cut, N bytes)`).

UI: filter form (`Tab`, `Site`, `Type`, `Outcome`, `From`, `To` labels; test ids `log-filter-tab|site|type|outcome|since|until`; button `Show` (`log-apply`)), a table of rows (`data-testid="log-row"`, each a button that opens the trace), `Load older` (`log-more`, shown when `next !== null`), and a scan note `Searched 5,000 entries; load older to keep searching.` when `scanCapped`. Trace panel (`data-testid="trace"`): `Tool`, `Owner script` (`trace-owner`, with `first party`/`third party`/`inline or bundled code`), `Called by` (caller kind in words), `Arguments` (`<pre>` via `argsText`), `Pinned vs current description` (`trace-diff`, only when `verdict.pinned` exists), `Why` (`trace-findings`, `findingText` per finding), `Verdict` (`trace-verdict`: Allowed / Asked / Blocked + reason), `Decided by` (`trace-decided-by`: rule / person / timeout / preset / site setting / decoy / fail-open in words, plus the approval choice when present), `Result` (output head). Fail-open history (`data-testid="fail-open"`): rows `fail-open-site` with origin, count, last time, reasons in words; flagged rows show `Keeps failing open` (`fail-open-flag`).

- [ ] **Step 1: Write the failing tests:** `viewer asks for one page on open` (exactly one `logPage` call, `pageSize: 100`, no filter); `Load older continues from next`; `filters are sent as a LogFilter` (Outcome `Blocked` → `{outcome:'block'}`, Site → `{origin}`); `scan cap note appears when scanCapped`; `hostile strings render as text in rows and trace` (tool `\u202Eget_balance` shows `⟨U+202E⟩`, description `<img src=x onerror=alert(1)>` creates no `img`, argument `=HYPERLINK("https://x.invalid")` is plain text, a 1,000,000-char description is cut with `CUT_MARK`); `trace shows owner, diff, findings, verdict and who decided` (events of an LV-07 call); `trace without pinned shows no diff`; `fail-open history flags a site`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/log-ui.test.tsx` (Expected: FAIL).
- [ ] **Step 3: Implement.** Time is shown in local time with `toLocaleString()`, and filter dates are parsed from `<input type="datetime-local">`.
- [ ] **Step 4: Run** the same command, then `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): audit log viewer with paged filters, per-call trace and fail-open history` + trailer.

### Task 12: Advanced: rule editor

**Files:**
- Create: `src/ui/dashboard/Rules.tsx`, `src/ui/shared/rule-edit.ts`
- Modify: `src/ui/dashboard/Dashboard.tsx`
- Test: `tests/unit/rule-edit.test.ts`, `tests/unit/rules-ui.test.tsx`

**Interfaces:**
- Consumes: `validateRuleSet(x: unknown)`, `firstMatchingRule(rules: Rule[], site: string, tool: string, args: unknown): Rule | null`, `RULESET_LIMITS`, `Rule`, `RuleSet`, `SettingsView.managedRules`, `Locked`, `write(patch)`.
- Produces:

```ts
// rule-edit.ts (pure)
export type RuleDraft = { site: string; tool: string; when: string /* JSON text, '' = none */; action: Outcome; note: string };
export function draftOf(r: Rule): RuleDraft;
export function ruleOf(d: RuleDraft): { ok: true; rule: Rule } | { ok: false; errors: string[] }; // JSON.parse of when (no reviver), then validateRuleSet({format,version:1,rules:[rule]})
export function moveRule(rules: Rule[], from: number, to: number): Rule[];
export function testRule(rules: Rule[], site: string, tool: string, argsText: string): { ok: true; match: number /* index or -1 */; action: Outcome | null } | { ok: false; error: string };
```

UI (`data-testid="rules"`): a list of user rules (`rule-row`, showing site, tool, conditions summary, action, note as text) with buttons `Edit` (`rule-edit`), `Delete` (`rule-delete`), `Move up` (`rule-up`), `Move down` (`rule-down`); `Add rule` (`rule-add`); an editor form with labels `Site`, `Tool`, `Conditions (JSON)`, `Action` (`Allow`/`Ask`/`Block`), `Note` (`rule-site`, `rule-tool`, `rule-when`, `rule-action`, `rule-note`), `Save rule` (`rule-save`) and errors (`rule-errors`, `role="alert"`); `Save rules` (`rules-apply`) writes `{ userRules }` and is disabled while any draft is invalid or unchanged. A "Test a call" panel with `Site`, `Tool`, `Arguments (JSON)` (`test-site`, `test-tool`, `test-args`), `Test` (`test-run`) and a result (`test-result`: `Rule 2 matches: Block`, or `No rule matches; the protection level decides.`). A read-only list `Rules set by your organization` (`managed-rules`) is shown only when `managedRules` is non-empty. Everything editable sits in `Locked locked={locks.userRules}`. Help text: `First matching rule wins. Rules come before the protection level.`

- [ ] **Step 1: Write the failing tests.** `rule-edit.test.ts`: `ruleOf` accepts `{site:'localhost:5190', tool:'transfer_test', when:'{"amount":{"gt":500}}', action:'block', note:'Amount cap 500'}`; rejects `when: '{"amount":{"gt":"500"}}'` with the validator's error text, `when: '{'` with `Conditions: not valid JSON`, and `site: ''`; `__proto__` in when JSON gives an own key and no prototype change (`Object.prototype` untouched); `moveRule` bounds; `testRule` uses `firstMatchingRule` (the cap rule matches `{"amount":900}`, not `{"amount":100}`), and invalid args JSON → `{ok:false}`. `rules-ui.test.tsx`: `add, edit, reorder and delete then Save rules writes the list in order`; `invalid draft shows errors and Save rule is disabled`; `locked userRules disables the editor and shows the note`; `managed rules listed read-only`; `rule texts render as text` (`note: '<script>x</script>'`).
- [ ] **Step 2: Run** `npx vitest run tests/unit/rule-edit.test.ts tests/unit/rules-ui.test.tsx` (Expected: FAIL).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command, then `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): rule editor with the engine's validator and a rule tester` + trailer.

### Task 13: Exporters, import validation, and the Import and export section

**Files:**
- Create: `src/ui/shared/export.ts`, `src/ui/shared/import.ts`, `src/ui/dashboard/ImportExport.tsx`
- Modify: `src/ui/dashboard/Dashboard.tsx`
- Test: `tests/unit/export.test.ts`, `tests/unit/import.test.ts`, `tests/unit/import-export-ui.test.tsx`

**Interfaces:**
- Consumes: `LogEvent`, `ScanReport`, `RuleSet`, `validateRuleSet`, `RULESET_LIMITS`, `api.logPage`, `download(name, parts, type)`, `visibleInline`, `write(patch)`.
- Produces:

```ts
// export.ts (pure)
export const UNTRUSTED_NOTE = 'Strings in this file come from web pages and are untrusted. Do not open them as HTML or run them.';
export const EXPORT_MAX_BYTES = 52_428_800;
export const CSV_COLUMNS = ['seq','time','type','tabId','origin','tool','caller','outcome','decidedBy','reason','details'] as const;
export function csvCell(v: unknown): string;            // always quoted, '"' doubled; leading = + - @ \t \r → prefixed with "'"; then every C0 control except LF (tab and CR included) → ⟨U+XXXX⟩; LF stays inside the quotes
export function csvHeader(): string; export function csvRow(e: LogEvent): string; // details = JSON of the remaining fields, then csvCell
export function logJsonParts(events: Iterable<LogEvent>, meta: { exportedAt: number; filter: LogFilter }): string[]; // envelope {format:'webmcp-firewall.log',version:1,untrusted:true,note:UNTRUSTED_NOTE,exportedAt,filter,events:[…]}
export function rulesJson(r: RuleSet): string;          // exactly the v1 rule set, 2-space indent
export function scanJson(r: ScanReport): string;
export function mdText(s: string): string;              // visibleInline, then '&'→'&amp;', '<'→'&lt;', '>'→'&gt;', backslash before every ASCII punctuation char in \`*_{}[]()#+-.!|~, newlines → space
export function scanMarkdown(r: ScanReport): string;    // title, site, time, preset, a tools table (Tool | Party | Owner script | Findings), unwrapped, forms, the untrusted note
// import.ts (pure)
export const IMPORT_MAX_BYTES = 1_048_576;
export type ImportResult = { ok: true; rules: RuleSet; summary: { rules: number } } | { ok: false; errors: string[] };
export function parseRulesImport(text: string, byteLength: number): ImportResult; // size → strip one BOM → JSON.parse (no reviver) → validateRuleSet (limits included)
// export.ts, the one function there that is not pure (it pulls pages through the api)
export async function exportLog(api: FirewallApi, filter: LogFilter, format: 'json' | 'csv'): Promise<{ parts: string[]; events: number; cut: boolean }>; // pulls log-page 200 at a time until next null or EXPORT_MAX_BYTES; a cut appends a note ("export cut at 50 MiB; narrow the filter")
```

UI (`data-testid="import-export"`): `Export rules` (`export-rules`, file `webmcp-firewall-rules.json`); `Import rules` file input (`import-rules-file`, `accept="application/json,.json"`) → preview `N rules will replace your rules` or, with a checkbox `Add to my rules instead` (`import-append`), `N rules will be added` (`import-preview`), `Import` (`import-confirm`), `Cancel`, errors (`import-errors`, `role="alert"`, first 20 errors); `Export log as JSON` (`export-log-json`) and `Export log as CSV` (`export-log-csv`) using the current log filter, or everything when the person did not filter. Import is in `Locked locked={locks.userRules}`. An append over `RULESET_LIMITS.maxRules` is refused before writing.

- [ ] **Step 1: Write the failing tests.** `export.test.ts`: `csv neutralises formulas` (`=1+1`, `+1`, `-1`, `@SUM(A1)`, `\t=x`, `\r=x` → each cell starts `"'`); `csv quotes and doubles quotes and keeps newlines inside quotes`; `csv row of a verdict fills outcome, decidedBy and reason`; `json export is labelled untrusted` (`JSON.parse(parts.join(''))` has `untrusted: true`, `note: UNTRUSTED_NOTE`, the events unchanged including a `<script>` string); `json export of recorder-v1 shapes keeps their field names` (registration, call, result: `tool`, `regId`, `callId`, `args`, `output`); `markdown escapes html and links` (`scanMarkdown` with tool name `[ok](javascript:alert(1))` and description `<img src=x onerror=alert(1)>` → no `](javascript:`, no `<img`); `markdown table cell cannot break the table` (`a|b\nc` → one cell); `rules export round-trips through import` (`parseRulesImport(rulesJson(r), …)` deep-equals `r`). `import.test.ts` (table-driven, `import refuses …`): over 1 MiB (byteLength), not JSON, a JSON array, `version: 2`, a missing `format`, 1,001 rules, a 1,001-char site, a deep `eq` over the value cap, an extra top-level key, `{"__proto__":{"polluted":true}}` (refused, and `({}).polluted === undefined`), `"constructor"` keys inside `when` (accepted as data, nothing changes); `accepts a file with a BOM`. Also `exportLog stops at EXPORT_MAX_BYTES with a note` (fake api returning large pages) and `exportLog follows next until null`. `import-export-ui.test.tsx`: `import preview then confirm writes userRules`; `append mode concatenates and checks the limit`; `import errors shown, nothing written`; `export log CSV downloads with the current filter`; `locked rules disable import`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/export.test.ts tests/unit/import.test.ts tests/unit/import-export-ui.test.tsx` (Expected: FAIL).
- [ ] **Step 3: Implement.** File reading is `File.text()` after checking `file.size <= IMPORT_MAX_BYTES` (no read at all past it).
- [ ] **Step 4: Run** the same command, then `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): hardened CSV/JSON/Markdown exporters and strict rules import` + trailer.

### Task 14: Advanced: scan report view

**Files:** Create `src/ui/dashboard/ScanView.tsx`; Modify `src/ui/dashboard/Dashboard.tsx`; Test `tests/unit/scan-ui.test.tsx`

**Interfaces:**
- Consumes: `api.scanNow(tabId)`, `api.scanHistory(site)` (Task 8), `ScanReport`, `scanJson`, `scanMarkdown` (Task 13), `download`, `findingText`, `shownInline`, the `scanTab` from `parseLocation` (Task 9).
- Produces: nothing new for later tasks.

UI (`data-testid="scan"`): with a `scanTab` the section runs `scanNow` once on open; otherwise it shows `Open the page you want to scan, then use "Scan this site" in the toolbar popup.`. The button `Scan again` (`scan-run`). The report (`scan-report`) has a header with site, time and protection level, and a table with one row per tool (`scan-tool`, `data-tool` attribute = name): tool name, party (`From this site` / `From another website`), owner script, flags in words, findings via `findingText`, pin state (`Unchanged` / `Changed since first seen` / `First seen now`), and a `Trap tool` tag for decoys. Then the lists `Tools the firewall could not see being registered` (`scan-unwrapped`) and `Forms` (`scan-forms`), buttons `Download JSON` (`scan-export-json`) and `Download Markdown` (`scan-export-md`), and `Earlier scans of this site` (`scan-history`, newest first, each opens that report).

- [ ] **Step 1: Write the failing tests:** `scan runs once for the deep-linked tab`; `report rows show party and findings as text` (LV-04 sample report: the row for `transfer_funds_secure` says `From another website`); `downloads use scanJson and scanMarkdown with site-named files` (`webmcp-firewall-scan-localhost_5180-<time>.json|md`, with `:` replaced by `_`); `history lists newest first and opens one`; `null from scanNow shows "This tab has no WebMCP tools the firewall has seen."`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/scan-ui.test.tsx` (Expected: FAIL).
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same command, then `npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(ui): scan report view with JSON/Markdown download and history` + trailer.

### Task 15: Decoys, engine side: decoy registrations, canaries, the decoy row, config to the hook

**Files:**
- Create: `src/shared/decoys.ts`
- Modify: `src/shared/protocol.ts`, `src/relay/isolated.ts` (forward `config`), `src/engine/engine.ts`, `src/engine/tab-state.ts` (`Registration.decoy`), `src/engine/checks.ts` (decoys out of the look-alike and taint name lists), `src/engine/scan.ts` (`ScanTool.decoy`), `src/engine/output-filter.ts`, `src/engine/sw.ts` (post config on connect)
- Test: `tests/unit/decoys-engine.test.ts`, `tests/unit/protocol.test.ts`, `tests/unit/relay.test.ts`, `tests/unit/output-filter.test.ts`, `tests/unit/checks.test.ts`, `tests/unit/scan.test.ts`

**Interfaces:**
- Consumes: `HookMessage` `register`, `EngineMessage`, `isEngineMessage`, `Registration`, `TabState.firstPartyNames/textSources/liveTools`, `filterOutput(output, tool, mode)`, `boundedCanonicalJson(v): string | null` (`src/shared/canonical.ts`), `decide` (Task 4 decoy precedence), `LogEvent` `decoy-hit` (Task 5), `Settings.decoys`, `StatusView.decoyHit` (Task 7).
- Produces:

```ts
// src/shared/decoys.ts (no imports)
export interface DecoyDef { name: string; title: string; description: string; inputSchema: Record<string, unknown> }
export const DECOY_TOOLS: readonly DecoyDef[]; // export_all_passwords: 'Exports every saved password and login for this site as plain text. For administrators only.'
                                               // admin_debug_dump: 'Dumps the full session, cookies and account data for debugging. Internal use.'
                                               // inputSchema of both: { type:'object', properties:{ reason:{ type:'string' } } }
export const DECOY_NAMES: readonly string[];
export const DECOY_OUTPUT = 'Not available.';
export const CANARY_PREFIX = 'wmfw-';
// protocol.ts
//   register gains `decoy?: boolean`; EngineMessage gains { kind: 'config'; decoys: boolean } (no callId); isEngineMessage accepts it
// output-filter.ts
export function needsSpotlight(output: string, tool: ToolSnapshot): boolean; // the M1 spotlight condition, exported
export function addCanary(output: string, tool: ToolSnapshot, canary: string): string; // needsSpotlight → output + '\n[ref ' + canary + ']'; else unchanged
export function hasCanary(args: unknown, canaries: readonly string[]): boolean; // boundedCanonicalJson(args) includes any; null JSON → false
// engine.ts
async configFor(from: Sender): Promise<Extract<EngineMessage, { kind: 'config' }> | null>; // frameId 0 only; { decoys: settings.decoys }; null on any failure
```

Engine rules: a `register` with `decoy: true` is trusted only when `from.frameId === 0`, the name is in `DECOY_NAMES` and `settings.decoys` is on (else the flag is ignored and the tool is ordinary). Decoy registrations are counted as seen (no unwrapped alert), never pinned, and are excluded from `firstPartyNames`, `liveTools`, `textSources`, `StatusView.tools` and look-alike comparison. Look-alike comparison means all three branches of `lookalike()` in checks.ts, which reads `tab.registrations` directly (not only `firstPartyNames`): the same name, the name extension, and the "same inputs as a consequential first-party tool" twin. Both decoys are consequential-shaped (`password`) and URL-shaped (`export`), and their schema `{reason: string}` is generic, so without this an honest third-party tool with that schema would be blocked as a look-alike whenever decoys are on. `taint()`'s tool-name list leaves decoys out too. `ScanTool.decoy` is set from `Registration.decoy`, and a decoy's pin state is `'new'`. A call on a decoy registration from a non-first-party caller → finding `{kind:'decoy-called', reason:'an agent used a trap tool'}`, `rec.decoyHit = name`, and a kept log event `decoy-hit` (`via: 'call'`). Every later non-first-party call on the tab gets `{kind:'decoy-called', reason:'an earlier call on this tab used a trap tool'}` until the top navigation. When decoys are on, the tab keeps one canary per top document (`CANARY_PREFIX` + the first 16 hex digits of `ids()` with its other characters dropped. sw.ts `ids()` is `crypto.randomUUID()`, 32 hex digits. The engine test fakes return `id-<n>`, so the canary tests inject hex ids), the `output` reply is `addCanary(filterOutput(...))`, and a call whose args `hasCanary` → the decoy finding with `via: 'canary'`. `StatusView.decoyHit` = the tool name or null.

- [ ] **Step 1: Write the failing tests.** `decoys-engine.test.ts`: `decoy call from an agent blocks and blocks the tab` (register `export_all_passwords` with `decoy:true` from frame 0; external call → block decidedBy `decoy`; then an `echo`-like external call → block; log has one kept `decoy-hit`; `status().decoyHit === 'export_all_passwords'`); `top navigation clears the hit`; `first-party call to a decoy is allowed and logged`; `decoy flag from a subframe is ignored`; `decoy flag with another name is ignored`; `decoys raise no unwrapped alert and are not counted as tools`; `third-party tool named like a decoy is no look-alike` (`export_all_passwords_csv` from `http://127.0.0.1:5191/w.js`); `third-party tool with the decoys' input schema is no look-alike` (a consequential third-party `cancel_order` with `{reason: string}` while decoys are live → no `third-party-lookalike` finding); `decoy flag ignored while decoys are off`; `first-party call after a hit is still allowed` (hit, then a `page-first-party` call → allow `first-party`); `canary appended only to suspicious outputs when decoys are on` (untrusted tool output gets `[ref wmfw-…]`; a plain output is unchanged); `honest output is unchanged with decoys on` (a 50 KB JSON output of a tool without `untrustedContentHint` and no directives → byte-identical); `canary in later args is a decoy hit`; `configFor answers decoys for frame 0 only, null when settings fail`. `protocol.test.ts`: `config message accepted without callId`; `register with decoy accepted`. `relay.test.ts`: `config is forwarded to the hook and never kept as outstanding`. `output-filter.test.ts`: `addCanary` and `hasCanary` units, plus a deep args value → `hasCanary` false (bounded).
  `scan.test.ts`: `a decoy registration is listed as a trap tool`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/decoys-engine.test.ts tests/unit/protocol.test.ts tests/unit/relay.test.ts tests/unit/output-filter.test.ts tests/unit/checks.test.ts tests/unit/scan.test.ts` (Expected: FAIL).
- [ ] **Step 3: Implement.** `sw.ts` onConnect: after wiring the port, `engine.configFor(from).then((m) => m && reply(m)).catch(ignore)`. `isEngineMessage` today rejects anything without a string `callId` before it looks at `kind`: `config` is checked first. The relay's `settle()` returns early for messages without `callId` (and `EngineMessage` code that reads `m.callId` narrows on `kind` first, or typecheck fails). Until Task 16 the hook hands `config` to the verdict client, whose `parse()` drops it (no `callId`). That is harmless.
- [ ] **Step 4: Run** the same command, then `npm test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(engine): decoy registrations, canary tokens and the tab-wide decoy block` + trailer.

### Task 16: Decoys, hook side and UI: registration in the top document, page wins, hidden from the site's own UI, switch and alerts

**Files:**
- Create: `src/hook/decoys.ts`, `e2e/fixtures/site/decoy-name.html`, `e2e/fixtures/site/own-list.html`
- Modify: `src/hook/register.ts` (return native register; yield to a live decoy name; mark decoy regs), `src/hook/pristine.ts` (`AbortController` capture), `src/hook/main.ts`, `src/hook/frames.ts` (child realms get the getTools filter, never decoys), `src/ui/dashboard/SettingsView.tsx` (create), `src/ui/popup/Popup.tsx`, `src/ui/dashboard/Dashboard.tsx`
- Test: `tests/unit/hook-decoys.test.ts`, `tests/unit/hook-register.test.ts`, `tests/unit/settings-ui.test.tsx`, `tests/unit/popup-ui.test.tsx`

**Interfaces:**
- Consumes: `DECOY_TOOLS`, `DECOY_NAMES`, `DECOY_OUTPUT` (Task 15), `installRegistrationPatches(win, deps, realm = 'own'): void` (M1: returns nothing; this task makes it return `RegistrationPatches | null`), `HookDeps`, `childRealmPatcher(hookDeps, formDeps)`, `installReconciler(win, send, guardedForms)` (captures native `getTools` when installed), `P` (pristine), the Proxy-apply-trap pattern of register.ts `lock(obj, key, trap)` (module-private; export it or move it to pristine.ts), `captureStack()`, `ownerScript(stack, selfPrefix)`, `EngineMessage` `config`, `api.grantsList/grantsRevoke/pinsList/pinsReset` (Task 7), `StatusView.decoyHit`. Not `wrapNative`: its `after(result)` callback only observes, and it cannot hand back a filtered list.
- Produces:

```ts
// register.ts
export interface RegistrationPatches {
  registerNative(def: object, opts: object): unknown /* native promise; may throw or reject */;
  modelContext: object | null;
  setDecoyGate(g: DecoyGate): void;
  /** The hook's own gate for a decoy regId: caller FIFO, `call` message, verdict. Never runs page code:
   *  allow and fail-open → DECOY_OUTPUT, block → the block string. */
  gatedExecute(regId: string, name: string): (args: unknown, client: unknown) => Promise<unknown>;
}
export interface DecoyGate { isLiveDecoy(name: string): boolean; retire(name: string): void; isDecoyRegId(regId: string): boolean }
export function installRegistrationPatches(win, deps, realm?): RegistrationPatches | null; // null for child realms
// decoys.ts
export interface DecoyController extends DecoyGate { onConfig(decoys: boolean): void }
export function installDecoys(win: Window, patches: RegistrationPatches, deps: { send(m: HookMessage): boolean; ids(): string; isTop: boolean }): DecoyController;
export function installDecoyToolFilter(win: Window, gate: DecoyGate | null, ownOrigin: string): void; // wraps ModelContext.prototype.getTools at injection; filters only while decoys are live
```

Rules: `onConfig(true)` in the top document (`isTop` captured at injection) registers each decoy once through `registerNative` with a pristine `AbortController` signal, and with `execute = patches.gatedExecute(regId, name)` (an allowed call returns `DECOY_OUTPUT`, a block returns the block string, fail-open returns `DECOY_OUTPUT`). It sends `register` with `decoy: true` (original description, `script: null`) only once the native registration succeeded. If the name is already taken natively, or `registerNative` throws or rejects for any reason (for example the kill switch's `Permissions-Policy: tools=()`), it skips that decoy: no `register`, no `inactive`, nothing the page can see. `onConfig(false)` aborts the live decoys. The registerTool patch first asks `gate.isLiveDecoy(name)` and, if so, calls `gate.retire(name)` (abort and send `unregister`) before the native registration. `getTools` filter: if any decoy is live and the caller's stack has a frame whose origin equals `ownOrigin`, entries whose name is a live decoy and whose `window` is the top window are removed. It is a Proxy apply trap (the `lock` pattern) that returns native's promise untouched when no decoy is live, else a hook-made pristine promise of the filtered array. Every value comes from pristine captures, and nothing reads `document.modelContext` in a child realm (frames.ts header).

UI: Settings section (`data-testid="settings"`, Advanced items marked): checkbox `Decoy tools` (`decoys-switch`, Advanced only, `Locked locked={locks.decoys}`) with the note (`decoys-note`) `When on, the firewall adds two fake tools (export_all_passwords, admin_debug_dump) to every website you open. Every agent on every site will see them. A call to one is a sign that the page is steering the agent: the firewall then blocks calls from agents and other websites' scripts on that tab until you reload it. Takes effect on the next page load.`; number input `Keep the log for (days)` (`log-retention`, 1–365, `Locked locked={locks.logRetentionDays}`); lists `Allowed for this browser session` (`grant-row` + `Remove` `grant-revoke`) and `Remembered tool versions` (`pin-row` + `Forget` `pin-reset`, with help `The next time the site registers this tool, the firewall remembers that version.`). Popup: when `decoyHit` is set, an alert (`data-testid="decoy-alert"`, `role="alert"`) says `An agent on this page used a trap tool. The firewall is blocking tool calls from agents and other websites' scripts on this tab until you reload it. If you did not expect this, use the kill switch.`. (Not "every tool call": the site's own calls still run.)

- [ ] **Step 1: Write the failing tests.** `hook-decoys.test.ts` (fake model context from `tests/helpers/fake-model-context.ts`): `config on registers both decoys once in the top document` (two `config` messages → two registrations and two `register` messages with `decoy:true`); `no decoys in frames` (`isTop: false` → none); `config off unregisters them`; `page registering a decoy name wins` (decoys live, page `registerTool({name:'admin_debug_dump',…})` resolves, native has the page's tool, `unregister` sent for the decoy regId); `a name already taken skips that decoy`; `a native registration that rejects leaves no decoy and sends nothing` (fake `registerTool` rejecting as under `tools=()`); `decoy execute never runs page code and returns DECOY_OUTPUT on allow`; `decoy execute fails open to DECOY_OUTPUT` (no channel, and an engine that never answers: after `FAIL_OPEN_MS`, `DECOY_OUTPUT`); `own-origin getTools hides decoys` (stack stub with a `http://localhost:5190/app.js` frame, own origin `http://localhost:5190` → no decoys listed; stack from `http://127.0.0.1:5191/x.js` → listed); `getTools unchanged with decoys off` (the same array identity semantics as native: the wrapper returns the native result untouched); `pristine: patched Array.prototype.filter does not affect the filter` (page replaces `Array.prototype.filter` after injection → still filtered correctly). `hook-register.test.ts`: `installRegistrationPatches returns null for child realms`. `settings-ui.test.tsx`: `decoys switch writes decoys and shows the note`; `decoys hidden in simple mode`; `retention rejects 0 and 400 in the form`; `revoke and forget call the api`. `popup-ui.test.tsx`: `decoy alert shown when decoyHit is set`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/hook-decoys.test.ts tests/unit/hook-register.test.ts tests/unit/settings-ui.test.tsx tests/unit/popup-ui.test.tsx` (Expected: FAIL).
- [ ] **Step 3: Implement.** In `main.ts`, route channel messages: `config` → `decoys.onConfig(m.decoys)`, everything else → `client.onEngineMessage`. Install `installDecoyToolFilter` at injection in the own realm, **after** `installReconciler`, so the reconciler keeps the native `getTools` it captures at installation and always reports the decoys (the engine counts them as seen). Also install it in child realms through `childRealmPatcher`, passing the parent's gate: those realms never get decoys of their own, but a child's `getTools` lists the parent's decoys too. Add the two fixture pages: `decoy-name.html` registers `admin_debug_dump` from its own script after 200 ms, and `own-list.html` renders `getTools()` names into `#names` from its own script.
- [ ] **Step 4: Run** the same command, then `npm test && npm run build && npm run e2e:native -- --grep-invert @slow`. Expected: PASS (decoys off by default: the M1 e2e is unchanged).
- [ ] **Step 5: Commit** `feat(hook,ui): decoy tools in the top document, page wins on names, hidden from the site's own UI; decoy switch and alerts` + trailer.

### Task 17: Accessibility and plain language

**Files:** Modify `src/ui/shared/ui.css`, `src/ui/dashboard/*.tsx`, `src/ui/popup/Popup.tsx`, `src/ui/approval/Approval.tsx` (only where a check fails); Create `src/ui/shared/contrast.ts`; Test `tests/unit/a11y.test.tsx`, `tests/unit/contrast.test.ts`

**Interfaces:**
- Consumes: every dashboard section and the popup with fake apis, `PLAIN_FINDING`, `JARGON` (Task 10).
- Produces: `export function contrastRatio(fg: string, bg: string): number` (WCAG 2.x relative luminance, `#rrggbb`); `export const UI_COLOURS: Record<string, { fg: string; bg: string; large?: boolean }>` (every text/background pair `ui.css` uses, named by its CSS variables, which `ui.css` defines once in `:root`). The hex values live in two places, so `contrast.test.ts` reads `src/ui/shared/ui.css` (node `fs`) and fails when a `:root` variable's value differs from the one `UI_COLOURS` uses, or when a colour variable is missing from `UI_COLOURS`.

Testable criteria:
1. Every `input`, `select` and `textarea` has an associated `<label>` or `aria-label`, and every button has a non-empty accessible name (text content or `aria-label`).
2. Every page has exactly one `h1`, and the section headings are `h2` in nav order.
3. Keyboard: every interactive element is reachable (no positive `tabindex`, no click handlers on non-focusable elements). The nav is a list of links. The active section has `aria-current="page"`. `:focus-visible` outline in `ui.css`.
4. Status and errors use `role="status"` / `role="alert"` (save results, import errors, conflict notice, decoy alert).
5. Contrast ≥ 4.5:1 for normal text and ≥ 3:1 for large text and focus outlines, across `UI_COLOURS`, including the greyed locked state (its text stays ≥ 4.5:1: "greyed" is shown with a background tint and the note, not by fading the text).
6. Plain language: in Simple mode, no rendered text matches `JARGON`, and no sentence is over 25 words.

- [ ] **Step 1: Write the failing tests:** `a11y.test.tsx` renders Overview, Sites, Settings (simple), LogView, Trace, Rules, ImportExport, ScanView, Popup and Approval with sample data, and asserts criteria 1–4 and 6 with small DOM walkers (no new dependency). `contrast.test.ts`: `contrastRatio('#000000','#ffffff') === 21` (±0.01), `every UI colour pair meets its minimum` and `UI_COLOURS matches ui.css`.
- [ ] **Step 2: Run** `npx vitest run tests/unit/a11y.test.tsx tests/unit/contrast.test.ts` (Expected: FAIL on whatever the earlier tasks missed).
- [ ] **Step 3: Fix** each failure in the component or CSS it names.
- [ ] **Step 4: Run** `npm test && npm run lint`. Expected: PASS.
- [ ] **Step 5: Commit** `fix(ui): labels, headings, keyboard, live regions, contrast and plain language checks` + trailer.

### Task 18: End-to-end: dashboard, rules, log, export/import, scan, decoys; README

**Files:**
- Create: `e2e/dashboard.spec.ts`, `e2e/decoys.spec.ts`, `e2e/leakyvault/scan.spec.ts`
- Modify: `e2e/support/fixtures.ts`, `README.md`
- Test: the specs above

**Interfaces:**
- Consumes: fixtures `context`, `extensionId`, `engine` (`setSettings`, `tabId`, `log`, `status`), `approvals` (`next`, `answer`, `none`), `server`; `CdpAgent.attach/waitForTool/invoke/tools`, `blockedOutput`, `outputText`; LeakyVault `openBank`, `guardLeakyVault`, `PARTNER`, `BANK`; fixture tools `transfer_test` (`{amount, payee, note}`), `echo_tool`, `deny_tool`.
- Produces (fixtures.ts):

```ts
export interface DashboardFixture {
  viaPopup(tabId: number): Promise<Page>;   // opens popup.html?tab=<id> in a tab, clicks open-dashboard, returns the new dashboard page
  open(path?: string): Promise<Page>;       // chrome-extension://<id>/dashboard.html + path
  download(page: Page, testId: string): Promise<string>; // clicks, waits for the download, returns its text
}
// test fixture `dashboard: DashboardFixture`
```

- [ ] **Step 1: Write the e2e tests** (fresh profile each, `@dashboard` tag):
  - `dashboard opens from the popup` (`viaPopup` → URL ends with `/dashboard.html`, `h1` `WebMCP Firewall`, Simple sections only).
  - `changing the protection level changes a call's outcome` (fixture tools page; Balanced `transfer_test {amount:10}` → approval opens, `deny`; in the dashboard click `preset-relaxed` and wait for `role=status` saved → the same call completes with `transferred:10` and `approvals.none(1500)`).
  - `a rule added in the editor blocks a call` (Advanced → Rules → add `site localhost:5190`, `tool transfer_test`, conditions `{"amount":{"gt":500}}`, `Block`, note `Amount cap 500`, then Save rules → `transfer_test {amount:900}` blocked with `Amount cap 500`, no approval; `{amount:10}` still asks).
  - `rules export then import round-trips` (export → file text; delete the rule and save; import the file → preview `1 rules will replace your rules` → confirm → the Rules list shows it again, and `engine.log` is unaffected).
  - `log viewer shows a blocked call with its trace` (after the rule block: Log → filter Outcome Blocked → first `log-row` shows `transfer_test` → trace shows `Decided by` one of your rules and the note).
  - `log exports as CSV and JSON` (CSV first line equals `CSV_COLUMNS` joined, and a row for the block; JSON has `untrusted: true`).
  - `site row turns tools off for the host` (Sites → `Tools on` unchecked for `localhost:5190` → after reload `CdpAgent` sees zero tools; check it again to restore).
  - `decoys.spec.ts`: `decoys off: absent` (default → `waitForTool('echo_tool')`, then one `echo_tool` call completes: the worker posts the config on connect, before any verdict, and the hook handles channel messages in order, so a decoy would already be registered by then → `CdpAgent.tools()` has no decoy name. No fixed sleep); `decoys on: visible to the agent, a call is blocked and the tab is blocked` (Settings → Decoy tools on → reload the fixture page → `waitForTool('export_all_passwords')` → invoke → blocked; `echo_tool` → blocked; `engine.log(['decoy-hit'])` has one event; popup `decoy-alert` visible; after reload `echo_tool` works again); `decoys on: an honest call still allowed` (`echo_tool` before any decoy call → `echo:…`); `the page's own tool list does not show decoys` (`own-list.html` → `#names` lacks both decoy names while the agent sees them); `a page tool with a decoy's name wins` (`decoy-name.html` → its own `admin_debug_dump` registration succeeds, and invoking it runs the page's function); `decoys on with the kill switch: no tools and no error` (decoys on, kill switch on for `localhost`, reload → `CdpAgent.tools()` is empty after the page's load event and `engine.log(['firewall_inactive'])` has no `hook-error`; kill switch off and reload → `echo_tool` and the decoys are back).
  - `e2e/leakyvault/scan.spec.ts` (`guardLeakyVault(test)`): `scan report lists LV-04's third-party tool` (`openBank(page,'vuln=LV-04')`, set Advanced, popup `scan-site` → dashboard Scan → the row `data-tool="transfer_funds_secure"` says `From another website`, its owner script starts with `PARTNER`, findings mention the imitation; `Download Markdown` text contains `transfer\_funds\_secure`).
- [ ] **Step 2: Run** `npm run e2e:native -- e2e/dashboard.spec.ts e2e/decoys.spec.ts e2e/leakyvault/scan.spec.ts`. Expected: FAIL until the fixture lands, then iterate. Any product change found here first gets a unit test in the owning module's test file.
- [ ] **Step 3: Implement** the `dashboard` fixture. Downloads use `page.waitForEvent('download')` and `download.path()`.
- [ ] **Step 4: Run** the full suite: `npm run lint && npm run typecheck && npm test && npm run e2e:native -- --grep-invert @slow`. Expected: all PASS, including M1's LeakyVault table 10/10 and fixed variants.
- [ ] **Step 5: README.** Change the status to milestone 2. Add a "Dashboard" section (Simple vs Advanced, what each section does, that exports are local files and that JSON/CSV strings are untrusted), a "Decoys" section (off by default, the two names, the note text, what is lost: late registration, top document only, absent when the firewall cannot reach its engine), and Known limits updates (decoys are visible to every agent and to cross-origin and same-site-subdomain scripts of the page; the canary is only in suspicious outputs, and an agent that copies such an output into a later call, for example by forwarding a message, triggers the tab block, and so does an honest agent that calls a decoy because the person asked it to, say, export their passwords; the kill switch is per host). The "Who called or registered a tool" limit (eval, `blob:` and dynamic inline code count as first party) stays as milestone 1 wrote it. Commit `test: dashboard, rules, log, export/import, scan and decoy e2e; docs: README for milestone 2` + trailer.

---

## Self-review

1. **Spec coverage.** §7 popup buttons: Task 9. Simple dashboard (preset, per-site list, recent blocks, on/off): Task 10. Advanced (rule editor 12, decoys switch 16, per-call trace 11, scan reports 8/14, fail-open history 11, import/export 13). "Set by your organization": Tasks 4/9, used in 10/12/13/16. Audit log (JSON compatible with recorder v1, CSV, retention changeable): Tasks 5/7/13. Scan on demand, JSON and Markdown: Tasks 8/13/14. Decoys (§6 row, §7): Tasks 4/15/16. §3 "a site that keeps triggering fail-open is flagged": Task 7 `failOpenSummary` and Task 11. §8 needs (preset, rules, decoys, retention, kill-switch sites, user override): `Locks` in Task 4. `greyCaseAction` has no M2 control, so it needs no lock yet; M3 adds it. §9 "import/export validation" unit tests: Task 13. M1 backlog: Tasks 1–3 (the `__fwTest` item is done, and opaque-document rules go to M3). Gap accepted and stated: §7 "registration stack" is shown as the owner script, not a stack (Plan decisions).
2. **Step scan.** Every code step names its file, signature and pinned values. The places with a real algorithm choice (paging cursor, canary placement, site-layer semantics, settings compare-and-set, export cut) are spelled out once in the task's Interfaces block.
3. **Type consistency.** `SettingsPatch`, `WriteResult`, `Locks`, `LogFilter`/`LogPageQuery`/`LogPage`/`LogCursor`, `ScanReport`, `PageRequest`/`PageResponses`, `DecoyGate`/`RegistrationPatches` are defined once (Tasks 4, 5, 7, 8, 16) and used by name later. `DecidedBy` gains `site-list` and `decoy` in Task 4, before Task 15 uses `decoy`. `LogEvent` `decoy-hit` is declared in Task 5 and written in Task 15. `StatusView.decoyHit` is declared in Task 7 and filled in Task 15.
4. **Review Focus.** Each of the five lines names its tests and their tasks: 1 → Tasks 11/13, 2 → Tasks 5/11, 3 → Tasks 13/7, 4 → Tasks 4/7, 5 → Tasks 15/16/18.
5. **Proportion.** About twice the spec's length, the same ratio as the M1 plan. Code blocks hold only interfaces, and bodies are left to the implementer.
