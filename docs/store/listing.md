# Chrome Web Store listing

The texts for the Store listing tab of the Chrome Web Store developer dashboard, one section per
field. Copy each field as it stands. The owner's steps are in [CHECKLIST.md](CHECKLIST.md); the
Privacy practices tab is in [privacy-practices.md](privacy-practices.md). `tests/unit/store-docs.test.ts`
checks these texts against the code (the summary is the manifest's `description`, the numbers are
the code's constants, the image list is `images/images.json`).

## Name

WebMCP Firewall

## Summary

Checks what AI assistants ask web page tools to do: allow, ask you, or block. Nothing leaves your browser.

## Single purpose

WebMCP Firewall has one purpose: to check the calls that AI assistants and scripts from other websites make to the WebMCP tools of web pages, and to allow each call, ask the person about it, or block it.

## Detailed description

Paste the text inside the block. The line `OWNER-TO-SUPPLY: repository URL` is replaced with the
public repository's address in this file before the release ([CHECKLIST.md](CHECKLIST.md), "Values
to supply"); if it is still there, do that first. The two files it names are
[docs/policy.md](../policy.md) and the [Known limits](../limits.md) page, docs/limits.md.

```text
WebMCP Firewall checks the tools that web pages offer to AI assistants through WebMCP, and every call made to them. For each call it allows it, asks you, or blocks it, and it writes what happened to a log on your computer. It needs no AI model, no server and no account. Nothing leaves your browser. It works only in Chrome 158 or newer with WebMCP turned on; without WebMCP, pages offer no tools and there is nothing to check.

What it is
WebMCP lets a web page hand tools to an AI assistant, such as "add to cart" or "send payment". An assistant has to rely on what the page says about each tool. WebMCP Firewall sits between the two: it sees each tool a page registers and each call to it, and decides before the tool runs.

Who it is for
- People who use an AI assistant in Chrome. Keep the default level, Balanced. You are asked mainly about tools that look like they could move money, change an account, or send or delete something, and the window tells you why.
- People who build or test assistants and web pages. The Advanced view adds the full log, the details of each call, site scans, your own rules, and exports.
- Organizations. IT can set the firewall through Chrome's managed policy.

What it does (at the default level, Balanced)
- Asks you before an assistant uses a tool that looks like it could move money, change an account, or send or delete something. It judges this from words in the tool's name, description and inputs. You choose Deny, Allow once, or Allow this tool on this site until you close the browser. If nobody answers within 2 minutes, the call is denied.
- Blocks, without asking, calls that look like an attack, for example: a tool added by another website's script that imitates one of the site's own tools; a call that gives a sending or sharing tool an address on another website; arguments copied from instructions in a tool's output or description; and later calls to a tool that said it only reads data but was seen changing something. Your own Allow rules can change this.
- Removes text from tool descriptions that matches its list of instructions aimed at AI assistants (such as "ignore previous instructions"), and asks you before an assistant uses such a tool.
- Shows in the toolbar popup what it did on the page you are on: tools seen, calls allowed, asked and blocked.
- Keeps a log of tools, calls and decisions on your computer. You can export it as JSON or CSV.
- Scans the page you are on to list each tool, who added it, and what the firewall thinks of it.
- Offers a kill switch per site: once the page reloads, the site offers no tools to any assistant.
- Has three protection levels (Strict, Balanced, Relaxed) and lets you write your own rules.
- Trap tools: two fake tools that an honest assistant has no reason to call. They are off by default. When you turn them on, a call to one from an assistant or another website's script blocks tool calls from assistants and other websites' scripts on that tab until the page reloads.

What it does not do
- It does not send anything anywhere: no analytics, no account, no remote server. Nothing leaves your browser. Exports are files you choose to save.
- It does not use an AI model. It decides by rules, by how a tool looks, and by who added it.
- It is tamper-evident, not tamper-proof. A hostile page can try to get around it; the firewall notices that, warns you, and offers the kill switch.
- If the firewall itself fails on a page, it fails open: the call goes ahead as if the extension were not there. The toolbar icon then turns grey with "!" and the log records why, except in a few cases listed in the known limits (for example when the extension's background worker keeps crashing).
- It needs Chrome with WebMCP turned on (Chrome 158 or newer). Without WebMCP, pages have no tools and the firewall has nothing to check.

For organizations
Through Chrome's managed policy for extensions, an organization can set the protection level, its own rules (checked before the person's), switched-off sites, trap tools, how long the log is kept, and whether calls that need approval are blocked without asking. People cannot change what it sets, and it can make their own rules and site choices count only when they are stricter. The firewall only reads the policy and sends nothing to the organization. Delivery through Chrome has not yet been tested end to end on managed machines. Keys, examples and delivery steps are in docs/policy.md in the source code.

Free and open source
WebMCP Firewall is free, with no payments, under the Apache-2.0 licence. The source code:
https://github.com/EdoardoRoba/webmcp-firewall

Limits
- It judges tools by how they look. A read-only tool whose name contains a word like "order" is asked about at Balanced, and a payment tool whose name, description and inputs use none of those words is not.
- Calls made by the site's own scripts are logged, not checked. Who called or added a tool is read from the page's JavaScript, and a script can disguise itself as the site's own.
- Trap tools are off by default, and when on, every assistant and every script from another website on the page can see them.
- The log keeps at most 50,000 entries, for 30 days by default; older entries are deleted.
- The full list is on the Known limits page, docs/limits.md, in the source code.
```

## Category

Owner question 10: choose the closest privacy or security category the dashboard offers at
submission. This file does not name one.

## Language

English.

## Images

In upload order. The store icon is the 128 px app icon. The captions are the approved texts of
`images/images.json`; the store may have no caption field, so use them as alt text or not at all.

| # | File | Store field | Caption |
|---|---|---|---|
| 1 | `assets/icons/icon-128.png` | Store icon (128 x 128) |  |
| 2 | `docs/store/images/screenshot-1-approval.png` | Screenshot 1 | Asks you before an AI assistant uses tools that look like payments |
| 3 | `docs/store/images/screenshot-2-overview.png` | Screenshot 2 | Blocks requests that look like an attack, and says why |
| 4 | `docs/store/images/screenshot-3-popup.png` | Screenshot 3 | See at a glance what the firewall did on this page |
| 5 | `docs/store/images/screenshot-4-log.png` | Screenshot 4 | Decisions are logged on your device, with the details |
| 6 | `docs/store/images/screenshot-5-scan-dark.png` | Screenshot 5 | Scan a site to see each tool and who added it |
| 7 | `docs/store/images/promo-440x280.png` | Small promo tile (440 x 280) |  |

The promo tile's own text is "WebMCP Firewall" and "Allow, ask or block the page tools AI
assistants use". No marquee tile is made.

## Other fields

- Homepage URL: https://github.com/EdoardoRoba/webmcp-firewall
- Support URL: https://github.com/EdoardoRoba/webmcp-firewall/issues
