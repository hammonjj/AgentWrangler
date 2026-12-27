/**
 * What the panes and the browser app shell (#133) tell each other, in the one
 * document they share.
 *
 * The panes do not know there is a shell, and must keep working without one
 * (a VSCode-style host has none): they only *announce* what they show and
 * *accept* requests to show something else. The shell (`workbench/shell.ts`)
 * listens to the announcements to keep the URL right, and makes the requests
 * when the URL changes.
 *
 * Announcements are remembered, so a listener that subscribes late (the shell
 * evaluates after both panes) still hears the latest one.
 *
 * Browser-only; no messages cross the wire here.
 */

import type { AppRoute, DashboardTableView, TableRouteView } from '../../shared/appRoutes';
import type { ProjectView } from '../../shared/projectViews';

type Listener<T> = (value: T) => void;

/** A value with a last-known state: late subscribers get it at once. */
function topic<T>() {
  const listeners = new Set<Listener<T>>();
  let last: { value: T } | undefined;
  return {
    emit(value: T): void {
      last = { value };
      for (const l of [...listeners]) l(value);
    },
    on(listener: Listener<T>, replay = true): () => void {
      listeners.add(listener);
      if (replay && last) listener(last.value);
      return () => listeners.delete(listener);
    },
  };
}

// ---- the table's view ----

export interface TableViewAnnouncement {
  view: DashboardTableView;
  /** A tab was clicked (or a mission chip): a navigation, not a repaint. */
  user: boolean;
  /** The table has had a snapshot, so it knows whether Missions exists. */
  settled: boolean;
}

const tableViewShown = topic<TableViewAnnouncement>();
const tableViewWanted = topic<TableRouteView>();

/** The dashboard: this is the view on screen now. Cheap to repeat; listeners de-duplicate. */
export const announceTableView = (a: TableViewAnnouncement): void => tableViewShown.emit(a);
export const onTableViewShown = (l: Listener<TableViewAnnouncement>): (() => void) => tableViewShown.on(l);

/** The shell: switch the table to this view. Not replayed: a request is a moment. */
export const requestTableView = (view: TableRouteView): void => tableViewWanted.emit(view);
export const onTableViewRequest = (l: Listener<TableRouteView>): (() => void) => tableViewWanted.on(l, false);

// ---- agents that need you ----

const attentionShown = topic<number>();

/** The dashboard: this many agents need you now (#144). Cheap to repeat. */
export const announceAttention = (count: number): void => attentionShown.emit(count);
export const onAttention = (l: Listener<number>): (() => void) => attentionShown.on(l);

// ---- the Inbox (#205) ----

export interface InboxAnnouncement {
  /** `inbox.enabled`: the Inbox is the home route (`#/`). */
  enabled: boolean;
}

const inboxShown = topic<InboxAnnouncement>();

/** The dashboard, on every snapshot: the Inbox setting. Cheap to repeat. The badge comes from `onAttention`. */
export const announceInbox = (a: InboxAnnouncement): void => inboxShown.emit(a);
export const onInbox = (l: Listener<InboxAnnouncement>): (() => void) => inboxShown.on(l);

// ---- the conversation ----

export interface ConversationAnnouncement {
  key: string;
  /** The same conversation's key before this one, when it changed key in place. */
  previous?: string;
  /** The durable agent that holds this conversation, when one does (#240). */
  agentId?: string;
}

const conversationShown = topic<ConversationAnnouncement>();

/** The conversation pane: it is showing this session now. */
export const announceConversation = (a: ConversationAnnouncement): void => conversationShown.emit(a);
export const onConversationShown = (l: Listener<ConversationAnnouncement>): (() => void) => conversationShown.on(l);

// ---- the project workspace (#240) ----

const projectsShown = topic<readonly ProjectView[]>();

/** The dashboard, on every snapshot: the daemon's projects. */
export const announceProjects = (projects: readonly ProjectView[]): void => projectsShown.emit(projects);
export const onProjects = (l: Listener<readonly ProjectView[]>): (() => void) => projectsShown.on(l);

export interface WorkspaceSelection {
  projectId?: string;
  agentId?: string;
}

const workspaceSelected = topic<WorkspaceSelection>();

/**
 * The shell, when the route's project or agent changes. The rail marks it; the chat workspace (#245)
 * and the work panel (`#wbWork`, #248) take their subject from here.
 */
export const announceWorkspaceSelection = (s: WorkspaceSelection): void => workspaceSelected.emit(s);
export const onWorkspaceSelection = (l: Listener<WorkspaceSelection>): (() => void) => workspaceSelected.on(l);

// ---- one worker in the work panel, from the conversation pane (#253) ----

export interface WorkInspectRequest {
  workId: string;
  workerId: string;
}

let workInspectHandler: ((r: WorkInspectRequest) => Promise<boolean>) | undefined;

/** The workbench: show a worker in the work panel when asked. One handler. */
export function handleWorkInspect(handler: (r: WorkInspectRequest) => Promise<boolean>): void {
  workInspectHandler = handler;
}

/** A work card's *Inspect*. False when there is no panel on this page, or it does not list that worker. */
export function requestWorkInspect(r: WorkInspectRequest): Promise<boolean> {
  return workInspectHandler ? workInspectHandler(r) : Promise.resolve(false);
}

// ---- session actions from the conversation pane (#208) ----

/**
 * What the handoff card asks of a session. The table carries it out exactly as its own row
 * menu and × do (the same `action` message, the same confirm rule and the same pending-row
 * move), so a card button is never a second path to the daemon.
 */
