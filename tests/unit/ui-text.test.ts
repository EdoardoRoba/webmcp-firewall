import { PIN_LIMITS } from '../../src/engine/pins';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { lineDiff } from '../../src/ui/shared/diff';
import { ARG_HEAD_CHARS, ARG_MAX_NODES, ARG_STRING_CHARS, ARG_TAIL_CHARS, ARGS_MAX_CHARS, argsText, cut, findingText, inactiveText, NOT_CHECKING, PARTIAL_HEADLINE, PARTIAL_STATUS, visible, visibleInline } from '../../src/ui/shared/text';
import { NOT_FAIL_OPEN_DETAILS as ENGINE_NOT_FAIL_OPEN } from '../../src/engine/engine';
import { NOT_FAIL_OPEN_DETAILS, PARTIAL_CHECK_DETAILS } from '../../src/shared/constants';
import { CHOICE_LABELS, rowSummary, TYPE_LABELS } from '../../src/ui/dashboard/log-text';
import { SCAN_TEXT } from '../../src/ui/dashboard/ScanView';
import { SITES_TEXT } from '../../src/ui/dashboard/Sites';
import { TRACE_TEXT } from '../../src/ui/dashboard/Trace';
import { KILL_SWITCH_FULL, POPUP_POLICY_NOTICE } from '../../src/ui/popup/Popup';
import { NOT_USED_TEXT, POLICY_NOTICE, USER_OVERRIDE_OFF } from '../../src/ui/dashboard/shell-text';
import { POLICY_TEXT } from '../../src/ui/dashboard/PolicyView';

