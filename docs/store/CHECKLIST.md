# Chrome Web Store submission checklist

Every step on this page is done by hand, by the owner. None of it is automated: no workflow, test
or script in this repository signs in to the store, uploads, submits or publishes anything, and none
of it may be handed to a script or an automated tool. Tick each box as you go.

The store's current rules (sizes, limits, wording of its questions) could not be checked when this
page was written: the "Verify on the store" section lists what to compare with the store's own
pages before you rely on it. The release steps are in [docs/release.md](../release.md); the texts to
paste are in [listing.md](listing.md) and [privacy-practices.md](privacy-practices.md).

## Order

Work through the sections in this order.

- [ ] 1. Decisions for the owner, including whether to make the repository public and what to do about LeakyVault.
- [ ] 2. Values to supply, replaced on a `feature/*` branch and merged through `develop` into `main`.
- [ ] 3. Verify on the store.
- [ ] 4. Developer account.
- [ ] 5. Images, then Package, including loading the downloaded zip unpacked in a new Chrome profile with WebMCP on.
- [ ] 6. Store listing tab, then Privacy practices tab.
- [ ] 7. Distribution, then, after the store approves the extension, After approval.

## Decisions for the owner

Each was decided during milestone 4 so that the work could go on. Each line says what was decided
and how to undo it. The plan's own 18 decisions and 10 questions are in
[the milestone 4 plan](../superpowers/plans/2026-12-12-m4-store.md).

