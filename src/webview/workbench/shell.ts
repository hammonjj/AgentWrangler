/**
 * The app shell (#133, plan §5): what turns the workbench into an app that
 * works without a native window around it.
 *
 * - **Shell channel**, in every host: prompts become in-page modals
 *   (`modalHost.ts`), toasts go to the toast host.
 * - **Routes**, in the browser only: Agents, Conversation (`#/c/<key>`),
 *   Missions, Preferences and Pair a device, in the URL's hash, with
 *   a bar of links and a heading. The back button works; a route change moves
 *   focus to its heading.
 * - **Layout**, in the browser only: at or above `SPLIT_MIN_VIEWPORT_PX` the
 *   split as it is; below it one pane at a time, with a Back button between
 *   the conversation and the table. The shell may measure the viewport because
 *   it owns the window; the panes still size off themselves (`#app.narrow`).
 *
 * The routing decisions are `src/shared/appRoutes.ts`, pure and tested; this
 * file feeds it events and carries out its effects. The panes are told and
 * heard through `common/shellBus.ts` and never know the shell is there.
 */

import {
  NEEDS_TABLE_CLASS,
  SPLIT_MIN_VIEWPORT_PX,
  backRoute,
  formatRoute,
  initialRouterState,
  isBareHash,
  isRemovedRoute,
  layoutFor,
  parseRoute,
  routeTitle,
  routerStep,
  shellTableView,
  surfaceFor,
  workspaceCover,
  type AppRoute,
  type HomeRoute,
  type RouterEffect,
  type RouterInput,
  type RouterState,
  type ShellSurface,
} from '../../shared/appRoutes';
import { paneApi, shellApi } from '../common/paneApi';
import { inboxBadgeText, tabTitle } from '../../shared/tabAttention';
import { setFaviconBadge } from './favicon';
import {
  onAttention,
  onConversationShown,
  onInbox,
  onOpenRoute,
  onTableViewShown,
  onProjects,
  announceWorkspaceSelection,
  pageMounter,
  requestTableView,
  type PageKind,
} from '../common/shellBus';
import { rememberHome, rememberedHome } from '../common/homeRoute';
import { onNoticeTap, takeStartupTap } from '../common/noticeTap';
import { requestInboxReveal } from '../common/shellBus';
import {
  PHONE_TABS,
  currentPhoneTab,
  escGoesBack,
  inboxTabLabel,
  isNoticeEcho,
  noticeLanding,
  phoneTabsShown,
  type PhoneTab,
} from '../../shared/phoneShell';
import { trackViewport } from '../common/phone';
import { mountConnectPage } from './connectPage';
import { createWorkspaceFrame } from './workspaceCover';
import { createWorkPanel } from './workPanel';
import { installInspectSeam } from './inspectSeam';
import { createModalHost } from './modalHost';
import { showToast } from './toastHost';
import { noteOpenCause } from '../common/attentionCause';
import type { PaneVia } from '../../shared/attention';

const SURFACES: ShellSurface[] = ['split', 'table', 'conversation', 'page'];

/** `history.state` as the shell writes it: how many of its own entries are behind this one. */
interface HistoryMark {
  awDepth: number;
}

function depthOf(state: unknown): number | undefined {
  const d = (state as Partial<HistoryMark> | null)?.awDepth;
  return typeof d === 'number' && d >= 0 ? d : undefined;
}

/** Whether this tab is on the Mac itself: the only place pairing can be started (#137). */
export function isLoopbackBrowser(hostname: string = location.hostname): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
}

/**
 * Pair a device (#137): the server renders `/pair/new` itself, under its own
 * tight CSP, so this page leads to it in this tab and does not embed it. A
 * device on the LAN cannot start pairing at all.
 */
