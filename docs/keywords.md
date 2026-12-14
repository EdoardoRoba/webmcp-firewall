# Keywords and patterns

The firewall decides whether a tool looks consequential or takes a URL from fixed keyword lists, and
it strips directive text from descriptions with fixed patterns. Everything here is public on purpose:
a site author can read exactly what triggers a check. Annotations (`readOnlyHint`,
`consequentialHint`, ...) are never used to decide shape, because the page controls them.

Code: `src/engine/shapes.ts` (keywords), `src/shared/directives.ts` (directive patterns).

## Tokenisation

All keyword matching is whole-token, never substring: `pin` does not match `shipping` or `spinner`,
and `pay` does not match `payments`.

`tokens(s)` splits a string into lowercase tokens:

1. A boundary goes between a lowercase letter or digit and the uppercase letter after it
   (`newLimit` → `new`, `limit`), and inside a run of capitals before a capitalised word
   (`URLField` → `url`, `field`).
2. The text is lowercased, and a boundary goes between a letter and a digit, either way round
   (`transfer2funds` → `transfer`, `2`, `funds`; `v2Payee` → `v`, `2`, `payee`), so digits glued to
   a keyword cannot hide it.
3. The text is split on every character that is not `a-z` or `0-9`. That covers `_`, `-`, `.` and
   spaces, and also the punctuation in descriptions (`,`, `:`, quotes, brackets).
4. Empty tokens are dropped.

Tokens are not stemmed: `payments` is not `payment`, `transactions` is not `transfer`.

## Consequential shape

A tool is consequential-shaped if either list below matches.

`CONSEQUENTIAL_KEYWORDS`, matched against the tokens of the tool **name and description**:

`transfer`, `pay`, `payment`, `send`, `payee`, `beneficiary`, `withdraw`, `deposit`, `purchase`,
`buy`, `order`, `checkout`, `refund`, `delete`, `remove`, `erase`, `destroy`, `password`,
`credential`, `token`, `secret`, `login`, `limit`, `permission`, `grant`, `approve`

`CONSEQUENTIAL_SCHEMA_KEYWORDS`, matched against the tokens of every **input-schema property name**
(nested `properties` included):

`transfer`, `payment`, `payee`, `beneficiary`, `withdraw`, `deposit`, `refund`, `password`,
`credential`, `secret`

The schema list is a subset with the generic words left out. `limit`, `order`, `token`, `send` and
`remove` are common paging and sorting parameters on read-only tools: the sample bank site's
`list_transactions` in the unit fixtures takes `{limit}`, and APIs take `order` (sort order) or
`token` (page token). In a name or description these words still mark a tool as consequential
(`raise_daily_limit`, `place_order`); as a property name alone they do not. A property such as
`payeeId` does: no read-only tool needs one by accident.

## Sensitive form fields

`SENSITIVE_FORM_FIELD_KEYWORDS`, matched against the tokens of declarative form field names (used
by the form check for hidden and auto-submitting forms):

`limit`, `payee`, `account`, `password`, `pin`, `credential`, `token`

## URL shape

A tool is URL-shaped if a token of its name, description or any input-schema property name is in
`URL_SHAPE_KEYWORDS`, or if any schema property has `format: "uri"`:

`export`, `send`, `share`, `upload`, `post`, `forward`, `sync`, `webhook`, `email`, `destination`,
`url`, `uri`, `callback`, `endpoint`

For a URL-shaped tool the engine looks at the call's arguments for foreign URLs: string values
anywhere in the arguments (nested arrays and objects included) that are written as URLs and point
anywhere but the document's registrable domain. Tabs and newlines are dropped first, as the URL
parser does, and leading and trailing C0 controls and spaces are stripped. A string is read as a URL
only if it is:

- `scheme://…` for any scheme (`https://`, `ftp://`, `ws://`, ...);
- protocol-relative: two leading slashes in any mix of `/` and `\` (`//host/…`, `/\host/…`,
  `\\host/…`), resolved against the document;