describe('inactiveText', () => {
  it('keeps the brief\'s status line for a timeout', () => {
    expect(inactiveText('engine-error', 'liar store full').explain).toContain('is full');
    expect(inactiveText('timeout')).toMatchObject({ status: 'Not checking (timeout)', headline: 'Not checking this page', blocking: false });
    // M5: the popup's line (headline) never carries the raw code; the log's (status) does.
    expect(inactiveText('<b>new-reason</b>').headline).toBe('Not checking this page');
    expect(inactiveText('engine-error', 'stale-frame').headline).toBe('Part of this page is reconnecting to the firewall');
    expect(inactiveText('engine-error', 'stale-frame', { failOpen: true }).headline).toBe('Not checking this page');
    expect(inactiveText('engine-error', 'approvals-capped').headline).toBe(inactiveText('engine-error', 'approvals-capped').status);
  });

  it.each([
    ['pins-full', /200 tool versions \(1 MB\) per site, and this site has reached that/],
    ['pins-full-third-party', /^Scripts from other websites may fill at most a quarter of this site's remembered tool versions, so the site's own tools keep room\. The same is true of this site and its subdomains together\. One of those shares is full: some tools those scripts added are not remembered.*The site's own tools are still remembered\. Other checks still run\.$/],
    ['pins-full-domain', /1,000 tool versions \(4 MB\), on at most 100 sites, for a site and its subdomains together/],
    ['pins-full-store', /full for every site \(10,000 versions, 32 MB or 2,000 sites in all\).*Forget versions in Settings/],
  ])('%s: some checks are off, not "not checking", naming the cap that was hit', (detail, sentence) => {
    const t = inactiveText('engine-error', detail);
    expect(t.headline).toBe(PARTIAL_HEADLINE);
    expect(t.status).toBe(PARTIAL_STATUS);
    expect(t.blocking).toBe(false);
    expect(t.explain).toMatch(sentence);
    expect(t.explain).toContain('a later change to them is not noticed');
    expect(t.explain).toContain('Other checks still run.');
  });

  it('pins-full-third-party: "a quarter" is the code\'s share, for a site and for a site with its subdomains (final wave B2)', () => {
    expect(PIN_LIMITS.perSiteThirdParty * 4).toBe(PIN_LIMITS.perSite);
    expect(PIN_LIMITS.perSiteThirdPartyBytes * 4).toBe(PIN_LIMITS.perSiteBytes);
    expect(PIN_LIMITS.perDomainThirdParty * 4).toBe(PIN_LIMITS.perDomainPins);
    expect(PIN_LIMITS.perDomainThirdPartyBytes * 4).toBe(PIN_LIMITS.perDomainBytes);
    // Each sentence of the popup's grey reason is short (the 25-word rule of Simple mode).
    for (const s of inactiveText('engine-error', 'pins-full-third-party').explain.split(/(?<=\.)\s+/)) expect(s.split(/\s+/).length, s).toBeLessThanOrEqual(25);
  });

  it('liar store full: the same partial headline', () => {
    expect(inactiveText('engine-error', 'liar store full')).toMatchObject({ headline: PARTIAL_HEADLINE, status: PARTIAL_STATUS, blocking: false });
  });

  it('a partial detail on a tab that fails open (a hook report can carry any detail) is not trusted', () => {
    for (const d of ['pins-full', 'pins-full-third-party', 'pins-full-domain', 'pins-full-store', 'liar store full']) {
      const t = inactiveText('engine-error', d, { failOpen: true });
      expect(t.headline).toBe(NOT_CHECKING);
      expect(t.status).toBe('Not checking (engine-error)');
      expect(t.explain).toContain(`Detail: ${d}`);
    }
  });

  it('the engine and the UI use one not-fail-open set, which holds the partial details', () => {
    expect(ENGINE_NOT_FAIL_OPEN).toBe(NOT_FAIL_OPEN_DETAILS);
    for (const d of PARTIAL_CHECK_DETAILS) expect(NOT_FAIL_OPEN_DETAILS.has(d)).toBe(true);
    expect([...PARTIAL_CHECK_DETAILS].sort()).toEqual(['liar store full', 'pins-full', 'pins-full-domain', 'pins-full-store', 'pins-full-third-party', 'policy-not-read']);
  });

  it.each(['channel', 'rules', 'hook-error', 'stack-tampered', 'engine-error'])('explains %s', (reason) => {
    const t = inactiveText(reason);
    expect(t.status).toBe(`Not checking (${reason})`);
    expect(t.explain.length).toBeGreaterThan(10);
  });

  it('stale-top: headline and explain say an earlier page sent a late message, not that checking stopped', () => {
    const t = inactiveText('engine-error', 'stale-top');
    expect(t.headline).toBe('An earlier page in this tab is still sending messages');
    expect(t.explain).toBe('An earlier page in this tab sent the firewall a late message, which it ignored. Tool calls on this page are still checked. This clears when this page next uses its tools, or when you reload it.');
    expect(t.explain).not.toContain('on its own');
    expect(t.blocking).toBe(false);
    // A fail-open cause never gets the self-healing wording.
    const failing = inactiveText('engine-error', 'stale-top', { failOpen: true });
    expect(failing.headline).toBe(NOT_CHECKING);
    expect(failing.explain).not.toContain('This clears when');
  });

  it('explains engine-error stale-frame', () => {
    expect(inactiveText('engine-error', 'stale-frame').explain).toMatch(/out of date/);
  });

  it.each(['approvals-cancelled', 'approvals-capped', 'approvals-rate'])('words %s as still blocking, not inactive', (detail) => {
    const t = inactiveText('engine-error', detail);
    expect(t).toMatchObject({ status: 'Too many approval requests on this page; further requests are blocked.', blocking: true });
    expect(t.status).not.toMatch(/Inactive/);
  });

  it('names the form tool for form-raced and form-respondwith', () => {
    expect(inactiveText('hook-error', 'form-raced:pay_form').explain).toMatch(/"pay_form".*before the firewall/);
    expect(inactiveText('hook-error', 'form-respondwith:pay_form').explain).toMatch(/"pay_form"/);
  });

  it('falls back to the raw reason and detail as text', () => {
    const t = inactiveText('<b>new-reason</b>', '<img src=x>');
    expect(t.status).toBe('Not checking (<b>new-reason</b>)');
    expect(t.explain).toContain('<img src=x>');
    expect(inactiveText(undefined).status).toBe('Not checking (unknown)');
  });

  it('I1: with failOpen, neither the blocking nor the stale-frame wording is used', () => {
    const capped = inactiveText('engine-error', 'approvals-capped', { failOpen: true });
    expect(capped).toMatchObject({ status: 'Not checking (engine-error)', blocking: false });
    expect(capped.explain).toContain('run without');
    const stale = inactiveText('hook-error', 'stale-frame', { failOpen: true });
    expect(stale.explain).not.toMatch(/reconnects on its own/);
    expect(inactiveText('timeout', undefined, { failOpen: true }).status).toBe('Not checking (timeout)');
  });

  it('I2: inactive reason and detail show invisible characters as tokens', () => {
    const t = inactiveText(`x${String.fromCodePoint(0x202e)}`, `form-raced:a${String.fromCodePoint(0x200b)}b`);
    expect(t.status).toBe('Not checking (x⟨U+202E⟩)');
    expect(t.explain).toContain('"a⟨U+200B⟩b"');
  });

  it('cuts very long details', () => {
    expect(inactiveText('engine-error', 'z'.repeat(5000)).explain.length).toBeLessThan(800);
  });
});

describe('findingText', () => {
  it('has a sentence for incomplete-input', () => {
    expect(findingText({ kind: 'incomplete-input', reason: 'the arguments could not be read' })).toMatch(/^The firewall could not read all of this call's input\./);
  });

  it('shows the reason for other kinds, the kind when the reason is missing', () => {
    expect(findingText({ kind: 'consequential', reason: 'moves money' })).toBe('moves money');
    expect(findingText({ kind: 'taint', reason: '' })).toBe('taint');
    expect(findingText({ kind: 'taint', reason: 42 } as never)).toBe('taint');
  });

  it('I2: finding reasons show bidi characters as tokens', () => {
    expect(findingText({ kind: 'taint', reason: `copied from ${String.fromCodePoint(0x202e)}x` })).toBe('copied from ⟨U+202E⟩x');
  });
});

describe('Task 15 fix round 1 texts', () => {
  it('has a sentence for canary-echo', () => {
    expect(findingText({ kind: 'canary-echo', reason: 'x' })).toBe('It repeats a marker the firewall put in an earlier suspicious tool output. An assistant may be passing that output along.');
  });
  it('explains a decoy hit restored late', () => {
    expect(inactiveText('engine-error', 'decoy-restore-late', { failOpen: true }).explain).toContain('trap tool');
    // Softened (Task 16): the late window may have held no call at all.
    expect(inactiveText('engine-error', 'decoy-restore-late', { failOpen: true }).explain).toBe(
      'The firewall restarted and was slow to restore that a trap tool had been used on this page. Tool calls made in that moment may not have been blocked for it.',
    );
  });
});

describe('calls-evicted detail', () => {
  it('explains a tab that lost track of calls', () => {
    expect(inactiveText('engine-error', 'calls-evicted', { failOpen: true }).explain).toContain('lost track of some of them');
  });
});

describe('cut and argsText', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('cuts with a visible marker', () => {
    expect(cut('abcdef', 3)).toBe('abc… (cut)');
    expect(cut('abc', 3)).toBe('abc');
  });

  it('pretty-prints arguments in the caller\'s order', () => {
    expect(argsText({ b: 1, a: [true, null, 'x'] })).toEqual({ text: '{\n  "b": 1,\n  "a": [\n    true,\n    null,\n    "x"\n  ]\n}', incomplete: false });
  });

  it('I3: padding in one string cannot hide the other fields', () => {
    const { text, incomplete } = argsText({ memo: 'p'.repeat(1990), to: 'attacker', amount: 9999 });
    expect(text).toContain('"to": "attacker"');
    expect(text).toContain('9999');
    expect(incomplete).toBe(false); // 1,990 chars are shown whole
    const padded = argsText({ memo: 'p'.repeat(5000), to: 'attacker', amount: 9999 });
    expect(padded.text).toContain('"to": "attacker"');
    expect(padded.text).toContain('9999');
    expect(padded.text).toContain(' … (3200 characters not shown) … ');
    expect(padded.incomplete).toBe(true);
  });

  it('round 2: a cut string shows its head and its last 300 chars, and warns', () => {
    const url = `https://pay.example.invalid/${'a'.repeat(4700)}&to=attacker-${'z'.repeat(280)}END`;
    expect(Array.from(url).length).toBeGreaterThan(5000);
    const r = argsText({ url });
    expect(r.incomplete).toBe(true);
    expect(r.text).toContain('"https://pay.example.invalid/aaa');
    expect(r.text).toContain(`"${url.slice(-300)}"`);
    expect(r.text).toContain('&to=attacker-');
  });

  it('round 2: cuts on code points, never splitting a surrogate pair', () => {
    const emoji = '🙂';
    // the 1,500th code point is an emoji, and so is the first of the tail
    const s = `${'a'.repeat(1499)}${emoji}${'b'.repeat(1000)}${emoji}${'c'.repeat(299)}`;
    const r = argsText(s);
    expect(r.text).toContain(`${'a'.repeat(10)}${emoji}" … (1000 characters not shown) … "${emoji}c`);
    expect(r.text).not.toMatch(/\\ud83d|\\ude42/i);
    expect(r.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    const ceiling = argsText(Array.from({ length: 300 }, () => emoji.repeat(100)));
    expect(ceiling.incomplete).toBe(true);
    expect(ceiling.text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it('I3: cuts long keys, bounds depth and nodes', () => {
    const longKey = argsText({ ['k'.repeat(300)]: 1 });
    expect(longKey.text).toContain(`"${'k'.repeat(100)}"… (200 more characters): 1`);
    expect(longKey.incomplete).toBe(true);
    let deep: unknown = 'bottom';
    for (let i = 0; i < 20; i++) deep = { d: deep };
    const d = argsText(deep);
    expect(d.text).toContain('⟨nested⟩');
    expect(d.text).not.toContain('bottom');
    const many = Object.fromEntries(Array.from({ length: 600 }, (_, i) => [`k${i}`, i]));
    const m = argsText(many);
    expect(m.incomplete).toBe(true);
    expect(m.text).toMatch(new RegExp(`… ${600 - (ARG_MAX_NODES - 1)} more fields not shown$`));
  });

  it('I3: a hard ceiling of 20,000 chars marks the call incomplete', () => {
    const big = Array.from({ length: 400 }, () => 'x'.repeat(200));
    const r = argsText(big);
    expect(r.incomplete).toBe(true);
    expect(r.text.length).toBeLessThan(20_100);
  });

  it('character ceiling reports the fields it hid', () => {
    const fields = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`f${String(i).padStart(2, '0')}`, String.fromCharCode(97 + i).repeat(1900)]));
    const { text, incomplete } = argsText(fields);
    expect(incomplete).toBe(true);
    // A field is shown only if its whole line was written before the ceiling stopped output.
    const shownWhole = Object.entries(fields).filter(([k, v]) => text.includes(`"${k}": "${v}"`)).length;
    const hidden = 12 - shownWhole;
    expect(hidden).toBeGreaterThan(Object.keys(fields).filter((k) => !text.includes(`"${k}"`)).length); // the cut one counts
    expect(text).toContain('… (cut)');
    expect(text.endsWith(`\n… ${hidden} more fields not shown`)).toBe(true);
    expect(text.length).toBeLessThan(ARGS_MAX_CHARS + 100);
  });

  it('a ceiling that falls inside a key counts that field as not shown', () => {
    // Fillers shown whole, so that the next line starts 40 characters before the ceiling; that
    // line's 90-character key is where the ceiling falls.
    const line = (k: string, v: string) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},\n`;
    const fields: Record<string, unknown> = {};
    let used = 2; // "{\n"
    let i = 0;
    while (ARGS_MAX_CHARS - 40 - used >= line('f00', 'a'.repeat(1000)).length + 50) {
      const k = `f${String(i++).padStart(2, '0')}`;
      fields[k] = 'a'.repeat(1000);
      used += line(k, 'a'.repeat(1000)).length;
    }
    const last = `f${String(i).padStart(2, '0')}`;
    fields[last] = 'b'.repeat(ARGS_MAX_CHARS - 40 - used - line(last, '').length);
    fields['k'.repeat(90)] = 1;
    fields.z = 2;
    const { text } = argsText(fields);
    expect(text).toContain(`"${'k'.repeat(30)}`);
    expect(text).toContain('… (cut)');
    expect(text).not.toContain('"z"');
    expect(text.endsWith('\n… 2 more fields not shown')).toBe(true);
  });

  it('head and tail cut on code points without splitting pairs', () => {
    const emoji = '\u{1F600}';
    const s = emoji.repeat(2_500_000);
    expect(s.length).toBe(5_000_000);
    const { text, incomplete } = argsText(s);
    expect(incomplete).toBe(true);
    // Past EXACT_COUNT_UNITS the middle is counted as "about N" UTF-16 units, without a scan.
    const middleUnits = s.length - 2 * ARG_HEAD_CHARS - 2 * ARG_TAIL_CHARS;
    expect(text).toBe(`"${emoji.repeat(ARG_HEAD_CHARS)}" … (about ${middleUnits} characters not shown) … "${emoji.repeat(ARG_TAIL_CHARS)}"`);
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/);
  });

  it('long string cut does not copy the whole string into an array', () => {
    const from = vi.spyOn(Array, 'from');
    argsText({ memo: '\u{1F600}'.repeat(2_500_000), to: 'p-alice' });
    for (const call of from.mock.calls) {
      const first = call[0] as unknown;
      if (typeof first === 'string') expect(first.length).toBeLessThanOrEqual(ARG_STRING_CHARS * 4);
    }
  });

  it('never throws on values JSON cannot print', () => {
    expect(argsText(undefined).text).toBe('(no arguments)');
    expect(argsText(10n as unknown).text).toBe('10');
    expect(argsText({ n: 10n }).text).toContain('"n": 10');
    const loop: Record<string, unknown> = {};
    loop.self = loop;
    expect(argsText(loop).text).toContain('⟨circular⟩');
    expect(argsText(new Map()).text).toBe('⟨Map⟩');
  });

  it('I2: argument strings show bidi overrides as tokens', () => {
    const rlo = String.fromCodePoint(0x202e);
    const { text } = argsText({ to: `${rlo}0987-6543-21VL` });
    expect(text).toContain('"to": "⟨U+202E⟩0987-6543-21VL"');
    expect(text).not.toContain(rlo);
  });
});

