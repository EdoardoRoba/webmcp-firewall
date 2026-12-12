/**
 * Saves data as a local file: a Blob, an object URL, a temporary `<a download>` clicked once, then
 * the URL revoked. Nothing leaves the browser and no `downloads` permission is needed. Names and
 * types are fixed by the firewall (`webmcp-firewall-*.json|csv|md`), never taken from a page.
 */

/** Chrome reads a blob URL after the click returns, so it is revoked a little later. */
const REVOKE_AFTER_MS = 10_000;

export type DownloadType = 'application/json' | 'text/csv' | 'text/markdown';
const TYPES: readonly string[] = ['application/json', 'text/csv', 'text/markdown'];
/** Only the firewall's own file names: no page-chosen name, no HTML or other active file. */
const NAME = /^webmcp-firewall-[a-z0-9-]+\.(json|csv|md)$/;

/** Throws, before making anything, for a name or type outside the allowed ones. */
export function download(name: string, parts: BlobPart[], type: DownloadType): void {
  if (typeof name !== 'string' || !NAME.test(name)) throw new Error('download: file name not allowed');
  if (!TYPES.includes(type)) throw new Error('download: file type not allowed');
  const url = URL.createObjectURL(new Blob(parts, { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  a.hidden = true;
  document.body.append(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), REVOKE_AFTER_MS);
  }
}
