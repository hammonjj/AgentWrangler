/**
 * The up-next bar and the shortcut strip (#209, triage inbox S7, §5.3, §6.2), in the
 * conversation pane: one line above the composer, *Up next: N decisions · M reviews* with
 * **Go (N)**, or *All caught up* after a next found nothing; and below the composer, a button
 * for every Inbox shortcut. The table decides what they say (`announceUpNext`); a button asks the
 * table to do it (`requestInboxNext`, `requestInboxShortcut`), so a button and its key are one path.
 *
 * The strip is hidden on a narrow pane (`#convApp.narrow`) and on touch (`.touch`, and
 * `hover: none`): it is a desktop accelerator. The bar shows everywhere.
 */
import { SHORTCUTS } from '../../shared/inboxNext';
import { onUpNext, requestInboxNext, requestInboxShortcut, type InboxShortcutRequest, type UpNextAnnouncement } from '../common/shellBus';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** The strip: J and K share one button pair; Shift+S and Esc are in the help only. */
const STRIP: { ids: InboxShortcutRequest[]; label: string; keys: string[] }[] = [
  { ids: ['next'], label: 'Next', keys: ['N'] },
  { ids: ['down', 'up'], label: 'Move', keys: ['J', 'K'] },
  { ids: ['open'], label: 'Open', keys: ['Enter'] },
  { ids: ['review'], label: 'Reviewed → next', keys: ['R'] },
  { ids: ['snooze'], label: 'Snooze', keys: ['S'] },
  { ids: ['allow', 'deny'], label: 'Allow / Deny', keys: ['A', 'D'] },
  { ids: ['close'], label: 'Close', keys: ['X'] },
  { ids: ['park'], label: 'Park', keys: ['P'] },
  { ids: ['help'], label: 'All shortcuts', keys: ['?'] },
];

export function mountUpNext(bar: HTMLElement, strip: HTMLElement): void {
  const titleOf = (id: InboxShortcutRequest) => SHORTCUTS.find((s) => s.id === id)?.label ?? '';

  // The strip never changes: drawn once.
  for (const item of STRIP) {
    const group = el('span', 'keys-item');
    item.ids.forEach((id, i) => {
      const b = el('button', 'keys-btn');
      b.type = 'button';
      b.title = `${titleOf(id)} (${item.keys[i]})`;
      b.appendChild(el('kbd', undefined, item.keys[i]));
      b.addEventListener('click', () => requestInboxShortcut(id));
      group.appendChild(b);
    });
    group.appendChild(el('span', 'keys-label', item.label));
    strip.appendChild(group);
  }
  strip.setAttribute('aria-label', 'Inbox shortcuts');

  function draw(a: UpNextAnnouncement): void {
    strip.hidden = !a.active;
    const total = a.decisions + a.reviews;
    if (!a.active || (total === 0 && !a.caughtUp && !a.hint)) {
      bar.hidden = true;
      bar.replaceChildren();
      return;
    }
    bar.hidden = false;
    bar.className = `upnext${total === 0 && !a.hint ? ' caughtup' : ''}`;
    const parts: HTMLElement[] = [];
    if (a.hint) parts.push(el('span', 'upnext-hint', a.hint));
    else if (total > 0) {
      const text = el('span', 'upnext-text');
      text.appendChild(document.createTextNode('Up next: '));
      if (a.decisions > 0) text.appendChild(el('span', 'asks', `${a.decisions} decision${a.decisions === 1 ? '' : 's'}`));
      if (a.decisions > 0 && a.reviews > 0) text.appendChild(document.createTextNode(' · '));
      if (a.reviews > 0) text.appendChild(el('span', 'turns', `${a.reviews} review${a.reviews === 1 ? '' : 's'}`));
      parts.push(text);
      parts.push(el('span', 'grow'));
      const go = el('button', 'ibtn primary upnext-go', `Go (${total})`);
      go.type = 'button';
      go.title = 'Open the next item: the oldest decision, else the oldest unread turn (N)';
      go.addEventListener('click', () => requestInboxNext({ via: 'upnext' }));
      parts.push(go);
    } else if (a.caughtUp) parts.push(el('span', 'upnext-text', a.caughtUp));
    bar.replaceChildren(...parts);
  }

  onUpNext(draw);
}
