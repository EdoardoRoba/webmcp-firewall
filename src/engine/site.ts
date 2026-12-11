/** Site classification: registrable domain (eTLD+1) and third-party scripts. */
import { getDomain, parse } from 'tldts';

/**
 * The registrable domain (eTLD+1) of an http(s) URL. For IP addresses and `localhost` the host
 * itself is the registrable domain. Any other scheme, or a string that is not a URL, gives null.
 */
export function registrableDomain(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  const host = u.hostname;
  if (host === 'localhost' || parse(host).isIp) return host;
  return getDomain(host) ?? host;
}

/**
 * Whether a script comes from a different site than the document it registered a tool in. Code with
 * no separate URL (inline, eval'd, bundled: `scriptUrl` null) counts as first party, and so does a
 * script or document URL with no registrable domain.
 */
export function isThirdParty(scriptUrl: string | null, documentOrigin: string): boolean {
  if (scriptUrl === null) return false;
  const script = registrableDomain(scriptUrl);
  const doc = registrableDomain(documentOrigin);
  if (script === null || doc === null) return false;
  return script !== doc;
}
