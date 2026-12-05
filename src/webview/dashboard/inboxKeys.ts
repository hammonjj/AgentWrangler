/**
 * Working the Inbox from the keyboard (#209, triage inbox S7, `docs/plans/triage-inbox.md`
 * §5.3, §6.2): the next item, J/K, R, S, Shift+S, A, D, X, P, ? and Esc, the shortcut help
 * dialog, the Shift+S duration picker, and what the up-next bar and the strip show.
 *
 * The rules (what is next, which key is which, whether a key applies to a row, when a key
 * belongs to a text field) are `shared/inboxNext.ts`. This file reads keys and carries the
 * actions out through the table's own paths (`deps.post` sends the row menu's `action`
 * messages; X is the ×'s `dismissRow`), so a key is never a second way to the daemon.
 *
 * Keys only fire while the table is on the Inbox (except `?`), and never while focus is in a
 * text field, a picker, a menu or a dialog (`blocksShortcuts`). Every key has a visible
 * button: the strip in the conversation pane, the handoff card, the row's own buttons.
 */
import type { DashboardAction, DashboardToHost } from '../../shared/messages';
import type { SessionDTO } from '../../shared/model';
import type { InboxView } from '../../shared/inbox';
import {
  SHORTCUTS,
  blocksShortcuts,
  caughtUpText,
  keyActionApplies,
  keySkip,
  nextItem,
  rowOrder,
  shortcutOf,
  stepRow,
  upNextCounts,
  upNextText,
  type FocusNode,
  type KeyAction,
  type ShortcutId,
} from '../../shared/inboxNext';
import { snoozeUntilFor, SNOOZE_CHOICES, type SnoozeChoice } from '../../shared/readState';
import type { InboxNextVia } from '../../shared/attention';
import { noteInboxAction, noteInboxNext, noteOpenCause } from '../common/attentionCause';
import { announceUpNext, handleInboxNext, handleInboxShortcut } from '../common/shellBus';

export interface InboxKeysDeps {
  app: HTMLElement;
  sessions(): readonly SessionDTO[];
  /** The Inbox as drawn now (the filter applied). */
  view(now: number): InboxView<SessionDTO>;
  /** The table is showing the Inbox. */
  active(): boolean;
  foldOpen(): boolean;
  /** The conversation on screen. */
  selectedKey(): string | undefined;
  openRow(key: string): void;
  post(msg: DashboardToHost): void;
  /** The ×'s path (same confirm rule): X closes the way × does. */
  close(key: string, action: DashboardAction): void;
  closeAction(s: SessionDTO): DashboardAction;
  /** A menu of the table's is open: it owns the keys. */
  menuOpen(): boolean;
  render(): void;
}

export interface InboxKeys {
  /** The window's keydown, after the table's own Escape handling. */
  keydown(e: KeyboardEvent): void;
  /** Esc with nothing else to close: let go of the focused row. */
  clearFocus(): void;
  /** Recompute the up-next bar (each snapshot and redraw). */
  publish(): void;
  /** The host's `dismissResult`: an X'd row is skipped only if it really closed. */
  closed(key: string, ok: boolean): void;
}

/** A session just dealt with is not "next" for this long, whatever the snapshot still says. */
const SKIP_MS = 15_000;
const HINT_MS = 4_000;

const SNOOZE_LABEL: Record<SnoozeChoice, string> = { '1h': '1 hour', '3h': '3 hours', tomorrow: 'Tomorrow 9:00' };

/** The chain `blocksShortcuts` reads: the element and its ancestors. */
function focusChain(start: Element | null): FocusNode[] {
  const out: FocusNode[] = [];
  for (let el: Element | null = start; el; el = el.parentElement) {
    out.push({ tag: el.tagName, role: el.getAttribute('role'), editable: el instanceof HTMLElement && el.isContentEditable });
  }
  return out;
}

