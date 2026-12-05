/**
 * Swiping Inbox rows with a finger (#212, `docs/plans/triage-inbox.md` §6.1): right marks a row
 * reviewed, left snoozes it for an hour. Which rows swipe which way, how far is far enough and
 * what undo sends are `shared/inboxSwipe.ts`; this file follows the finger and moves the row.
 *
 * Touch pointers only (a mouse drags text and right-clicks). Swipeable rows carry
 * `touch-action: pan-y` (dashboard.css), so the browser keeps vertical scrolling and hands the
 * sideways movement to these handlers. A gesture that turns out to be a scroll is let go at
 * once. The row's offset is written through the CSSOM (`--aw-swipe-x`), which the CSP allows.
 *
 * The table redraws `#app` on every snapshot, which would replace the row under the finger:
 * once the gesture is a swipe, `active()` tells `render()` to wait, and `onSettled` draws what
 * it held back. Before that, a redrawn row is found again by its key.
 */
import { commitDistance, swipeAxis, swipeCommit, swipeHint, swipeOffset, type SwipeAction, type SwipeActions } from '../../shared/inboxSwipe';

export interface InboxSwipeDeps {
  app: HTMLElement;
  /** What the row for `key` may do, or undefined when it does not swipe at all. */
  actionsFor(key: string): SwipeActions | undefined;
  /** Something else owns touches now (an open menu): no swipe starts. */
  blocked(): boolean;
  /** The row was let go past the commit distance. */
  commit(key: string, action: SwipeAction): void;
  /** The gesture is over, acted on or not: redraw anything held back. */
  onSettled(): void;
}

export interface InboxSwipe {
  /** A finger is on a row that may be swiping: hold redraws. */
  active(): boolean;
}

interface Track {
  key: string;
  row: HTMLElement;
  id: number;
  x0: number;
  y0: number;
  width: number;
  actions: SwipeActions;
  axis?: 'x' | 'y';
  dx: number;
}

export function createInboxSwipe(deps: InboxSwipeDeps): InboxSwipe {
  let track: Track | undefined;
  /** A swipe just ended: the click its release may produce must not open the row. */
  let swallowClick = false;

  const reset = (t: Track) => {
    t.row.classList.remove('swiping', 'swipe-right', 'swipe-left', 'swipe-armed');
    t.row.style.removeProperty('--aw-swipe-x');
    t.row.removeAttribute('data-swipe-hint');
  };

  const end = (commitIt: boolean) => {
    const t = track;
    track = undefined;
    if (!t) return;
    const action = commitIt && t.axis === 'x' ? swipeCommit(t.dx, t.actions, t.width) : undefined;
    if (t.axis === 'x') {
      swallowClick = true;
      setTimeout(() => (swallowClick = false), 400);
    }
    reset(t);
    if (action) deps.commit(t.key, action);
    deps.onSettled();
  };

  deps.app.addEventListener('pointerdown', (e: PointerEvent) => {
    if (e.pointerType !== 'touch' || !e.isPrimary || track || deps.blocked()) return;
    const target = e.target as HTMLElement;
    // Buttons, the inline reply and links keep their own touches.
    if (target.closest('button, a, input, textarea, select, .irow-reply')) return;
    const row = target.closest<HTMLElement>('li.irow');
    const key = row?.dataset.key;
    if (!row || !key) return;
    const actions = deps.actionsFor(key);
    if (!actions || (!actions.left && !actions.right)) return;
    track = { key, row, id: e.pointerId, x0: e.clientX, y0: e.clientY, width: row.getBoundingClientRect().width, actions, dx: 0 };
  });

  deps.app.addEventListener('pointermove', (e: PointerEvent) => {
    const t = track;
    if (!t || e.pointerId !== t.id) return;
    if (deps.blocked()) return end(false); // the long-press menu opened under the finger
    const dx = e.clientX - t.x0;
    const dy = e.clientY - t.y0;
    if (!t.axis) {
      t.axis = swipeAxis(dx, dy);
      if (t.axis === 'y') {
        end(false); // a scroll: the browser has it
        return;
      }
      if (!t.axis) return;
    }
    t.dx = dx;
    // A snapshot may have redrawn the list before the swipe locked (redraws wait only after).
    if (!t.row.isConnected) {
      const again = deps.app.querySelector<HTMLElement>(`li.irow[data-key="${CSS.escape(t.key)}"]`);
      if (!again) return end(false);
      t.row = again;
    }
    const offset = swipeOffset(dx, t.actions, t.width);
    const action = dx > 0 ? t.actions.right : t.actions.left;
    t.row.classList.add('swiping');
    t.row.classList.toggle('swipe-right', offset > 0);
    t.row.classList.toggle('swipe-left', offset < 0);
    const armed = action !== undefined && Math.abs(dx) >= commitDistance(t.width);
    t.row.classList.toggle('swipe-armed', armed);
    t.row.style.setProperty('--aw-swipe-x', `${Math.round(offset)}px`);
    if (action && offset !== 0) t.row.dataset.swipeHint = swipeHint(action, armed);
    else t.row.removeAttribute('data-swipe-hint');
  });

  deps.app.addEventListener('pointerup', (e: PointerEvent) => {
    if (track && e.pointerId === track.id) end(true);
  });
  deps.app.addEventListener('pointercancel', (e: PointerEvent) => {
    if (track && e.pointerId === track.id) end(false);
  });

  // Capture, before the pane's delegated click handler opens the row.
  deps.app.addEventListener(
    'click',
    (e) => {
      if (!swallowClick) return;
      swallowClick = false;
      e.stopPropagation();
      e.preventDefault();
    },
    true,
  );

  // Only once the gesture is a swipe: a tap or a long-press must not hold the long-press menu back.
  return { active: () => track?.axis === 'x' };
}
