/**
 * A description diff (pinned vs current) as the approval page and the log trace show it: a legend,
 * the lines (page text, already made visible, as text nodes), and a note when a side was cut or
 * the change lies where the lines cannot show it.
 */
import { DIFF_TEXT, diffNotes, type DescriptionDiff } from './diff';

export function DiffView({ diff, testId }: { diff: DescriptionDiff; testId: string }) {
  const notes = diffNotes(diff);
  return (
    <>
      <p class="explain">{DIFF_TEXT.legend}</p>
      <pre class="value diff" data-testid={testId}>
        {diff.lines.map((l, i) => (
          <span key={i} class={l.op === '-' ? 'del' : l.op === '+' ? 'add' : 'same'}>{`${l.op} ${l.text}\n`}</span>
        ))}
      </pre>
      {notes.length > 0 && (
        <p class="notice" role="note" data-testid={`${testId}-cut`}>
          {notes.join(' ')}
        </p>
      )}
    </>
  );
}