export function createInboxKeys(deps: InboxKeysDeps): InboxKeys {
  const skips = new Map<string, number>();
  let caughtUp: string | undefined;
  let hint: string | undefined;
  let hintTimer: ReturnType<typeof setTimeout> | undefined;
  /** The Inbox row that last had focus: what a strip button acts on (clicking it moved the focus). */
  let focusKey: string | undefined;

  deps.app.addEventListener('focusin', (e) => {
    const row = (e.target as HTMLElement).closest<HTMLElement>('li.irow');
    focusKey = row?.dataset.key;
  });

  const skipList = (now: number): string[] => {
    for (const [k, until] of skips) if (until <= now) skips.delete(k);
    return [...skips.keys()];
  };
  const skip = (key: string) => skips.set(key, Date.now() + SKIP_MS);
  /** Rows X asked to close, waiting on the host's `dismissResult` (the confirm may be declined). */
  const closing = new Set<string>();
  const find = (key: string | undefined) => (key ? deps.sessions().find((s) => s.key === key) : undefined);

  function say(text: string): void {
    hint = text;
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(() => {
      hint = undefined;
      publish();
    }, HINT_MS);
    publish();
  }

  function publish(): void {
    const now = Date.now();
    const view = deps.view(now);
    const counts = upNextCounts(view, now, skipList(now));
    if (counts.decisions + counts.reviews > 0) caughtUp = undefined;
    announceUpNext({
      active: deps.active(),
      ...counts,
      text: upNextText(counts),
      ...(caughtUp ? { caughtUp: caughtUpText(view, now) } : {}),
      ...(hint ? { hint } : {}),
    });
  }

  function rowEl(key: string): HTMLElement | null {
    return deps.app.querySelector<HTMLElement>(`li.irow[data-key="${CSS.escape(key)}"]`);
  }

  function focusRow(key: string): void {
    const el = rowEl(key);
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: 'nearest' });
  }

  /** Open the next item (§6.2 N; R and *Mark reviewed → next* after marking `from`). */
  function next(via: InboxNextVia, from?: string, byKey = false): void {
    const now = Date.now();
    if (from) skip(from);
    const view = deps.view(now);
    const current = deps.selectedKey();
    const item = nextItem(view, now, { skip: skipList(now), ...(current !== undefined ? { current } : {}) });
    noteInboxNext(via, item?.target ?? 'none', item?.key);
    if (!item) {
      caughtUp = caughtUpText(view, now);
      publish();
      return;
    }
    caughtUp = undefined;
    if (item.key !== current) {
      if (byKey) noteOpenCause('keyboard');
      deps.openRow(item.key);
    }
    focusRow(item.key);
    publish();
  }

  handleInboxNext((r) => next(r.via, r.from, false));

  // ---- dialogs: the shortcut help (?) and the snooze picker (Shift+S) ----

  function dialog(label: string): HTMLDialogElement {
    const d = document.createElement('dialog');
    d.className = 'aw-shortcuts';
    d.setAttribute('aria-label', label);
    d.addEventListener('click', (e) => {
      if (e.target === d) d.close(); // a click on the backdrop
    });
    document.body.appendChild(d);
    return d;
  }

  let helpDialog: HTMLDialogElement | undefined;
  function openHelp(): void {
    if (!helpDialog) {
      helpDialog = dialog('Keyboard shortcuts');
      const h = document.createElement('h2');
      h.textContent = 'Keyboard shortcuts';
      const note = document.createElement('p');
      note.className = 'aw-shortcuts-note';
      note.textContent = 'On the Inbox, when you are not typing. Every key has a button too.';
      const table = document.createElement('table');
      for (const s of SHORTCUTS) {
        const tr = document.createElement('tr');
        const k = document.createElement('td');
        const kbd = document.createElement('kbd');
        kbd.textContent = s.keys;
        k.appendChild(kbd);
        const l = document.createElement('td');
        l.textContent = s.label;
        tr.append(k, l);
        table.appendChild(tr);
      }
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'ibtn secondary';
      close.textContent = 'Close';
      close.addEventListener('click', () => helpDialog?.close());
      helpDialog.append(h, note, table, close);
    }
    if (!helpDialog.open) helpDialog.showModal();
  }

  let pickDialog: HTMLDialogElement | undefined;
  function openSnoozePicker(key: string): void {
    pickDialog?.remove();
    const d = dialog('Snooze for');
    pickDialog = d;
    const h = document.createElement('h2');
    h.textContent = 'Snooze for…';
    const row = document.createElement('div');
    row.className = 'aw-shortcuts-choices';
    for (const choice of SNOOZE_CHOICES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `ibtn ${choice === '1h' ? 'primary' : 'secondary'}`;
      b.textContent = SNOOZE_LABEL[choice];
      b.addEventListener('click', () => {
        d.close();
        snooze(key, choice);
      });
      row.appendChild(b);
    }
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'ibtn quiet';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => d.close());
    d.addEventListener('close', () => d.remove());
    d.append(h, row, cancel);
    d.showModal();
  }

  // ---- actions ----

  const NOT_APPLICABLE: Record<KeyAction, string> = {
    allow: 'A and D answer a focused permission row. Move to one with J and K.',
    deny: 'A and D answer a focused permission row. Move to one with J and K.',
    review: 'Nothing to mark reviewed here.',
    snooze: 'Only a finished turn, a question or a plan can be snoozed.',
    park: 'Only a finished session with nothing open can be parked.',
    close: 'Nothing to close here.',
  };

  function snooze(key: string, choice: SnoozeChoice): void {
    deps.post({ type: 'action', key, action: 'snooze', until: snoozeUntilFor(choice, Date.now()), by: 'key' });
    noteInboxAction(key, 'snooze', 'key');
    skip(key);
    publish();
  }

  /** `target`: the row the action is about. A key uses the focused row; R, S, X and P fall back to the open conversation. */
  function act(action: KeyAction, key: string | undefined): void {
    const s = find(key);
    if (action === 'review') {
      // R: mark it reviewed when there is something to mark, then move on regardless (W3).
      const marked = s !== undefined && keyActionApplies('review', s);
      if (marked) {
        deps.post({ type: 'action', key: s.key, action: 'markReviewed', by: 'key' });
        noteInboxAction(s.key, 'review', 'key');
      }
      // Only a row R marked is "just dealt with"; R on a permission row hides nothing.
      next(marked ? 'after-review' : 'key', keySkip('review', marked) === 'now' ? s?.key : undefined, true);
      return;
    }
    if (!s || !keyActionApplies(action, s)) {
      say(NOT_APPLICABLE[action]);
      return;
    }
    switch (action) {
      case 'allow':
      case 'deny':
        deps.post({ type: 'action', key: s.key, action, ...(s.permissionRequestId ? { requestId: s.permissionRequestId } : {}) });
        noteInboxAction(s.key, action, 'key');
        // W1: the answered ask leaves, and the next item opens by itself.
        next('key', s.key, true);
        return;
      case 'snooze':
        snooze(s.key, '1h');
        return;
      case 'park':
        deps.post({ type: 'action', key: s.key, action: 'park', by: 'key' });
        noteInboxAction(s.key, 'park', 'key');
        skip(s.key);
        publish();
        return;
      case 'close': {
        noteInboxAction(s.key, 'close', 'key');
        const how = deps.closeAction(s);
        // A close may still be declined at its confirm: skip the row once it really closed.
        if (keySkip('close', true, how) === 'now') skip(s.key);
        else closing.add(s.key);
        deps.close(s.key, how);
        return;
      }
    }
  }

  function move(dir: 1 | -1, from: string | undefined): void {
    const order = rowOrder(deps.view(Date.now()), deps.foldOpen());
    const key = stepRow(order, from ?? deps.selectedKey(), dir);
    if (key) focusRow(key);
  }

  /**
   * One shortcut. `focused`: the Inbox row that has the keyboard focus (or, for a strip button,
   * the row that had it last). A and D need one; R, S, X and P fall back to the open conversation.
   */
  function run(id: ShortcutId, focused: string | undefined): void {
    switch (id) {
      case 'help':
        openHelp();
        return;
      case 'escape':
        clearFocus();
        return;
      case 'next':
        next('key', undefined, true);
        return;
      case 'down':
        move(1, focused);
        return;
      case 'up':
        move(-1, focused);
        return;
      case 'open':
        if (focused) {
          noteOpenCause('keyboard');
          deps.openRow(focused);
        } else say('Move to a row with J and K first.');
        return;
      case 'snoozePick': {
        const s = find(focused ?? deps.selectedKey());
        if (!s || !keyActionApplies('snooze', s)) say(NOT_APPLICABLE.snooze);
        else openSnoozePicker(s.key);
        return;
      }
      case 'allow':
      case 'deny':
        act(id, focused);
        return;
      default:
        act(id, focused ?? deps.selectedKey());
    }
  }

  // The strip's buttons, in the conversation pane.
  handleInboxShortcut((id) => {
    if (id !== 'help' && !deps.active()) return;
    if (id === 'next') next('button');
    else run(id, focusKey);
  });

  function clearFocus(): void {
    const active = document.activeElement;
    if (active instanceof HTMLElement && deps.app.contains(active) && active.closest('li.irow')) active.blur();
    focusKey = undefined;
  }

  return {
    keydown(e) {
      if (e.defaultPrevented) return;
      const id = shortcutOf(e);
      if (!id || id === 'open' || id === 'escape') return; // Enter on a row and Esc are the table's own handlers
      if (blocksShortcuts(focusChain(document.activeElement)) || blocksShortcuts(focusChain(e.target instanceof Element ? e.target : null))) return;
      if (document.querySelector('dialog[open], .aw-modal-layer:not([hidden])') || deps.menuOpen()) return;
      if (id !== 'help' && !deps.active()) return;
      e.preventDefault();
      const active = document.activeElement;
      const row = active instanceof HTMLElement && deps.app.contains(active) ? active.closest<HTMLElement>('li.irow') : null;
      run(id, row?.dataset.key);
    },
    clearFocus,
    publish,
    closed(key, ok) {
      if (!closing.delete(key)) return;
      if (ok) {
        skip(key);
        publish();
      }
    },
  };
}
