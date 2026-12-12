# Privacy policy for WebMCP Firewall

WebMCP Firewall is a Chrome extension that checks the calls AI assistants and other scripts make to
the WebMCP tools of web pages. This page says what it keeps, where, and for how long.

## In short

- Nothing is sent off your computer. The extension makes no network requests of its own: there is
  no analytics, no account, no remote server and no remote code.
- What it keeps stays in your browser, in the places listed below.
- The log can hold what you or an AI assistant typed into a tool, because it records tool
  arguments. You can export it, and you control how long it is kept.
- Removing the extension removes what it stored.

## What the extension reads

To decide on a tool call, the extension reads, on the page itself: the tools the page offers (their
names, descriptions and inputs), the arguments of each call, what a tool gives back, the address
of the script that added a tool or made a call, and the site (scheme, host and port) of the page.
For a form that works as a tool, it reads the form's tool name, description and field names when an
assistant submits it. While a tool that says it only reads data is running, it notes whether the page
writes to its storage or sends data, without keeping what was written or sent. It does not read the
rest of the page, its cookies, or the list of pages you visited.

## Extension storage on this computer

Kept in Chrome's extension storage (`chrome.storage.local`) until you change or remove it, or remove
the extension:

- your settings: the protection level, your rules, your choice for each site (Allow, Ask or Block),
  whether trap tools are on, how many days the log is kept, and whether the dashboard shows the
  Simple or the Advanced view;
- remembered tool versions: for each site, each tool as the firewall remembers it (its name,
  description, inputs and the address of the script that added it), up to 32 MiB in all, so that a
  later change to the tool can be noticed;
- a short index of the sites with remembered tool versions (how many there are, their size, and
  when they last changed);
- a copy of remembered tool versions from an earlier version of the firewall, which is moved into
  the new layout the first time the new version starts, and then removed;
- the sites you switched off with the kill switch;
- whether this browser profile has ever had a policy from an organization (yes or no). The
  extension never removes this one, not even when you reset the settings; removing the extension
  does.

## Session storage, until the browser closes

Kept in Chrome's session storage (`chrome.storage.session`), which Chrome empties when the browser
closes:

- tools you allowed until you close the browser (the site and the tool's name);
- tools caught changing something while they said they only read data;
- what the firewall knows about each open tab: which tools and warnings it has already logged there,
  and when its recent approval windows and warnings appeared, so that its limits still hold when
  Chrome restarts the extension's background worker;
- a copy of your organization's last valid policy, if there is one;
- a fingerprint of the policy last written to the log, so that the log gets one row per change;
- when this browser session started.

## The log and saved scans (IndexedDB)

Kept in the extension's own database in Chrome (IndexedDB, named `webmcp-firewall-log`):

- The log: tool registrations, tool calls with their arguments, what the tools gave back, the
  firewall's decisions and the reasons, your answers in approval windows, and your changes to
  settings (the names of the fields you changed, never their values). Tool arguments can hold
  anything a page, an AI assistant or you put there, for example a name, an amount or a message.
- Saved scans: the last 10 scans of each site, for up to 100 sites. A scan lists the tools a page
  offered and what the firewall thought of each.

How long: log entries older than the number of days set in Settings are deleted. It is
30 days by default, and you can choose from 1 to 365 days (your organization can set it instead).
The log keeps at most 50,000 entries; past that, the oldest go first. Saved scans stay until the
site's newer scans replace them or you remove the extension.

There is no button that empties the log. To keep less, set the number of days to 1 in Settings:
older entries are then deleted. To keep a copy, use "Export log as JSON" or "Export log as CSV" in
the dashboard, and "Download JSON" or "Download Markdown" on a scan.

## Chrome's network rules

When you switch a site off with the kill switch, the extension adds a rule to Chrome's network rules
(`declarativeNetRequest`) that adds the header `Permissions-Policy: tools=()` to that site's pages,
so the site offers no tools. The rule names the site and nothing else. It stays until you turn the
kill switch off for that site or remove the extension. Sites your organization switches off by
policy get one such rule too. The rules do not read, block or redirect any request.

## Your organization's policy (managed storage, read only)

If your browser is managed, your organization can set the firewall through Chrome's managed policy:
the protection level, rules, switched-off sites, trap tools, how long the log is kept, and whether
you can change these. The extension reads that policy and never writes it. It sends nothing to your
organization. The log records when the policy changes and which fields it
sets, never its values.

## Files you export

Exports (the log, your rules, scan reports, and a backup of settings that could not be read) are
files you choose to save; Chrome saves them like any other download. They stay where you save them. They can
hold the same things as the log, including tool arguments.

## When you remove the extension

Chrome removes the extension's storage, its database and its network rules together with the
extension. Files you exported stay where you saved them. A policy set by your organization stays
under your organization's control.

## Changes and contact

This policy is kept in the extension's source code repository, whose history shows each change. Questions about privacy: `OWNER-TO-SUPPLY: privacy contact`.
