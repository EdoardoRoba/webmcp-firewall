/**
 * One data cell of a table that stacks into cards on narrow windows (`table.stack`, under 480 px):
 * the cell's value, after its column name as a real element (`.cell-label`), which replaces the
 * old CSS `::before { content: attr(data-label) }` label.
 *
 * Read once in either layout: the column header (`th scope="col"`, kept in the accessibility tree
 * when the narrow layout hides the table head from sight) already names the cell, so the label is
 * `aria-hidden`; on wide windows it is also `display: none` (ui.css), so it is neither seen nor
 * read. Only sighted people on narrow windows see it, where the head is out of sight.
 *
 * A cell with no value besides its label carries `data-empty`, so the narrow layout hides it (it
 * would show a bare "Name:").
 */
import type { ComponentChildren, JSX } from 'preact';

function isEmpty(c: ComponentChildren): boolean {
  if (c === null || c === undefined || typeof c === 'boolean' || c === '') return true;
  if (Array.isArray(c)) return c.every((x: ComponentChildren) => isEmpty(x));
  return false;
}

export function StackCell(p: { label: string; class?: string; testid?: string; children?: ComponentChildren }): JSX.Element {
  return (
    <td class={p.class} data-testid={p.testid} data-empty={isEmpty(p.children) ? '' : undefined}>
      <span class="cell-label" aria-hidden="true">
        {p.label}:{' '}
      </span>
      {p.children}
    </td>
  );
}
