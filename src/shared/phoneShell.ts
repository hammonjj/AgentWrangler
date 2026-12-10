/**
 * The Inbox on a phone (#212, `docs/plans/triage-inbox.md` §6.1, W4): the bottom bar, where a
 * tapped notification lands, and Esc as *Back to the list*. Pure decisions; the DOM half is
 * `webview/workbench/shell.ts` (the bar, the landing) and `webview/dashboard/main.ts` (the
 * row a landing reveals).
 *
 * No Node and no DOM (`src/shared`).
 */
import type { AppRoute, HomeRoute, ShellLayout, ShellSurface, TableRouteView } from './appRoutes';
import type { InboxGroup } from './inbox';
import { inboxBadgeText } from './tabAttention';

// ---- the bottom bar ----

/** The bottom bar's tabs, left to right (§6.1): Inbox · N, All, Agents, More. */
export type PhoneTab = 'inbox' | 'sessions' | 'agents' | 'jobs' | 'more';
export const PHONE_TABS: readonly PhoneTab[] = ['inbox', 'sessions', 'agents', 'jobs', 'more'];

/** The routes *More* holds: everything the bar has no tab for. */
export type MoreRoute = 'missions' | 'analytics' | 'preferences';

/**
 * Which tab is lit for what is on screen. A conversation belongs to the view that opened it,
 * as in the top bar; Jobs, Missions, Analytics and the pages are under *More*.
 */
export function currentPhoneTab(route: AppRoute, tableView: TableRouteView | undefined): PhoneTab {
  const kind = route.kind === 'conversation' ? (tableView ?? 'sessions') : route.kind;
  if (kind === 'inbox' || kind === 'sessions' || kind === 'agents' || kind === 'jobs') return kind;
  return 'more';
}

/** `Inbox · 5`, or `Inbox` with nothing waiting (the count is the tab title's, D1). */
export function inboxTabLabel(count: number): string {
  const n = inboxBadgeText(count);
  return n ? `Inbox · ${n}` : 'Inbox';
}

/** The bar shows on a table screen only: a conversation needs the room for its composer. */
export function phoneTabsShown(surface: ShellSurface): boolean {
  return surface === 'table' || surface === 'analytics' || surface === 'page';
}

// ---- a tapped notification ----

/**
 * Where a tapped notice goes (§6.1, W4: "tapping it opens the Inbox at the decision").
 *
 * - With the Inbox off, as before: the conversation it names, or nothing.
 * - No session (a digest, *3 finished, unread for 30+ min*): the Inbox.
 * - Side by side: the conversation, with the Inbox beside it at its row.
 * - One pane at a time: the Inbox at its row. A decision is answered right there (Allow is on
 *   the row: two taps from the lock screen); anything else opens its conversation from there,
 *   so *‹ Inbox* goes back to the list (`revealPlan`).
 */
export interface NoticeLanding {
  route: AppRoute;
  /** Put the table on the Inbox first. */
  inbox: boolean;
  /** The row to bring into view and mark. */
  reveal?: string;
}

export function noticeLanding(key: string | undefined, layout: ShellLayout, home: HomeRoute): NoticeLanding {
  if (home !== 'inbox') return key ? { route: { kind: 'conversation', key }, inbox: false } : { route: { kind: home }, inbox: false };
  if (!key) return { route: { kind: 'inbox' }, inbox: true };
  if (layout === 'split') return { route: { kind: 'conversation', key }, inbox: true, reveal: key };
  return { route: { kind: 'inbox' }, inbox: true, reveal: key };
}

/**
 * What the table does with a row a landing revealed: on one pane at a time, a decision stays on
 * the list (its buttons are the answer) and anything else opens; side by side the conversation
 * is already open beside it, so the row is only shown.
 */
export function revealPlan(group: InboxGroup | undefined, layout: ShellLayout): 'show' | 'open' {
  if (layout === 'split') return 'show';
  return group === 'decision' ? 'show' : 'open';
}

/**
 * A notice's own hash change (the relay loader sets `#/c/<key>` after telling the page about
 * the tap) arrives after the landing has already happened: within this long, for the same key,
 * it is the same tap and is absorbed rather than followed.
 */
export const NOTICE_ECHO_MS = 3000;

export function isNoticeEcho(route: AppRoute, pending: { key?: string; at: number } | undefined, now: number): boolean {
  if (!pending || now - pending.at > NOTICE_ECHO_MS) return false;
  return route.kind === 'conversation' && route.key !== undefined && route.key === pending.key;
}

/** How long a revealed row stays marked. */
export const REVEAL_MS = 4000;
/** A reveal whose session has not arrived by then is dropped (it ended, or never existed). */
export const REVEAL_WAIT_MS = 20_000;

// ---- Esc ----

/**
 * Esc on a phone with a keyboard (§6.2: *Back to the list*): from a lone conversation, back to
 * the view it came from. Never while typing, a dialog is open, or side by side (where the list
 * is already on screen and Esc lets go of the focused row instead).
 */
export function escGoesBack(surface: ShellSurface, typing: boolean, dialogOpen: boolean): boolean {
  return surface === 'conversation' && !typing && !dialogOpen;
}