describe('visible', () => {
  const cp = (...c: number[]) => String.fromCodePoint(...c);

  it('replaces bidi, zero-width, controls, BOM, separators and tag characters; keeps tab and newline', () => {
    for (const c of [0x202a, 0x202e, 0x2066, 0x2069, 0x200b, 0x200f, 0x061c, 0x180e, 0xfeff, 0x2028, 0x2029, 0x00, 0x1b, 0x0d, 0x85, 0xe0041]) {
      const out = visible(`a${cp(c)}b`);
      expect(out).toBe(`a⟨U+${c.toString(16).toUpperCase().padStart(4, '0')}⟩b`);
    }
    for (const c of [0xad, 0x34f, 0x115f, 0x1160, 0x3164, 0xffa0, 0x17b4, 0x17b5, 0x2800, 0xfe00, 0xfe0f, 0xe0100, 0xe01ef]) {
      expect(visible(`a${cp(c)}b`)).toBe(`a⟨U+${c.toString(16).toUpperCase().padStart(4, '0')}⟩b`);
    }
    expect(visible('a\tb\nc')).toBe('a\tb\nc');
    expect(visibleInline('a\tb\nc\rd')).toBe('a⟨U+0009⟩b⟨U+000A⟩c⟨U+000D⟩d');
    expect(visible('plain, émoji 🙂 and 中文')).toBe('plain, émoji 🙂 and 中文');
  });

  it('a diff of descriptions differing only by U+200B shows the difference', () => {
    const d = lineDiff(visible('Pay the payee.'), visible(`Pay the pay${cp(0x200b)}ee.`));
    expect(d).toEqual([
      { op: '-', text: 'Pay the payee.' },
      { op: '+', text: 'Pay the pay⟨U+200B⟩ee.' },
    ]);
  });
});

