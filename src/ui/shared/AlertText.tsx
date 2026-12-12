/**
 * An alert's words: its first sentence bold, after the alert icon, so an error looks unlike a note
 * without colour; then the rest. The text is unchanged: the bold part is the sentence as written,
 * and the icon is hidden from screen readers. Text only (fixed strings, or page text already made
 * inert by `shown()` / `shownInline()`), rendered as text nodes.
 */
import { Icon } from './Icon';

export function AlertText({ text }: { text: string }) {
  const end = text.indexOf('. ');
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
