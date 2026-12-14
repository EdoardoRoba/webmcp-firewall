# Chrome Web Store privacy practices

The answers for the Privacy practices tab of the Chrome Web Store developer dashboard. Copy each
answer as it stands. Each one was checked against the code at the commit that added it:
`src/manifest.ts` (permissions), `src/shared/constants.ts` (`STORAGE_KEYS`, log limits),
`src/engine/killswitch.ts` (the network rule) and `src/hook/` (what the page scripts do). The
store's own wording of the questions and data categories was not checked from this repository:
[CHECKLIST.md](CHECKLIST.md) asks the owner to compare them with the store's pages first.

## Single purpose

WebMCP Firewall has one purpose: to check the calls that AI assistants and scripts from other websites make to the WebMCP tools of web pages, and to allow each call, ask the person about it, or block it.

## Permission justifications

One answer per permission in the manifest, and one for the host permission.

### storage

Keeps the person's settings, rules, site choices, remembered tool versions and switched-off sites on
this computer, and reads the organization's policy when Chrome provides one (managed storage). Until
the browser closes, it also keeps the person's allowances for this browser session and what the
firewall knows about each open tab (session storage).

### unlimitedStorage

The remembered tool versions (up to 32 MiB, about 33 million bytes, in extension storage) and the local log of tool calls (at
most 50,000 entries, kept 30 days by default), with saved scan reports, can grow past Chrome's
default storage limits. Everything stays on this computer.

### declarativeNetRequest

The kill switch, which the person turns on for a site (or an organization sets by policy), adds the
response header `Permissions-Policy: tools=()` to that site's pages and frames, so the site offers
no WebMCP tools to any assistant. No request is blocked, redirected or read.

### Host permission: `<all_urls>`

Any page can offer WebMCP tools, so the firewall's content scripts must be in place before page
scripts run, on every site and in every frame. They wrap the page's tool registration and send each
tool call to the extension for a decision. They act only on WebMCP tools, declarative tool forms,
and what a tool does while it runs. To do so they also watch or wrap a few other browser functions
on every page: form submission, shadow roots, frame and window access, error stacks, and the network
and storage functions a tool could use while it runs. From the network and storage functions they
note only whether a read-only tool wrote or sent something, not what; from tool forms, the tool's
name, description and field names (not the values in the fields) and whether the form is hidden;
from error stacks, the address of the script that added a tool or made a call. They also remove text
aimed at AI assistants from tool descriptions. Before the assistant receives a tool's output, the
extension can mark it as untrusted (at the Balanced protection level) or remove such text from it
(at Strict), and when Trap tools are on it can add a short reference line. A page's
own use of these functions goes on as before; the few known differences are listed in the project's
limits. When Trap tools are on, the scripts add two trap tools (fake tools) to each top page.
Nothing is sent off the computer.

## Remote code

No. Every script is in the package; the extension loads no remote code and evaluates no strings as code.

## Data use

### Data collected

Answer: none of the categories. The extension collects no user data: nothing it handles is sent off
the computer, to the developer or to anyone else. There is no analytics, no account and no server.

What it handles on the computer only, so that the owner can judge each category against the store's
definitions:

| Store category (verify the names on the store) | What the extension handles, on this computer only |
|---|---|
| Personally identifiable information | Not looked for. A tool's arguments and outputs, which the extension reads and keeps in the local log, can hold a name or an address if a page or an assistant puts one there. |
| Health information | Not looked for. A tool's arguments and outputs, kept in the local log, can hold it if a page or an assistant puts it there. |
| Financial and payment information | Not looked for. A tool's arguments and outputs, kept in the local log, can hold it (for example an amount or an account number in a payment tool's arguments). |
| Authentication information | Not looked for. A tool's arguments and outputs, kept in the local log, can hold a password or a code if a page or an assistant puts one there. |
| Personal communications | Not looked for. A tool's arguments and outputs, kept in the local log, can hold a message if a page or an assistant puts one there. |
| Location | Not looked for. The extension does not ask Chrome for the device's location. |
| Web history | The local log records the sites (scheme, host and port) where tools were registered or called. No list of visited pages is kept. |
| User activity | The local log records the person's answers in approval windows and their changes to settings (field names only). |
| Website content | Tool names, descriptions, input schemas, arguments and outputs, and the addresses of the scripts that added tools, are read to decide and are kept in the local log and saved scans. |

If the store counts data handled only on the computer as collected, tick "Website content", "Web
history" and "User activity", and also "Personally identifiable information", "Health information", "Financial and payment
information", "Authentication information" and "Personal communications", because tool arguments
and outputs can hold them. Then answer that the data is not sold, not transferred and used only for the single
purpose. That is a decision for the owner (see [CHECKLIST.md](CHECKLIST.md)).

### Certifications

Tick all three:

- I do not sell or transfer user data to third parties, outside of the approved use cases.
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose.
- I do not use or transfer user data to determine creditworthiness or for lending purposes.

(Wording as remembered from the store; verify it on the Privacy practices tab.)

## Privacy policy

Privacy policy URL: https://github.com/EdoardoRoba/webmcp-firewall/blob/main/PRIVACY.md (the address of [PRIVACY.md](../../PRIVACY.md)
on the public repository).
