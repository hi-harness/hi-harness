import type { KeyboardEvent } from 'react';

/** Advance short answers without implicitly submitting the entire card. */
export function advanceCardTextField(event: KeyboardEvent<HTMLFormElement>) {
  const input = event.target;
  if (
    event.key !== 'Enter' ||
    event.nativeEvent.isComposing ||
    event.nativeEvent.keyCode === 229 ||
    !(input instanceof HTMLInputElement) ||
    !input.matches('fieldset > input[type="text"]')
  )
    return;
  event.preventDefault();
  const next = input.closest('fieldset')?.nextElementSibling;
  const control = next?.querySelector<HTMLElement>(
    'input:enabled, textarea:enabled, button:enabled',
  );
  if (next?.tagName === 'FIELDSET' && control) control.focus();
  else
    event.currentTarget.querySelector<HTMLButtonElement>('button[type="submit"]:enabled')?.focus();
}
