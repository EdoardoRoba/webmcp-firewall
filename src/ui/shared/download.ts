/**
 * Saves data as a local file: a Blob, an object URL, a temporary `<a download>` clicked once, then
 * the URL revoked. Nothing leaves the browser and no `downloads` permission is needed.
 */

/** Chrome reads a blob URL after the click returns, so it is revoked a little later. */
const REVOKE_AFTER_MS = 10_000;

export function download(name: string, parts: BlobPart[], type: string): void {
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
