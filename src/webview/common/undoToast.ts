/**
 * A toast with an *Undo* button (#212): what a swipe on an Inbox row leaves behind, so a swipe
 * that went the wrong way costs one tap. It goes in the overlay dock (`overlayDock.ts`), outside
 * `#app`, so the table's redraws on every snapshot do not take it away.
 *
 * One at a time: a second swipe replaces the first toast (its action stands). Classes only (CSP);
 * the rules are `.aw-undo` in `workbench/workbench.css`.
 *
 * Browser-only.
 */
import { overlayDock } from './overlayDock';

let current: { el: HTMLElement; timer: ReturnType<typeof setTimeout> } | undefined;

function dismiss(): void {
  if (!current) return;
  clearTimeout(current.timer);
  current.el.remove();
  current = undefined;
}

export function showUndoToast(text: string, onUndo: () => void, timeoutMs: number): void {
  dismiss();
  const el = document.createElement('div');
  el.className = 'aw-undo';
  // Read out politely; the button is reachable but focus stays where the person is.
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  const label = document.createElement('span');
  label.className = 'aw-undo-text';
  label.textContent = text;
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'aw-undo-btn';
  button.textContent = 'Undo';
  button.addEventListener('click', () => {
    dismiss();
    onUndo();
  });
  el.append(label, button);
  // The dock is a reversed column: appended means above the notification banner.
  overlayDock().appendChild(el);
  current = { el, timer: setTimeout(dismiss, timeoutMs) };
}
