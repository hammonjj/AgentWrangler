/**
 * The Inbox on a phone (#212, `docs/plans/triage-inbox.md` §6.1, W4): the bottom bar, where a
 * tapped notification lands, and Esc as *Back to the list*. Pure decisions; the DOM half is
 * `webview/workbench/shell.ts` (the bar, the landing) and `webview/dashboard/main.ts` (the
 * row a landing reveals).
 *
 * No Node and no DOM (`src/shared`).
 */
import type { AppRoute, HomeRoute, ShellLayout, ShellSurface } from './appRoutes';
import type { InboxGroup } from './inbox';
import { inboxBadgeText } from './tabAttention';

// ---- the bottom bar ----

/** The bottom bar's tabs, left to right (#254): Chat, Work, Inbox · N, Projects. */
export type PhoneTab = 'chat' | 'work' | 'inbox' | 'projects';
export const PHONE_TABS: readonly PhoneTab[] = ['chat', 'work', 'inbox', 'projects'];

/** The routes the bar has no tab for, in the header's menu, so they stay reachable (#254). */
export const PHONE_MENU_ROUTES = ['sessions', 'agents', 'jobs', 'skills', 'preferences'] as const;

/**
 * Which tab is lit for what is on screen; none for the menu's routes and pages. `workOpen`: the
 * project's work is over the screen.
 */
export function currentPhoneTab(route: AppRoute, workOpen: boolean): PhoneTab | undefined {
  if (workOpen) return 'work';
  if (route.kind === 'conversation') return 'chat';
  if (route.kind === 'projects') return route.agentId ? 'chat' : 'projects';
  return route.kind === 'inbox' ? 'inbox' : undefined;
}

/** A route with a conversation on screen: what *Chat* comes back to. */
export function isChatRoute(route: AppRoute): boolean {
  return route.kind === 'conversation' ? !!route.key : route.kind === 'projects' && !!route.agentId;
}

/** Where *Chat* goes: the conversation last on screen, else the project last open, else the list. */
export function chatTarget(lastChat: AppRoute | undefined, lastProject: AppRoute): AppRoute {
  return lastChat && isChatRoute(lastChat) ? lastChat : lastProject;
}

/**
 * The route *Work* lies over: the one on screen when it already has a project's work beside it,
 * else the project last open. Undefined: no project has been chosen yet.
 */
export function workTarget(route: AppRoute, projectBeside: boolean, lastProject: AppRoute): AppRoute | undefined {
  if (projectBeside && (route.kind === 'conversation' || (route.kind === 'projects' && !!route.projectId))) return route;
  return lastProject.kind === 'projects' && lastProject.projectId ? lastProject : undefined;
}

/** What a screen reader hears for the *Work* tab, whose label carries only a number. */
export function workTabName(counts: { needsYou: number; runningWorkers: number; unknownWorkers: number } | undefined): string {
  if (!counts) return 'Work';
  if (counts.needsYou) return `Work, ${counts.needsYou} need${counts.needsYou === 1 ? 's' : ''} you`;
  const busy = counts.runningWorkers + counts.unknownWorkers;
  return busy ? `Work, ${busy} worker${busy === 1 ? '' : 's'} running` : 'Work';
}

/** `Inbox · 5`, or `Inbox` with nothing waiting (the count is the tab title's, D1). */
export function inboxTabLabel(count: number): string {
  const n = inboxBadgeText(count);
  return n ? `Inbox · ${n}` : 'Inbox';
}

/**
 * The bar is on every one-pane screen, a conversation's too (#254). The stylesheet hides it while
 * the on-screen keyboard is up: the composer needs the room.
 */
export function phoneTabsShown(surface: ShellSurface): boolean {
  return surface !== 'split';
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
