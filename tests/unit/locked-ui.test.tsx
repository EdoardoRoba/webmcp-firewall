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

it('unlocked renders no note', async () => {
  await mount(false);
  expect(byId('locked-note')).toBeNull();
  expect((byId('box') as HTMLInputElement).matches(':disabled')).toBe(false);
  expect(root.querySelector('fieldset')).toBeNull();
});