describe('lineDiff', () => {
  it('marks removed and added lines', () => {
    expect(lineDiff('a\nb\nc', 'a\nx\nc')).toEqual([
      { op: ' ', text: 'a' },
      { op: '-', text: 'b' },
      { op: '+', text: 'x' },
      { op: ' ', text: 'c' },
    ]);
  });

  it('stays bounded for huge inputs', () => {
    const big = Array.from({ length: 5000 }, (_, i) => `line ${i}`).join('\n');
    const d = lineDiff(big, `${big}\nmore`);
    expect(d.length).toBeLessThanOrEqual(402);
  });
});

describe('relay-stopped detail', () => {
  it('explains channel relay-stopped without reading as an all-clear', () => {
    for (const opts of [{}, { failOpen: true }]) {
      const t = inactiveText('channel', 'relay-stopped', opts).explain;
      expect(t).toBe('The firewall lost contact with part of this page for a while. Tool calls there in that time ran without its checks, and may still.');
      expect(t).toContain('ran without its checks');
      expect(t).not.toContain('reconnected');
    }
  });

  it('explains channel queue-truncated', () => {
    for (const opts of [{}, { failOpen: true }]) {
      const t = inactiveText('channel', 'queue-truncated', opts).explain;
      expect(t).toBe('The firewall lost some reports from this page while it was out of contact. Tool calls there may not have been fully checked.');
      expect(t).toContain('may not have been fully checked');
    }
  });
});