function mountPairPage(root: HTMLElement): void {
  const note = document.createElement('p');
  note.className = 'aw-page-note';
  root.appendChild(note);
  if (!isLoopbackBrowser()) {
    note.textContent = 'A device is paired from a browser on the Mac running Agent Wrangler. Open Agent Wrangler there, then Preferences, then Pair a device.';
    return;
  }
  note.textContent = 'Start pairing to get a five-minute code and QR code that signs another device in, such as a phone on your home network.';
  const p = document.createElement('p');
  const go = document.createElement('a');
  go.className = 'aw-page-button';
  go.href = '/pair/new';
  go.textContent = 'Start pairing a device';
  p.appendChild(go);
  root.appendChild(p);
}

/**
 * What the native window's menu carried (#146). Refresh and Install Status
 * Hooks are messages the table already handles; Remove Status Hooks and Restart
 * Codex Server go to the host as shell `appAction`s, where the host authorises
 * and confirms them.
 */
function actionsMenu(dashboard: ReturnType<typeof paneApi>): HTMLElement {
  const menu = document.createElement('details');
  menu.className = 'aw-actions';
  const summary = document.createElement('summary');
  summary.textContent = 'Actions';
  const list = document.createElement('div');
  list.className = 'aw-actions-list';
  list.setAttribute('role', 'menu');
  const item = (label: string, title: string, run: () => void) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'aw-actions-item';
    b.textContent = label;
    b.title = title;
    b.setAttribute('role', 'menuitem');
    b.addEventListener('click', () => {
      menu.open = false;
      run();
    });
    list.appendChild(b);
  };
  item('Refresh', 'Re-read every session now', () => dashboard.post({ type: 'refresh' }));
  item('Install status hooks', 'Let Claude Code report exact status', () => dashboard.post({ type: 'installHooks' }));
  item('Remove status hooks', "Take Agent Wrangler's hooks out of Claude Code's settings", () => shellApi.post({ type: 'appAction', action: 'removeHooks' }));
  item('Restart Codex server', 'Restart the background Codex server, to pick up a Codex update', () => shellApi.post({ type: 'appAction', action: 'restartCodex' }));
  menu.append(summary, list);
  // A menu closes on a click elsewhere and on Escape, like the native one did.
  document.addEventListener('click', (e) => {
    if (menu.open && !menu.contains(e.target as Node)) menu.open = false;
  });
  menu.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !menu.open) return;
    menu.open = false;
    summary.focus();
  });
  return menu;
}

/** The project route last on screen (#240): where the *Projects* link goes back to. */
const LAST_PROJECT_KEY = 'aw.project.last';

function rememberedProject(): AppRoute {
  try {
    const route = parseRoute(localStorage.getItem(LAST_PROJECT_KEY) ?? '');
    return route.kind === 'projects' ? route : { kind: 'projects' };
  } catch {
    return { kind: 'projects' };
  }
}

function rememberProject(route: AppRoute): void {
  try {
    localStorage.setItem(LAST_PROJECT_KEY, formatRoute(route));
  } catch {
    // Not remembered: the link opens the list.
  }
}

export function startAppShell(opts: { browser: boolean }): void {
  const wb = document.getElementById('wb') as HTMLElement;
  let router: ((input: RouterInput) => void) | undefined;

  const modals = createModalHost({
    send: (body) => shellApi.post(body),
    toast: showToast,
    background: () => [...document.body.children].filter((n): n is HTMLElement => n instanceof HTMLElement && n.id !== 'awToasts'),
    fallbackFocus: () => document.getElementById('awRouteTitle') ?? document.getElementById('wbSplit'),
  });

  shellApi.onMessage((m) => {
    switch (m.type) {
      case 'prompt':
      case 'promptCancel':
        modals.receive(m);
        return;
      case 'toast':
        showToast(m.text, m.timeoutMs);
        return;
      case 'navigate':
        router?.({ type: 'navigate', target: m.target, ...(m.key ? { key: m.key } : {}) });
        return;
      default:
        return; // the connection's own (`hello`, `ack`), handled by the shim
    }
  });
  // The host cancelled whatever it was asking when the socket dropped.
  shellApi.onReconnect(() => modals.reset());

  if (!opts.browser) return;
  trackViewport(); // the on-screen keyboard must not cover the composer (#134)
  router = startRouter(wb);
}

