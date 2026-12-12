/**
 * Wraps a policy-lockable control. Locked: the control sits in a disabled fieldset (so every input
 * inside is disabled, greyed by ui.css) with the note "Set by your organization", which describes
 * the fieldset (`aria-describedby`, with `describedBy`: more reasons by id), so a screen reader
 * hears why the control does nothing; the worker refuses the write anyway. Unlocked: the control as it is.
 */
import type { ComponentChildren } from 'preact';
import { useId } from 'preact/hooks';
import { LOCKED_TEXT } from '../../shared/locks';

export function Locked({ locked, children, describedBy }: { locked: boolean; children: ComponentChildren; describedBy?: string }) {
  const id = `locked-${useId()}`;
  if (!locked) return <>{children}</>;
  return (
    <div class="locked">
      <fieldset disabled aria-disabled="true" aria-describedby={describedBy === undefined ? id : `${id} ${describedBy}`}>
        {children}
      </fieldset>
      <p class="notice" id={id} data-testid="locked-note">
        {LOCKED_TEXT}
      </p>
    </div>
  );
}
