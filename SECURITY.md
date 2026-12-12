# Security policy

## Supported versions

Only the latest release of WebMCP Firewall gets security fixes. Before you report, check that the
problem is still there in the latest release, or on the `develop` branch.

## How to report a vulnerability

Report it privately, so that it can be fixed before it is public:

- write to `OWNER-TO-SUPPLY: security contact`;
- or, once the repository has GitHub private vulnerability reporting turned on, use "Report a
  vulnerability" on the repository's Security tab.

Do not open a public issue, pull request or discussion about it. If neither way is available yet, open an issue that
asks for a private contact and gives no details.

Please include: the version (from `chrome://extensions`), the Chrome version, what you did, what you
expected, what happened, and a page or script that shows it. Use made-up data only: no real names,
accounts, passwords or tokens.

There is no bug bounty, and no fixed time for an answer is promised. Reports are read and handled
by the project's maintainer as time allows.

## What counts

WebMCP Firewall is tamper-evident, not tamper-proof. A hostile page can try to get around it; the
firewall is built to notice that, warn the person, and offer the kill switch. So what matters most
is a page that gets past it without anyone being able to see it. Examples that count:

- a way around the hook: a page or another website's script that runs a tool call the firewall
  should have asked about or blocked, without the toolbar icon turning grey and without a log entry;
- a page that turns a block or an ask into an allow, or that answers an approval window for the
  person (a forged approval);
- a page that hides a call from the log, or that makes the popup, the approval window or the
  dashboard say something false;
- any data leaving the browser because of the extension;
- a test-only part of the code (a test seam) found in a released package;
- page-written text that the extension's own pages show as anything but inert text.

## What does not count

- A page that makes the firewall fail open visibly: the call goes ahead, the icon turns grey with
  "!", and the log records why. That is the designed behaviour, unless the page manages it silently.
- The limits already documented in [docs/limits.md](docs/limits.md) and in
  [docs/policy.md](docs/policy.md), for example that a script can make its calls look like
  the site's own, or that a tool is judged by the words in its name, description and inputs.
- Problems that need a changed browser, another malicious extension, or control of the computer.
- Problems in Chrome itself or in WebMCP; report those to the Chromium project.