function startRouter(wb: HTMLElement): (input: RouterInput) => void {
  document.body.classList.add('aw-app');
  const dashboard = paneApi('dashboard');
  const conversationState = paneApi<{ key?: string }>('conversation');

  // ---- the bar: back, heading, links ----
  const bar = document.createElement('header');
  bar.id = 'awBar';
  bar.className = 'aw-bar';

  const back = document.createElement('button');
  back.id = 'awBack';
  back.type = 'button';
  back.className = 'aw-bar-back';
  back.hidden = true;

  const heading = document.createElement('h1');
  heading.id = 'awRouteTitle';
  heading.className = 'aw-bar-title';
  heading.tabIndex = -1;

  const nav = document.createElement('nav');
  nav.className = 'aw-nav';
  nav.setAttribute('aria-label', 'Sections');
  const link = (route: AppRoute, label: string) => {
    const a = document.createElement('a');
    a.href = formatRoute(route);
    a.textContent = label;
    a.dataset.route = route.kind;
    nav.appendChild(a);
    return a;
  };
  // Agents are the configured identities, All sessions the running conversations (#179),
  // and the Inbox those same conversations grouped by what you have to do (#205).
  const links = {
    projects: link(rememberedProject(), 'Projects'),
    agents: link({ kind: 'agents' }, 'Agents'),
    inbox: link({ kind: 'inbox' }, 'Inbox'),
    sessions: link({ kind: 'sessions' }, 'All sessions'),
    jobs: link({ kind: 'jobs' }, 'Jobs'),
    skills: link({ kind: 'skills' }, 'Skills'),
    preferences: link({ kind: 'preferences' }, 'Preferences'),
  };
  // The Inbox's count: decisions plus unread finished work. Hidden at zero.
  const inboxBadge = document.createElement('span');
  inboxBadge.className = 'aw-nav-badge';
  inboxBadge.hidden = true;
  links.inbox.appendChild(inboxBadge);
  // On a phone the launcher is folded away behind this (#212), so the Inbox is the first thing
  // on screen; the stylesheet shows the button only there (`@media` in workbench.css).
  // *+ New* starts a conversation at once, from any screen: it is the table launcher's own New button
  // (same folder, model and effort), which stays in the DOM when folded away. The ▾ beside it, on the
  // table screen only, unfolds the launcher to change the folder, model or effort first.
  const newBtn = document.createElement('button');
  newBtn.type = 'button';
  newBtn.id = 'awNew';
  newBtn.className = 'aw-bar-new';
  newBtn.textContent = '+ New';
  newBtn.title = 'Start a conversation';
  newBtn.setAttribute('aria-label', 'Start a new conversation');
  newBtn.addEventListener('click', () => document.querySelector<HTMLButtonElement>('#bar #new')?.click());
  const newToggle = document.createElement('button');
  newToggle.type = 'button';
  newToggle.id = 'awNewToggle';
  newToggle.className = 'aw-bar-newopts';
  newToggle.textContent = '▾';
  newToggle.title = 'Folder, model and effort for the next conversation';
  newToggle.setAttribute('aria-label', 'Choose folder, model and effort: show the launcher');
  newToggle.setAttribute('aria-controls', 'bar');
  newToggle.setAttribute('aria-expanded', 'false');
  newToggle.addEventListener('click', () => {
    const open = document.body.classList.toggle('aw-launcher-open');
    newToggle.setAttribute('aria-expanded', String(open));
    if (open) document.querySelector<HTMLElement>('#bar #proj')?.focus();
  });
  bar.append(back, heading, nav, newBtn, newToggle, actionsMenu(dashboard));
  // First in the document, above the table's launcher: the first tab stop and
  // the first thing a screen reader meets.
  document.body.prepend(bar);
  wb.setAttribute('role', 'main');

  // ---- pages of the shell's own ----
  const page = document.createElement('section');
  page.id = 'awPage';
  page.className = 'aw-page';
  page.hidden = true;
  page.setAttribute('aria-labelledby', 'awPageTitle');
  const pageTitle = document.createElement('h2');
  pageTitle.id = 'awPageTitle';
  pageTitle.tabIndex = -1;
  const pageBody = document.createElement('div');
  pageBody.id = 'awPageBody';
  page.append(pageTitle, pageBody);
  wb.after(page);

  // ---- the phone's bottom bar (#212, §6.1): Inbox · N, All, Agents, More ----
  // Built always; the stylesheet shows it only one pane at a time under a finger, where it
  // takes the place of the route links in the top bar.
  const tabs = document.createElement('nav');
  tabs.id = 'awTabs';
  tabs.className = 'aw-tabs';
  tabs.setAttribute('aria-label', 'Sections');
  const tabLinks = {} as Record<Exclude<PhoneTab, 'more'>, HTMLAnchorElement>;
  const moreBtn = document.createElement('button');
  const morePanel = document.createElement('div');
  for (const tab of PHONE_TABS) {
    if (tab === 'more') {
      moreBtn.type = 'button';
      moreBtn.className = 'aw-tab';
      moreBtn.dataset.tab = 'more';
      moreBtn.textContent = 'More';
      moreBtn.setAttribute('aria-haspopup', 'menu');
      moreBtn.setAttribute('aria-expanded', 'false');
      moreBtn.setAttribute('aria-controls', 'awMore');
      tabs.appendChild(moreBtn);
      continue;
    }
    const a = document.createElement('a');
    a.className = 'aw-tab';
    a.dataset.tab = tab;
    a.href = formatRoute({ kind: tab });
    a.textContent = tab === 'inbox' ? inboxTabLabel(0) : tab === 'sessions' ? 'All' : tab === 'jobs' ? 'Jobs' : 'Agents';
    if (tab === 'sessions') a.setAttribute('aria-label', 'All sessions');
    tabLinks[tab] = a;
    tabs.appendChild(a);
  }
  // *More*: the routes the bar has no tab for, in a menu above it.
  morePanel.id = 'awMore';
  morePanel.className = 'aw-more';
  morePanel.setAttribute('role', 'menu');
  morePanel.hidden = true;
  const moreLinks: Partial<Record<'projects' | 'skills' | 'preferences', HTMLAnchorElement>> = {};
  for (const kind of ['projects', 'skills', 'preferences'] as const) {
    const a = document.createElement('a');
    a.className = 'aw-more-item';
    a.setAttribute('role', 'menuitem');
    a.href = formatRoute({ kind });
    a.textContent = routeTitle({ kind });
    a.addEventListener('click', () => setMore(false));
    moreLinks[kind] = a;
    morePanel.appendChild(a);
  }
  tabs.appendChild(morePanel);
  const setMore = (open: boolean) => {
    morePanel.hidden = !open;
    moreBtn.setAttribute('aria-expanded', String(open));
  };
  moreBtn.addEventListener('click', () => setMore(morePanel.hidden));
  document.addEventListener('click', (e) => {
    if (!morePanel.hidden && !tabs.contains(e.target as Node)) setMore(false);
  });
  tabs.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || morePanel.hidden) return;
    e.preventDefault();
    setMore(false);
    moreBtn.focus();
  });
  page.after(tabs);

  // The conversation's title is its heading: what focus lands on when a
  // conversation is opened. The pane fills in its text; the shell gives it the role.
  const convTitle = document.getElementById('ttl');
  convTitle?.setAttribute('role', 'heading');
  convTitle?.setAttribute('aria-level', '2');
  if (convTitle) convTitle.tabIndex = -1;

  const drawCover = createWorkspaceFrame(wb);
  // The work panel (#248). Opened over the panes, it keeps the table coming (`paint`).
  const workPanel = createWorkPanel(wb, () => paint());
  installInspectSeam();
  let selected = '';

  // ---- state ----
  let state: RouterState = initialRouterState();
  let depth = depthOf(history.state) ?? 0;
  let attention = 0;
  /** What the bare URL opens: remembered from the last snapshot, corrected by the next (#205). */
  let home: HomeRoute = rememberedHome();
  /** Why a conversation the router shows is being shown (#201): the load's URL, history back, or anything else. */
  let openVia: PaneVia = 'other';
  const wide = window.matchMedia(`(min-width: ${SPLIT_MIN_VIEWPORT_PX}px)`);
  const layout = () => layoutFor(wide.matches ? SPLIT_MIN_VIEWPORT_PX : 0);

  function feed(input: RouterInput): void {
    const step = routerStep(state, input);
    state = step.state;
    let focus = false;
    for (const effect of step.effects) {
      if (effect.type === 'focusHeading') focus = true;
      else perform(effect);
    }
    paint();
    if (focus) focusHeading();
  }

  function perform(effect: Exclude<RouterEffect, { type: 'focusHeading' }>): void {
    switch (effect.type) {
      case 'history': {
        const url = formatRoute(effect.route);
        if (effect.mode === 'push') history.pushState({ awDepth: ++depth } satisfies HistoryMark, '', url);
        else history.replaceState({ awDepth: depth } satisfies HistoryMark, '', url);
        return;
      }
      case 'showConversation':
        // Exactly what clicking its row does: the host points this tab's conversation there.
        noteOpenCause(openVia);
        dashboard.post({ type: 'rowClick', key: effect.key });
        return;
      case 'tableView':
        requestTableView(effect.view);
        return;
      case 'openAgent':
        // Exactly what its row in Agents does: the host points this tab's conversation there.
        dashboard.post({ type: 'openAgent', id: effect.id });
        return;
    }
  }

  function paint(): void {
    const route = state.route;
    const surface = surfaceFor(route, layout());
    for (const s of SURFACES) document.body.classList.toggle(`aw-surface-${s}`, s === surface);
    page.hidden = surface !== 'page';

    // The project workspace (#240): the table pane narrows to the rail, and the conversation is
    // covered until it is the selected agent's.
    const railShown = route.kind === 'projects' || (route.kind === 'conversation' && state.tableView === 'projects');
    document.body.classList.toggle('aw-rail', railShown);
    const cover = workspaceCover(state);
    drawCover(cover);
    workPanel?.setRoute(route.kind === 'projects' ? !!route.projectId : route.kind === 'conversation' && railShown);
    document.body.classList.toggle(NEEDS_TABLE_CLASS, (!!cover && route.kind === 'projects' && !!route.agentId) || !!workPanel?.covering());
    if (route.kind === 'projects') {
      const selection = { ...(route.projectId ? { projectId: route.projectId } : {}), ...(route.agentId ? { agentId: route.agentId } : {}) };
      if (formatRoute(route) !== selected) {
        selected = formatRoute(route);
        announceWorkspaceSelection(selection);
        if (route.projectId) {
          rememberProject(route);
          links.projects.href = selected;
        }
      }
    }

    const title = routeTitle(route);
    heading.textContent = title;
    document.title = tabTitle(title, attention);

    // Back only where the table is out of sight: a lone conversation, or a page.
    const target = surface === 'conversation' || surface === 'page' ? backRoute(route, state.tableView) : undefined;
    back.hidden = !target;
    if (target) {
      back.textContent = `‹ ${routeTitle(target)}`;
      back.setAttribute('aria-label', `Back to ${routeTitle(target)}`);
    }

    // A conversation has no link of its own: it belongs to the view that opened it.
    const current =
      route.kind === 'pair'
        ? 'preferences'
        : route.kind === 'conversation'
          ? state.tableView === 'projects' || state.tableView === 'agents' || state.tableView === 'inbox' || state.tableView === 'jobs' || state.tableView === 'skills' || state.tableView === 'missions'
            ? state.tableView
            : 'sessions'
          : route.kind;
    for (const [kind, a] of Object.entries(links)) {
      if (kind === current) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }

    // The phone's bottom bar (#212): on the table screens, not under a conversation's composer.
    tabs.hidden = !phoneTabsShown(surface);
    if (tabs.hidden) setMore(false);
    const tab = currentPhoneTab(route, state.tableView);
    for (const [kind, a] of Object.entries(tabLinks)) {
      if (kind === tab) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }
    moreBtn.classList.toggle('current', tab === 'more');
    for (const [kind, a] of Object.entries(moreLinks)) {
      if (kind === current) a.setAttribute('aria-current', 'page');
      else a.removeAttribute('aria-current');
    }

    if (route.kind === 'preferences' || route.kind === 'connect' || route.kind === 'pair') showPage(route.kind);
    else pageShown = undefined; // drawn afresh next time it is opened
  }

  let pageShown: PageKind | undefined;
  function showPage(kind: PageKind): void {
    if (pageShown === kind) return;
    pageShown = kind;
    pageTitle.textContent = routeTitle({ kind });
    pageBody.replaceChildren();
    if (kind === 'connect') {
      mountConnectPage(pageBody);
      return;
    }
    const mount = pageMounter(kind);
    if (mount) {
      mount(pageBody);
      return;
    }
    // Placeholders until their stories land: Preferences (#135).
    const note = document.createElement('p');
    note.className = 'aw-page-note';
    if (kind === 'preferences') {
      note.textContent = 'Preferences are not available in the browser yet. Open them from Agent Wrangler on the Mac.';
      pageBody.appendChild(note);
      // Only a browser on the Mac can start pairing (#137): a link a LAN device could not use is noise.
      if (isLoopbackBrowser()) {
        const p = document.createElement('p');
        const pair = document.createElement('a');
        pair.href = formatRoute({ kind: 'pair' });
        pair.textContent = 'Pair a device';
        p.appendChild(pair);
        pageBody.appendChild(p);
      }
    } else {
      mountPairPage(pageBody);
    }
  }

  function focusHeading(): void {
    const route = state.route;
    let target: HTMLElement | null = heading;
    // Walking the rail by keyboard keeps its place while the conversation beside it changes.
    if (route.kind === 'projects' && layout() === 'split' && document.activeElement?.closest('.pj')) return;
    if (route.kind === 'preferences' || route.kind === 'connect' || route.kind === 'pair') target = pageTitle;
    else if (route.kind === 'conversation' && convTitle?.textContent) target = convTitle;
    target.focus();
  }

  back.addEventListener('click', () => {
    const target = backRoute(state.route, state.tableView);
    if (!target) return;
    // The previous entry is one of ours: going back is what Back means.
    if (depth > 0) history.back();
    else feed({ type: 'go', route: target, replace: true });
  });

  // ---- a tapped notification (#212, W4) ----
  /** The last tap landed on, so the relay loader's own `#/c/<key>` after it is not followed too. */
  let pendingNotice: { key?: string; at: number } | undefined;
  const currentLayout = (): 'split' | 'single' => (wide.matches ? 'split' : 'single');

  /** Land a tap: the Inbox at its row (one pane at a time), or its conversation beside the Inbox. */
  function landNotice(key: string | undefined): void {
    pendingNotice = { ...(key ? { key } : {}), at: Date.now() };
    const layout = currentLayout();
    const landing = noticeLanding(key, layout, home);
    if (landing.inbox) requestTableView('inbox');
    openVia = 'notification';
    feed({ type: 'go', route: landing.route });
    openVia = 'other';
    if (landing.reveal) requestInboxReveal({ key: landing.reveal, layout });
  }
  // The relay loader's Web Push tap on an open page, and the tab's own notice (the web shim).
  onNoticeTap((tap) => landNotice(tap.key));

  // ---- what moves the route ----
  window.addEventListener('hashchange', () => {
    // A link or a typed hash makes an entry with no mark: it is one deeper.
    const marked = depthOf(history.state);
    // For #201's records: an entry we made, shallower than where we were, is the user going back.
    openVia = marked !== undefined && marked < depth ? 'back' : 'deeplink';
    if (marked === undefined) {
      depth++;
      history.replaceState({ awDepth: depth } satisfies HistoryMark, '');
    } else {
      depth = marked;
    }
    const route = parseRoute(location.hash, home);
    if (marked === undefined && isNoticeEcho(route, pendingNotice, Date.now())) {
      // The tap already landed (#212): the address says where, not the notice's own link.
      pendingNotice = undefined;
      history.replaceState({ awDepth: depth } satisfies HistoryMark, '', formatRoute(state.route));
      openVia = 'other';
      return;
    }
    feed({ type: 'hash', route });
    openVia = 'other';
  });
  wide.addEventListener('change', () => paint());

  if (depthOf(history.state) === undefined) history.replaceState({ awDepth: depth } satisfies HistoryMark, '');
  let startRoute = parseRoute(location.hash, home);
  // A bookmark to a removed page (#220) opens home; the address says so too.
  if (isRemovedRoute(location.hash)) history.replaceState({ awDepth: depth } satisfies HistoryMark, '', '#/');
  // A window a tapped push opened (`?awNotice=`, read by the shim): start where the tap lands.
  const startTap = takeStartupTap();
  const startLanding = startTap ? noticeLanding(startTap.key, currentLayout(), home) : undefined;
  if (startLanding) {
    startRoute = startLanding.route;
    history.replaceState({ awDepth: depth } satisfies HistoryMark, '', formatRoute(startRoute));
    if (startLanding.inbox) requestTableView('inbox');
  }
  openVia = startTap ? 'notification' : startRoute.kind === 'conversation' ? 'deeplink' : 'other';
  feed({ type: 'start', route: startRoute, savedKey: conversationState.getState()?.key });
  openVia = 'other';
  if (startLanding?.reveal) requestInboxReveal({ key: startLanding.reveal, layout: currentLayout() });

  // Esc on a phone with a keyboard: *Back to the list* (§6.2, #212).
  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    const surface = surfaceFor(state.route, layout());
    const active = document.activeElement;
    const typing = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement || (active instanceof HTMLElement && active.isContentEditable);
    const dialog = document.querySelector('dialog[open], .aw-modal-layer:not([hidden]), [role="dialog"], #findbar.open, [aria-haspopup][aria-expanded="true"], details[open]') !== null;
    if (!escGoesBack(surface, typing, dialog) || back.hidden) return;
    e.preventDefault();
    back.click();
  });

  // After the start, so what the panes already announced (replayed on
  // subscribing) is read against the URL's route, not the default one.
  onTableViewShown((a) => {
    feed({ type: 'tableViewShown', view: shellTableView(a.view), user: a.user, settled: a.settled });
  });
  onAttention((count) => {
    attention = count;
    setFaviconBadge(count);
    // The Inbox link carries the same number as the title (D1, #204).
    const text = inboxBadgeText(count);
    inboxBadge.textContent = text;
    inboxBadge.hidden = text === '';
    links.inbox.setAttribute('aria-label', text ? `Inbox, ${count} need${count === 1 ? 's' : ''} you` : 'Inbox');
    // The phone's bottom bar says the same number (D1, #212).
    tabLinks.inbox.textContent = inboxTabLabel(count);
    tabLinks.inbox.setAttribute('aria-label', links.inbox.getAttribute('aria-label') ?? 'Inbox');
    paint();
  });
  onInbox((a) => {
    const next: HomeRoute = a.enabled ? 'inbox' : 'sessions';
    if (next === home) return;
    home = next;
    rememberHome(next);
    // On the bare URL, what it opens just changed: show that, and leave the URL bare.
    if (isBareHash(location.hash)) feed({ type: 'home', route: { kind: next } });
  });
  onConversationShown((a) =>
    feed({ type: 'conversationShown', key: a.key, ...(a.previous ? { previous: a.previous } : {}), ...(a.agentId ? { agentId: a.agentId } : {}) }),
  );
  onProjects((projects) => feed({ type: 'projects', projects }));
  onOpenRoute((route) => feed({ type: 'go', route }));
  return feed;
}
