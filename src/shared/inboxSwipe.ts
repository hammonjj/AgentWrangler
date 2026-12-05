/**
 * Swiping an Inbox row on a phone (#212, `docs/plans/triage-inbox.md` §6.1): right marks it
 * reviewed, left snoozes it for an hour, each with an undo toast. The rules live here, pure and
 * tested; `webview/dashboard/inboxSwipe.ts` follows the finger.
 *
 * A swipe is an accelerator, never the only way (D7): every action it offers is also in the
 * row's long-press menu (`rowMenu.ts`, *Mark reviewed*, *Snooze 1 hour*) or on the row itself
 * (a question's *Snooze* button). A permission row never swipes: Allow and Deny are decisions
 * that need a deliberate tap, and a swipe meant for the row below must not answer one.
 *
 * No Node and no DOM (`src/shared`).
 */
import type { DashboardAction } from './messages';
import type { ReadState } from './readState';
import { isUnread, type InboxGroup, type InboxSession } from './inbox';
import { inboxAskButtons, type InboxRowSession } from './inboxRow';

export type SwipeDirection = 'right' | 'left';
/** What a swipe does: the `inbox.action` it records. */
export type SwipeAction = 'review' | 'snooze';

export interface SwipeActions {
  right?: 'review';
  left?: 'snooze';
}

/**
 * Which way a row may be swiped. Right: an unread *Your turn* row (marking a reviewed one
 * reviewed would do nothing). Left: a finished turn that is not already snoozed, or a question
 * or plan, which can be snoozed from its row (#207, W8).
 */
export function swipeActionsOf(s: InboxSession & InboxRowSession, group: InboxGroup, now: number): SwipeActions {
  const out: SwipeActions = {};
  if (group === 'turn') {
    if (isUnread(s, now)) out.right = 'review';
    if ((s.status === 'waiting' || s.status === 'done') && s.read !== 'snoozed') out.left = 'snooze';
  } else if (group === 'decision' && inboxAskButtons(s).includes('snooze')) {
    out.left = 'snooze';
  }
  return out;
}

export function actionFor(actions: SwipeActions, dir: SwipeDirection): SwipeAction | undefined {
  return dir === 'right' ? actions.right : actions.left;
}

/** Below this much movement nobody has decided anything: it could still be a tap or a scroll. */
export const SWIPE_LOCK_PX = 10;

/**
 * Whether a gesture has become a sideways swipe (`x`), a scroll (`y`), or neither yet. A
 * sideways swipe needs the finger to move clearly more across than down, so a slightly slanted
 * scroll stays a scroll.
 */
export function swipeAxis(dx: number, dy: number): 'x' | 'y' | undefined {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (Math.max(ax, ay) < SWIPE_LOCK_PX) return undefined;
  return ax > ay * 1.5 ? 'x' : 'y';
}

/** How far a row must travel to act: a third of its width, and never less than this. */
export const SWIPE_COMMIT_MIN_PX = 72;
export const SWIPE_COMMIT_SHARE = 0.33;

export function commitDistance(width: number): number {
  return Math.max(SWIPE_COMMIT_MIN_PX, Math.round(width * SWIPE_COMMIT_SHARE));
}

/**
 * Where the row is drawn for a finger `dx` along: with it in a direction that acts, and held at
 * 0 in one that does not (so a row that cannot be reviewed does not pretend it can be).
 */
export function swipeOffset(dx: number, actions: SwipeActions, width: number): number {
  const dir: SwipeDirection = dx >= 0 ? 'right' : 'left';
  if (!actionFor(actions, dir)) return 0;
  const max = Math.max(width, 1);
  return Math.max(-max, Math.min(max, dx));
}

/** The swipe acts when let go past the commit distance, in a direction that has an action. */
export function swipeCommit(dx: number, actions: SwipeActions, width: number): SwipeAction | undefined {
  if (Math.abs(dx) < commitDistance(width)) return undefined;
  return actionFor(actions, dx > 0 ? 'right' : 'left');
}

/** The label under the row while it moves: what letting go will do, or that it is too short yet. */
export function swipeHint(action: SwipeAction, armed: boolean): string {
  const word = action === 'review' ? 'Reviewed' : 'Snooze 1h';
  return armed ? word : `${word}…`;
}

/** The message a swipe sends: the read-state action, recorded `by: swipe` (S1's `session.read`). */
export function swipeMessage(key: string, action: SwipeAction): { type: 'action'; key: string; action: DashboardAction; by: 'swipe' } {
  return { type: 'action', key, action: action === 'review' ? 'markReviewed' : 'snooze', by: 'swipe' };
}

/**
 * What *Undo* sends to put the row back as it was: a review undone is unread again; a snooze
 * undone goes back to what it was before (reviewed, or unread).
 */
export function undoMessage(key: string, before: ReadState | undefined): { type: 'action'; key: string; action: DashboardAction; by: 'button' } {
  return { type: 'action', key, action: before === 'reviewed' ? 'markReviewed' : 'markUnread', by: 'button' };
}

/** The toast after a swipe. */
export function swipeToastText(action: SwipeAction, title: string): string {
  const name = title.length > 40 ? `${title.slice(0, 39).trimEnd()}…` : title;
  return action === 'review' ? `Marked reviewed: ${name}` : `Snoozed for 1 hour: ${name}`;
}

/** How long the undo toast stays. Long enough to read and reach for it with a thumb. */
export const UNDO_TOAST_MS = 6000;
