/**
 * The browser app shell's routes (#133, plan §5): which screen a URL means,
 * which panes a viewport shows for it, and how the shell keeps the URL, the
 * table's view and the conversation in step.
 *
 * Routes live in the hash (`#/missions`, `#/c/<key>`). The server serves the
 * page only at `/`, so a path router would need it to answer every route with
 * the same document; a hash never reaches the server, survives a reload and
 * gives the back button something to go back to.
 *
 * Everything here is pure: the DOM half is `src/webview/workbench/shell.ts`,
 * which feeds `routerStep` what happened and carries out the effects it returns.
 * No Node or DOM imports (`src/shared`).
 */

import { agentDraftKey } from './durableAgents';
import type { ProjectView } from './projectViews';

export type AppRoute =
  /** Durable agents (#179): the configured identities you come back to. */
  | { kind: 'agents' }
  /** The triage Inbox (#205): sessions grouped by what you have to do. `#/` when `inbox.enabled`. */
  | { kind: 'inbox' }
  /** Runtime sessions, *All sessions*: the fleet console. Was called Agents before #179; `#/` lands here with the Inbox off. */
  | { kind: 'sessions' }
  | { kind: 'missions' }
  /** Scheduled jobs (#166): work the daemon starts at a set time. */
  | { kind: 'jobs' }
  /** Installed skills: find one and start a conversation with it. */
  | { kind: 'skills' }
  /**
   * The project workspace (#240): the project rail, and beside it the chosen durable agent's
   * conversation. Stable ids only, never a session id, so a link survives resume and compaction
   * (`docs/plans/project-workspaces.md` §2). `agentId` only with a `projectId`.
   */
  | { kind: 'projects'; projectId?: string; agentId?: string }
  /** No key: whatever the conversation pane is showing. */
  | { kind: 'conversation'; key?: string }
  /** Preferences, mounted by `webview/preferences/pane.ts` (#135). */
  | { kind: 'preferences' }
  /** The guided steps for reaching the workbench from a phone or another computer. */
  | { kind: 'connect' }
  /** Pairing a device (#137): a page the pairing UI mounts into. */
  | { kind: 'pair' };

export type RouteKind = AppRoute['kind'];

/** The routes the table pane draws: Agents, the Inbox, its session views and Missions. */
export type TableRoute = Extract<AppRoute, { kind: 'projects' | 'agents' | 'inbox' | 'sessions' | 'jobs' | 'skills' | 'missions' }>;

/**
 * The table's views as the shell names them. `sessions` is Status or Project,
 * whichever the table last used: the URL does not care how rows are grouped.
 */
export type TableRouteView = 'projects' | 'agents' | 'inbox' | 'sessions' | 'jobs' | 'skills' | 'missions';

/** The dashboard's own view names (`TableView` in `dashboard/main.ts`). */
export type DashboardTableView = 'projects' | 'agents' | 'inbox' | 'status' | 'project' | 'jobs' | 'skills' | 'missions';

/** What the bare URL (`#/`) opens: the Inbox while `inbox.enabled` is on (#205), else the session table. */
export type HomeRoute = 'inbox' | 'sessions';