- [ ] Name and look: "WebMCP Firewall", the shield icon, blue accent, light and dark themes that follow the system. To undo: change `src/ui/shared/app-icon.ts` and the colour tokens in `src/ui/shared/ui.css`, then `npm run icons`.
- [ ] The default toolbar icon is the blue shield, also on a tab opened before the extension was installed (where it is not checking yet). To undo: point `action.default_icon` in `src/manifest.ts` at the grey icons (every new tab then shows "not checking" at first).
- [ ] A trap tool alert and a tool that got around the firewall show "!" on the toolbar badge. To undo: take those two cases out of the badge in `src/engine/badge.ts`.
- [ ] The icon's bar was moved so it lands on whole pixels at 16 px. To undo: restore the bar values in `src/ui/shared/app-icon.ts` and run `npm run icons`.
- [ ] The 128 px store icon draws the shield about 96 px tall with 16 px of space around it, following the store's image guidance as remembered. To undo: change the scale in `scripts/icons.ts` and run `npm run icons`.
- [ ] The approval window's "Why" list shows fixed plain sentences, one per kind of finding, and no text taken from the page. Some detail (which other tool, which address) is no longer shown there; the log keeps it. To undo: show the engine's reason text again in `src/ui/approval/Approval.tsx`.
- [ ] The approval window opens at 440 x 720 pixels, and its Allow buttons are stacked, not side by side. To undo: change the size in `src/engine/sw.ts` and the layout in `src/ui/shared/ui.css`.
- [ ] A new sentence for an ask with no finding: "The firewall found nothing unusual. Your protection level, a rule or a site setting asks about calls like this one." To undo: change `WHY_NONE` in `src/ui/approval/Approval.tsx`.
- [ ] In the approval window, a script's site is shown in full; only its path is cut, after 80 characters. A host longer than 253 characters (more than DNS allows) is cut in the middle, keeping its end, where the site's own domain is. To undo: change the cuts in `src/ui/approval/Approval.tsx`.
- [ ] In Settings, the Forget button of each allowed tool and of each remembered tool version is plain. "Forget all for this site", "Forget all remembered versions" and its confirmation are red. To undo: change the `danger` class on those buttons.
- [ ] "Forget all for this site" forgets every remembered tool version of that site at once, with no confirmation step (it is disabled when nothing is remembered for the site). Decide whether it should ask first, as "Forget all remembered versions" does.
- [ ] The welcome page's title is "Welcome to WebMCP Firewall", its second part is "Good to know", the protection level comes right after the introduction, and it says nothing about WebMCP being off by default. To undo: change `src/ui/welcome/Welcome.tsx`.
- [ ] The popup's hint "reload to use tools again after a switch is lifted" was left out, because nothing tells the popup when that is true. To undo: it needs a new status field first.
- [ ] Tests and screenshots start the browser in US English. To undo: remove the locale and `--lang` from `e2e/support/browser.ts`.
- [ ] `.github/workflows/deploy.yml` stays the empty placeholder, and the manual release workflow `release.yml` sits beside it. To undo: delete one of them.
- [ ] The store zip stores its files uncompressed (about 603 KB instead of 213 KB), so that the same commit gives the same sha256 on any machine. To undo: compress again in `scripts/zip.ts`, and accept that the sha256 may then differ between machines.
- [ ] Screenshot caption 1 is "Asks you before an AI assistant uses tools that look like payments" and the promo tile says "Allow, ask or block the page tools AI assistants use", because the earlier wording promised more than a keyword check gives. To undo: change `e2e/support/store-shots.ts`, `docs/store/images/images.json` and `PROMO_TAGLINE` in `scripts/store-images.ts`, then run `npm run store:images` and `FIREWALL_STORE_UPDATE=1 npm run store:screens`.
- [ ] Screenshot caption 4 is "Decisions are logged on your device, with the details". Earlier wordings ("A complete local log", "Every decision is logged") were not true: past a tab's log budgets, decisions are kept as short records and then only counted, and old entries are deleted. To undo: the same files as the line above.
- [ ] Screenshot caption 5 says "Scan a site" while a scan covers the page you are on (the listing says "Scans the page you are on"). Decide whether the caption should say "page". To change: the same files as caption 1.
- [ ] The store screenshots' shop names its read-only tool `get_shipping_status`, not `get_order_status`, because "order" makes the firewall ask about it at Balanced. To undo: rename it in the store fixture and retake the screenshots (the scan shot then shows that finding).
- [ ] Product behaviour to judge: a read-only tool whose name contains a word like `order` is asked about at Balanced ([docs/keywords.md](../keywords.md)), and a payment tool whose name, description and inputs use none of the keywords is not. To change: edit the keyword lists.
- [ ] Every page of the extension shows times in the format of the browser's language, so the Log, the Overview and the Scan match (the store screenshots use US English, with AM and PM). An earlier set of screenshots showed 24-hour times in the Log shot only, because of how the screenshot run closed the popup; the run now checks the format.
- [ ] There is no button that empties the log; [PRIVACY.md](../../PRIVACY.md) says to set the log to 1 day instead. Decide whether to add one (a new feature).
- [ ] When an organization's policy leaves out `killSwitchSites` but still sets another key, the sites it switched off earlier stay off; only an empty list or removing the whole policy switches them back on. To undo: treat a missing key as an empty list (a policy value Chrome drops for a wrong type would then switch protection off silently).
- [ ] Stored settings that cannot be read make the firewall fail open, visibly, even when a valid organization policy is in force, because the firewall always fails open. To undo: apply the policy alone in that case.
- [ ] A page can tell that a browser profile once had an organization policy: the first call after the background worker starts can wait up to about 2.5 seconds, and some block reasons name the organization. Decide whether that matters; no fix is planned.
- [ ] One bad entry in the policy's `killSwitchSites`, with no earlier valid value to keep, drops the whole list (the Policy section shows the problem). To undo: keep the valid entries and drop only the bad one.
- [ ] A sandboxed inline frame (`about:srcdoc`) is not covered by an organization's rule written for its parent page's site. Decide whether such frames should follow their parent's site.
- [ ] The reason sent back to the page and the assistant when a call is blocked can reveal some of the person's choices (a rule's note, "your setting for this site", a denial or a timeout). This is on purpose, so the assistant can explain. To undo: send one fixed reason instead.
- [ ] The organization policy browser tests run only on a developer's machine, not on CI, and the test against a real managed policy has never run anywhere. Decide whether to run them before a release.
- [ ] The start-up notice "Some checks are off on this page" clears once the policy read is confirmed (usually about 60 seconds into the browser session, sooner when a policy is in force) or when the page is reloaded. Decide whether that is soon enough.
- [ ] File a bug report with the Chromium project about the renderer being killed ("bad IPC message, reason 346") when a frame's first empty document gets its tool registry; it happens without this extension too.
- [ ] In a scan, a change the site made to its own tool is shown in red, although an ordinary site update can cause it. Decide whether it should be amber.
- [ ] Left for the final review: the approval window never shows that the tab is grey; a stand-in tool that takes the site's own tool name gets the "script from another website" look-alike sentence; the sentences about remembered versions say "first seen" although the version may have been updated since; an optional "Imitates" row for look-alikes.
- [ ] One "No policy in force" log row per browser session for a profile that once had a policy: keep it, or log it only once.
- [ ] Log, Scan and exports say a tool "looks consequential (money, payees, credentials, deleting or sending)", and screenshots 4 and 5 show it. Decide whether to use the plain sentence the approval window uses.
- [ ] When a tab has a trap tool alert or a tool that got around the firewall, its toolbar badge shows "!" even while approvals are waiting there, so the count of waiting approvals is not shown. Decide whether the count should come first.
- [ ] Store screenshot 2 (caption "Blocks requests that look like an attack, and says why") also shows the row "Blocked because you said no.", the payment the person denied in screenshot 1. Decide whether to keep that row or show the attack alone.
- [ ] Carried from milestones 2 and 3, still open: a queue for approval windows, denying a call when the engine goes silent after an ask, trap tools and scripts embedded from other sites, the canary echo check, and calls from a top document that is no longer the current one.
- [ ] Pricing: free, no payments, no in-app purchases (owner question 7).
- [ ] First store version 0.4.0, visibility Unlisted until WebMCP is on by default in stable Chrome (owner question 8). To undo: choose Public on the Distribution tab.
- [ ] Store category: choose the closest privacy or security category the dashboard offers (owner question 10).
- [ ] Privacy practices: the answers say no user data is collected, because nothing leaves the computer. If the store's definitions count data handled only on the computer, tick the categories named in [privacy-practices.md](privacy-practices.md) instead.
- [ ] Pin the release workflow's actions to full commit SHAs, or keep the major version tags (see "Owner note" in [docs/release.md](../release.md)).
- [ ] Make the repository public, or keep it private. This is your decision alone. The privacy policy URL needs a public `PRIVACY.md`, so the store submission waits for it. Before either repository goes public, look through its whole git history, not only its latest files.
- [ ] The LeakyVault repository's older commits name a personal email address as their author. Before making it public, decide whether to rewrite its history (for example to a noreply address) or publish it as it is.

