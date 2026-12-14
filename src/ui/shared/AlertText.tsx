/**
 * An alert's words: its first sentence bold, after the alert icon, so an error looks unlike a note
 * without colour; then the rest. The text is unchanged: the bold part is the sentence as written,
 * and the icon is hidden from screen readers. Text only (fixed strings, or page text already made
 * inert by `shown()` / `shownInline()`), rendered as text nodes. `whole`: the whole text is the
 * headline, for a line whose first sentence is not the failure ("Scan finished. This scan was not
 * saved..."): the failure must not be the plain half.
 */
import { Icon } from './Icon';

export function AlertText({ text, whole = false }: { text: string; whole?: boolean }) {
  const end = whole ? -1 : text.indexOf('. ');
  const head = end < 0 ? text : text.slice(0, end + 1);
  return (
    <>
      <strong>
        <Icon name="alert" />
        {head}
      </strong>
      {end < 0 ? '' : text.slice(end + 1)}
    </>
  );
}