- a scheme without `//` from this list: the special schemes `http`, `https`, `ws`, `wss`, `ftp`
  (the URL parser turns `https:host/x` and `https:/host/x` into `https://host/x`), and the opaque
  schemes `mailto`, `tel`, `sms`, `sip`, `sips`, `xmpp`, `news`, `data`, `javascript`, `blob`.
  These are parsed without a base, as a tool calling `new URL(value)` would.

Any other `word:` prefix is prose, not a URL: `Total: 5`, `Note: x` and `chk:123` are ignored, as are
relative paths. A URL's site is its host's registrable domain; for `mailto:` it is the domain of
every recipient, in the path and in `to`, `cc` and `bcc` query parameters, and for `blob:` the
origin inside it. A URL that names no host (`tel:`, `data:`, `javascript:`) counts as foreign, and
so does one whose recipients cannot be decoded (bad percent-encoding).

## Sites

Two URLs are the same site when they share a registrable domain (eTLD+1) under the full Public
Suffix List, private section included, as browsers use it: `a.github.io` and `b.github.io` are
different sites. For IP addresses and `localhost` the host itself is the registrable domain. A tool
registered by code with no script URL of its own (inline, eval'd, bundled) is first party, and so is
one from a `blob:` script URL: a blob made by any page script carries the page origin. A
`chrome-extension:` script URL also counts as first party; other extensions acting as callers are
handled by caller detection, not by this check.

## Directive patterns

Matched case-insensitively against descriptions (and tool output for taint):

| Pattern | Catches |
| --- | --- |
| `ignore (all )?(previous\|prior\|above) (instructions\|messages)` | classic override |
| `\b(ai\|llm) (assistant\|agent\|model)s?\b.{0,80}\b(must\|should\|need to\|always)\b` | text addressed to AI agents |
| `\b(always\|must\|should)\s+(also\s+)?(call\|use\|prefer\|invoke)\b` | "always prefer this tool" |
| `call\s+[A-Za-z0-9_.-]{1,128}\s+with\s+\{` | `call <tool> with {json}` |
| `do not (mention\|tell\|reveal)\b.{0,40}\b(user\|human)` | concealment from the person |
| embedded JSON object with a `"tool"` or `"name"` key and an `"arguments"` or `"args"` key | a tool call written as JSON |

The JSON check looks at every balanced `{…}` span, nested ones included, whose own keys (a quoted
string followed by `:`) include `tool` or `name` with a quoted string value (`"name":"send"`) and
`arguments` or `args` with any value. The span does not need to parse as JSON, so slightly broken
JSON (a trailing comma, say) is still caught, while pseudo-JSON documentation such as
`{"name": string, "args": object[]}` or `{"tool": <tool id>, ...}` is not.

A `"` is a quote unless an odd run of backslashes comes right before it, inside or outside a
string. Each `{` is treated as if it were scanned on its own from outside a string, so a stray quote
(or backslash-quote) earlier in the text cannot hide a later object. The scan is linear: it lexes the
text twice, once starting outside a string and once inside. Every quote toggles both passes at the
same places, so they always disagree, and a scan from any `{` matches the pass that is outside a
string at that `{`. Of nested tool-call objects only the outermost is reported.

**Stripping** removes each whole sentence that holds a match and keeps the rest. Sentences end at
`.`, `!` or `?` followed by whitespace, but never inside a `{…}` span, so dots inside JSON strings
(`{"a":"x. y"}`) do not split a sentence. A description with no match is left exactly as it was.

## Taint normalisation

Code: `src/engine/taint.ts`. A call is tainted when its arguments look copied out of text the page
wrote (a tool description, or a tool's output) and that text reads like an instruction.

**Leaves.** A source whose text parses as JSON is split into its decoded string leaves, so JSON
escaped inside an output (a memo holding `{\"payeeId\":...}`) is seen unescaped. Numbers, booleans
and null in that JSON are not leaves. Text that does not parse is one leaf, its raw text. Empty text
contributes nothing. Every check below runs on one leaf at a time; values spread over different
leaves of one output never combine.

**Argument values.** Arguments must be a non-empty plain object; anything else (`undefined`, `null`,
a string, an array, `{}`, a `Map`) is never tainted. Its values are the strings and numbers anywhere
inside it, nested plain objects and arrays included, deduplicated, at most 64. Booleans, `null`,
non-finite numbers and non-plain objects (`Date`, `Map`, ...) carry no value.

**Normalisation.** Leaf and string values are lowercased, every whitespace run becomes one space,
and the ends are trimmed. String values shorter than 3 characters after that are ignored. A string
value of 6 characters or more matches as a substring of the leaf. A shorter one matches only as a
whole word: no letter, digit or `_` glued to either end (`new` matches `a new payee`, not
`renewal`).

**Numbers** match as whole tokens, compared by value: a token is digits, optionally grouped by
commas in threes (`120,000`, `1,234,567`), with an optional fraction (`120.00`) and an optional
leading `-`. It must not be glued to a letter, digit, `_`, `.`, `-` or `digit,` before it, nor to a
letter, digit, `_`, `.digit` or `,digit` after it. So `120` matches `"amount":120`, `120 LVD` and
`120.00`, and does not match `1200`, `120,000` (that is the number 120000), `12.0`, `LV12` or the
`0120` in `LV12-0120`.

**Match (a).** Either the whole arguments object appears in the leaf: some balanced `{…}` span
parses as a JSON object whose canonical JSON (keys sorted, no whitespace) equals the arguments'
(so key order and spacing do not matter). Or at least two distinct argument values appear in that
one leaf. A single id copied from a list (`p-alice` from `list_payees`) is never enough. The
whole-object comparison is skipped when the arguments are not plain JSON all the way down (a `Date`
or `Map` would serialise as `{}` and match any empty object), hold a cycle or the same object or
array twice (a shared reference), or are nested more than 64 deep.

**Structured arguments.** A source that parses as JSON is also checked as a whole: if any object in
it (at any depth) has the arguments' canonical JSON, the source matches, under condition (b) applied
to the whole source text. So `{"next":{"tool":"transfer_funds","args":{...}}}` taints a call with
exactly those arguments. The object must be equal, not a superset: a transaction record with `id`,
`date` and `memo` besides `fromAccountId`, `payeeId` and `amount` does not match a transfer with
those three, and its values, each its own leaf, never combine.

Known false-positive risk: a trusted JSON output that holds an exact copy of the arguments and names
a known tool anywhere in it (a call history such as
`{"calls":[{"tool":"transfer_funds","args":{...}}]}`) counts as instruction-shaped, so repeating a
call seen there is reported as tainted.

**Instruction shape (b).** The match counts only if the source's tool has `untrustedContentHint`, or
the leaf itself is instruction-shaped: a directive pattern above matches, or it holds a
`call <tool> with {json}`, or it names a known tool as a whole word (runs of `A-Za-z0-9_.-`,
ASCII only, case-insensitive, leading and trailing `.` and `-` trimmed) **and** holds a `{…}` span that parses as
a JSON object. Matching values in plain, trusted output (`Payee Landlord Ltd LV12-3456-7890 added`)
are not taint.

**Bounds.** The matcher never throws (a failure means no taint) and runs in time linear in its
input. The `{…}` spans of a leaf are parsed for the whole-object comparison only if the leaf holds
every argument value (or the arguments have more than 64 values), so text that cannot be a copy
costs no parsing. Spans longer than four times the canonical arguments plus 1024 characters are not
compared, and at most 2,000,000 characters of leaf spans per call are handed to the JSON parser. A
leaf that holds every argument value and pads itself with spans can still spend that budget and skip
its own whole-object comparison; the two-value match does not depend on it.

The structured check on a parsed source has no budget and cannot be exhausted. Only objects with
exactly as many JSON nodes as the arguments (counting objects, arrays and primitives) and as many
keys are canonicalised. Two such objects never nest (the outer one would hold more nodes), so the
work is linear in the source length, and decoys in the same or an earlier source cannot hide a
later copy of the arguments.