## Values to supply

Each placeholder in the repository, with where it is. Replace each one, except the store listing
URL, on a `feature/*` branch and merge it through `develop` into `main` before the Package steps,
so the package and the texts you paste come from the same commit. Then search the files named below
on `main` for `OWNER-TO-SUPPLY:`: only the store listing URL in `README.md` may be left, and it is
filled after approval. A LeakyVault repository that is still private blocks the release unless the
README's LeakyVault line is reworded so that it needs no address.

- [ ] `OWNER-TO-SUPPLY: security contact` in `SECURITY.md`: a private address for vulnerability reports. Turn on GitHub private vulnerability reporting too, once the repository is public.
- [ ] `OWNER-TO-SUPPLY: privacy contact` in `PRIVACY.md`: where people send privacy questions.
- [ ] `OWNER-TO-SUPPLY: privacy policy URL` in `privacy-practices.md`: the public address of `PRIVACY.md` on `main`.
- [ ] `OWNER-TO-SUPPLY: repository URL` in `listing.md` (detailed description and homepage field): the public repository's address.
- [ ] `OWNER-TO-SUPPLY: support URL` in `listing.md`: for example the repository's issues page.
- [ ] `OWNER-TO-SUPPLY: store listing URL` in `README.md`: the extension's store page, known after approval.
- [ ] `OWNER-TO-SUPPLY: LeakyVault repository URL` in `README.md`: the LeakyVault repository, once it is public.

## Verify on the store

None of these could be checked when this page was written. Compare each with the store's current pages.

- [ ] Field limits: name at most 75 characters, summary at most 132, detailed description at most 16,000 ("Complete your listing information", and the manifest `description` page). If a limit differs, change the constant in `tests/unit/store-docs.test.ts`.
- [ ] Images ("Supplying images"): store icon 128 x 128; screenshots 1280 x 800 (or 640 x 400); small promo tile 440 x 280; whether PNG with or without an alpha channel is wanted; how many screenshots are allowed (five are made); whether a marquee tile (1400 x 560) is wanted (none is made); that showing the extension's own windows over a made-up page meets the screenshot guidance.
- [ ] The Privacy practices questions, the names of the data categories and the wording of the three certifications ("Fill out the privacy fields", "User Data FAQ", "Limited Use"). Change [privacy-practices.md](privacy-practices.md) where they differ.
- [ ] That Chrome removes the extension's storage, its IndexedDB database and its network rules when the extension is removed (the `chrome.storage` page), as [PRIVACY.md](../../PRIVACY.md) says.
- [ ] That a single purpose, permission justifications and a "no remote code" answer are still what the dashboard asks for.
- [ ] How a person turns WebMCP on in stable Chrome 158 (a flag, a setting, or on by default). Once known, say it in the listing's "What it does not do" line about Chrome 158, and in the README.