export interface SessionActionRequest {
  key: string;
  /** `park` (#210): the handoff card's *Park*. */
  action: 'markReviewed' | 'markUnread' | 'snooze' | 'dismiss' | 'park';
  /** `snooze`: when it ends (ms epoch). */
  until?: number;
  by?: 'button' | 'key' | 'swipe';
}

let sessionActionHandler: ((r: SessionActionRequest) => void) | undefined;

/** The table: carry out session actions asked for by the conversation pane. One handler. */
export function handleSessionActions(handler: (r: SessionActionRequest) => void): void {
  sessionActionHandler = handler;
}

/** The conversation pane: do this to a session. False when no table is there to do it. */
export function requestSessionAction(r: SessionActionRequest): boolean {
  if (!sessionActionHandler) return false;
  sessionActionHandler(r);
  return true;
}

// ---- the next Inbox item (#208 → S7) ----

/**
 * Open the next Inbox item, as *Mark reviewed → next* asks after marking `from` reviewed.
 * S7 (`nextItem`) registers the handler; until it does, a request does nothing and returns
 * false, so the card only marks reviewed.
 */
export interface InboxNextRequest {
  via: 'after-review' | 'button' | 'key' | 'upnext';
  /** The session just dealt with: it is not the next item even if the snapshot still says unread. */
  from?: string;
}

let inboxNextHandler: ((r: InboxNextRequest) => void) | undefined;

/** S7: open the next item when asked. One handler; a later call replaces it. */
export function handleInboxNext(handler: (r: InboxNextRequest) => void): void {
  inboxNextHandler = handler;
}

/** Ask for the next Inbox item. False when nothing handles it yet. */
export function requestInboxNext(r: InboxNextRequest): boolean {
  if (!inboxNextHandler) return false;
  inboxNextHandler(r);
  return true;
}

// ---- the up-next bar and the shortcut strip (#209) ----

/**
 * What the conversation pane shows above and below its composer while the table is on the
 * Inbox: the up-next bar (*Up next: N decisions · M reviews* with *Go*), *All caught up* after a
 * next found nothing, and the shortcut strip. The table works it out; the pane only draws it.
 */
export interface UpNextAnnouncement {
  /** The table is on the Inbox: the bar and the strip apply. */
  active: boolean;
  decisions: number;
  reviews: number;
  /** `Up next: …`, or empty when both counts are zero. */
  text: string;
  /** Set after a next found nothing, until something is waiting again: the *All caught up* line. */
  caughtUp?: string;
  /** A short note for a key that did not apply here ("A and D answer a focused permission row"). */
  hint?: string;
}

const upNextShown = topic<UpNextAnnouncement>();

export const announceUpNext = (a: UpNextAnnouncement): void => upNextShown.emit(a);
export const onUpNext = (l: Listener<UpNextAnnouncement>): (() => void) => upNextShown.on(l);

/** The shortcut strip's buttons (#209): the same actions as the keys, carried out by the table. */
export type InboxShortcutRequest = 'next' | 'down' | 'up' | 'open' | 'review' | 'snooze' | 'snoozePick' | 'allow' | 'deny' | 'close' | 'park' | 'help' | 'escape';

let shortcutHandler: ((id: InboxShortcutRequest) => void) | undefined;

/** The table: carry out a shortcut asked for by a button outside it. One handler. */
export function handleInboxShortcut(handler: (id: InboxShortcutRequest) => void): void {
  shortcutHandler = handler;
}

/** A strip button: run this shortcut. False when no table is there to run it. */
export function requestInboxShortcut(id: InboxShortcutRequest): boolean {
  if (!shortcutHandler) return false;
  shortcutHandler(id);
  return true;
}

// ---- a tapped notification's row (#212) ----

/**
 * Bring an Inbox row into view and mark it: a tapped notice landed on it. `layout` says what
 * the table does next (`shared/phoneShell.ts` `revealPlan`): side by side only show it; one
 * pane at a time, a decision stays on the list and anything else opens.
 */
export interface InboxRevealRequest {
  key: string;
  layout: 'split' | 'single';
}

let inboxRevealHandler: ((r: InboxRevealRequest) => void) | undefined;

/** The table: reveal rows when asked. One handler. */
export function handleInboxReveal(handler: (r: InboxRevealRequest) => void): void {
  inboxRevealHandler = handler;
}

/** The shell: reveal this row. False when no table is there to do it. */
export function requestInboxReveal(r: InboxRevealRequest): boolean {
  if (!inboxRevealHandler) return false;
  inboxRevealHandler(r);
  return true;
}

// ---- routes, for code outside the shell ----

const routeWanted = topic<AppRoute>();

/**
 * Go to a route of the browser shell, as if a link to it were followed. Does
 * nothing where there is no shell. For the pairing UI
 * (#137): `openRoute({ kind: 'pair' })`.
 */
export const openRoute = (route: AppRoute): void => routeWanted.emit(route);
export const onOpenRoute = (l: Listener<AppRoute>): (() => void) => routeWanted.on(l, false);

/**
 * Pages of the shell's own (Preferences, Pair a device) draw a placeholder
 * until something mounts real content: `registerPage('pair', (root) => …)` is
 * called with the page's content element each time the page is shown.
 */
export type PageKind = Extract<AppRoute['kind'], 'preferences' | 'connect' | 'pair'>;
const pages = new Map<PageKind, (root: HTMLElement) => void>();

export function registerPage(kind: PageKind, mount: (root: HTMLElement) => void): void {
  pages.set(kind, mount);
}

export function pageMounter(kind: PageKind): ((root: HTMLElement) => void) | undefined {
  return pages.get(kind);
}
