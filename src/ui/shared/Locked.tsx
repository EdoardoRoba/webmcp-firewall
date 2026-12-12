/**
 * Wraps a policy-lockable control. Locked: the control sits in a disabled fieldset (so every input
 * inside is disabled, greyed by ui.css) with the note "Set by your organization" after a lock icon
 * (hidden from screen readers: the words say it), which describes
 * the fieldset (`aria-describedby`, with `describedBy`: more reasons by id), so a screen reader
 * hears why the control does nothing; the worker refuses the write anyway. Unlocked: the control as
 * it is, in a wrapper that takes no room (`display: contents`).
 *
 * A control that had the focus when the lock arrived (a live policy refresh) gives it to the note,
 * not to the page's body, so the person hears why it stopped working. When the lock lifts while
 * the note has the focus, the focus goes to the first control that can take it again.
 */
import type { ComponentChildren } from 'preact';
import { useId, useLayoutEffect, useRef } from 'preact/hooks';
import { LOCKED_TEXT } from '../../shared/locks';
import { Icon } from './Icon';

export function Locked({ locked, children, describedBy }: { locked: boolean; children: ComponentChildren; describedBy?: string }) {
  const id = `locked-${useId()}`;
  const wrapper = useRef<HTMLDivElement>(null);
  const note = useRef<HTMLParagraphElement>(null);
  const wasLocked = useRef(locked);
  const refocus = useRef(false);
  // Read before this render replaces the control: the focus is still where the person left it.
  if (locked !== wasLocked.current) {
    try {
      refocus.current = locked ? wrapper.current !== null && wrapper.current.contains(document.activeElement) : note.current !== null && note.current === document.activeElement;
    } catch {
      refocus.current = false;
    }
  }
  wasLocked.current = locked;
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    if (locked) note.current?.focus();
    else wrapper.current?.querySelector<HTMLElement>('input:not(:disabled), select:not(:disabled), textarea:not(:disabled), button:not(:disabled)')?.focus();
  }, [locked]);
  if (!locked) {
    return (
      <div class="lockable" ref={wrapper}>
        {children}
      </div>
    );
  }
  return (
    <div class="locked" ref={wrapper}>
      <fieldset disabled aria-disabled="true" aria-describedby={describedBy === undefined ? id : `${id} ${describedBy}`}>
        {children}
      </fieldset>
      <p class="notice" id={id} data-testid="locked-note" tabIndex={-1} ref={note}>
        <Icon name="lock" />
        {LOCKED_TEXT}
      </p>
    </div>
  );
}