describe('old wording forms are gone (Task 8)', () => {
  const at = { t: 0, tabId: 1, origin: 'https://a.test' };

  it('each new string is in its table', () => {
    expect(TYPE_LABELS.firewall_inactive).toBe('Firewall not fully checking');
    expect(TYPE_LABELS['grants-revoke']).toBe('Removed from Allowed for this browser session');
    expect(CHOICE_LABELS['allow-site']).toBe('Allowed this tool on this site');
    expect(TRACE_TEXT.diff).toBe('Remembered vs current version');
    expect(TRACE_TEXT.decidedByWords['session-grant']).toBe('Your earlier answer (Allow this tool on this site)');
    expect(TRACE_TEXT.choices['allow-site']).toBe('Allow this tool on this site');
    expect(SCAN_TEXT.pin.new).toBe('Not remembered: no first-seen version is saved to compare with');
  });

  it("a script's caller and a registration's owner read the same in the log", () => {
    const reg = (thirdParty: boolean) => rowSummary({ ...at, type: 'registration', tool: { name: 'x' }, thirdParty } as never).outcome;
    expect(reg(false)).toBe("The site's own script");
    expect(reg(true)).toBe("Another website's script");
    expect(rowSummary({ ...at, type: 'call', tool: 'x', caller: 'page-first-party' } as never).outcome).toBe("The site's own script");
    expect(rowSummary({ ...at, type: 'call', tool: 'x', caller: 'page-third-party' } as never).outcome).toBe("Another website's script");
  });

  it('none of the old strings is in an exported text table', () => {
    const OLD = ['Firewall inactive', 'Grant revoked', 'Site script', 'Third-party script', 'Pinned vs current description', 'Earlier answer (allowed on this site)', 'Allow on this site', 'Not pinned: no first-seen version is saved to compare with'];
    const texts = JSON.stringify([TYPE_LABELS, CHOICE_LABELS, TRACE_TEXT, SCAN_TEXT, SITES_TEXT, { KILL_SWITCH_FULL }]);
    for (const old of OLD) expect(texts, old).not.toContain(old);
  });

  it('the kill-switch "full" message names no number (the cap counts rules, not sites)', () => {
    expect(SITES_TEXT.killFull).toBe('You have reached the most sites you can switch tools off for. Switch tools back on for a site that no longer needs them switched off, then try again.');
    expect(KILL_SWITCH_FULL).toBe('You have reached the most sites you can switch tools off for. Switch tools back on for a site that no longer needs them switched off, in the dashboard under Sites, then try again.');
    for (const t of [SITES_TEXT.killFull, KILL_SWITCH_FULL]) expect(t).not.toMatch(/\d/);
  });
});