/** The URL names no route at all (`#/`, `#`, nothing): it opens the home route. */
export function isBareHash(hash: string): boolean {
  return hash.replace(/^#/, '').replace(/^\/+/, '').replace(/\/+$/, '') === '';
}

/** Routes that no longer exist; `parseRoute` sends them home and the shell rewrites the URL. */
const REMOVED_ROUTES: readonly string[] = ['analytics'];

export function isRemovedRoute(hash: string): boolean {
  const head = hash.replace(/^#/, '').replace(/^\/+/, '').split('/')[0] ?? '';
  return REMOVED_ROUTES.includes(head);
}

export function parseRoute(hash: string, home: HomeRoute = 'sessions'): AppRoute {
  const path = hash.replace(/^#/, '').replace(/^\/+/, '').replace(/\/+$/, '');
  const [head = '', ...rest] = path.split('/');
  switch (head) {
    // The bare URL is the home route: the Inbox (#205), or with it off the
    // session table it always opened, through the rename (#179) too.
    case '':
      return { kind: home };
    case 'inbox':
      return { kind: 'inbox' };
    case 'sessions':
      return { kind: 'sessions' };
    case 'agents':
      return { kind: 'agents' };
    case 'jobs':
      return { kind: 'jobs' };
    case 'skills':
      return { kind: 'skills' };
    case 'missions':
      return { kind: 'missions' };
    case 'p': {
      const projectId = decodeSegment(rest[0]);
      if (!projectId) return { kind: 'projects' };
      const agentId = rest[1] === 'a' ? decodeSegment(rest[2]) : undefined;
      return { kind: 'projects', projectId, ...(agentId ? { agentId } : {}) };
    }
    case 'analytics':
      // Removed (#220): an old bookmark opens the home route.
      return { kind: home };
    case 'preferences':
      return rest[0] === 'pair' ? { kind: 'pair' } : { kind: 'preferences' };
    case 'pair':
      return { kind: 'pair' };
    case 'connect':
      return { kind: 'connect' };
    case 'c': {
      const raw = rest.join('/');
      if (!raw) return { kind: 'conversation' };
      try {
        return { kind: 'conversation', key: decodeURIComponent(raw) };
      } catch {
        return { kind: 'conversation' }; // a malformed escape: not a key we could have written
      }
    }
    default:
      return { kind: 'sessions' };
  }
}

/** One path segment of a project route; a malformed escape is not an id we could have written. */
function decodeSegment(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw) || undefined;
  } catch {
    return undefined;
  }
}

export function formatRoute(route: AppRoute): string {
  switch (route.kind) {
    case 'projects': {
      if (!route.projectId) return '#/p';
      const project = `#/p/${encodeURIComponent(route.projectId)}`;
      return route.agentId ? `${project}/a/${encodeURIComponent(route.agentId)}` : project;
    }
    case 'conversation':
      return route.key ? `#/c/${encodeURIComponent(route.key)}` : '#/c';
    case 'pair':
      return '#/preferences/pair';
    default:
      return `#/${route.kind}`;
  }
}

export function sameRoute(a: AppRoute, b: AppRoute): boolean {
  return formatRoute(a) === formatRoute(b);
}

/** What the route's heading says, and what the tab's title starts with. */
export function routeTitle(route: AppRoute): string {
  switch (route.kind) {
    case 'projects':
      return 'Projects';
    case 'agents':
      return 'Agents';
    case 'inbox':
      return 'Inbox';
    case 'sessions':
      return 'All sessions';
    case 'jobs':
      return 'Jobs';
    case 'skills':
      return 'Skills';
    case 'missions':
      return 'Missions';
    case 'conversation':
      return 'Conversation';
    case 'preferences':
      return 'Preferences';
    case 'connect':
      return 'Connect a device';
    case 'pair':
      return 'Pair a device';
  }
}

export function isTableRoute(route: AppRoute): route is TableRoute {
  return route.kind === 'projects' || route.kind === 'agents' || route.kind === 'inbox' || route.kind === 'sessions' || route.kind === 'jobs' || route.kind === 'skills' || route.kind === 'missions';
}

export function tableViewOf(route: TableRoute): TableRouteView {
  return route.kind;
}

export function routeOfTableView(view: TableRouteView | DashboardTableView): TableRoute {
  if (view === 'projects' || view === 'agents' || view === 'inbox' || view === 'jobs' || view === 'skills' || view === 'missions') return { kind: view };
  return { kind: 'sessions' };
}

export function shellTableView(view: DashboardTableView): TableRouteView {
  return view === 'projects' || view === 'agents' || view === 'inbox' || view === 'jobs' || view === 'skills' || view === 'missions' ? view : 'sessions';
}

// ---- layout ----

/**
 * At or above this viewport width the shell shows today's split; below it, one
 * pane at a time. The viewport, not a pane: the shell owns the window, the
 * panes still size off themselves. Two panes at their 260 px floor plus room
 * to drag is about this.
 */
export const SPLIT_MIN_VIEWPORT_PX = 800;

export type ShellLayout = 'split' | 'single';

export function layoutFor(viewportWidth: number): ShellLayout {
  return viewportWidth >= SPLIT_MIN_VIEWPORT_PX ? 'split' : 'single';
}

/** What is on screen: both panes, one of them, or a page of the shell's own. */
export type ShellSurface = 'split' | 'table' | 'conversation' | 'page';

export function surfaceFor(route: AppRoute, layout: ShellLayout): ShellSurface {
  if (route.kind === 'preferences' || route.kind === 'connect' || route.kind === 'pair') return 'page';
  if (layout === 'split') return 'split';
  if (route.kind === 'projects') return route.agentId ? 'conversation' : 'table';
  return route.kind === 'conversation' ? 'conversation' : 'table';
}

/**
 * Whether the table's pane is on screen for a surface. The conversation and the shell's own
 * pages hide it, and a table nobody can see is not sent snapshots (#191).
 */
export function tableShownOn(surface: ShellSurface): boolean {
  return surface !== 'conversation' && surface !== 'page';
}

/**
 * Set on `<body>` while a project route's conversation is not up yet (#240): one pane at a time the
 * table is hidden, but the project data that says why (an unknown agent, a moved link) comes in its
 * snapshot, so it is asked for until the conversation is there.
 */
export const NEEDS_TABLE_CLASS = 'aw-needs-table';

/** `tableShownOn` for the surface a page's body classes (`aw-surface-*`, set by the shell) name; shown when none does. */
export function tableShownForClasses(classes: { contains(name: string): boolean }): boolean {
  if (classes.contains(NEEDS_TABLE_CLASS)) return true;
  for (const s of ['conversation', 'page'] as const) if (classes.contains(`aw-surface-${s}`)) return false;
  return true;
}

/**
 * Where the shell's Back button goes from a route that hides the table:
 * the table view last used, or Preferences from a page under it.
 */
export function backRoute(route: AppRoute, tableView: TableRouteView | undefined): AppRoute | undefined {
  switch (route.kind) {
    case 'projects':
      // The list, not the project: `#/p/<id>` would go straight back into its default agent.
      return route.agentId ? { kind: 'projects' } : undefined;
    case 'conversation':
    case 'preferences':
    case 'connect':
      return routeOfTableView(tableView ?? 'sessions');
    case 'pair':
      return { kind: 'preferences' };
    default:
      return undefined;
  }
}

// ---- the router ----

export interface RouterState {
  route: AppRoute;
  /** The conversation the pane last said it is showing. */
  shownKey?: string;
  /** A conversation the shell asked for and has not seen arrive yet. */
  requestedKey?: string;
  /** The table's view as it last said; undefined before it has said. */
  tableView?: TableRouteView;
  /** The durable agent whose conversation the pane last said it is showing; undefined for any other. */
  shownAgent?: string;
  /** The host pointed the conversation somewhere else since it last showed the route's agent (#240). */
  navigated?: boolean;
  /** The daemon's project list, once the table has had a snapshot. */
  projects?: readonly ProjectView[];
  /** The route agent's current conversation as last listed, to follow it when it changes. */
  agentCurrent?: { agentId: string; key?: string };
}

export type RouterEffect =
  /** Write the URL. Never fires `hashchange`: `pushState`/`replaceState`. */
  | { type: 'history'; mode: 'push' | 'replace'; route: AppRoute }
  /** Point the conversation pane at this session, as a row click does. */
  | { type: 'showConversation'; key: string }
  /** Switch the table to this view. */
  | { type: 'tableView'; view: TableRouteView }
  /** Move focus to the route's heading. */
  | { type: 'focusHeading' }
  /** Show this durable agent's conversation (or its empty one), as the Agents view does (#240). */
  | { type: 'openAgent'; id: string };

export type RouterInput =
  /** The page loaded on this URL; the conversation pane remembered `savedKey`. */
  | { type: 'start'; route: AppRoute; savedKey?: string }
  /** The URL changed under the shell: back, forward, a link, a typed hash. */
  | { type: 'hash'; route: AppRoute }
  /** The shell itself goes somewhere: its Back button, `openRoute`. */
  | { type: 'go'; route: AppRoute; replace?: boolean }
  /** The host pointed this client's conversation somewhere (`navigate` on the shell channel). */
  | { type: 'navigate'; target: 'conversation' | 'workbench'; key?: string }
  /**
   * The conversation pane is showing `key` now; `previous` when the same conversation changed key,
   * `agentId` when a durable agent holds it.
   */
  | { type: 'conversationShown'; key: string; previous?: string; agentId?: string }
  /** The daemon's project list arrived (#240). */
  | { type: 'projects'; projects: readonly ProjectView[] }
  /**
   * The table is on `view`. `user`: because someone clicked its tab. `settled`:
   * the table has had a snapshot, so it knows whether Missions exists at all.
   */
  | { type: 'tableViewShown'; view: TableRouteView; user: boolean; settled: boolean }
  /**
   * The home route changed (`inbox.enabled` was read or switched, #205) while the URL is bare:
   * show the new one, leaving the URL bare and focus where it is.
   */
  | { type: 'home'; route: AppRoute };

export interface RouterStep {
  state: RouterState;
  effects: RouterEffect[];
}

export function initialRouterState(): RouterState {
  return { route: { kind: 'sessions' } };
}

/** The conversation pane is showing this agent's current conversation, as last listed. */
function stillShown(state: RouterState, agentId: string): boolean {
  if (state.shownAgent !== agentId || !state.shownKey) return false;
  const agent = state.projects?.flatMap((p) => p.agents).find((a) => a.id === agentId);
  return !!agent && agent.currentKey === state.shownKey;
}

/**
 * Go to `route`: say which pane needs pointing where, and write the URL if
 * `history` says to. `focus` moves focus to the new route's heading when the
 * route actually changed.
 */
function apply(state: RouterState, route: AppRoute, history: 'push' | 'replace' | 'none', focus: boolean): RouterStep {
  const effects: RouterEffect[] = [];
  const next: RouterState = { ...state, route };
  if (isTableRoute(route)) {
    const view = tableViewOf(route);
    if (state.tableView !== view) effects.push({ type: 'tableView', view });
  }
  if (route.kind === 'projects') {
    const was = state.route.kind === 'projects' ? state.route.agentId : undefined;
    // Entering an agent's route (a fresh page too, whose route this already is) asks for its
    // conversation; a repaint of the same one does not. Nor does coming back while the pane still
    // shows that conversation: asking again would redraw it and lose the reader's place (#254).
    if (route.agentId && (route.agentId !== was || history === 'none') && !stillShown(state, route.agentId)) {
      effects.push({ type: 'openAgent', id: route.agentId });
      next.navigated = false;
      next.requestedKey = undefined;
      next.agentCurrent = undefined;
    }
  }
  if (route.kind === 'conversation' && route.key && route.key !== state.shownKey && route.key !== state.requestedKey) {
    effects.push({ type: 'showConversation', key: route.key });
    next.requestedKey = route.key;
  }
  const changed = !sameRoute(state.route, route);
  if (history !== 'none' && changed) effects.push({ type: 'history', mode: history, route });
  if (focus && changed) effects.push({ type: 'focusHeading' });
  return { state: next, effects };
}

export function routerStep(state: RouterState, input: RouterInput): RouterStep {
  const step = stepFor(state, input);
  // A project route gone to after the list arrived is resolved against the list in hand: the next
  // snapshot comes only when something changes.
  if ((input.type !== 'hash' && input.type !== 'go') || step.state.route.kind !== 'projects' || !step.state.projects) return step;
  const resolved = stepFor(step.state, { type: 'projects', projects: step.state.projects });
  return { state: resolved.state, effects: [...step.effects, ...resolved.effects] };
}

function stepFor(state: RouterState, input: RouterInput): RouterStep {
  switch (input.type) {
    case 'start':
      // The URL is already right, and focus stays where the browser put it.
      return apply({ ...state, shownKey: input.savedKey }, input.route, 'none', false);
    case 'home':
      return apply(state, input.route, 'none', false);
    case 'hash':
      return apply(state, input.route, 'none', true);
    case 'go':
      return apply(state, input.route, input.replace ? 'replace' : 'push', true);
    case 'navigate': {
      if (input.target === 'workbench') {
        // The app was asked to come forward; a page hides the panes it means.
        if (state.route.kind === 'preferences' || state.route.kind === 'connect' || state.route.kind === 'pair') {
          return apply(state, routeOfTableView(state.tableView ?? 'sessions'), 'push', true);
        }
        return { state, effects: [] };
      }
      // On an agent's route the host pointing the pane is usually that agent being opened: the URL
      // stays on the stable route, and what the pane then shows says whether it went elsewhere.
      if (state.route.kind === 'projects' && state.route.agentId) {
        const moved = input.key === undefined || input.key !== state.shownKey;
        return { state: { ...state, requestedKey: undefined, navigated: moved }, effects: [] };
      }
      // The host has already pointed the pane: nothing to ask for, only the URL to follow.
      const route: AppRoute = input.key ? { kind: 'conversation', key: input.key } : { kind: 'conversation' };
      const cleared: RouterState = { ...state, requestedKey: undefined, shownKey: input.key ?? state.shownKey };
      return apply(cleared, route, 'push', true);
    }
    case 'conversationShown': {
      const rekeyedInPlace = input.previous !== undefined && state.shownKey === input.previous;
      const next: RouterState = { ...state, shownKey: input.key };
      // The same conversation under a new id keeps whose it is until something says otherwise.
      if (input.agentId !== undefined || !rekeyedInPlace) next.shownAgent = input.agentId;
      if (state.route.kind === 'projects' && state.route.agentId) {
        const mine = input.agentId === state.route.agentId || input.key === agentDraftKey(state.route.agentId);
        if (mine) return { state: { ...next, shownAgent: state.route.agentId, navigated: false }, effects: [] };
        // Not asked for by anyone since: an older conversation re-announcing itself.
        if (rekeyedInPlace || !state.navigated) return { state: next, effects: [] };
        // "+ New", a proposal, another session: the pane was deliberately pointed elsewhere.
        const to: AppRoute = { kind: 'conversation', key: input.key };
        return { state: { ...next, route: to, navigated: false }, effects: [{ type: 'history', mode: 'push', route: to }] };
      }
      if (state.requestedKey === input.key) next.requestedKey = undefined;
      const route = state.route;
      if (route.kind !== 'conversation') return { state: next, effects: [] };
      // The same conversation under a new id (a runner's `pending` id, a resume):
      // the URL follows it, in place.
      const rekeyed = input.previous !== undefined && route.key === input.previous;
      // Something else was shown while the shell waits for the one it asked for:
      // the URL keeps naming that one.
      const waiting = next.requestedKey !== undefined && !rekeyed;
      if (route.key === input.key || waiting) return { state: next, effects: [] };
      const to: AppRoute = { kind: 'conversation', key: input.key };
      return { state: { ...next, route: to }, effects: [{ type: 'history', mode: 'replace', route: to }] };
    }
    case 'projects': {
      const next: RouterState = { ...state, projects: input.projects };
      const route = state.route;
      if (route.kind !== 'projects' || !route.projectId) return { state: next, effects: [] };
      const project = input.projects.find((p) => p.id === route.projectId);
      if (!route.agentId) {
        // A project link opens its default agent; with none, the page asks.
        return project?.defaultAgentId
          ? apply(next, { kind: 'projects', projectId: project.id, agentId: project.defaultAgentId }, 'replace', false)
          : { state: next, effects: [] };
      }
      const agent = project?.agents.find((a) => a.id === route.agentId);
      if (!agent) {
        // Its folder was changed: the link follows the agent to the project it is in now.
        const moved = input.projects.find((p) => p.agents.some((a) => a.id === route.agentId));
        if (!moved) return { state: next, effects: [] };
        const to: AppRoute = { kind: 'projects', projectId: moved.id, agentId: route.agentId };
        return { state: { ...next, route: to }, effects: [{ type: 'history', mode: 'replace', route: to }] };
      }
      const seen = state.agentCurrent;
      next.agentCurrent = { agentId: agent.id, ...(agent.currentKey ? { key: agent.currentKey } : {}) };
      // Its current conversation changed under the page (New conversation, Make current, a resume
      // elsewhere): show what the agent continues now.
      const changed = seen?.agentId === agent.id && seen.key !== agent.currentKey && agent.currentKey !== state.shownKey;
      return { state: next, effects: changed ? [{ type: 'openAgent', id: agent.id }] : [] };
    }
    case 'tableViewShown': {
      const next: RouterState = { ...state, tableView: input.view };
      // The rail is every `#/p` route's table view: nothing to tell the URL.
      if (input.view === 'projects' && state.route.kind === 'projects') return { state: next, effects: [] };
      const route = routeOfTableView(input.view);
      if (input.user) {
        if (sameRoute(state.route, route)) return { state: next, effects: [] };
        // Clicking a tab is navigating: back undoes it. Focus stays on the tab.
        return { state: { ...next, route }, effects: [{ type: 'history', mode: 'push', route }] };
      }
      // The table fell back on its own (Missions with orchestration off): the
      // URL says what is on screen, without a history entry nobody asked for.
      if (isTableRoute(state.route) && input.settled && !sameRoute(state.route, route)) {
        return { state: { ...next, route }, effects: [{ type: 'history', mode: 'replace', route }] };
      }
      return { state: next, effects: [] };
    }
  }
}

// ---- what a project route shows beside the rail (#240) ----

/**
 * What covers the conversation pane on a project route, so it never shows a conversation that is not
 * the selected agent's. Undefined: the pane is showing what the route names (or the route is not a
 * project's).
 */
export type WorkspaceCover =
  /** No snapshot yet, or the agent's conversation is on its way. */
  | { kind: 'loading'; agentName?: string }
  | { kind: 'no-selection' }
  /** A project with several agents and no default: which one is the user's to say. */
  | { kind: 'choose-agent'; label: string }
  | { kind: 'no-agents'; label: string }
  | { kind: 'unknown-project' }
  | { kind: 'unknown-agent' };

export function workspaceCover(state: RouterState): WorkspaceCover | undefined {
  const route = state.route;
  if (route.kind !== 'projects') return undefined;
  if (route.agentId && state.shownAgent === route.agentId) return undefined;
  if (!route.projectId) return { kind: 'no-selection' };
  if (!state.projects) return { kind: 'loading' };
  const project = state.projects.find((p) => p.id === route.projectId);
  if (!project) return { kind: 'unknown-project' };
  if (route.agentId) {
    const agent = project.agents.find((a) => a.id === route.agentId);
    return agent ? { kind: 'loading', agentName: agent.name } : { kind: 'unknown-agent' };
  }
  if (project.agents.length === 0) return { kind: 'no-agents', label: project.label };
  // A default is about to be followed; without one, ask.
  return project.defaultAgentId ? { kind: 'loading' } : { kind: 'choose-agent', label: project.label };
}
