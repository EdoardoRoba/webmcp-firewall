import { render } from 'preact';
import { act } from 'preact/test-utils';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LOCKED_TEXT } from '../../src/shared/locks';
import { Locked } from '../../src/ui/shared/Locked';

let root: HTMLElement;
const byId = (id: string) => root.querySelector<HTMLElement>(`[data-testid="${id}"]`);

beforeEach(() => {
  root = document.createElement('div');
  document.body.append(root);
});

afterEach(() => {
  render(null, root);
  root.remove();
});

async function mount(locked: boolean) {
  await act(async () => {
    render(
      <Locked locked={locked}>
        <label>
          <input type="checkbox" data-testid="box" /> Decoys
        </label>
      </Locked>,
      root,
    );
  });
}

it('locked renders the note and disables the control', async () => {
  await mount(true);
  expect(LOCKED_TEXT).toBe('Set by your organization');
  expect(byId('locked-note')!.textContent).toBe('Set by your organization');
  const box = byId('box') as HTMLInputElement;
  // A control inside a disabled fieldset is disabled, whatever its own attribute says.
  expect(box.matches(':disabled')).toBe(true);
  const fieldset = box.closest('fieldset')!;
  expect(fieldset.disabled).toBe(true);
  expect(fieldset.getAttribute('aria-disabled')).toBe('true');
});

it('the locked note shows the lock icon and the text', async () => {
  await mount(true);
  const note = byId('locked-note')!;
  const icon = note.querySelector('svg');
  expect(icon).not.toBeNull();
  expect(icon!.getAttribute('aria-hidden')).toBe('true');
  // The icon comes first, then the words; the note reads exactly LOCKED_TEXT.
  expect(note.firstElementChild).toBe(icon);
  expect(icon!.compareDocumentPosition(note.lastChild!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(note.textContent).toBe(LOCKED_TEXT);
});

it('unlocked renders no note', async () => {
  await mount(false);
  expect(byId('locked-note')).toBeNull();
  expect((byId('box') as HTMLInputElement).matches(':disabled')).toBe(false);
  expect(root.querySelector('fieldset')).toBeNull();
});

it('B-M6: the focus moves to the note when the lock arrives, and back to the control when it lifts', async () => {
  await mount(false);
  (byId('box') as HTMLInputElement).focus();
  await mount(true);
  expect(document.activeElement).toBe(byId('locked-note'));
  await mount(false);
  expect(document.activeElement).toBe(byId('box'));
});

it('B-M6: a lock that lifts while the focus is elsewhere leaves it there', async () => {
  const other = document.createElement('button');
  document.body.append(other);
  try {
    await mount(true);
    other.focus();
    await mount(false);
    expect(document.activeElement).toBe(other);
  } finally {
    other.remove();
  }
});