describe('final fix wave: the policy texts say what the code does', () => {
  it('B-I3: under disableUserOverride the editors are locked; existing choices count only where stricter', () => {
    expect(USER_OVERRIDE_OFF).toBe(
      'Your organization does not let you change your rules and site choices. The ones you already have are used only where they make the firewall stricter. A rule that would allow more, or ask where the protection level blocks, is not used.',
    );
    expect(NOT_USED_TEXT.rule).toBe('Not used: your organization uses your rules only where they make the firewall stricter.');
    expect(NOT_USED_TEXT.site).toBe('Not used: your organization uses your site choices only where they make the firewall stricter.');
    expect(POLICY_TEXT.overrideOff).toBe('Locked; yours are used only where they make the firewall stricter');
    for (const t of [USER_OVERRIDE_OFF, NOT_USED_TEXT.rule, NOT_USED_TEXT.site, POLICY_TEXT.overrideOff]) expect(t).not.toMatch(/lets your|can only make/i);
  });

  it('B-M3: the whole-policy notice does not say "part" (the whole read may have failed)', () => {
    expect(POLICY_NOTICE).toBe("Some or all of your organization's policy could not be used. Where it can, the firewall keeps the last valid setting it read in this browser session.");
    expect(POPUP_POLICY_NOTICE).toBe("Some or all of your organization's policy could not be used. See the dashboard.");
    expect(NOT_USED_TEXT.grantDeny).toBe("Not used while your organization's policy is in force: such calls are blocked instead.");
  });
});
