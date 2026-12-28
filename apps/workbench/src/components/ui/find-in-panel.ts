import type { KeyboardEvent } from 'react';

/** Keep native Find outside the focused panel, including dialogs opened via portals. */
export function findInPanel(event: KeyboardEvent<HTMLElement>) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || event.altKey || event.shiftKey ||
      !(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'f' ||
      !(event.target instanceof HTMLElement) || !event.currentTarget.contains(event.target) ||
      event.target.closest('dialog, [role="dialog"], [role="alertdialog"]')) return;
  const input = event.currentTarget.querySelector<HTMLInputElement>('input[type="search"]');
  if (!input || input.disabled) return;
  event.preventDefault();
  input.focus();
  input.select();
}
