# Changelog

The notable changes to WebMCP Firewall, newest first. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Versions 0.1.0 to 0.3.0 are the first three development milestones, numbered after the fact. They
were never published, and `package.json` said 0.1.0 through all three. 0.4.0 is the first version
meant for the Chrome Web Store. Until its heading has a date, it has not been published.

## 0.4.0 (not yet released)

Milestone 4: store readiness and visual design.

### Added

- Light and dark colour tokens, each pair checked for contrast in both themes. Pages follow the
  system colour scheme. No page or stylesheet loads anything from outside the extension.
- Base components (buttons, callouts, badges, form controls, tables) that keep their borders in
  forced colours and turn off motion when reduced motion is asked for, and six inline SVG icons.
- An app icon drawn from one SVG, a grey icon for pages where some checks are off, and a badge
  that stays legible on light and dark toolbars.
- A popup status block with an icon and counts, and alerts with a bold headline.
- A dashboard design: header, tabs, a Simple and Advanced switch, level cards, panels and a lock
  icon for settings set by an organization.
- An approval window layout: who asks first, the reason before any page text, and the choices
  always in view.
- A welcome page on a person's own first install, and empty states that say what will appear.
- The version comes from `package.json` only and is checked for Chrome. The extension carries its
  `LICENSE` and a `THIRD_PARTY_NOTICES.txt` generated from the bundled packages.
- This changelog, the release steps in `docs/release.md`, and a release workflow that only builds
  and packages, runs only by hand and only on `main`.
- `npm run package`: a fresh production build in a deterministic store zip,
  `release/webmcp-firewall-<version>.zip`, with its sha256. The zip stores its files uncompressed,
  so the same commit gives the same sha256 on any machine. The zip's own contents are checked
  against a list of allowed files, the pinned manifest, test hooks and remote references.

### Changed

- The decision-input builders moved to their own module, with no change in behaviour.
- The "policy not read yet" grey state clears once the policy read is confirmed.
- Wording: a trap tool block in Recent blocks reads "Blocked because a trap tool was used on that
  page."; the trace says "Decision", not "Verdict"; the popup says how many log entries were not
  recorded; the grey reason for the share of remembered tool versions kept for other websites'
  scripts is shorter; the scan no longer says the firewall does not check a tool's claim that it
  only reads data (it watches whether such a tool writes or sends data).
- "Forget all for this site" in Settings is a red button, and is disabled for a site with
  nothing remembered.

### Removed

- The optional tests against the separate demo site. The attack cases they checked are covered by
  this repository's own unit and e2e tests (see "Attack cases" in CONTRIBUTING.md).

### Fixed

- The popup, dashboard and approval window text and layout, found in design review: alerts above
  the status, a call that may run unchecked shown as a grey box, failed saves shown as alerts, and
  no horizontal scroll at 320 px.
- The dashboard's "not responding" message is a grey box, like the popup's, and says tool calls may
  run without the firewall's checks until it answers.
- In the popup, "Set by your organization" under the kill switch, and a switch change refused by
  the organization, are notes with the lock icon, not red alerts.
- The approval window cuts a host longer than 253 characters in the middle, keeping its end, and
  stacks its facts at 200% zoom.
- A section whose organization summary fails to show keeps its notice and Try again.

## 0.3.0 (development milestone 3, never published)

Organization policy. Merged to `develop` on 2026-12-12.

### Added

- The organization policy, read from Chrome's managed storage: field checks, settings locked by
  policy ("Set by your organization"), the effective settings, and a managed storage schema.
- A session copy of the last valid policy, live policy updates, and a log row when the policy
  changes.
- Grey cases denied by policy, no loosening when the policy turns off user overrides, and rules
  for sandboxed documents.
- Sites switched off by policy, and a locked kill switch in the popup and the dashboard.
- A Policy section in the dashboard, notices for a broken policy, and notes where a choice cannot
  loosen the policy.
- `docs/policy.md`, a policy guide for administrators.

## 0.2.0 (development milestone 2, never published)

Dashboard. Merged to `develop` on 2026-12-12.

### Added

- A dashboard with Simple and Advanced modes, the protection level, sites and recent blocks in
  plain language.
- A log viewer with paged filters, a trace per call and the history of fail-open events.
- A rule editor that uses the engine's own checks, a rule tester, a strict rules import, and
  CSV, JSON and Markdown exports.
- Scan reports on demand, with stored history.
- Trap tools in the top document, off by default, with canary tokens and alerts.
- A typed page API for the extension's own pages.

## 0.1.0 (development milestone 1, never published)

Engine. Merged to `develop` on 2026-12-11.

### Added

- A page hook that runs before page scripts and gates WebMCP tool calls, with a private channel
  and a relay to the extension.
- The engine service worker: settings, the toolbar badge, a kill switch, and a visible fail-open
  when the firewall cannot check a call.
- The checks and a layered decision (organization, then the person, then the protection level),
  and allowances for one browser session.
- The approval window, which denies when nobody answers within 2 minutes, and the toolbar popup.
  A call fails open after 3 seconds without an answer from the engine.
- Remembered tool versions (trusted on first use) and an append-only log.
- Instruction-like text stripped from tool descriptions, a check for call arguments copied out of
  such page text, an output filter, and a guard for declarative forms.
- Secret scanning with gitleaks in CI and before each commit, and an Apache-2.0 licence.
