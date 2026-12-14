import { describe, expect, it } from 'vitest';
import { captureStack, hasOwnFrame, installStackGuard, ownerScript } from '../../src/hook/attribution';

const SELF = 'chrome-extension://';

const PARTNER_STACK = [
  'Error',
  '    at captureStack (chrome-extension://abc/hook.js:1:100)',
  '    at Object.apply (chrome-extension://abc/hook.js:1:200)',
  '    at registerPartnerTools (http://127.0.0.1:5181/partner/widget.js:12:9)',
  '    at http://localhost:5180/assets/index.js:3:1',
].join('\n');

describe('ownerScript', () => {
  it('skips extension frames and returns the first page script', () => {
    expect(ownerScript(PARTNER_STACK, SELF)).toBe('http://127.0.0.1:5181/partner/widget.js');
  });

  it('with the own extension prefix, another extension\'s frame is the owner', () => {
    const stack = [
      'Error',
      '    at captureStack (chrome-extension://ownid/hook.js:1:1)',
      '    at inject (chrome-extension://otherid/content.js:4:2)',
      '    at http://localhost:5180/:3:1',
    ].join('\n');
    expect(ownerScript(stack, 'chrome-extension://ownid/')).toBe('chrome-extension://otherid/content.js');
  });

  it('all-extension stack gives null', () => {
    const stack = ['Error', '    at a (chrome-extension://abc/hook.js:1:1)', '    at b (chrome-extension://abc/hook.js:2:2)'].join('\n');
    expect(ownerScript(stack, SELF)).toBeNull();
  });

  it('inline script frames report the document URL', () => {
    const stack = ['Error', '    at x (chrome-extension://abc/hook.js:1:1)', '    at http://localhost:5180/:14:22'].join('\n');
    expect(ownerScript(stack, SELF)).toBe('http://localhost:5180/');
  });

  it('async, constructor and aliased frames', () => {
    const stack = [
      'Error',
      '    at x (chrome-extension://abc/hook.js:1:1)',
      '    at async new Widget [as boot] (https://cdn.partner.test/w.js?v=2:4:5)',
    ].join('\n');
    expect(ownerScript(stack, SELF)).toBe('https://cdn.partner.test/w.js?v=2');
  });

  it('eval frames are attributed to the script that ran eval', () => {
    const stack = [
      'Error',
      '    at x (chrome-extension://abc/hook.js:1:1)',
      '    at eval (eval at load (https://cdn.partner.test/loader.js:9:3), <anonymous>:1:1)',
    ].join('\n');
    expect(ownerScript(stack, SELF)).toBe('https://cdn.partner.test/loader.js');
  });

  it('code with no URL (DevTools or CDP evaluate) is skipped', () => {
    const stack = [
      'Error',
      '    at x (chrome-extension://abc/hook.js:1:1)',
      '    at eval (eval at evaluate (:377:30), <anonymous>:3:15)',
      '    at UtilityScript.evaluate (<anonymous>:379:16)',
    ].join('\n');
    expect(ownerScript(stack, SELF)).toBeNull();
  });

  it('native and anonymous frames are skipped', () => {
    const stack = [
      'Error',
      '    at Array.forEach (<anonymous>)',
      '    at async Promise.all (index 0)',
      '    at run (native)',
      '    at go (https://a.test/s.js:1:1)',
    ].join('\n');
    expect(ownerScript(stack, SELF)).toBe('https://a.test/s.js');
  });

  it('a function name with parentheses does not fake the location', () => {
    const stack = ['Error', '    at Object.f (chrome-extension://abc/hook.js:1:1) (https://evil.test/x.js:1:1)'].join('\n');
    expect(ownerScript(stack, SELF)).toBe('https://evil.test/x.js');
  });
});

describe('captureStack', () => {
  it('prepareStackTrace guard is not enumerable', () => {
    installStackGuard();
    expect(Object.keys(Error)).not.toContain('prepareStackTrace');
    expect(Object.getOwnPropertyDescriptor(Error, 'prepareStackTrace')?.enumerable).toBe(false);
    const fake = () => 'fake';
    const E = Error as unknown as { prepareStackTrace: unknown };
    E.prepareStackTrace = fake;
    try {
      expect(E.prepareStackTrace).toBe(fake);
    } finally {
      E.prepareStackTrace = undefined;
    }
  });

  it('page cannot fake attribution via Error.prepareStackTrace', () => {
    installStackGuard();
    const fake = () => 'at http://localhost:5180/x.js:1:1';
    (Error as unknown as { prepareStackTrace: unknown }).prepareStackTrace = fake;
    try {
      const stack = captureStack();
      expect(stack).not.toContain('localhost:5180/x.js');
      expect(stack).toContain('attribution.test');
      expect((Error as unknown as { prepareStackTrace: unknown }).prepareStackTrace).toBe(fake);
      // the page's function still formats the page's own errors
      expect(new Error('page').stack).toBe('at http://localhost:5180/x.js:1:1');
    } finally {
      (Error as unknown as { prepareStackTrace: unknown }).prepareStackTrace = undefined;
    }
  });

  it('a page that lowers Error.stackTraceLimit still gets a full stack captured, and its value back', () => {
    installStackGuard();
    const saved = Error.stackTraceLimit;
    Error.stackTraceLimit = 0;
    try {
      expect(captureStack()).toContain('attribution.test');
      expect(Error.stackTraceLimit).toBe(0);
    } finally {
      Error.stackTraceLimit = saved;
    }
  });

  it('a page-patched Error.prototype.name cannot run inside the capture', () => {
    const d = Object.getOwnPropertyDescriptor(Error.prototype, 'name')!;
    Object.defineProperty(Error.prototype, 'name', {
      configurable: true,
      get() {
        throw new Error('page getter');
      },
    });
    try {
      expect(captureStack()).toContain('attribution.test');
    } finally {
      Object.defineProperty(Error.prototype, 'name', d);
    }
  });

  it('hasOwnFrame needs the name and a hook file', () => {
    const stack = captureStack();
    expect(hasOwnFrame(stack, 'captureStack')).toBe(true);
    expect(hasOwnFrame(stack, 'webmcpFirewallExecute')).toBe(false);
    const forged = ['Error', '    at webmcpFirewallExecute (https://evil.test/x.js:1:1)'].join('\n');
    expect(hasOwnFrame(forged, 'webmcpFirewallExecute')).toBe(false);
  });
});
