import { isThirdParty, registrableDomain } from '../../src/engine/site';

describe('registrableDomain', () => {
  it.each([
    ['https://cdn.partner.example.co.uk/w.js', 'example.co.uk'],
    ['http://localhost:5180/x', 'localhost'],
    ['http://127.0.0.1:5181/p.js', '127.0.0.1'],
    ['chrome-extension://abc/x.js', null],
    ['not a url', null],
  ])('%s → %s', (url, expected) => {
    expect(registrableDomain(url)).toBe(expected);
  });
});

describe('isThirdParty', () => {
  it('treats 127.0.0.1 as a different site from localhost', () => {
    expect(isThirdParty('http://127.0.0.1:5181/partner/widget.js', 'http://localhost:5180')).toBe(true);
  });

  it('treats the same origin as first party', () => {
    expect(isThirdParty('http://localhost:5180/assets/index-1.js', 'http://localhost:5180')).toBe(false);
  });

  it('treats a sibling subdomain as first party', () => {
    expect(isThirdParty('https://static.shop.test/a.js', 'https://www.shop.test')).toBe(false);
  });

  it('treats code with no script URL as first party', () => {
    expect(isThirdParty(null, 'http://localhost:5180')).toBe(false);
  });

  it('treats another tenant of a private public suffix as third party', () => {
    expect(isThirdParty('https://attacker.github.io/x.js', 'https://victim.github.io')).toBe(true);
    expect(registrableDomain('https://a.vercel.app/')).toBe('a.vercel.app');
  });

  it('treats a different registrable domain as third party', () => {
    expect(isThirdParty('https://cdn.attacker.invalid/x.js', 'https://www.shop.test')).toBe(true);
  });
});
