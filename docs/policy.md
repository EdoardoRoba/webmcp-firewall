# Organization policy for WebMCP Firewall

This page is for administrators who manage Chrome for other people, and for anyone who wants to
know what a managed browser would do with this extension.

An organization can set the firewall's protection level, add its own Allow, Ask and Block rules,
switch off WebMCP tools on named sites, turn trap tools on or off, set how long the log is kept,
block every call that would need approval, and stop the person's own rules and site choices from
loosening anything. It does this through Chrome's managed policy for extensions, which the
extension reads from `chrome.storage.managed`; nothing is sent anywhere, and the extension has no
server. The policy cannot stop a person who may load their own copy of the extension or open its
developer tools, it does not apply to the site's own page scripts (their calls are only logged),
and it does not install or pin the extension: other Chrome policies do that (see
[What the policy does not protect against](#what-the-policy-does-not-protect-against)).

Real delivery of a policy by Chrome has not been tested end to end by this project on any platform
yet. See [What has been tested](#what-has-been-tested) before you rely on it.

## What an organization can set

The policy has seven keys. Key names are case sensitive. The dashboard label is what the person
sees in the dashboard (Advanced, Policy). A key the policy leaves out is "Not set": the person's
own setting applies.

| Policy key | Dashboard label | JSON type | Accepted values and limits | Effect | What the person sees |
| --- | --- | --- | --- | --- | --- |
| `preset` | Protection level | string | `relaxed`, `balanced` or `strict`, in lower case | The protection level for every site. | The Protection level choice in Overview is greyed and says "Set by your organization". |
| `rules` | Rules | string | The text of a rules v1 file, at most 1,048,576 characters, at most 1,000 rules (see [Rules in a policy](#rules-in-a-policy)) | The organization's rules are checked before the person's rules and before the protection level. A rule's note is told to the caller; an Allow rule overrides the protection level. | A read-only list "Rules set by your organization" in Rules. No control is locked by this key alone. |
| `greyCaseAction` | Calls that need approval | string | `ask` or `deny`, in lower case | `ask`: a call that needs approval opens an approval window (the usual behavior). `deny`: it is blocked without a window. | Policy shows "Asked" or "Blocked, without asking". A blocked call's reason in the log is "your organization blocks calls that would need approval". |
| `decoys` | Trap tools | boolean | `true` or `false` | Turns trap tools (decoys) on or off. | The Trap tools control in Settings is greyed and says "Set by your organization". |
| `logRetentionDays` | Keep the log for (days) | integer | A whole number from 1 to 365 | How many days the log keeps its entries. Older entries are deleted. | The log retention control in Settings is greyed and says "Set by your organization". |
| `killSwitchSites` | Kill switch on for | array of strings | At most 1,000 hosts, each at most 253 characters (see [Kill-switch sites](#kill-switch-sites)) | Switches off every WebMCP tool on these hosts and their subdomains, on every port. If this key is missing while the policy sets other keys, the sites already switched off stay off; `[]` switches them back on. | The kill switch for such a site, in the popup and in Sites, shows as on, is greyed and says "Set by your organization". |
| `disableUserOverride` | Your own rules and site choices | boolean | `true` or `false` | `true`: the person's own rules, site choices and remembered allows can only make a call stricter (see [When the person's own choices are turned off](#when-the-persons-own-choices-are-turned-off)). | The rule editor, rules import and the "For this site" choices are greyed and say "Set by your organization". Policy shows "Locked; yours are used only where they make the firewall stricter" (or "Apply as usual" for `false`). |

The extension's schema for these keys is [`schemas/managed_schema.json`](../schemas/managed_schema.json).
It declares the JSON types only. The values are checked by the extension, as described under
[When the policy is broken](#when-the-policy-is-broken). Any other key is ignored.

## A complete example

This policy sets every key. It is the value an administrator gives Chrome for the extension, in
the form Linux, macOS and Windows use (the Google Admin console wraps each value, see
[Google Admin console](#google-admin-console)).

<!-- docs-test: complete policy -->
```json
{
  "preset": "strict",
  "rules": "{\"format\":\"webmcp-firewall.rules\",\"version\":1,\"rules\":[{\"site\":\"*.example.test\",\"tool\":\"delete_*\",\"action\":\"block\",\"note\":\"deleting is not allowed on company sites\"},{\"site\":\"wiki.example.test\",\"tool\":\"search_pages\",\"action\":\"allow\"}]}",
  "greyCaseAction": "ask",
  "decoys": true,
  "logRetentionDays": 90,
  "killSwitchSites": ["games.example.test", "192.0.2.1"],
  "disableUserOverride": true
}
```

In words: the Strict protection level; two organization rules (block any tool whose name starts
with `delete_` on every subdomain of `example.test`, and allow `search_pages` on
`wiki.example.test`); calls that need approval still ask; trap tools on; the log kept for 90 days;
tools switched off on `games.example.test` (and its subdomains) and on `192.0.2.1`; and the
person's own choices can only make calls stricter.

## Two smaller examples

A policy may set any number of keys. Block every call that would need approval, without asking:

```json
{ "greyCaseAction": "deny" }
```

Switch off WebMCP tools on two hosts and their subdomains:

```json
{ "killSwitchSites": ["example.test", "xn--bcher-kva.example.test"] }
```

## Rules in a policy

The value of `rules` is a string that holds a whole rules v1 document as JSON text, at most
1,048,576 characters long. It is the same text as a rules file exported from the dashboard
(Advanced, Import and export), so one way to write it is to build the rules in the Rules section of
a test browser, export them, and use the file's text. The format is described by
[`schemas/rules.v1.schema.json`](../schemas/rules.v1.schema.json).

This is the rules document of the complete example, as a person would read it:

<!-- docs-test: rules document -->
```json
{
  "format": "webmcp-firewall.rules",
  "version": 1,
  "rules": [
    {
      "site": "*.example.test",
      "tool": "delete_*",
      "action": "block",
      "note": "deleting is not allowed on company sites"
    },
    {
      "site": "wiki.example.test",
      "tool": "search_pages",
      "action": "allow"
    }
  ]
}
```

And this is the same document as the string an administrator pastes as the value of `rules`: every
`"` inside it is written `\"`, and the whole is one JSON string.

```text
"{\"format\":\"webmcp-firewall.rules\",\"version\":1,\"rules\":[{\"site\":\"*.example.test\",\"tool\":\"delete_*\",\"action\":\"block\",\"note\":\"deleting is not allowed on company sites\"},{\"site\":\"wiki.example.test\",\"tool\":\"search_pages\",\"action\":\"allow\"}]}"
```

To turn a rules file into that string, `jq -Rs . rules.json` prints the file's whole text as one
JSON string. In a macOS property list the value is an ordinary `<string>`, so the quotes need no
`\` there (only `&` and `<` would need escaping in XML, and rules rarely contain them). In a
Windows `.reg` file every `"` is written `\"` and every `\` is written `\\`.

Why a string and not a JSON object: Chrome's schema for extension policy has no type for "any JSON
value", which rule conditions such as `eq` and `in` need. With an object schema, Chrome would also
leave out keys the schema does not declare, such as a rule's `when` conditions, without saying so.
An Allow rule that lost its conditions would allow more than the administrator wrote. As a string,
the rules reach the extension exactly as written, and the extension checks them with the same
validator as the person's own rules.

How organization rules work:

- Each rule has a `site` and a `tool` (globs: `*` is any run of characters, `?` one character,
  matched without regard to case), an `action` (`allow`, `ask` or `block`), optional `when`
  conditions on the call's arguments (`eq`, `ne`, `gt`, `gte`, `lt`, `lte`, `in`, `notIn`, `glob`)
  and an optional `note`.
- A site is written as its host, with `:port` when the port is not the usual one for the scheme:
  `example.test`, `localhost:5190`. `*.example.test` matches the subdomains of `example.test` but
  not `example.test` itself.
- The first matching organization rule decides. When one matches, the person's rules are not used,
  so a person's rule can never tighten or loosen an organization rule. Organization rules come
  before the protection level and before the person's choice for the site. One exception: when an
  organization rule says `ask` and `disableUserOverride` is not `true`, an earlier "Allow this tool
  on this site" of the browser session answers that ask.
- An Allow rule lets a call through even when the protection level would block it. Only a called
  trap tool (which blocks the tab) and a call whose input could not be read in full (which asks, or
  is blocked under `greyCaseAction: "deny"`) are still stopped. Write Allow rules narrowly.
- A rule's `note` is the reason the firewall gives for its decision: the assistant or script that
  made the call is told it, and it is logged. Do not put anything private in a note.
- Limits (the same as for the person's rules; the text and rule count are in the table above): each
  site, tool, note, glob and argument name at most 1,000 characters; at most 20 argument conditions
  per rule; at most 100 items in an `in` or `notIn` list; each compared value at most 1,000
  characters as JSON.
- Rules do not apply to the site's own page scripts: their calls are only logged.

## Find the extension id

Every delivery method needs the extension's id, 32 letters from `a` to `p`. This page writes it as
`<extension-id>`, and its example files use the made-up id `abcdefghijklmnopabcdefghijklmnop`:
replace it with the real one.

1. Open `chrome://extensions` on a browser that has the extension.
2. Turn on Developer mode (top right).
3. The extension's card shows "ID".

The firewall is not yet published in the Chrome Web Store, so there is no fixed public id yet. A
copy loaded with "Load unpacked" gets an id that follows the folder it was loaded from, so the same
build loaded from another folder has another id. Use the id that `chrome://extensions` shows on the
machine you manage.

## Google Admin console

**Not tested end to end.** This project has not yet delivered a policy through the Google Admin
console: that needs the published extension (milestone 4). The steps below follow Google's
documentation and are unverified for this extension.

1. In the Admin console, open the settings for apps and extensions of the users or browsers you
   manage, and select the organizational unit. The menu names change from time to time: see
   Google's [App and extension policies](https://support.google.com/chrome/a/answer/7666985) page
   for the current path (unverified for this extension).
2. Add the extension by its id (or select it if it is already listed).
3. Paste the policy into the extension's "Policy for extensions" field. In this field each key's
   value is wrapped in an object with the key `Value` (unverified):

```json
{
  "preset": { "Value": "strict" },
  "rules": { "Value": "{\"format\":\"webmcp-firewall.rules\",\"version\":1,\"rules\":[{\"site\":\"*.example.test\",\"tool\":\"delete_*\",\"action\":\"block\"}]}" },
  "greyCaseAction": { "Value": "ask" },
  "decoys": { "Value": true },
  "logRetentionDays": { "Value": 90 },
  "killSwitchSites": { "Value": ["games.example.test"] },
  "disableUserOverride": { "Value": true }
}
```

4. Save. Chrome applies a cloud policy when it next fetches policy, which can be a while after the
   browser starts. Then [check it worked](#check-it-worked).

## macOS

**Not tested end to end.** This project has not delivered a policy to Chrome on macOS: the project's
rules forbid changing a machine's real managed preferences, so nothing here has been tried. The
domain and file below follow Chromium's documentation and are unverified for this extension.

Chrome reads an extension's policy on macOS from the managed preferences domain
`com.google.Chrome.extensions.<extension-id>` (Chromium: `org.chromium.Chromium.extensions.<extension-id>`).
Install the values through a configuration profile, with your device management tool's custom
settings payload for that domain. The keys and values, as a property list:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>preset</key>
  <string>strict</string>
  <key>rules</key>
  <string>{"format":"webmcp-firewall.rules","version":1,"rules":[{"site":"*.example.test","tool":"delete_*","action":"block"}]}</string>
  <key>greyCaseAction</key>
  <string>ask</string>
  <key>decoys</key>
  <true/>
  <key>logRetentionDays</key>
  <integer>90</integer>
  <key>killSwitchSites</key>
  <array>
    <string>games.example.test</string>
  </array>
  <key>disableUserOverride</key>
  <true/>
</dict>
</plist>
```

How a profile wraps these keys depends on the tool that builds it: see Google's
[Set Chrome app and extension policies (Mac)](https://support.google.com/chrome/a/answer/7517624)
and Chromium's
[Configuring policy for extensions](https://www.chromium.org/administrators/configuring-policy-for-extensions/)
(unverified for this extension).

A quick test on a test machine, unverified:
`defaults write com.google.Chrome.extensions.<extension-id> preset -string strict`. Chrome applies
only values that macOS marks as managed, so a value written this way may not count as policy at
all. If `chrome://policy` does not list it, use a configuration profile. Both ways change Chrome
for every Chrome profile of that macOS user, and a configuration profile can apply to every user of
the device: use a test machine or a test account.

## Windows

**Not tested end to end.** This project has not delivered a policy to Chrome on Windows. The
registry layout below follows Chromium's documentation and is unverified for this extension.

Chrome reads an extension's policy from the registry key
`HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Google\Chrome\3rdparty\extensions\<extension-id>\policy`
(Chromium: `...\Policies\Chromium\...`; Chromium's documentation says `HKEY_CURRENT_USER` works
too). Strings are `REG_SZ` values; booleans (`1` for true, `0` for false) and the day count are
`REG_DWORD` values; the list `killSwitchSites` is a subkey whose values are named `1`, `2`, and so
on. The value types for booleans and numbers are unverified. An example `.reg` file:

```reg
Windows Registry Editor Version 5.00

[HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Google\Chrome\3rdparty\extensions\abcdefghijklmnopabcdefghijklmnop\policy]
"preset"="strict"
"rules"="{\"format\":\"webmcp-firewall.rules\",\"version\":1,\"rules\":[{\"site\":\"*.example.test\",\"tool\":\"delete_*\",\"action\":\"block\"}]}"
"greyCaseAction"="ask"
"decoys"=dword:00000001
"logRetentionDays"=dword:0000005a
"disableUserOverride"=dword:00000001

[HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Google\Chrome\3rdparty\extensions\abcdefghijklmnopabcdefghijklmnop\policy\killSwitchSites]
"1"="games.example.test"
"2"="192.0.2.1"
```

`dword:0000005a` is 90 in hexadecimal. To deliver the same values through Group Policy, push these
registry values (for example with Group Policy Preferences); there is no template for this
extension's policy. Chrome may accept fewer policies on a Windows machine that is not joined to a
domain or enrolled in device management: check Google's
[Set Chrome app and extension policies (Windows)](https://support.google.com/chrome/a/answer/7532015)
and Chromium's
[Configuring policy for extensions](https://www.chromium.org/administrators/configuring-policy-for-extensions/)
for your setup (unverified for this extension).

## Linux

**Not tested end to end.** This project has an optional Linux browser test that delivers a policy
file to a real Chrome inside a sandbox, but it has never been run. The path and shape below follow
Chromium's documentation and are unverified for this extension.

Chrome reads policy files from `/etc/opt/chrome/policies/managed/` (Chromium:
`/etc/chromium/policies/managed/`). Create a file there, for example
`/etc/opt/chrome/policies/managed/webmcp-firewall.json`, that holds the extension's policy under
`3rdparty`, `extensions` and the extension id:

<!-- docs-test: linux file -->
```json
{
  "3rdparty": {
    "extensions": {
      "abcdefghijklmnopabcdefghijklmnop": {
        "preset": "strict",
        "rules": "{\"format\":\"webmcp-firewall.rules\",\"version\":1,\"rules\":[{\"site\":\"*.example.test\",\"tool\":\"delete_*\",\"action\":\"block\"}]}",
        "greyCaseAction": "ask",
        "decoys": true,
        "logRetentionDays": 90,
        "killSwitchSites": ["games.example.test", "192.0.2.1"],
        "disableUserOverride": true
      }
    }
  }
}
```

The folder needs administrator rights to write, and the file must be valid JSON. See Google's
[Set Chrome app and extension policies (Linux)](https://support.google.com/chrome/a/answer/7517525)
and Chromium's
[Configuring policy for extensions](https://www.chromium.org/administrators/configuring-policy-for-extensions/).

## Check it worked

On the machine you manage:

1. Open `chrome://policy` and press "Reload policies".
2. Find the section for the extension (WebMCP Firewall, or its id). It should list each key you set,
   with its value, and no error. Chrome shows an error there for a value it refused, for example one
   of the wrong JSON type.
3. Open the firewall's dashboard, switch to Advanced and open Policy. It shows each value the
   firewall read, "Not set" for a key it did not get, any problem under the key it concerns, and
   "Last read" with the time it last read the policy.

If a value you set shows as "Not set" in the dashboard, Chrome did not hand it to the extension:
look for an error on it in `chrome://policy`. The dashboard says the same in the line "For
administrators: If a value you set is shown as Not set here, check chrome://policy for an error on
it."

## When the browser starts

Chrome can hand the policy to the extension a moment after the browser starts; a cloud policy from
the Admin console can arrive much later. Until Chrome has confirmed it, an empty read may only mean
the policy has not arrived yet. A read counts as confirmed when it is a change Chrome reports, a
read that returns at least one policy key, a read in a browser session that already had a non-empty
policy, or a read 60 seconds or more into the browser session. Other sections call this a confirmed
read.

- A browser that has had a policy before waits for the policy at its first decision after each
  start, up to about 2.5 seconds (Chrome answered in about 2 seconds in testing). The page's calls
  wait meanwhile.
- After a full browser restart, if the policy has not been read by then, or the read is empty and
  not confirmed yet, the person's own settings apply, the other checks still run, the icon turns
  grey and the popup says "Some checks are off on this page", with the reason that the
  organization's settings had not been read yet. The notice clears on its own once the read is
  confirmed (when the policy arrives, or about 60 seconds into the browser session), unless
  something else keeps the page grey; reloading or leaving the page also clears it.
- Within one browser session (for example when Chrome restarts the extension's background worker),
  calls also wait up to about 2.5 seconds for the new read. The last valid policy of that session
  is used only if that read is late. A full browser restart clears it.
- A browser getting a policy for the first time waits at most a tenth of a second for the first
  read: until a read returns a policy key, the person's own settings apply, without a notice.
- If a cloud policy takes longer than 60 seconds to arrive and the browser is closed before it
  arrives, the next start treats the browser as never managed until the policy arrives: the
  person's own settings apply meanwhile, without a notice.
- Kill-switch sites are an exception: they stay in force across restarts (see
  [Kill-switch sites](#kill-switch-sites)).

## When the policy changes while the browser runs

Chrome tells the extension when the managed policy changes. The next call is decided with the new
policy, without a restart of the extension or a reload of the page. Open dashboard and popup pages
update. Two things apply only when a page loads:

- trap tools on or off apply when a page next loads;
- kill-switch sites apply when the site's pages reload.

An approval window that was open when the policy changed stays open and says that the policy
changed. If the new policy blocks the call, Allow does not let it run.

## When the policy is broken

Each key is checked on its own. A valid key applies even when another key is broken.

- A key with a value the extension cannot use (`"Strict"` with a capital letter, a rules string
  with a trailing comma, `0` days, a web address in `killSwitchSites`) keeps the last valid value of
  this browser session. After a browser restart there is no earlier value, so the key counts as not
  set and the person's own setting applies. It is never replaced by a looser default on purpose:
  the dashboard and the popup show a notice, and Advanced, Policy shows the problem under the key.
- If Chrome's policy cannot be read at all, or the value is not a set of named values (a JSON
  object), every key keeps its last valid value of this browser session, or is not set when there
  is none, and the dashboard says so once for the whole policy.
- A value of the wrong JSON type (for example the text `"30"` for the number of days, or the text
  `"true"` for a true or false key) is refused by Chrome itself and never reaches the extension. The
  extension then sees the key as not set: the dashboard shows "Not set" with no notice, and no
  earlier value is kept for it (this acts like removing the key). Check `chrome://policy` for an
  error on it. How Chrome treats a wrong-typed item inside the `killSwitchSites` list is unverified.
- A broken `killSwitchSites` list never switches back on a site that the organization already
  switched off. If `killSwitchSites` is missing while the policy sets other keys (for example
  because Chrome dropped a value of the wrong JSON type), the sites already switched off stay off.
  To switch them back on, set `killSwitchSites` to an empty list. If `killSwitchSites` was the only
  key, Chrome dropping it looks like the whole policy being removed, and the sites are switched back
  on: after every change, check chrome://policy for an error.
- The log gets one "Organization policy read" row when what is in force changes, with the keys set
  and the problems (see [The log](#the-log)).
- If the policy in force could not be saved for this browser session, Advanced, Policy says so: it
  is used, but it may be read again later.

## Kill-switch sites

The organization's kill-switch sites are installed as one Chrome rule that adds
`Permissions-Policy: tools=()` to the pages of those hosts, so the pages expose no WebMCP tools at
all. That rule stays installed across browser restarts.

- Entries are host names only: no scheme, port, path, user name or wildcard. Use ASCII: write an
  internationalized name in its punycode form (`xn--...`). Upper case and one trailing dot are
  accepted and stored as lower case without the dot.
- An entry covers its subdomains, on every port: `example.test` also switches off
  `shop.example.test`.
- An IPv4 address (in its usual dotted form, such as `192.0.2.1`) matches that address only. IPv6
  addresses are not accepted.
- An entry such as `com` or `co.uk` (a public suffix) is accepted and covers every site under it.
- Each host is listed once (the limits are in the table under
  [What an organization can set](#what-an-organization-can-set)).
- Hosts the policy adds are switched off at once. A host is taken out of the rule only after a
  confirmed read (see [When the browser starts](#when-the-browser-starts)). A broken list never
  takes hosts out.
- If `killSwitchSites` is missing while the policy sets other keys (for example because Chrome
  dropped a value of the wrong JSON type), the sites already switched off stay off, and Advanced,
  Policy says "These sites are still switched off from an earlier policy. To switch them back on,
  set killSwitchSites to an empty list." If `killSwitchSites` was the only key, Chrome dropping it
  looks like the whole policy being removed, and the sites are switched back on: after every
  change, check chrome://policy for an error.
- To switch every organization site back on while keeping the rest of the policy, set
  `"killSwitchSites": []`. Removing the whole policy also switches them back on.
- If a cloud policy reaches the browser after a read was already confirmed, the sites are
  switched back on from that point until Chrome delivers the policy, and switched off again as soon
  as it does.
- If Chrome refuses the rule, the earlier rule stays, the dashboard and popup say the list could
  not be applied, the log says so once, and the extension tries again at its next sync.
- Changes take effect when the site's pages reload.
- The person cannot switch a host on that the organization covers, nor its subdomains. They can
  still switch off any other host themselves, up to the limit in [Limits](#limits).

## When the person's own choices are turned off

With `disableUserOverride: true`:

- the person's rules and their choices for a site (Don't ask me, Always ask, Block assistants) apply
  only where they make a call stricter: a person's Block or Ask still counts, unless an
  organization rule matches the call; a person's Allow does not;
- earlier "Allow this tool on this site" choices of the browser session are not used, and the
  approval window does not offer "Allow this tool on this site" and says the person is asked each
  time;
- the rule editor, rules import and the site choices are greyed and say "Set by your organization";
- an organization Allow rule cannot be tightened by the person's own rule (this holds without
  `disableUserOverride` too, because the organization's rules come first).

The firewall does not tell the calling assistant or page that the person's choice was set aside;
the log notes it.

## Calls that need approval

With `greyCaseAction: "deny"` every call that would ask the person is blocked without an approval
window. That includes calls an organization rule sets to `ask`, calls a person's Ask rule or site
choice would ask about, and calls whose input could not be read in full. An earlier "Allow this tool
on this site" of the browser session does not answer them either. The reason given and logged is
"your organization blocks calls that would need approval". Calls from the site's own page scripts
are only logged, as always.

With `"ask"`, or with the key not set, such calls open an approval window, unless an earlier
"Allow this tool on this site" of the browser session answers them (this includes an organization
`ask` rule when `disableUserOverride` is not `true`). A window nobody answers denies the call after
2 minutes. Under `"deny"` the dashboard says, beside the protection level and in Sites, that such
calls are blocked instead of asked.

## Sandboxed pages and frames

A document with an opaque origin (a sandboxed page or frame) is treated as its own site: its tools
always get third-party checks, nothing is remembered or allowed for it for the session, and the
person's choice for a site does not apply to it.

- Rules (the organization's and the person's) match a sandboxed document by the site of its address
  when that address is http or https, such as a page served with a CSP `sandbox` header or a
  sandboxed frame loaded from such an address.
- A sandboxed inline frame (`about:srcdoc`, `data:` or `blob:`) has no such address. A rule for its
  parent page's site does not cover it; only rules whose site pattern matches its key (`opaque:`
  and an id), such as `*` or `opaque:*`, do.
- The kill switch applies to the page's host.

## What the person sees and keeps

- A browser that has never had a policy shows nothing about an organization anywhere. A browser
  getting its first policy whose first read fails shows nothing until a read succeeds.
- Under a policy, the popup and the dashboard show a short notice when some or all of the policy
  could not be used. When the read failed and no read has worked yet, Advanced, Policy says "The
  policy has not been read successfully yet." Simple mode lists what the organization sets.
  Advanced, Policy shows each key, its value in plain words, its problems and the time of the last
  read.
- The person's own stored settings are kept. When the policy stops setting a key, the person's own
  value applies again.
- "Reset settings" resets the person's own settings only; it does not change what the organization
  sets, and the confirmation names the settings that stay.
- A browser that once had a policy keeps a note of that until a confirmed read finds no policy and
  the log has its "No policy in force" row. From then on it counts as a browser that never had a
  policy: the Policy section goes (a person on it is moved to Overview), and the first decision
  after a browser start waits at most a tenth of a second for Chrome's first read.

## The log

- One "Organization policy read" row each time what is in force changes (a value, a key set or
  removed, a problem), one per browser session while a policy is in force, and one "No policy in
  force" row once the removal of the policy is confirmed.
- The row names the keys set and the problems found. It does not copy the values or the rules; a
  problem's text may quote a short piece of the policy, such as a key name.
- These rows are kept with the person's own decisions, which pages cannot push out of the log.
- Calls decided by the organization show "Your organization" or "Your organization's rule" as who
  decided.
- The person can export the log, including these rows, the decisions and the reasons (an
  organization rule's `note` included).
- In a browser that has had a policy, the log is pruned at start only after a confirmed read (see
  [When the browser starts](#when-the-browser-starts)), so a policy that arrives late does not lose
  entries to the person's shorter setting first.

## Limits

The limits of each key are in the table under
[What an organization can set](#what-an-organization-can-set). Other limits:

| What | Limit |
| --- | --- |
| Problems reported for one policy | 20 |
| One problem's text | 300 characters |
| The person's own kill switches | 4,990 |

## What the policy does not protect against

The firewall is tamper-evident, not tamper-proof. A policy sets what the extension does; it does
not stop a person who controls the extension.

- A person with Developer mode on `chrome://extensions` can load a modified copy of the extension.
  Block Developer mode with the Chrome policy `ExtensionDeveloperModeSettings` (value `1`: not
  allowed; unverified for this extension).
- A person who can open developer tools on the extension's pages can change its stored data;
  invalid stored settings make the firewall fail open, organization rules and `greyCaseAction`
  included (the kill-switch sites still apply). Force-install the extension and restrict developer
  tools with `DeveloperToolsAvailability` (see Google's
  [Chrome Enterprise policy list](https://chromeenterprise.google/policies/) for its values).
- A person can turn off or remove an extension that was not force-installed. Force-install it with
  `ExtensionSettings` (installation mode `force_installed`) or `ExtensionInstallForcelist`; see
  Google's [App and extension policies](https://support.google.com/chrome/a/answer/7666985).
- Invalid stored settings fail open visibly: the icon turns grey and the page says it is not being
  checked.
- A hostile page can still make the firewall fail open in the ways the README lists under "Known
  limits"; a policy does not change that.
- Calls from the site's own page scripts are only logged.

## What has been tested

Tested:

- By unit tests: reading and checking every key, the fallback to the last valid value, the locks,
  the decisions (organization rules, `greyCaseAction`, `disableUserOverride`), the kill-switch rule
  and the log rows.
- By browser tests in Chrome for Testing 158 on macOS, run locally (not on CI) through a test-only
  entry point that replaces the extension's read of `chrome.storage.managed` (the rest of the
  extension runs as built for tests, including its handling of Chrome's change event):
  - `preset`, `rules`, `greyCaseAction`, `logRetentionDays`, `killSwitchSites` and
    `disableUserOverride` take effect while the browser runs, with no reload of the extension or
    the page, and so does their removal;
  - the locked Protection level and the locked kill switch (in the popup and in Sites) say "Set by
    your organization", and the extension refuses direct writes to them;
  - `greyCaseAction: "deny"` blocks without a window, with the organization's reason in the result
    and in the log;
  - the kill-switch rule holds exactly the policy's hosts (including punycode, `localhost` and
    1,000 hosts in one rule), the site has no tools after a reload, and has them again after the
    policy is removed and the page reloads;
  - a broken key keeps the last valid value of the browser session and shows a notice in the popup
    and the dashboard; the last valid value survives a restart of the background worker;
  - a browser that never had a policy shows nothing about an organization in the popup, every
    dashboard section and an approval window, also with a failed policy read;
  - at start, an empty first read is not taken as delivered, and the log is not pruned before the
    policy arrives (simulated with a worker restart);
  - removing the policy brings back the person's own protection level and log retention.

Not tested:

- Real delivery of a policy by Chrome on any platform: the Google Admin console, a macOS
  configuration profile, the Windows registry or Group Policy, a Linux policy file. The optional
  Linux test that would deliver a real policy file has never been run on any machine.
- The effect on a page of trap tools (`decoys`) set by a policy, in a browser test.
- A full browser restart with a real managed policy, and a cloud policy arriving late (only
  simulated).
- Chrome refusing a value of the wrong JSON type against the schema.