## Developer account

- [ ] Register the Chrome Web Store developer account, or check the one you have: the one-time fee, a verified contact email, the trader or non-trader declaration, and 2-step verification. Check the current requirements on the store's "Register your developer account" page.

## Images

- [ ] Look at every image in `docs/store/images/` at full size before you upload it.
- [ ] To make them again: `npm run store:images` (promo tile) and `FIREWALL_STORE_UPDATE=1 npm run store:screens` (the five screenshots, from the production build; without `FIREWALL_STORE_UPDATE=1` they go to the git-ignored `e2e/.artifacts/store/` and the committed ones stay). `npm run store:images -- --check` says whether the promo tile's SVG and its hash in `images.json` are current; it does not compare the PNG.
- [ ] Pixels differ from machine to machine (system fonts). If a native control (a file chooser or a date field) ever enters a screenshot, retake it on a machine whose system language is English; none does today.
- [ ] Screenshot 1 shows a countdown of 2:00 or 1:59, depending on how fast the run was.

## Package

- [ ] Check that the placeholder replacements (every value above but the store listing URL) are on `main`.
- [ ] Merge `develop` into `main` by pull request ([docs/release.md](../release.md), step 1). Never upload a build from any other branch.
- [ ] Run the "Release package (manual)" workflow on `main` and download the artifact `webmcp-firewall-package` (steps 2 and 3). Upload only the zip, never the `.sha256` file.
- [ ] On your own machine, check out the same commit of `main`, run `npm ci && npm run package`, and compare the sha256 it prints with the workflow's. They must be equal (the zip stores its files uncompressed, so any machine gives the same bytes). If they differ, stop.
- [ ] Unzip the downloaded zip into a new folder and load that folder unpacked (`chrome://extensions`, Developer mode, Load unpacked) in a new Chrome profile with WebMCP on (for example Chrome started with `--enable-features=WebMCP`). Check that the welcome page, the popup, the dashboard and an approval window work on a page with WebMCP tools. Remove that profile afterwards.
- [ ] Never upload a prerelease (a version with `-` in it): it has the same Chrome version as the release that follows.
- [ ] On the first upload, confirm that the dashboard accepts the stored (uncompressed) zip. If it does not, that is the decision above about compressing it.

## Store listing tab

- [ ] Name, summary, detailed description, category and language from [listing.md](listing.md). The repository URL in the description was filled in under "Values to supply"; if the placeholder is still there, stop and do that first.
- [ ] Store icon, screenshots and promo tile in the order of the table in [listing.md](listing.md).
- [ ] Homepage URL and support URL from [listing.md](listing.md).

## Privacy practices tab

- [ ] Single purpose, the four permission justifications, the remote code answer, the data use answers and the three certifications from [privacy-practices.md](privacy-practices.md).
- [ ] Privacy policy URL: the public address of `PRIVACY.md`.

## Distribution

- [ ] Payments: free.
- [ ] Visibility: Unlisted for 0.4.0, unless you decide otherwise.
- [ ] Regions: choose them.
- [ ] Submit for review. Expect an in-depth review: the extension asks for access to all sites and runs a script in the page's own world (MAIN world) before page scripts. The answers in [privacy-practices.md](privacy-practices.md) explain why.

## After approval

- [ ] Replace the "From the Chrome Web Store" paragraph and the status line in `README.md` with the store page's address (`OWNER-TO-SUPPLY: store listing URL`), and update `tests/unit/readme.test.ts`.
- [ ] In [docs/policy.md](../policy.md), replace the made-up extension id `abcdefghijklmnopabcdefghijklmnop` with the store's id, and change the text that says there is no fixed public id yet.
- [ ] Tag the merged commit on `main` as `v0.4.0` and push the tag yourself, then date the `CHANGELOG.md` heading ([docs/release.md](../release.md), steps 6 and 7).
- [ ] Try a managed policy on a real managed machine (Google Admin console, macOS, Windows or Linux): delivery by Chrome has not been tested end to end. Note in [docs/policy.md](../policy.md) what you tried.
- [ ] Record the demo: Chrome DevTools MCP driving LeakyVault as the assistant, with the firewall on (the design's success criteria ask for one recorded demo).
