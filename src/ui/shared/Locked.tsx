/**
 * Wraps a policy-lockable control. Locked: the control sits in a disabled fieldset (so every input
 * inside is disabled, greyed by ui.css) with the note "Set by your organization"; the worker
 * refuses the write anyway. Unlocked: the control as it is.
 */
import type { ComponentChildren } from 'preact';
import { LOCKED_TEXT } from '../../shared/locks';

export function Locked({ locked, children }: { locked: boolean; children: ComponentChildren }) {
  if (!locked) return <>{children}</>;
  return (
    <div class="locked">
      <fieldset disabled aria-disabled="true">
        {children}
      </fieldset>
      <p class="notice" data-testid="locked-note">
        {LOCKED_TEXT}
      </p>
    </div>
  );
}
