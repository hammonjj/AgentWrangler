import type { ModelChoice } from '../../shared/conversation';
import { usageCellText, usageTitle } from '../../shared/sessionUsage';
import './dashboard.css';
import {
  clampResizeWidth,
  COLUMNS,
  columnWidth,
  isHidden,
  MIN_AGENT_WIDTH,
  NARROW_PX,
  visibleColumns,
  withDefaultWidths,
  withHidden,
  withWidths,
  type ColumnDef,
  type ColumnId,
  type ColumnPrefs,
} from '../../shared/columns';
import type { DashboardAction, DashboardToHost, HostToDashboard, SubagentStep } from '../../shared/messages';
import { modelLabel } from '../../shared/modelName';
import { sortSubagents, subagentText } from '../../shared/subagents';
import { taskChips } from '../../shared/orchestration/taskView';
import { certaintyText, linkedChip, waitingReasonChip, waitReasonText, type RowChip } from '../../shared/orchestration/delegatedLabels';
import type { MissionsSnapshot } from '../../shared/orchestration/missionView';
import { changeIntent, clickIntent, missionsHtml, newMissionsUiState, pendingKeyOf, type MissionIntent } from './missions';

/**
 * How long the pane alone keeps a button busy without an answer from the
 * host (a lost message, a host reload). A finish that really is under way
 * stays off past this on the host's word (`MissionView.finishing`).
 */
const PENDING_MAX_AGE_MS = 10 * 60_000;
import { analyticsClickRef, analyticsDecision, analyticsFilterChange, analyticsHtml } from './analytics';
import { agentsHtml, blankForm, formFor, formInput, newAgentsUiState, readForm, readMemoryForm } from './agents';
import { createJobsController } from './jobs';
import { inboxClick, inboxHtml, inboxSignature, newInboxUiState, saveInboxFilter } from './inbox';
import { DEFAULT_INBOX_SETTINGS, buildInbox, inboxGroupOfSession, type InboxGroup, type InboxSettings } from '../../shared/inbox';
import { ThrottledAnnouncer } from '../../shared/inboxNext';
import { createInboxKeys } from './inboxKeys';
import { createInboxSwipe } from './inboxSwipe';
import { swipeActionsOf, swipeMessage, swipeToastText, undoMessage, UNDO_TOAST_MS } from '../../shared/inboxSwipe';
import { REVEAL_MS, REVEAL_WAIT_MS, revealPlan } from '../../shared/phoneShell';
import { showUndoToast } from '../common/undoToast';
import { RowPeekTracker, etaPct, type InboxAskButton } from '../../shared/inboxRow';
import { modelOptionsHtml } from './modelSelect';
import type { JobView } from '../../shared/scheduledJobs';
import { assignableAgents, type DurableAgentView } from '../../shared/durableAgents';
import { childNeedsYou, nestChildren } from '../../shared/childConversations';
import type { MemoryOp } from '../../shared/agentMemory';
import type { AnalyticsSelection, AnalyticsView } from '../../shared/orchestration/analyticsView';
import { orderProjects } from '../../shared/projectOrder';
import { paneApi } from '../common/paneApi';
import { requestComposerFocus } from '../common/composerFocus';
import { announceSwitch } from '../common/conversationSwitch';
import {
  announceAttention,
  announceInbox,
  announceTableView,
  handleInboxReveal,
  handleSessionActions,
  onConversationShown,
  onTableViewRequest,
  type InboxRevealRequest,
} from '../common/shellBus';
import { attentionTotal, attentionV1 } from '../../shared/tabAttention';
import { canPauseSession, clampMenuPosition, dismissAction, ITEM_H_TOUCH, ROW_MENU_WIDTH_TOUCH, rowMenuItems, rowMenuSize, type RowMenuItem } from '../../shared/rowMenu';
import { canDismissAhead, MAX_AGE_MS, PendingDismissals } from '../../shared/pendingDismissals';
import { onLongPress, trackTouch } from '../common/phone';
import { noteInboxAction, noteInboxFilter, noteOpenCause, noteRowPeek } from '../common/attentionCause';
import { muteParamOf, onNoticeMute } from '../common/noticeTap';
import {
  askLine,
  capitalize,
  backgroundTasksChip,
  displayLabel,
  displayTitle,
  etaText,
  formatAge,
  formatDuration,
  GLOBAL_PROJECT_DIR,
  hookBanner,
  projectGroupOf,
  SECTION_LABEL,
  SECTION_ORDER,
  sectionOf,
  UNCATEGORIZED_PROJECT,
  workingElapsedMs,
  type HookHealth,
  type ProjectDTO,
  type SectionId,
  type SessionDTO,
} from '../../shared/model';
import {
  resetsInText,
  spendText,
  usageErrorText,
  usageSeverity,
  type UsageError,
  type UsageSnapshot,
  type UsageState,
  type UsageWindow,
} from '../../shared/usage';

/** The table pane's views: durable agents (#179), the Inbox (#205), status sections, project sections, missions (#43) and analytics (#49). */
type TableView = 'agents' | 'inbox' | 'status' | 'project' | 'jobs' | 'missions' | 'analytics';

interface WebviewState {
  collapsed?: string[];
  expandedSubagents?: string[];
  /** Parents whose child conversations are folded away (#198), as `kids:<agentId>`. */
  collapsedChildren?: string[];
  tableView?: TableView;
  /** The Analytics view's filters (#49). */
  analytics?: AnalyticsSelection;
  /** Hook-health kind whose banner the user hid. A different kind brings the banner back. */
  bannerDismissed?: string;
  /**
   * Folder the launcher is pointed at. Per-webview on purpose: two windows are
   * usually two different jobs, and a shared setting would have each one
   * changing where the other starts its next conversation.
   */
  project?: string;
}

// Shared with the conversation pane when both live in one webview: the VSCode
// API may only be acquired once, and messages and saved state are namespaced so
// the two cannot overwrite each other. See `common/paneApi.ts`.
const vscodeApi = paneApi<WebviewState>('dashboard');
const post = (msg: DashboardToHost) => vscodeApi.post(msg);

const app = document.getElementById('app')!;
/** The host's last snapshot, before the row ×'s that have not landed yet are applied. */
let hostSessions: SessionDTO[] = [];
/** What the table draws: `hostSessions` with every pending × already carried out. */
let sessions: SessionDTO[] = [];
const dismissals = new PendingDismissals();

/** Redraw from `hostSessions` after a pending × began, failed or expired. */
function applyDismissals(): void {
  dismissals.settle(hostSessions);
  sessions = dismissals.apply(hostSessions);
  render();
}

/**
 * The row's ×, and the handoff card's *Ticket done* (#208): one path, so both close the same
 * way under the same confirm rule (`dismiss` asks only while a turn is in flight).
 */
function dismissRow(key: string, action: DashboardAction): void {
  post({ type: 'action', key, action });
  // Move the row now rather than when the process is gone (`pendingDismissals.ts`).
  const s = sessions.find((x) => x.key === key);
  if ((action === 'dismiss' || action === 'dismissHide') && s && canDismissAhead(s)) {
    dismissals.begin(key, action);
    applyDismissals();
    // A quiet machine may send no snapshot for a while; expiry must not wait for one.
    setTimeout(applyDismissals, MAX_AGE_MS + 1000);
  }
}

// The conversation pane's handoff card acts through the table (#208): the same messages the
// row menu and × send, so authorisation, confirms and the pending row move are all shared.
handleSessionActions((r) => {
  if (r.action === 'dismiss' || r.action === 'archive') dismissRow(r.key, r.action);
  else post({ type: 'action', key: r.key, action: r.action, ...(r.until !== undefined ? { until: r.until } : {}), ...(r.by ? { by: r.by } : {}) });
});
let hooks: HookHealth | undefined;
let usage: UsageState | undefined;
let codexUsage: UsageState | undefined;
/** The bar's Discord button, absent until the first snapshot says whether it exists. */
let discord: { configured: boolean; on: boolean } | undefined;
type QuestionDraft = { step: number; selected: Record<number, string[]>; other: Record<number, string> };
const questionDrafts = new Map<string, QuestionDraft>();

// ---- columns ----
// The layout is the host's (globalState, shared by every dashboard), but a drag
// has to feel immediate, so the webview keeps its own copy and posts changes.
// The snapshot that comes back matches what we already drew.
let columns: ColumnPrefs = {};
/**
 * Whether the table is narrow enough to fold its optional columns away.
 *
 * Measured on the table's own container, not on the window. Sharing a webview
 * with the conversation pane means the table is only ever part of the width,
 * and the divider between them moves — so the window can be 2000px wide while
 * the table has 400px, and the window never resizes when the divider does.
 */
let narrow = app.clientWidth > 0 && app.clientWidth < NARROW_PX;
/** Open column picker, or undefined. The number is where to pin it vertically. */
let menuPosition: { top: number; left: number } | undefined;
/** Open row context menu: which row it belongs to, and where it was asked for. */
let rowMenu: { key: string; x: number; y: number } | undefined;
/** A drag owns the table until it ends: snapshots arriving mid-drag are deferred. */
let dragging = false;
let renderDeferred = false;

/**
 * Permission cards the user opened or closed by hand, by session key. Not
 * persisted: a prompt lives for minutes, and the default (open while it can
 * still be answered) is the right one every time a new one arrives.
 */
const permOverride = new Map<string, boolean>();

function permExpanded(key: string, pending: boolean): boolean {
  return permOverride.get(key) ?? pending;
}

function cols(): ColumnDef[] {
  return visibleColumns(columns, narrow);
}

/** Send the layout up so it outlives this webview, and draw it now. */
function saveColumns(next: ColumnPrefs): void {
  columns = next;
  post({ type: 'setColumns', prefs: next });
}
// Collapse state survives reloads via webview state; Archived starts collapsed.
const saved = vscodeApi.getState();
const collapsed = new Set<string>(saved?.collapsed ?? ['archived']);
const expandedSubagents = new Set<string>(saved?.expandedSubagents ?? []);
/**
 * Parents whose children are folded (#198). By the agent's id, not the row's
 * key: the parent row is the agent's current conversation, whose Claude id
 * changes on resume and compaction. Children show unless folded.
 */
const collapsedChildren = new Set<string>(saved?.collapsedChildren ?? []);
/** Nested rows opened to show progress, as `${sessionKey}|${subagentId}`; not saved, since the steps are not. */
const openSubagentRows = new Set<string>();
/** The latest steps the host sent for a nested row, by the same key. */
const subagentProgress = new Map<string, { steps: SubagentStep[]; error?: string }>();
let bannerDismissed = saved?.bannerDismissed;
let project = saved?.project;
let tableView: TableView = saved?.tableView ?? 'status';
/** Status or Project, whichever the session table last used: where the shell's Agents route goes back to. */
let sessionGrouping: 'status' | 'project' = tableView === 'project' ? 'project' : 'status';
/** A snapshot has arrived, so whether Missions exists is known. */
let snapshotSeen = false;
/** A view the app shell asked for (#133) before the snapshot that says whether it exists. */
let pendingView: TableView | undefined;
/** The Missions view's data (#43). Absent while orchestration is off, and then so is its tab. */
let missionsSnap: MissionsSnapshot | undefined;
const missionsUi = newMissionsUiState();
/** A snapshot arrived while a plan-editor text field had focus; draw once it lets go. */
let missionRenderDeferred = false;
/** The Analytics view's filters, and the view the host computed for them (#49). */
let analyticsSel: AnalyticsSelection = saved?.analytics ?? {};
let analyticsData: AnalyticsView | undefined;
/** "More metrics" was opened; a repaint must not fold it shut again. */
let analyticsMoreOpen = false;
/** The Agents view (#179): the host's list, and the form being filled in. */
let agentViews: DurableAgentView[] | undefined;
const agentsUi = newAgentsUiState();
/** A snapshot arrived while the agent form had focus; draw once it lets go. */
let agentRenderDeferred = false;
/** The Jobs view (#166): the host's list, and the view's own state. */
let jobViews: JobView[] | undefined;
const jobsView = createJobsController(app, (m) => post(m), () => renderJobs(true));
/** A snapshot arrived while the job form had focus; draw once it lets go. */
let jobRenderDeferred = false;
/** The Inbox (#205): its filter and fold, and the `inbox.*` settings the host last sent. */
const inboxUi = newInboxUiState();
let inboxSettings: InboxSettings = DEFAULT_INBOX_SETTINGS;
/** Which keys were in which Inbox group at the last draw: time alone (a snooze ending, parking) can move a row. */
let inboxDrawn = '';
/** Question rows whose inline reply (the table's question stepper) is open (#207). */
const inboxReplyOpen = new Set<string>();
/** Rows whose inline answer was just sent: their buttons stay disabled until the next snapshot redraws them. */
const inboxAnswering = new Set<string>();
/**
 * `row.peek` (#207): a pointer resting on an Inbox row for `PEEK_MIN_MS` (600 ms) or more, and
 * leaving without opening it. Passing over the list on the way elsewhere does not count.
 */
const rowPeeks = new RowPeekTracker(
  () => Date.now(),
  (key, how, ms) => noteRowPeek(key, how, ms),
);

/** What the Inbox adds under a question row whose Reply is open: the table's own stepper (#207). */
function inboxRowExtra(s: SessionDTO, group: InboxGroup): string {
  if (group !== 'decision' || !s.pendingQuestion || !inboxReplyOpen.has(s.key)) return '';
  return `<div class="irow-reply" data-key="${esc(s.key)}" data-request="${esc(s.pendingQuestion.requestId)}">${questionStepper(s.key, s.pendingQuestion.requestId, s.pendingQuestion.questions)}</div>`;
}

/** An inline ask button on an Inbox row (#207). Answers take the table card's path, so `approvals.ts` decides. */
function runInboxAsk(key: string, button: InboxAskButton, requestId: string | undefined): void {
  const s = sessions.find((x) => x.key === key);
  if (!s) return;
  rowPeeks.opened();
  switch (button) {
    case 'allow':
    case 'deny':
    case 'always':
      inboxAnswering.add(key);
      noteInboxAction(key, button, 'row');
      post({ type: 'action', key, action: button, requestId });
      render();
      return;
    case 'snooze':
      inboxAnswering.add(key);
      noteInboxAction(key, 'snooze', 'row');
      post({ type: 'action', key, action: 'snooze', by: 'button' });
      render();
      return;
    case 'reply':
      noteInboxAction(key, 'reply', 'row');
      // A question a runner holds is answered right here; a plan (or a question only the
      // conversation can show) opens the conversation, whose card answers it the same way.
      if (s.pendingQuestion && s.pendingQuestion.questions.length > 0) {
        if (inboxReplyOpen.has(key)) inboxReplyOpen.delete(key);
        else inboxReplyOpen.add(key);
        render();
        if (inboxReplyOpen.has(key)) app.querySelector<HTMLElement>(`.irow-reply[data-key="${CSS.escape(key)}"] input, .irow-reply[data-key="${CSS.escape(key)}"] textarea`)?.focus();
        return;
      }
      openRow(key);
      return;
    case 'open':
      openRow(key);
      return;
  }
}

/** The Inbox keyboard (#209): next item, J/K, R, S, A, D, X, P, ?; and the up-next bar it feeds. */
const inboxKeys = createInboxKeys({
  app,
  sessions: () => sessions,
  view: (now) => buildInbox(sessions, now, inboxSettings, inboxUi.filter),
  active: () => tableView === 'inbox',
  foldOpen: () => inboxUi.foldOpen,
  selectedKey: () => inboxUi.selectedKey,
  openRow: (key) => {
    rowPeeks.opened();
    openRow(key);
  },
  post,
  close: (key, action) => dismissRow(key, action),
  closeAction: (s) => dismissAction(s, sessionView()),
  menuOpen: () => rowMenu !== undefined || menuPosition !== undefined || menuOpen,
  render: () => render(),
});

/** The polite live region (§6.3): count changes, spoken at most once every 10 s. Outside `#app`, which is redrawn. */
const liveCount = document.createElement('div');
liveCount.className = 'aw-live-region';
liveCount.setAttribute('role', 'status');
liveCount.setAttribute('aria-live', 'polite');
document.body.appendChild(liveCount);
const countAnnouncer = new ThrottledAnnouncer(
  (text) => (liveCount.textContent = text),
  () => Date.now(),
  (run, ms) => void setTimeout(run, ms),
);

/** Tell the shell whether the Inbox is the home route (#205). Its badge is the attention count. */
function announceInboxState(): void {
  announceInbox({ enabled: inboxSettings.enabled });
}

/** Whether this browser has swiped a row yet: until it has, *Your turn* says it can (#212). */
const SWIPED_KEY = 'aw.inbox.swiped';
let swipedBefore = (() => {
  try {
    return localStorage.getItem(SWIPED_KEY) === '1';
  } catch {
    return false;
  }
})();

/**
 * Swiping Inbox rows on a phone (#212): right marks reviewed, left snoozes for an hour, each
 * through the row menu's own `action` message (`by: swipe`), with an undo toast. Every swipe
 * action is also in the long-press menu or on the row (`shared/inboxSwipe.ts`).
 */
const inboxSwipe = createInboxSwipe({
  app,
  actionsFor: (key) => {
    if (tableView !== 'inbox') return undefined;
    const s = sessions.find((x) => x.key === key);
    if (!s) return undefined;
    const now = Date.now();
    const group = inboxGroupOfSession(s, now, inboxSettings);
    return group ? swipeActionsOf(s, group, now) : undefined;
  },
  blocked: () => rowMenu !== undefined || menuPosition !== undefined || menuOpen,
  commit: (key, action) => {
    const s = sessions.find((x) => x.key === key);
    if (!s) return;
    const before = s.read;
    rowPeeks.opened();
    post(swipeMessage(key, action));
    noteInboxAction(key, action, 'swipe');
    if (!swipedBefore) {
      swipedBefore = true;
      try {
        localStorage.setItem(SWIPED_KEY, '1');
      } catch {
        // Not remembered: the hint shows again next load.
      }
    }
    showUndoToast(swipeToastText(action, displayTitle(s)), () => post(undoMessage(key, before)), UNDO_TOAST_MS);
  },
  onSettled: () => {
    if (renderDeferred && !dragging) {
      renderDeferred = false;
      render();
    }
  },
});

/** A tapped notice's row (#212): shown and marked, or opened, once its session has arrived. */
let pendingReveal: (InboxRevealRequest & { at: number }) | undefined;

function tryReveal(): void {
  const r = pendingReveal;
  if (!r) return;
  const now = Date.now();
  if (now - r.at > REVEAL_WAIT_MS) {
    pendingReveal = undefined;
    return;
  }
  const s = sessions.find((x) => x.key === r.key);
  if (!s) {
    // The first snapshot has it if it exists; after that, it ended before the tap.
    if (snapshotSeen) pendingReveal = undefined;
    return;
  }
  pendingReveal = undefined;
  const group = inboxGroupOfSession(s, now, inboxSettings);
  if (revealPlan(group, r.layout) === 'open') {
    rowPeeks.opened();
    openRow(r.key);
    return;
  }
  // A project filter that hides it gives way: the tap asked for this row.
  if (inboxUi.filter.project !== undefined && inboxUi.filter.project !== projectGroupOf(s)) {
    inboxUi.filter = {};
    saveInboxFilter(inboxUi);
  }
  if (group && group !== 'decision' && group !== 'turn' && group !== 'running') inboxUi.foldOpen = true;
  inboxUi.revealKey = r.key;
  inboxUi.revealUntil = now + REVEAL_MS;
  setTimeout(() => {
    if (inboxUi.revealKey !== r.key) return;
    inboxUi.revealKey = undefined;
    if (tableView === 'inbox') render();
  }, REVEAL_MS);
  if (tableView !== 'inbox') {
    tableView = 'inbox';
    saveState();
  }
  render();
  app.querySelector<HTMLElement>(`li.irow[data-key="${CSS.escape(r.key)}"]`)?.scrollIntoView({ block: 'center' });
}

handleInboxReveal((r) => {
  pendingReveal = { ...r, at: Date.now() };
  tryReveal();
});

// The open conversation's row is marked in the Inbox.
onConversationShown((a) => {
  if (inboxUi.selectedKey === a.key) return;
  inboxUi.selectedKey = a.key;
  if (tableView === 'inbox') render();
});

/** Draw the Jobs view. A snapshot (`force` false) waits while a form field has focus. */
function renderJobs(force: boolean): void {
  if (tableView !== 'jobs') return;
  if (!force && jobsView.typing()) {
    jobRenderDeferred = true;
    return;
  }
  jobRenderDeferred = false;
  menuPosition = undefined;
  rowMenu = undefined;
  paint(`${bannerHtml()}${jobsView.html(jobViews, projects, modelCatalog)}`);
}

function queryAnalytics(): void {
  post({ type: 'analyticsQuery', selection: analyticsSel });
}

/** The grouping the session table uses: the Missions view has none of its own. */
function sessionView(): 'status' | 'project' {
  return tableView === 'project' ? 'project' : 'status';
}

function saveState(): void {
  vscodeApi.setState({ collapsed: [...collapsed], expandedSubagents: [...expandedSubagents], collapsedChildren: [...collapsedChildren], bannerDismissed, project, tableView, analytics: analyticsSel });
}

/** Tell the browser's app shell, if there is one, which view is on screen (#133). */
function announce(user: boolean): void {
  announceTableView({ view: tableView, user, settled: snapshotSeen, hasMissions: missionsSnap !== undefined });
}

// The app shell's routes (#133): Agents, Sessions, Missions and Analytics are
// this pane's views. Sessions means the session table, grouped however it last was.
onTableViewRequest((want) => {
  const next: TableView = want === 'sessions' ? sessionGrouping : want;
  if ((want === 'missions' || want === 'analytics') && !snapshotSeen) pendingView = want;
  if (next === tableView) {
    announce(false);
    return;
  }
  tableView = next;
  saveState();
  if (tableView === 'analytics') queryAnalytics();
  render();
});

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** A length this file computed: `12px`, `37.5%`. Anything else is not painted. */
const LENGTH = /^\d+(\.\d+)?(px|%)$/;

/**
 * Draw the table, then paint the lengths that are data rather than design.
 *
 * `style="width:150px"` in the HTML above would be an INLINE STYLE, and the
 * webview CSP has no `'unsafe-inline'` in `style-src`, so the browser drops the
 * attribute on the floor — silently, since a blocked style is a console
 * violation and not an error. That is why dragged column widths used to vanish
 * the moment the table re-rendered: with every `<th>` back to `auto`, fixed
 * table layout simply split the width equally, and a drag appeared to resize
 * every column at once.
 *
 * The same property set through the CSSOM is not an inline style and is not
 * blocked. So widths ride in `data-w` (and the menus' offsets in `data-top` /
 * `data-left`) and land here, after the HTML is in the document.
 */
function applyStyles(root: HTMLElement): void {
  for (const el of root.querySelectorAll<HTMLElement>('[data-w]')) {
    if (LENGTH.test(el.dataset.w!)) el.style.width = el.dataset.w!;
  }
  for (const el of root.querySelectorAll<HTMLElement>('[data-top]')) {
    if (LENGTH.test(el.dataset.top!)) el.style.top = el.dataset.top!;
  }
  for (const el of root.querySelectorAll<HTMLElement>('[data-left]')) {
    if (LENGTH.test(el.dataset.left!)) el.style.left = el.dataset.left!;
  }
}

function paint(html: string): void {
  // The only text field inside #app is the stepper's "Other…" box, and a
  // snapshot arrives every couple of seconds — without this, typing an answer
  // loses the caret (and the focus ring) mid-word.
  const typing = document.activeElement;
  const focused =
    typing instanceof HTMLTextAreaElement && typing.classList.contains('qother')
      ? { draft: typing.closest<HTMLElement>('.qstep')?.dataset.draft, at: typing.selectionStart }
      : undefined;
  // A button pressed from the keyboard turns busy in the next paint; it keeps the focus (`data-fk`), so
  // Tab order and the screen reader's place survive the "Merging…" re-render.
  const fk = typing instanceof HTMLElement && app.contains(typing) ? typing.dataset.fk : undefined;
  app.innerHTML = html;
  applyStyles(app);
  if (fk) app.querySelector<HTMLElement>(`[data-fk="${CSS.escape(fk)}"]`)?.focus();
  if (focused?.draft) {
    const restored = app.querySelector<HTMLTextAreaElement>(`.qstep[data-draft="${CSS.escape(focused.draft)}"] .qother`);
    if (restored) {
      restored.focus();
      const at = focused.at ?? restored.value.length;
      restored.setSelectionRange(at, at);
    }
  }
}

const ICON_COLUMNS =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="1.8" y="2.8" width="12.4" height="10.4" rx="1"/><path d="M6.4 2.8v10.4M10.4 2.8v10.4"/></svg>';

// Same close glyph as everywhere else in the app that dismisses something.
// Not the row menu's danger red even when it ends a process: the row menu's
// Close session… is the deliberate, spelled-out version, and this is the "I'm
// done with this one" gesture — reversible in the sense that matters, since the
// transcript is kept and the session can be resumed.
const ICON_DISMISS =
  '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';

/** Says which of the three things the × is about to do, since they differ. */
function dismissTitle(s: SessionDTO): string {
  const kept = 'The transcript is kept, so it can be resumed. Asks first if it is working right now.';
  switch (dismissAction(s, sessionView())) {
    case 'dismiss':
      return `Done with this agent: ends the process running it and drops the row to Ended, where it ages out. ${kept}`;
    case 'dismissHide':
      return `Done with this agent: ends the process running it and takes the row off this tab. ${kept} `
        + 'It is still in the Status tab, under Archived.';
    default:
      return s.archived
        ? 'Unarchive: bring it back into its status section'
        : 'Remove from this table: moves it to the Archived section, out of the way. Reversible; nothing is running.';
  }
}

function clickHint(s: SessionDTO): string {
  if (s.runnerOwned) return 'Click to open the conversation — this window runs it, so you can type into it';
  return s.interrupted
    ? 'Interrupted when Agent Wrangler last stopped. Click to open it; Resume here (row menu, or the pane) carries it on'
    : 'Click to open the conversation here';
}

/**
 * The row's right-click menu. Rendered as part of the table's own HTML rather
 * than as a detached popup, for the same reason the column picker is: a
 * snapshot arrives every couple of seconds on a busy machine, and a menu living
 * outside `#app` would be torn out from under the pointer by the next one.
 *
 * A row whose session vanished between the right-click and this render draws
 * nothing — the snapshot handler clears `rowMenu` in that case, so the stale
 * state cannot eat the next click either.
 */
function rowMenuHtml(): string {
  if (!rowMenu) return '';
  const s = sessions.find((x) => x.key === rowMenu!.key);
  if (!s) return '';

  const items = rowMenuItems(s, { now: Date.now(), parkAfterMinutes: inboxSettings.parkAfterMinutes });
  // Durable agents (#181): give this conversation to an agent, or take it off the one that has it.
  const agentRows = [
    ...(s.durableAgent
      ? [`<button class="rmrow" role="menuitem" data-row-unassign title="${esc(`It stays a session, no longer ${s.durableAgent.name}'s.`)}">${esc(`Unassign from ${s.durableAgent.name}`)}</button>`]
      : []),
    // A child conversation (#198) works for its agent and never becomes the agent itself.
    ...(s.childOf ? [] : assignableAgents(agentViews ?? [], s, s.durableAgent?.id))
      .slice(0, 5)
      .map((a) => `<button class="rmrow" role="menuitem" data-row-assign="${esc(a.id)}" title="${esc(`Make this ${a.name}'s current conversation. Its current one moves to its history.`)}">${esc(`Assign to ${a.name}`)}</button>`),
  ];
  const touch = app.classList.contains('touch');
  const menuSize = rowMenuSize(
    [...items, ...agentRows.map((): RowMenuItem => ({ action: 'copyId', label: '' }))],
    touch ? ITEM_H_TOUCH : undefined,
    touch ? ROW_MENU_WIDTH_TOUCH : undefined,
  );
  // A phone's bottom bar (#212) covers the foot of the screen: the menu stays above it.
  const tabsTop = document.getElementById('awTabs')?.getBoundingClientRect();
  const viewH = document.documentElement.clientHeight;
  const { left, top } = clampMenuPosition(rowMenu, menuSize, {
    width: document.documentElement.clientWidth,
    height: tabsTop && tabsTop.height > 0 ? Math.min(viewH, tabsTop.top) : viewH,
  });
  const row = (i: RowMenuItem) =>
    `<button class="rmrow${i.danger ? ' danger' : ''}" role="menuitem" data-row-action="${i.action}"${i.title ? ` title="${esc(i.title)}"` : ''}>${esc(i.label)}</button>`;
  // The agent items sit above the danger items, which stay last.
  const rows = [...items.filter((i) => !i.danger).map(row), ...agentRows, ...items.filter((i) => i.danger).map(row)].join('');
  return `<div class="rowmenu" data-left="${left}px" data-top="${top}px" role="menu" aria-label="Actions for ${esc(displayLabel(s))}">${rows}</div>`;
}

/**
 * Distinct project groups among the given sessions, for the Project tab:
 * alphabetical, with the Uncategorized fallback bucket always last. Dynamic,
 * unlike `SECTION_ORDER` — there is no fixed list of project names, only
 * whatever `projectName` the current sessions happen to report.
 */
function projectGroups(list: SessionDTO[]): string[] {
  const names = new Set(list.map(projectGroupOf));
  const named = [...names].filter((n) => n !== UNCATEGORIZED_PROJECT).sort((a, b) => a.localeCompare(b));
  return names.has(UNCATEGORIZED_PROJECT) ? [...named, UNCATEGORIZED_PROJECT] : named;
}

/**
 * What the agent is actually doing, when hooks told us. `blocked` names the tool
 * it wants; `busy` names the tool in flight and how long it has been running —
 * that elapsed time is what tells a 20-minute test suite apart from a stall.
 *
 * Busy rows then add, when the data exists, the agent's own checklist — the only
 * honest percentage in the whole pipeline. The time estimate lives in its own
 * column (`etaCell`), not here.
 */
/**
 * There was a `here` chip on every session this window runs. It went because it
 * marked the rule rather than the exception: nearly everything runs in one
 * window, so it appeared on nearly every row and told the reader nothing they
 * did not already assume. "Not here" is the fact worth a chip, and that one is
 * not worth inventing until a second window is actually in use — the row's
 * click hint and its tooltip already say where a session will open.
 */

/**
 * A frozen session. Worth a chip of its own as well as the section, because the
 * status underneath it (Busy, Blocked) is still on the row and would otherwise
 * read as something that is still happening.
 */
/** The durable agent this is the conversation of (#179). Absent on an unassigned session. */
function durableAgentChip(s: SessionDTO): string {
  if (!s.durableAgent) return '';
  const name = esc(s.durableAgent.name);
  return s.durableAgent.current
    ? `<span class="chip dagent" title="The current conversation of the agent ${name}. Open it from Agents or here: it is the same conversation.">${name}</span>`
    : `<span class="chip dagent earlier" title="An earlier conversation of the agent ${name}, in its history.">${name} · earlier</span>`;
}

/**
 * A child conversation shown on its own row (#198): its parent conversation
 * is not in the table, so it says whose child it is. Nested under its parent,
 * the indent says that instead.
 */
function childChip(s: SessionDTO, nested: boolean): string {
  if (!s.childOf || nested) return '';
  const name = esc(s.childOf.agentName);
  return `<span class="chip dagent child" title="A child conversation the agent ${name} started, in its own worktree.">child of ${name}</span>`;
}

/** Folded children, one of them waiting on you (#198): the parent row says so, since the child's row is out of sight. */
function childNeedsYouChip(kids: readonly SessionDTO[] | undefined, folded: boolean): string {
  if (!kids || !folded || !childNeedsYou(kids)) return '';
  return '<span class="chip childask" title="A child conversation of this agent is waiting on you: unfold to see it.">child needs you</span>';
}

function pausedChip(s: SessionDTO): string {
  if (s.interrupted) {
    return '<span class="chip interrupted" title="Agent Wrangler was running this when it stopped. The conversation is intact: right-click → Resume here to carry on.">interrupted</span>';
  }
  return s.paused
    ? '<span class="chip paused" title="Stopped, and spending nothing. Right-click → Resume agent to let it run again.">paused</span>'
    : '';
}

/**
 * Another live agent is in this checkout: one index, one working tree, so a
 * commit by either can carry the other's edits. Warning only.
 */
/**
 * The classified rate-limit stoppage (#75), when the session has one: which
 * window, and the reported reset time if any. Deliberately not folded into
 * `statusChip`'s "needs X" wording — this is provider/window detail, not a
 * blocked-on-you state, and stays visible for a `busy`/`stuck` row too, since
 * a session can be mid-turn while its last known evidence says it is rate
 * limited.
 */
function rateLimitChip(s: SessionDTO): string {
  const rl = s.rateLimit;
  if (!rl || rl.category === 'claude-five-hour' || rl.category === 'claude-weekly' || rl.category === 'unknown') return '';
  const reset = rl.resetAtMs !== undefined ? ` — resets ${resetsInText(Date.now(), rl.resetAtMs).toLowerCase()}` : '';
  const title = `${rl.reason}${reset}.`;
  return `<span class="chip ratelimit ${esc(rl.category)}" title="${esc(title)}">${esc(rl.reason)}</span>`;
}

function sharedChip(s: SessionDTO): string {
  // Shared checkout chip hidden per user feedback
  return '';
}

/**
 * The task and route chips of an orchestrated session (§18.1, #34).
 *
 * The webview decides nothing here: `taskChips` already worked out what each
 * chip says, what its tooltip says and whether it is the loud kind (the
 * `expert` tier, `max` effort), so a new tier or a local model changes the
 * shared formatter and not this line. Almost every session has no task and
 * gets no chips at all.
 *
 * They sit with the other chips rather than in a column of their own, which is
 * what makes them survive a 300 px pane: `#app.narrow` drops the whole chip
 * strip onto the row's second line.
 */
function taskChipsHtml(s: SessionDTO): string {
  if (!s.task) return '';
  return taskChips(s.task)
    .map(
      (c) =>
        `<span class="chip task ${c.kind}${c.emphasis ? ' loud' : ''}" title="${esc(c.title)}">${esc(c.text)}</span>`,
    )
    .join('');
}

/**
 * A chip from the shared derivation (#101). It carries both its full-width and
 * its ≈300 px text; `#app.narrow` picks one in CSS, so the row never measures
 * anything itself. `~` and `?` are the contract's uncertainty markers (§8).
 */
function rowChipHtml(c: RowChip, kind: string): string {
  const mark = c.mark ? `<span class="umark" aria-label="${c.mark === '?' ? 'unknown' : 'estimated'}">${c.mark}</span>` : '';
  const open = c.missionId ? ` data-open-mission="${esc(c.missionId)}" role="link"` : '';
  return `<span class="chip ${kind} lt-${c.tone}${c.mark ? ' uncertain' : ''}"${open} title="${esc(c.title)}">${mark}<span class="full">${esc(c.text)}</span><span class="short">${esc(c.short)}</span></span>`;
}

/**
 * What the row waits for and what it delegated, straight from `s.wait` and
 * `s.linked` (status contract §3, §4, A4). Nothing is recomputed here: the
 * store already decided the status, the reason and each mission's phase.
 */
function delegatedChips(s: SessionDTO): string {
  const out: string[] = [];
  const reason = waitingReasonChip(s.status, s.wait);
  if (reason) out.push(rowChipHtml(reason, 'wreason'));
  const linked = linkedChip(s.linked, s.wait);
  if (linked) out.push(rowChipHtml(linked, 'linked'));
  return out.join('');
}

/** U1: the status cannot be known now (a host reconnecting): a `?`, never a guess. */
function unknownChip(s: SessionDTO): string {
  if (!s.statusUncertain) return '';
  return `<span class="chip unknown" title="${esc(`Status unknown: ${s.statusUncertain}. The row keeps its last status and is not counted as needing you.`)}">? ${esc(s.statusUncertain)}</span>`;
}

function statusChip(s: SessionDTO): string {
  if (s.status === 'blocked' && s.blockedReason) {
    return `<span class="chip blk">${esc(capitalize(`needs ${s.blockedReason}`))}</span>`;
  }
  if (s.status !== 'busy') return '';

  const chips: string[] = [];
  if (s.backgroundTasks) {
    const bg = backgroundTasksChip(s.backgroundTasks);
    chips.push(`<span class="chip tool bg" title="${esc(bg.title)}">${esc(bg.text)}</span>`);
  }
  if (s.activeTool) {
    chips.push(
      `<span class="chip tool">${esc(s.activeTool.name)} · <span data-age-ts="${s.activeTool.sinceMs}">${formatAge(Date.now(), s.activeTool.sinceMs)}</span></span>`,
    );
  }

  const todo = s.progress?.todo;
  if (todo) {
    // Width of the fill is the real ratio; the label repeats it for anyone who
    // can't read the bar (and for the ~4% of sessions where this appears at all).
    const pct = todo.total > 0 ? Math.round((todo.completed / todo.total) * 100) : 0;
    const label = todo.active ? ` title="${esc(todo.active)}"` : '';
    chips.push(
      `<span class="chip todo"${label}><span class="fill" data-w="${pct}%"></span><span class="txt">${todo.completed}/${todo.total}</span></span>`,
    );
  }
  return chips.join('');
}

/**
 * The permission card: extra rows under a blocked session saying what it wants
 * to run, and the buttons that answer it.
 *
 * It is its own `<tr>` spanning the whole table rather than a third line inside
 * the Agent cell, because the command needs the full width and as many lines as
 * it takes — a one-line ellipsis is not something you can safely click Allow on.
 * Expanded by default while a decision can still land, collapsed once it cannot;
 * the header line stays either way, so the row never loses what it is waiting
 * for. Claude Code's own dialog stays open the whole time and works as before;
 * whichever is answered first wins.
 */
function permissionRow(s: SessionDTO, span: number): string {
  if (s.status !== 'blocked' || (!s.blockedAsk && !s.permissionRequestId && !s.pendingQuestion)) return '';

  const ask = s.blockedAsk;
  const question = s.pendingQuestion;
  const pending = question !== undefined || s.permissionRequestId !== undefined;
  const open = permExpanded(s.key, pending);

  // The header is the summary when Claude gave one, else the ask itself on one
  // line; the body below repeats it in full, unflattened.
  const headline = question?.questions[0]?.question ?? ask?.summary ?? askLine(ask);
  const header = headline
    ? `<span class="phead">${esc(headline)}</span>`
    : `<span class="phead dim">${esc(capitalize(s.blockedReason ?? 'permission'))} — open the session for details</span>`;

  const bodyLabel = ask?.isCommand ? 'Command' : 'Request';
  const detail = ask?.body
    ? `<div class="pdetail"><span class="plabel">${bodyLabel}</span><pre class="pcmd${ask.isCommand ? ' mono' : ''}">${esc(ask.body)}</pre></div>`
    : '';

  const always =
    pending && s.alwaysAllow
      ? `<button class="pbtn always" data-action="always" title="${esc(
          `Allow this and stop asking: adds ${s.alwaysAllow.rules.join(', ')} to ${s.alwaysAllow.destination}, exactly as Claude Code's own "don't ask again" would.`,
        )}">Always allow</button>`
      : '';
  const questionBody = question ? questionStepper(s.key, question.requestId, question.questions) : undefined;
  const buttons = questionBody ?? (pending
    ? `<div class="pbtns">
      <button class="pbtn allow" data-action="allow" title="Allow this once, as if you had clicked Allow in Claude Code">Allow</button>
      ${always}
      <button class="pbtn deny" data-action="deny" title="Deny, as if you had clicked Deny in Claude Code">Deny</button>
    </div>`
    : // No buttons: either this was answered in Claude Code already, or it is a
      // tool that only the session itself can answer (a question, a plan).
      '<div class="pnote">Answer this in the session.</div>');

  return `<tr class="permrow${open ? ' open' : ''}${pending ? ' pending' : ''}" data-key="${esc(s.key)}" data-request="${esc(question?.requestId ?? s.permissionRequestId ?? '')}">
  <td class="c-perm" colspan="${span}">
    <button class="ptoggle" data-perm="toggle" aria-expanded="${open}" title="${open ? 'Hide the details' : 'Show the command and the buttons'}"><span class="ptw" aria-hidden="true">${open ? '▾' : '▸'}</span>${header}</button>
    <div class="pslide"><div class="pinner">${detail}${buttons}</div></div>
  </td>
</tr>`;
}

/**
 * Copy what is on screen for the current question back into its draft. Called
 * on every keystroke and tick, not just on Next: `paint()` replaces `#app`
 * wholesale and a snapshot lands every couple of seconds, so a choice that
 * lives only in the DOM is gone before the user reaches the last question.
 */
function saveQuestionDraft(stepper: HTMLElement): QuestionDraft | undefined {
  const draft = questionDrafts.get(stepper.dataset.draft ?? '');
  if (!draft) return undefined;
  const step = Number(stepper.dataset.step);
  draft.selected[step] = Array.from(stepper.querySelectorAll<HTMLInputElement>('input[data-qchoice]:checked')).map(
    (input) => input.value,
  );
  draft.other[step] = stepper.querySelector<HTMLTextAreaElement>('.qother')?.value.trim() ?? '';
  return draft;
}

function questionStepper(key: string, requestId: string, questions: import('../../shared/conversation').QuestionView[]): string {
  if (questions.length === 0) return '<div class="pnote">Open the session to answer this question.</div>';
  const draftKey = `${key}\n${requestId}`;
  const draft = questionDrafts.get(draftKey) ?? { step: 0, selected: {}, other: {} };
  draft.step = Math.min(draft.step, questions.length - 1);
  questionDrafts.set(draftKey, draft);
  const q = questions[draft.step];
  const selected = draft.selected[draft.step] ?? [];
  const type = q.multiSelect ? 'checkbox' : 'radio';
  const inputName = `dashq:${requestId}:${draft.step}`;
  const options = q.options.map((option) => `<label class="qchoice" title="${esc(option.description)}">
    <input type="${type}" name="${esc(inputName)}" data-qchoice value="${esc(option.label)}"${selected.includes(option.label) ? ' checked' : ''}>
    <span><strong>${esc(option.label)}</strong>${option.description ? `<small>${esc(option.description)}</small>` : ''}</span>
  </label>`).join('');
  return `<div class="qstep" data-draft="${esc(draftKey)}" data-step="${draft.step}" data-multi="${q.multiSelect === true}">
    <div class="qprogress">Question ${draft.step + 1} of ${questions.length}${q.header ? ` · ${esc(q.header)}` : ''}</div>
    <div class="qprompt">${esc(q.question)}</div>
    <div class="qchoices">${options}<textarea class="qother" rows="1" placeholder="Other…" aria-label="Other answer">${esc(draft.other[draft.step] ?? '')}</textarea></div>
    <div class="qnav">${draft.step > 0 ? '<button class="pbtn" data-qnav="back">Back</button>' : ''}<span></span><button class="pbtn allow" data-qnav="${draft.step + 1 === questions.length ? 'answer' : 'next'}">${draft.step + 1 === questions.length ? 'Answer' : 'Next'}</button></div>
  </div>`;
}

/**
 * The ETA column. Busy rows with a watched turn get a countdown against this
 * user's own turn history (see `etaText`), coloured by how far past typical the
 * turn has run. Busy rows without one show a dash that says why in its tooltip,
 * so an empty cell never reads as "nothing to estimate". Other statuses have no
 * turn in flight and stay blank.
 */
function etaCell(s: SessionDTO): string {
  if (s.status !== 'busy') return '<td class="c-eta"></td>';

  const p = s.progress;
  if (!p?.pace) {
    const why = s.statusIsEstimated
      ? 'No estimate: this session started before the status hooks were installed. Restart it for one.'
      : 'No estimate: this turn began before the dashboard was watching, so its age is unknown.';
    return `<td class="c-eta none" title="${esc(why)}">—</td>`;
  }

  const { p50Ms, p90Ms, band, provisional } = p.pace;
  const text = etaText(workingElapsedMs(p, Date.now()), p50Ms, p90Ms);
  return `<td class="c-eta ${band}${provisional ? ' prov' : ''}" data-eta="${p.startedAtMs},${p.blockedMs},${p50Ms},${p90Ms}">${text}</td>`;
}

/**
 * The turn block of the row tooltip: elapsed working time, evidence that work is
 * happening, and the closest thing to a remaining estimate the data supports —
 * when most turns are done by, phrased as the comparison it actually is.
 */
function progressTooltip(s: SessionDTO): string {
  const p = s.progress;
  if (!p) return '';

  const elapsed = workingElapsedMs(p, Date.now());
  const lines = [`Turn: ${formatDuration(elapsed)} of work, ${p.toolCalls} tool call${p.toolCalls === 1 ? '' : 's'}`];
  if (p.blockedMs > 0) lines.push(`(plus ${formatDuration(p.blockedMs)} waiting on you, not counted)`);
  if (p.todo) {
    lines.push(`Checklist: ${p.todo.completed} of ${p.todo.total} done${p.todo.active ? ` — ${p.todo.active}` : ''}`);
  }

  const pace = p.pace;
  if (pace) {
    const basis = pace.provisional
      ? 'typical timings (still learning yours)'
      : `your last ${pace.samples} turns`;
    if (elapsed >= pace.p90Ms) {
      lines.push(
        `Pace: past the 90th percentile of ${basis} (${formatDuration(pace.p90Ms)}). No estimate left to give — it may be a long one, or it may be wedged.`,
      );
    } else if (elapsed < pace.p50Ms) {
      lines.push(
        `Pace: typical so far, against ${basis}. Half finish within ${formatDuration(pace.p50Ms)} — ${formatDuration(pace.p50Ms - elapsed)} from now; 9 in 10 within ${formatDuration(pace.p90Ms)}.`,
      );
    } else {
      const outran = elapsed >= pace.p75Ms ? 'longer than 3 in 4' : 'longer than half';
      lines.push(
        `Pace: ${outran} of ${basis}. 9 in 10 finish within ${formatDuration(pace.p90Ms)} — ${formatDuration(pace.p90Ms - elapsed)} from now.`,
      );
    }
  }
  return `\n\n${lines.join('\n')}`;
}

function rowTitle(s: SessionDTO): string {
  const hint = clickHint(s);
  // Pin and archive used to be buttons on the row and are now in the menu, so
  // the tooltip is what carries the discovery — nothing else on the row hints
  // that a right-click does anything.
  const more = '\nRight-click to pin, rename, archive and more.';
  // The row shows the nickname instead of the title, so this is the only place
  // the name it came with is still readable.
  const renamed = s.nickname ? `\n\nRenamed by you. Its own title is "${s.title}".` : '';
  const est =
    s.statusIsEstimated && s.status !== 'ended'
      ? '\n\nStatus is estimated from the transcript — this session started before hooks were installed. Restart it for exact status.'
      : '';
  // A paused session is silent for a reason we know, so it says the reason
  // rather than the two paragraphs below — both of which describe a session
  // that stopped on its own, which is exactly what this one did not do.
  //
  // It does not name the status it was paused at. Status is derived from
  // transcript activity, and a paused process makes none, so a session frozen
  // while Busy is relabelled Possibly stuck a few minutes later — the tooltip
  // would then confidently report a status the session never had.
  const paused = s.paused
    ? '\n\nPaused: its process is stopped, so it is spending nothing and its status has stopped moving. Resume it from the row menu or the bar button and it carries on from exactly where it was.'
    : '';
  // "Stuck" is a silence, and generation is silent too; say so where the label
  // is read, so a red row prompts a look rather than a restart.
  const stuck =
    s.status === 'stuck' && !s.paused
      ? `\n\nNo transcript or hook activity for ${formatAge(Date.now(), s.lastActivityAt)}. A long think or a large file write is silent like this too — check the session before assuming it is wedged.`
      : '';
  // Done vs Waiting is read off the reply text; say so, since it is a judgment.
  // A Done that W3 resolved (#101): the reply asked about delegated work that
  // has since moved on. The reply is left as written; the chip is the truth.
  const done =
    s.status === 'done'
      ? s.linked?.some((w) => w.keyed)
        ? '\n\nFinished its turn. Anything its last reply asked about delegated work has since been answered by the mission record: the Delegated chip says where that work is now.'
        : '\n\nFinished its turn without asking you anything — the last message reads as a report. Waiting would mean it ended on a question or a choice.'
      : '';
  const why = s.wait && s.status !== 'blocked' ? `\n\nWhy: ${waitReasonText(s.wait)}\n${certaintyText(s.wait.certainty, s.wait.source)}` : '';
  const unknown = s.statusUncertain ? `\n\nStatus unknown (${s.statusUncertain}): shown as last known.` : '';
  return `${hint}${more}${renamed}${est}${paused}${stuck}${done}${why}${unknown}${progressTooltip(s)}`;
}

/** Branch, minus the detached-HEAD placeholder, which names nothing. */
function branchText(s: SessionDTO): string {
  return s.gitBranch && s.gitBranch !== 'HEAD' ? esc(s.gitBranch) : '';
}

/** Unescaped — the caller escapes it as a tooltip. */
function worktreeTitle(s: SessionDTO): string {
  return `Linked git worktree${s.worktreePath ? `\n${s.worktreePath}` : ''}`;
}

function prHtml(s: SessionDTO): string {
  return s.prLink
    ? `<span class="pr" role="link" data-url="${esc(s.prLink.prUrl)}" title="${esc(s.prLink.prUrl)}">#${s.prLink.prNumber}</span>`
    : '';
}

/**
 * One renderer per configurable column, each returning a whole `<td>` so a
 * column that is switched off costs nothing at all — no zero-width cell, no
 * hidden text. The dot, Agent and action columns are not in here: they are the
 * table itself rather than columns the user chooses.
 */
const CELL: Record<ColumnId, (s: SessionDTO) => string> = {
  proj: (s) => `<td class="c-proj"${s.cwd ? ` title="${esc(s.cwd)}"` : ''}>${esc(s.projectName ?? '')}</td>`,
  worktree: (s) =>
    s.worktree === undefined
      ? '<td class="c-worktree"></td>'
      : `<td class="c-worktree" title="${esc(worktreeTitle(s))}">${esc(s.worktree)}</td>`,
  branch: (s) => {
    const b = branchText(s);
    return `<td class="c-branch"${b ? ` title="${b}"` : ''}>${b}</td>`;
  },
  // The wire id is the tooltip: the cell shortens "claude-opus-5" to "Opus 5",
  // and the shortening is a guess worth being able to check.
  model: (s) => {
    const label = modelLabel(s.model);
    return label === undefined
      ? '<td class="c-model"></td>'
      : `<td class="c-model" title="${esc(s.model ?? label)}">${esc(label)}</td>`;
  },
  // Blank, not zero, for a session with no usage records (#28).
  usage: (s) =>
    s.usage === undefined
      ? '<td class="c-usage"></td>'
      : `<td class="c-usage" title="${esc(usageTitle(s.usage))}">${esc(usageCellText(s.usage))}</td>`,
  pr: (s) => `<td class="c-pr">${prHtml(s)}</td>`,
  eta: etaCell,
  age: ageCell,
};

/**
 * How old the *conversation* is — time since its first prompt, across however
 * many processes and resumes it has taken since.
 *
 * It used to count from the last activity, which answered a question the table
 * already answers twice over: a busy row has its tool's elapsed time and an ETA,
 * and an idle row's silence is the whole point of it being idle. "How long has
 * this been going" is the thing nothing else says, and it is what decides
 * whether an agent has been at one task all morning.
 *
 * The fallbacks are ordered by how close they get to that meaning: the
 * transcript's birth time is exact; the registry's `startedAt` is this
 * *process*, which for a resumed session is too late but never too early; and
 * last activity is what is left when there is no transcript at all. The tooltip
 * says which one it is rather than presenting a guess as a fact.
 */
function ageCell(s: SessionDTO): string {
  const now = Date.now();
  const since = s.conversationStartedAt ?? s.startedAt ?? s.lastActivityAt;
  const lastSeen = `last activity ${formatAge(now, s.lastActivityAt)} ago`;
  const title =
    s.conversationStartedAt !== undefined
      ? `Conversation started ${formatAge(now, since)} ago · ${lastSeen}`
      : s.startedAt !== undefined
        ? `This process started ${formatAge(now, since)} ago — the conversation itself may be older · ${lastSeen}`
        : `No start time known, so this is ${lastSeen}`;
  return `<td class="c-age" title="${esc(title)}" data-age-ts="${since}">${formatAge(now, since)}</td>`;
}

/** Open or close a nested row, asking the host for its steps on opening. */
function toggleSubagentRow(el: HTMLElement): void {
  const { saKey, saId, saAgent } = el.dataset;
  if (!saKey || !saId || !saAgent) return;
  const rowKey = `${saKey}|${saId}`;
  if (openSubagentRows.has(rowKey)) openSubagentRows.delete(rowKey);
  else {
    openSubagentRows.add(rowKey);
    post({ type: 'subagentProgress', key: saKey, agentId: saAgent });
  }
  render();
}

/** A snapshot moved on: ask again for every opened nested row whose subagent may still be working. */
function refreshOpenSubagentRows(): void {
  for (const s of sessions) {
    if (!expandedSubagents.has(s.key)) continue;
    for (const sa of s.subagentList ?? []) {
      if (sa.agentId && sa.status === 'working' && openSubagentRows.has(`${s.key}|${sa.id}`)) {
        post({ type: 'subagentProgress', key: s.key, agentId: sa.agentId });
      }
    }
  }
}

/** Check if subagent row is expanded. */
function subagentExpanded(key: string): boolean {
  return expandedSubagents.has(key);
}

/** Render a single subagent row in the subtable. */
function subagentRowHtml(sessionKey: string, sa: import('../../shared/model').SubagentInfo): string {
  const statusDot = `<span class="dot st-${sa.status === 'working' ? 'busy' : sa.status === 'done' ? 'done' : 'blocked'}" aria-hidden="true"></span>`;
  const agentType = sa.agentType ? ` (${esc(sa.agentType)})` : '';
  const statusWord = sa.status === 'working' ? 'working' : sa.status === 'done' ? 'done' : 'attention';
  const rowKey = `${sessionKey}|${sa.id}`;
  // Progress comes from the subagent's own transcript, so a row without its agent id has none to show.
  const canOpen = Boolean(sa.agentId);
  const open = canOpen && openSubagentRows.has(rowKey);
  const twist = canOpen ? `<span class="twist" aria-hidden="true">${open ? '▾' : '▸'}</span>` : '';
  const bg = sa.background ? '<span class="chip bgchip" title="Running in the background">bg</span>' : '';
  const modelName = modelLabel(sa.model) ?? sa.model;
  const modelChip = modelName ? `<span class="chip modelchip" title="Model: ${esc(sa.model!)}">${esc(modelName)}</span>` : '';
  const item = `<tr class="subrow-item${canOpen ? ' openable' : ''}"${canOpen ? ` tabindex="0" aria-expanded="${open}" data-sa-key="${esc(sessionKey)}" data-sa-id="${esc(sa.id)}" data-sa-agent="${esc(sa.agentId!)}" title="${open ? 'Hide progress' : 'Show progress'}"` : ''}>
  <td class="c-dot">${statusDot}</td>
  <td class="c-label"><span class="label">${twist}${esc(sa.label)}${agentType}${bg}${modelChip}</span></td>
  <td class="c-status"><span class="status">${statusWord}</span></td>
</tr>`;
  return open ? item + subagentProgressRow(subagentProgress.get(rowKey)) : item;
}

/** The steps under an opened nested row: newest last, tools with a state mark. */
function subagentProgressRow(p: { steps: SubagentStep[]; error?: string } | undefined): string {
  let body: string;
  if (!p) body = '<div class="subprog-note">Loading…</div>';
  else if (p.error) body = `<div class="subprog-note">${esc(p.error)}</div>`;
  else if (p.steps.length === 0) body = '<div class="subprog-note">Nothing yet.</div>';
  else {
    body = `<ol class="subprog-steps">${p.steps
      .map((st) => {
        const mark = st.kind === 'tool' ? (st.state === 'running' ? '…' : st.state === 'error' ? '✗' : '✓') : '';
        return `<li class="step ${st.kind}${st.state ? ` ${st.state}` : ''}"><span class="mark" aria-hidden="true">${mark}</span>${esc(st.text)}</li>`;
      })
      .join('')}</ol>`;
  }
  return `<tr class="subprog"><td colspan="3">${body}</td></tr>`;
}

/** Render the subtable for subagents. */
function subagentSubrow(s: SessionDTO, span: number): string {
  if (!s.subagentList || s.subagentList.length === 0) return '';
  const open = subagentExpanded(s.key);
  if (!open) return '';
  const sorted = sortSubagents(s.subagentList);
  const rows = sorted.map((sa) => subagentRowHtml(s.key, sa)).join('');
  return `<tr class="subrow open" data-key="${esc(s.key)}">
  <td class="c-sub" colspan="${span}">
    <table class="subagent-table">
      <thead><tr><th class="c-dot"></th><th class="c-label">Subagent</th><th class="c-status">Status</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </td>
</tr>`;
}

/**
 * `kids`: this row's child conversations (#198), drawn indented beneath it
 * unless folded. `child`: this row is one of them.
 */
function rowHtml(s: SessionDTO, span: number, nest: { kids?: SessionDTO[]; child?: boolean } = {}): string {
  const kids = nest.kids && nest.kids.length > 0 ? nest.kids : undefined;
  const foldKey = kids ? `kids:${kids[0].childOf!.agentId}` : '';
  const folded = kids !== undefined && collapsedChildren.has(foldKey);
  const childChevron = kids
    ? `<button class="schevron kchevron" data-children-toggle="${esc(foldKey)}" aria-expanded="${folded ? 'false' : 'true'}" title="${esc(`${folded ? 'Show' : 'Hide'} ${kids.length} child conversation${kids.length === 1 ? '' : 's'}`)}">${folded ? '▸' : '▾'}</button>`
    : '';
  const kidsHtml = kids && !folded ? kids.map((k) => rowHtml(k, span, { child: true })).join('') : '';
  return parentRowHtml(s, span, nest.child === true, childChevron, childNeedsYouChip(kids, folded)) + kidsHtml;
}

function parentRowHtml(s: SessionDTO, span: number, isChild: boolean, childChevron: string, kidsChip: string): string {
  // A nickname replaces the whole line, registry handle included: the point of
  // naming something is that the name is what you see. The title it came with
  // is not lost — it moves to the row's tooltip.
  const titleLine = s.nickname
    ? esc(s.nickname)
    : s.name && s.title !== s.name
      ? `<span class="nm">${esc(s.name)}</span><span class="sep">·</span>${esc(s.title)}`
      : esc(s.title);
  const kindChip =
    s.kind && s.kind !== 'interactive' ? `<span class="chip kind">${esc(capitalize(s.kind))}</span>` : '';
  const providerChip = `<span class="chip provider ${esc(s.provider)}" title="${esc(s.client ? `${capitalize(s.provider)} · ${s.client}` : capitalize(s.provider))}">${s.provider === 'codex' ? 'Codex' : 'Claude'}</span>`;

  // Subagent disclosure chevron and aggregate text
  const hasSubagents = s.subagentList && s.subagentList.length > 0;
  const subagentChevron = hasSubagents
    ? `<button class="schevron" data-subagent-toggle="${esc(s.key)}" aria-expanded="${subagentExpanded(s.key) ? 'true' : 'false'}" title="${subagentExpanded(s.key) ? 'Hide subagents' : 'Show subagents'}">${subagentExpanded(s.key) ? '▾' : '▸'}</button>`
    : '';
  const subagentSummary = hasSubagents ? subagentText({ working: s.subagentList!.filter(sa => sa.status === 'working').length, attention: s.subagentList!.filter(sa => sa.status === 'attention').length, done: s.subagentList!.filter(sa => sa.status === 'done').length }) : '';

  // Anything without a column of its own right now — switched off, or folded
  // away by a narrow dock — rides on the row's second line instead, so hiding a
  // column costs the space it took and not the fact it carried.
  const shown = new Set(cols().map((c) => c.id));
  const meta = [
    shown.has('proj') ? '' : s.projectName ? esc(s.projectName) : '',
    // Folded, the two are bare words with nothing to tell them apart, and a
    // session sitting at the root of its worktree would print the same name
    // twice. In the columns they keep their headers, so both stay.
    shown.has('worktree') || s.worktree === s.projectName ? '' : esc(s.worktree ?? ''),
    shown.has('branch') ? '' : branchText(s),
    shown.has('model') ? '' : esc(modelLabel(s.model) ?? ''),
    shown.has('usage') || !s.usage ? '' : `<span class="usage" title="${esc(usageTitle(s.usage))}">${esc(usageCellText(s.usage))}</span>`,
    shown.has('pr') ? '' : prHtml(s),
    subagentSummary ? `<span class="subagents">${esc(subagentSummary)}</span>` : '',
  ]
    .filter(Boolean)
    .join('<span class="sep">·</span>');
  const secondLine = meta ? `<div class="sub"><span class="meta">${meta}</span></div>` : '';

  const est = s.statusIsEstimated && s.status !== 'ended' ? ' est' : '';
  const unc = s.statusUncertain ? ' unc' : '';
  // A tab stop, opened with Enter like a click (#133): keyboard-only use has to
  // reach a conversation. `data-fk` keeps focus on it across repaints.
  return `<tr class="row st-${s.status}${isChild ? ' child' : ''}${s.archived ? ' archived' : ''}${s.paused ? ' paused' : ''}${est}${unc}" data-key="${esc(s.key)}" data-fk="row:${esc(s.key)}" tabindex="0" title="${esc(rowTitle(s))}">
  <td class="c-dot"><span class="dot" aria-hidden="true"></span></td>
  <td class="c-agent"><div class="agent">
    <div class="title">${childChevron}${subagentChevron}<span class="ttl">${titleLine}</span><span class="chips">${providerChip}${kidsChip}${durableAgentChip(s)}${childChip(s, isChild)}${taskChipsHtml(s)}${pausedChip(s)}${sharedChip(s)}${kindChip}${unknownChip(s)}${rateLimitChip(s)}${statusChip(s)}${delegatedChips(s)}</span></div>
    ${secondLine}
  </div></td>
  ${cols()
    .map((c) => CELL[c.id](s))
    .join('')}
  <td class="c-act"><button class="dismiss" data-row-action="${dismissAction(s, sessionView())}" title="${esc(dismissTitle(s))}">${ICON_DISMISS}</button></td>
</tr>${permissionRow(s, span)}${subagentSubrow(s, span)}`;
}

/**
 * Hook status, when it needs saying: hooks absent/stale/disabled (all status is
 * a guess), or installed while some live sessions still predate the install.
 */
function bannerHtml(): string {
  const estimatedLive = sessions.filter((s) => s.provider === 'claude' && s.status !== 'ended' && s.statusIsEstimated && !s.archived).length;
  const b = hookBanner(hooks, estimatedLive);
  if (!b) return '';
  if (b.dismissible && bannerDismissed === hooks?.kind) return '';
  const action = b.action
    ? `<button class="bact" data-banner="install">${b.action === 'update' ? 'Update hooks' : 'Install hooks'}</button>`
    : '';
  const close = b.dismissible ? `<button class="bx" data-banner="dismiss" title="Hide">×</button>` : '';
  return `<div class="banner ${b.tone}" role="status"><span class="txt">${esc(b.text)}</span>${action}${close}</div>`;
}

// ---- plan usage cards ----

/** "Thu 8:20 AM" — the absolute reset time, for the tooltip; the card itself shows the countdown. */
function resetsAtClock(ms: number): string {
  try {
    return new Date(ms).toLocaleString(undefined, {
      weekday: 'short',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

/** "8:20 AM" — the compact local clock time shown beside the five-hour countdown. */
function resetsAtLocalTime(ms: number): string {
  try {
    return new Date(ms).toLocaleTimeString(undefined, {
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return new Date(ms).toISOString();
  }
}

function usageResetText(w: UsageWindow, nowMs: number): string {
  const countdown = resetsInText(nowMs, w.resetsAtMs);
  if (!countdown || w.resetsAtMs === undefined) return countdown;
  const isFiveHourSession = w.id === 'session' || /(?:^|\s)5\s*hr(?:$|\s)/i.test(w.label);
  return isFiveHourSession ? `${countdown} (${resetsAtLocalTime(w.resetsAtMs)})` : countdown;
}

function usageCardTitle(w: UsageWindow, snap: UsageSnapshot, provider: 'Claude' | 'Codex'): string {
  const lines = [`${w.label}: ${Math.round(w.percent)}% of the limit used.`];
  if (w.resetsAtMs !== undefined) {
    lines.push(`Resets ${resetsAtClock(w.resetsAtMs)} (${resetsInText(Date.now(), w.resetsAtMs).toLowerCase()}).`);
  }
  if (w.active) lines.push('This is the window currently constraining requests.');
  if (w.readAtMs !== undefined) {
    lines.push(`Read ${formatAge(Date.now(), w.readAtMs)} ago from ${provider}; the latest read did not include this window.`);
  } else {
    lines.push(`Read ${formatAge(Date.now(), snap.fetchedAtMs)} ago from ${provider}.`);
  }
  return lines.join('\n');
}

function usageCardHtml(w: UsageWindow, snap: UsageSnapshot, provider: 'Claude' | 'Codex', prefix: boolean): string {
  const pct = Math.round(w.percent);
  const sev = usageSeverity(w.percent);
  const resets =
    w.resetsAtMs !== undefined
      ? `<span class="ureset" data-resets-at="${w.resetsAtMs}"${w.id === 'session' || /(?:^|\s)5\s*hr(?:$|\s)/i.test(w.label) ? ' data-five-hour="true"' : ''}>${esc(usageResetText(w, Date.now()))}</span>`
      : '<span class="ureset"></span>';
  const label = prefix ? `${provider} · ${w.label}` : w.label;
  // The collapsed strip on a phone: "Cl Session", not "CLAUDE · SESSION (5HR)".
  const short = `${provider === 'Claude' ? 'Cl' : 'Cx'} ${w.label.replace(/\s*\(.*?\)/g, '').trim()}`;
  return `<div class="ucard ${sev}${w.active ? ' active' : ''}" title="${esc(usageCardTitle(w, snap, provider))}">
  <div class="uhead"><span class="ulabel">${esc(label)}</span><span class="ushort">${esc(short)}</span><span class="upct">${pct}%</span></div>
  <div class="ubar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="${esc(w.label)}"><span class="ufill" data-w="${pct}%"></span></div>
  ${resets}
</div>`;
}

/** The extra-usage card: only once credits have actually been spent, so an idle $0 does not take a slot. */
function spendCardHtml(snap: UsageSnapshot): string {
  const s = snap.spend;
  if (!s || s.usedMinor <= 0) return '';
  const pct = Math.round(s.percent);
  const sev = usageSeverity(s.percent);
  const title = `Extra usage: ${spendText(s)} of credits spent this month (${pct}%). These cover you past the plan limits.`;
  return `<div class="ucard ${sev}" title="${esc(title)}">
  <div class="uhead"><span class="ulabel">Extra usage</span><span class="ushort">Extra</span><span class="upct">${pct}%</span></div>
  <div class="ubar" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100" aria-label="Extra usage"><span class="ufill" data-w="${pct}%"></span></div>
  <span class="ureset">${esc(spendText(s))}</span>
</div>`;
}

/**
 * The strip above the table: one card per rate-limit window, so "where am I
 * this week" is answered at the same glance as "who is waiting on me". The
 * host omits `usage` entirely when the cards are turned off. The last good
 * read stays up, unmarked, through a failed refresh: the service repolls on
 * its own, and an old number beats a blank or a warning when the question is
 * whether the weekly limit is close. There is no refresh button: the palette
 * command "Refresh" forces a read for anyone who wants one now.
 */
function providerUsageErrorText(error: UsageError, provider: 'Claude' | 'Codex'): string {
  if (provider === 'Claude') return usageErrorText(error);
  if (error.kind === 'no-credentials') return 'No Codex login found on this machine, so plan usage is unavailable.';
  if (error.kind === 'rate-limited') return 'Codex is rate-limiting usage reads right now. Showing the last numbers.';
  return `Could not read Codex plan usage${error.detail ? ` (${error.detail})` : ''}.`;
}

function providerUsageHtml(state: UsageState | undefined, provider: 'Claude' | 'Codex', prefix: boolean): string {
  if (!state) return '';
  const { last, error } = state;

  if (!last) {
    const text = error ? providerUsageErrorText(error, provider) : `Reading ${provider} plan usage…`;
    return `<div class="usage${error ? ' err' : ''}" role="status"><span class="unote">${esc(text)}</span></div>`;
  }

  const cards = last.windows.map((w) => usageCardHtml(w, last, provider, prefix)).join('')
    + (provider === 'Claude' ? spendCardHtml(last) : '');
  return `<div class="usage" role="region" aria-label="${provider} plan usage">${cards}</div>`;
}

function usageHtml(): string {
  return providerUsageHtml(usage, 'Claude', true) + providerUsageHtml(codexUsage, 'Codex', true);
}

/**
 * The cards live OUTSIDE `#app`, like the launcher bar and for the same two
 * reasons. `render()` replaces `#app` wholesale, and — the point of moving them
 * here — `#app` is the element that scrolls: anything inside it slides away
 * once the list is longer than the dock is tall. "How much week do I have left"
 * is asked while looking at the busy rows at the bottom of the list, so the
 * answer has to stay on screen with them.
 */
const usageEl = document.createElement('div');
usageEl.id = 'usage';
app.insertAdjacentElement('beforebegin', usageEl);
// On a phone the strip is one scrolling line of short chips until tapped
// (`#usage.expanded`, see dashboard.css); in a wide pane the class does nothing.
usageEl.addEventListener('click', () => {
  if (app.classList.contains('narrow')) usageEl.classList.toggle('expanded');
});

/** The strip currently drawn, so a snapshot that changes nothing leaves the bars' transition alone. */
let usagePainted = '';

function renderUsage(): void {
  const html = usageHtml();
  if (html === usagePainted) return;
  usagePainted = html;
  usageEl.innerHTML = html;
  applyStyles(usageEl); // the bars' widths ride in `data-w`; see paint()
}

// ---- column header, resize handles, picker ----

/**
 * The header row. Widths ride on the cells as data (`paint` puts them into the
 * CSSOM) rather than as style, because they are data: a width the user dragged
 * has to survive every re-render and reach the other dashboard unchanged. Each
 * header carries a grab handle on its LEFT edge — the divider it shares with
 * the column before it, which is both the thing the eye aims at and the edge
 * that moves when that column is resized.
 */
function headHtml(): string {
  const ths = cols()
    .map((c) => {
      const w = columnWidth(columns, c);
      const title = c.title ? ` title="${esc(c.title)}"` : '';
      return `<th class="h-${c.id}" data-col="${c.id}" data-w="${w}px"${title}><span class="rz" data-rz="${c.id}"></span>${esc(c.label)}</th>`;
    })
    .join('');
  return `<thead><tr>
  <th class="h-dot"></th><th class="h-agent" title="Takes whatever width the other columns leave. Drag a divider to resize the column to its right.">Agent</th>${ths}<th class="h-act"><button class="colcfg" data-cols="menu" title="Choose columns">${ICON_COLUMNS}</button></th>
</tr></thead>`;
}

/**
 * The column picker. Rendered as part of the table's own HTML rather than as a
 * detached popup, so a snapshot arriving while it is open cannot yank it out
 * from under the pointer. Pinned to the click's y so it opens where it was
 * asked for, whatever the dashboard is scrolled to.
 */
function menuHtml(): string {
  if (!menuPosition) return '';
  const rows = COLUMNS.map((c) => {
    const hidden = isHidden(columns, c.id);
    const folded = !hidden && narrow && c.foldsWhenNarrow;
    const note = folded ? '<span class="cmnote">too narrow</span>' : '';
    return `<label class="cmrow"><input type="checkbox" data-col="${c.id}"${hidden ? '' : ' checked'}>${esc(c.label)}${note}</label>`;
  }).join('');
  return `<div class="colmenu" data-top="${menuPosition.top}px" data-left="${menuPosition.left}px" role="menu">
  <div class="cmhead">Columns</div>
  ${rows}
  <button class="cmreset" data-cols="reset">Reset widths</button>
</div>`;
}

// ---- launcher ----

/**
 * The project dropdown and its New button live OUTSIDE `#app`, which `render()`
 * replaces wholesale on every snapshot. Inside it, an open dropdown would be
 * torn out from under the pointer every time any session changed status — which
 * on a busy machine is every couple of seconds.
 */
const bar = document.createElement('div');
bar.id = 'bar';
// A <select> cannot carry a per-row button: an <option> renders as text and
// nothing else. So the dropdown is a popup of real rows — the folder on the
// left, the X that stops offering it on the right.
// The bar has two halves with opposite jobs. On the left, starting work: the
// folder and the button that spawns an agent in it, wrapped together because
// they are one control in two pieces — pick where, then go. On the right, the
// controls that act on everything already running, a group that begins with the
// pause button and is where anything fleet-wide belongs later.
//
// The two halves are held apart by the left one's `margin-right: auto` rather
// than by the folder button growing to fill the bar, which is what it used to
// do: in a full-width window that stretched one dropdown across two thousand
// pixels and crammed everything else against the right edge.
//
// `#projmenu` stays a direct child: it is positioned against `#bar`, which is
// the only positioned ancestor, and moving it inside the group would anchor it
// to a box that shrinks.
bar.innerHTML = `<div class="launch"><button id="proj" class="projbtn" aria-haspopup="listbox" aria-expanded="false"><span id="projname"></span><span class="chev" aria-hidden="true">▾</span></button>
<select id="launchmodel" class="launchsel" title="Model for the next conversation"></select>
<select id="launcheffort" class="launchsel" title="How hard Claude thinks, for the next conversation"></select>
<button id="new" class="newbtn" title="Start a Claude Code conversation in this folder, running in this window">+ New</button>
<button id="tasks" class="newbtn taskbtn" hidden title="Run a task in its own worktree and branch of this folder's repository, on this model and effort — or see the tasks already running">Tasks</button></div>
<div id="ctl" class="ctlgroup"><button id="notifymute" class="ctlbtn mutebtn" hidden aria-pressed="false"></button><button id="discord" class="ctlbtn discordbtn" hidden aria-pressed="false"></button><button id="pauseall" class="ctlbtn"></button></div>
<div id="projmenu" class="projmenu" role="listbox" hidden></div>`;
// First in the body, above the usage strip, which is itself above the scrolling
// `#app` — the three are a flex column, so only the last one moves.
document.body.insertAdjacentElement('afterbegin', bar);

const projBtn = bar.querySelector<HTMLButtonElement>('#proj')!;
const projName = bar.querySelector<HTMLElement>('#projname')!;
const projMenu = bar.querySelector<HTMLElement>('#projmenu')!;
const newBtn = bar.querySelector<HTMLButtonElement>('#new')!;
const tasksBtn = bar.querySelector<HTMLButtonElement>('#tasks')!;
const launchModel = bar.querySelector<HTMLSelectElement>('#launchmodel')!;
const launchEffort = bar.querySelector<HTMLSelectElement>('#launcheffort')!;

/**
 * The two dropdowns beside "+ New": what the *next* conversation starts on.
 *
 * They are settings, not session state — there is no session yet — so a change
 * writes `runner.model` / `runner.effort` and comes back on the next snapshot.
 * The model list is whatever the last conversation reported (the launcher has
 * no running CLI to ask), which is why "Default" is always offered: it means
 * "whatever Claude Code picks", and it is the right answer when the list is
 * empty or out of date.
 *
 * Effort levels follow the chosen model, the same rule the composer uses — a
 * model that has none hides the dropdown rather than offering a level it would
 * ignore. With no model chosen there is nothing to ask, so the setting's own
 * range is offered instead.
 */
const EFFORT_FALLBACK: Record<LaunchProvider, string[]> = {
  anthropic: ['low', 'medium', 'high', 'xhigh', 'max'],
  openai: ['low', 'medium', 'high', 'xhigh'],
};

/**
 * What Claude Code falls back to when no effort is set.
 *
 * Named in the label rather than left as a bare "Default" so the row reads like
 * the model's — "Default (Sonnet 4.5)" answers *which* model the default is,
 * and this answers the same question. It is the level the Agent SDK documents
 * as its default and the one the CLI's own 4.6 migration note quotes; it is not
 * reported per-session by anything we can ask, so unlike the model's label this
 * one is a constant and would need changing if that ever did.
 */
const EFFORT_DEFAULT: Record<LaunchProvider, string> = { anthropic: 'high', openai: 'medium' };

function fillSelect(el: HTMLSelectElement, rows: { value: string; label: string }[], current: string): void {
  const key = rows.map((r) => `${r.value}\u0000${r.label}`).join('\u0001');
  if (el.dataset.key !== key) {
    el.dataset.key = key;
    el.textContent = '';
    for (const row of rows) {
      const opt = document.createElement('option');
      opt.value = row.value;
      opt.textContent = row.label;
      el.appendChild(opt);
    }
  }
  // A stored value the list no longer contains would silently select row zero
  // and misreport what the next conversation will do.
  el.value = rows.some((r) => r.value === current) ? current : '';
}

type LaunchProvider = 'anthropic' | 'openai';
type LauncherState = {
  tasks?: boolean;
  models: ModelChoice[];
  provider: LaunchProvider;
  anthropic: { model: string; effort: string };
  openai: { model: string; effort: string };
};
let launchProvider: LaunchProvider = 'anthropic';
/** The models the CLIs report, for every model dropdown in the pane (#183). */
let modelCatalog: ModelChoice[] = [];

function modelValue(provider: LaunchProvider, model: string): string {
  return `${provider}:${model}`;
}

function renderLaunchDefaults(launcher: LauncherState): void {
  launchProvider = launcher.provider;
  modelCatalog = launcher.models;
  tasksBtn.hidden = launcher.tasks !== true;
  const models = launcher.models;
  // The CLI's list has a default row of its own, already labelled with the
  // model it resolves to. Its label is borrowed for the unset row and the row
  // itself dropped, so there is one "Default (Sonnet 4.5)" rather than two
  // entries that mean the same thing.
  const key = JSON.stringify(models.map((m) => [m.provider, m.value, m.label]));
  if (launchModel.dataset.key !== key) {
    launchModel.dataset.key = key;
    launchModel.textContent = '';
    for (const provider of ['openai', 'anthropic'] as const) {
      const group = document.createElement('optgroup');
      group.label = provider === 'openai' ? 'OpenAI' : 'Anthropic';
      const providerModels = models.filter((m) => (m.provider ?? 'anthropic') === provider);
      const advertisedDefault = providerModels.find((m) => m.value === 'default');
      const choices = [
        { value: '', label: advertisedDefault?.label ?? 'Default model' },
        ...providerModels.filter((m) => m !== advertisedDefault).map((m) => ({ value: m.value, label: m.label })),
      ];
      for (const choice of choices) {
        const option = document.createElement('option');
        option.value = modelValue(provider, choice.value);
        option.textContent = choice.label;
        group.appendChild(option);
      }
      launchModel.appendChild(group);
    }
  }
  const selected = launcher[launchProvider];
  launchModel.value = modelValue(launchProvider, selected.model);
  // Shown even when the catalog is empty — which it is until the first
  // conversation reports one. A control that appears out of nowhere later is
  // worse than one that says Default and means it.
  launchModel.hidden = false;

  const chosen = models.find((m) => (m.provider ?? 'anthropic') === launchProvider && m.value === selected.model);
  const levels = selected.model === '' ? EFFORT_FALLBACK[launchProvider] : chosen?.effortLevels ?? [];
  fillSelect(
    launchEffort,
    [{ value: '', label: `Default (${capitalize(EFFORT_DEFAULT[launchProvider])})` }, ...levels.map((l) => ({ value: l, label: capitalize(l) }))],
    selected.effort,
  );
  launchEffort.hidden = levels.length === 0;
}

launchModel.addEventListener('change', () => {
  const split = launchModel.value.indexOf(':');
  launchProvider = launchModel.value.slice(0, split) as LaunchProvider;
  post({ type: 'setRunnerModel', provider: launchProvider, model: launchModel.value.slice(split + 1) });
});
launchEffort.addEventListener('change', () => post({ type: 'setRunnerEffort', provider: launchProvider, effort: launchEffort.value }));
const pauseBtn = bar.querySelector<HTMLButtonElement>('#pauseall')!;
const discordBtn = bar.querySelector<HTMLButtonElement>('#discord')!;
const muteBtn = bar.querySelector<HTMLButtonElement>('#notifymute')!;

let projects: ProjectDTO[] = [];
let menuOpen = false;

/**
 * The folder New will use: the saved one while it still exists, else Global.
 *
 * Global rather than "the most recent folder" because a launcher that defaults
 * to a project starts work *in* that project by accident — the first click of
 * the session has already picked a repo. Global belongs to nothing, so the
 * wrong default costs nothing; picking a folder is an explicit act.
 */
function currentProject(): string {
  if (project && (project === GLOBAL_PROJECT_DIR || projects.some((p) => p.dir === project))) return project;
  return GLOBAL_PROJECT_DIR;
}

const GLOBAL_TITLE = 'No project — runs in a scratch folder of its own';

function renderLauncher(): void {
  const cur = currentProject();
  const global = cur === GLOBAL_PROJECT_DIR;
  const picked = global ? undefined : projects.find((p) => p.dir === cur);
  projName.textContent = global ? 'Global' : (picked?.name ?? cur);
  // Starting a second agent in an occupied checkout is allowed, just worth knowing.
  const occupiedBy = picked?.occupiedBy ?? [];
  projBtn.classList.toggle('occupied', occupiedBy.length > 0);
  projBtn.title = global
    ? GLOBAL_TITLE
    : occupiedBy.length > 0
      ? `${cur}\n\nAlready in this checkout:\n${occupiedBy.map((o) => `• ${o}`).join('\n')}\nA new conversation here would share their index and working tree.`
      : cur;
  newBtn.disabled = false;
  const starts = launchProvider === 'openai' ? 'Codex' : 'Claude Code';
  newBtn.title = global
    ? `Start a ${starts} conversation with no project, running in this window`
    : `Start a ${starts} conversation in this folder, running in this window`;
  // An open menu is showing the list that just changed, so redraw it in place
  // rather than closing it out from under the pointer.
  if (menuOpen) renderMenu();
}

function renderMenu(): void {
  const cur = currentProject();
  // A rule under the last favourite, when there is anything below it to separate.
  // Favourites are always first, so the last one sits just before the first non-favourite.
  const lastFav = projects.filter((p) => p.favourite).length - 1;
  const rows = projects
    .map((p, i) => {
      const cls = `pmrow${p.dir === cur ? ' on' : ''}${i === lastFav && i < projects.length - 1 ? ' favlast' : ''}`;
      const fav = p.favourite === true;
      const favLabel = fav ? `Unfavourite ${p.name}` : `Favourite ${p.name} — keep it at the top of this list`;
      return `<div class="${cls}">
<button class="pmname" data-dir="${esc(p.dir)}" role="option" aria-selected="${p.dir === cur}" title="${esc(p.dir)}">${esc(p.name)}</button>
<button class="pmfav${fav ? ' on' : ''}" data-fav="${esc(p.dir)}" aria-pressed="${fav}" title="${esc(favLabel)}" aria-label="${esc(favLabel)}">${fav ? '★' : '☆'}</button>
<button class="pmx" data-rm="${esc(p.dir)}" title="Remove ${esc(p.name)} from this list. Browsing to it again brings it back." aria-label="Remove ${esc(p.name)} from this list">✕</button>
</div>`;
    })
    .join('');
  const empty = projects.length === 0 ? '<div class="pmempty">No folders yet</div>' : '';
  // First, and never removable: it is the default, and it is the one row that
  // is always a valid answer even on a machine with no projects at all.
  const globalRow = `<div class="pmrow${cur === GLOBAL_PROJECT_DIR ? ' on' : ''}">
<button class="pmname" data-dir="${esc(GLOBAL_PROJECT_DIR)}" role="option" aria-selected="${cur === GLOBAL_PROJECT_DIR}" title="${esc(GLOBAL_TITLE)}">Global</button>
<span class="pmfav" aria-hidden="true"></span>
<span class="pmx" aria-hidden="true"></span>
</div>`;
  // Redrawing replaces every button, so whichever one had focus (a star just
  // pressed from the keyboard, say) is found again by what it points at.
  const focused = menuFocusKey();
  // Browse is always present: with nothing in the list it is the only way in,
  // and it is also the only way a removed folder comes back.
  projMenu.innerHTML = `${globalRow}${empty}${rows}<button class="pmbrowse" data-browse="1">Browse…</button>`;
  if (focused) projMenu.querySelector<HTMLElement>(focused)?.focus();
}

/** A selector for the menu button that has focus, stable across a redraw. */
function menuFocusKey(): string | undefined {
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || !projMenu.contains(el)) return undefined;
  for (const attr of ['fav', 'rm', 'dir', 'browse'] as const) {
    const v = el.dataset[attr];
    if (v !== undefined) return `[data-${attr}="${CSS.escape(v)}"]`;
  }
  return undefined;
}

function openProjMenu(): void {
  menuOpen = true;
  projMenu.hidden = false;
  projBtn.setAttribute('aria-expanded', 'true');
  renderMenu();
  // A folder may have been used in another window since the last scan. The
  // answer arrives as a snapshot and redraws the menu under the pointer.
  post({ type: 'refreshProjects' });
}

function closeProjMenu(): void {
  if (!menuOpen) return;
  menuOpen = false;
  projMenu.hidden = true;
  projBtn.setAttribute('aria-expanded', 'false');
}

projBtn.addEventListener('click', () => {
  if (menuOpen) closeProjMenu();
  else openProjMenu();
});

projMenu.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;

  const rm = target.closest<HTMLElement>('[data-rm]');
  if (rm) {
    // The menu stays open: clearing three stale folders should be three clicks,
    // not three round trips through opening it again.
    post({ type: 'removeProject', dir: rm.dataset.rm! });
    return;
  }
  const star = target.closest<HTMLElement>('[data-fav]');
  if (star) {
    // Menu stays open and the selection is untouched, like a removal. The row
    // moves now; the host's snapshot, sorted the same way, confirms it.
    const dir = star.dataset.fav!;
    const favourite = !projects.find((p) => p.dir === dir)?.favourite;
    const favs = new Set(projects.filter((p) => p.favourite && p.dir !== dir).map((p) => p.dir));
    if (favourite) favs.add(dir);
    projects = orderProjects(projects, favs);
    renderMenu();
    post({ type: 'setProjectFavourite', dir, favourite });
    return;
  }
  if (target.closest('[data-browse]')) {
    closeProjMenu();
    post({ type: 'browseProject' });
    return;
  }
  const pick = target.closest<HTMLElement>('[data-dir]');
  if (pick) {
    project = pick.dataset.dir!;
    saveState();
    closeProjMenu();
    renderLauncher();
    projBtn.focus();
  }
});

// Anywhere outside dismisses, the way a dropdown does. Capture, because the
// table's own click handler stops propagation on most of what it handles.
document.addEventListener(
  'click',
  (e) => {
    if (menuOpen && !bar.contains(e.target as Node)) closeProjMenu();
  },
  true,
);

/** A row's conversation into the pane; the pane clears for it before the host answers. */
function openRow(key: string): void {
  const s = sessions.find((x) => x.key === key);
  announceSwitch({ key, title: s ? displayTitle(s) : 'conversation' });
  post({ type: 'rowClick', key });
}

function startNewConversation(): void {
  requestComposerFocus();
  announceSwitch({ title: 'New conversation' });
  post({ type: 'newConversation', cwd: currentProject(), provider: launchProvider === 'openai' ? 'codex' : 'claude' });
}

newBtn.addEventListener('click', startNewConversation);

// Ctrl+N starts a conversation from anywhere on the page, the composer included.
window.addEventListener('keydown', (e) => {
  if (e.key.toLowerCase() !== 'n' || !e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.repeat) return;
  if (newBtn.disabled) return;
  e.preventDefault();
  startNewConversation();
});

tasksBtn.addEventListener('click', () => {
  post({ type: 'taskMenu', cwd: currentProject(), provider: launchProvider === 'openai' ? 'codex' : 'claude' });
});

// ---- fleet controls ----

/**
 * The pause button is one button with two jobs, for the same reason the
 * composer's Send/Stop is: the thing to press is always the button in the same
 * place. Anything paused at all makes it *Resume*, because a half-frozen fleet
 * is a state you want one click to leave — and it carries the count, since the
 * rows that would tell you are usually scrolled away.
 */
function renderControls(): void {
  const paused = sessions.filter((s) => s.paused).length;
  const pausable = sessions.filter((s) => !s.paused && canPauseSession(s)).length;
  const resuming = paused > 0;
  pauseBtn.classList.toggle('on', resuming);
  // U+FE0E pins both glyphs to their text presentation: left alone, macOS
  // renders ▶ as a colour emoji, which is a different size from ⏸ beside it
  // and makes the button change width when it changes job.
  pauseBtn.textContent = resuming ? `▶︎ ${paused}` : '⏸︎';
  pauseBtn.disabled = !resuming && pausable === 0;
  pauseBtn.title = resuming
    ? `Resume ${paused} paused agent${paused === 1 ? '' : 's'}, from exactly where ${paused === 1 ? 'it' : 'they'} stopped`
    : pausable === 0
      ? 'Nothing is running to pause'
      : `Pause all ${pausable} running agent${pausable === 1 ? '' : 's'} on this machine, so they stop spending. Reversible.`;
  pauseBtn.setAttribute('aria-label', pauseBtn.title);
}

pauseBtn.addEventListener('click', () => {
  post({ type: 'pauseAll', pause: !sessions.some((s) => s.paused) });
});

/**
 * The Discord button: are announcements going out, or is the channel quiet.
 *
 * It only exists when the integration is configured — a mute switch for
 * something that was never switched on is a button that cannot do anything,
 * and the bar is short enough that an inert control is noise. Lit means
 * posting; unlit means nothing outbound at all — permission prompts included.
 * Prompts used to be exempt, on the grounds that muting one strands an agent;
 * in practice a button that reads "off" while the channel keeps filling up is
 * read as broken, so off is off. The prompt is still waiting in Agent Wrangler,
 * and turning the button back on republishes anything still open.
 *
 * The glyph is inline SVG rather than a background image: the CSP forbids
 * inline styles, and `currentColor` lets lit/unlit be the one colour rule that
 * every other button in the bar already uses.
 */
const DISCORD_MARK = `<svg class="dicon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M20.317 4.369a19.79 19.79 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.249a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.036A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.291a.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.009c.12.099.246.198.373.292a.077.077 0 0 1-.006.127c-.598.35-1.22.644-1.873.891a.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.056c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.028ZM8.02 15.331c-1.182 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418Zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418Z"/></svg>`;

function renderDiscord(): void {
  const configured = discord?.configured === true;
  discordBtn.hidden = !configured;
  if (!configured) return;
  const on = discord?.on === true;
  if (discordBtn.childElementCount === 0) discordBtn.innerHTML = DISCORD_MARK;
  discordBtn.classList.toggle('on', on);
  discordBtn.setAttribute('aria-pressed', String(on));
  discordBtn.title = on
    ? 'Posting to Discord: permission prompts, finished agents, auto-pause. Click to go quiet — open prompt cards are closed, and you answer them here instead.'
    : 'Discord is quiet — nothing is posted, including permission prompts. Click to start posting again.';
  discordBtn.setAttribute('aria-label', discordBtn.title);
}

discordBtn.addEventListener('click', () => {
  const next = !(discord?.on === true);
  // Answer the press now rather than waiting for the round trip: the host will
  // confirm with the next snapshot, and put this back if the write failed.
  discord = { configured: true, on: next };
  renderDiscord();
  post({ type: 'setDiscordNotifications', value: next });
});

/**
 * The bell (#211): *Mute 1h* for every notification, on every channel, asks included. Lit
 * while muted, with the time it ends; a click then unmutes. The counts keep updating either
 * way: only notices stop.
 */
const BELL = `<svg class="micon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66A7 7 0 0 0 5 11v5l-2 2v1h18v-1l-2-2Z"/></svg>`;
const BELL_OFF = `<svg class="micon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path fill="currentColor" d="M12 22a2.5 2.5 0 0 0 2.45-2h-4.9A2.5 2.5 0 0 0 12 22Zm7-6.17V11a7 7 0 0 0-5.5-6.84V3.5a1.5 1.5 0 0 0-3 0v.66a6.9 6.9 0 0 0-2.62 1.2L19 16.83ZM3.4 2.6 2 4l3.2 3.2A6.96 6.96 0 0 0 5 11v5l-2 2v1h14.8l2.2 2.2 1.4-1.4L3.4 2.6Z"/></svg>`;
let notifyMute: { until?: number } | undefined;

function renderMute(): void {
  muteBtn.hidden = notifyMute === undefined;
  if (!notifyMute) return;
  const until = notifyMute.until;
  const muted = until !== undefined && until > Date.now();
  muteBtn.innerHTML = muted ? BELL_OFF : BELL;
  muteBtn.classList.toggle('on', muted);
  muteBtn.setAttribute('aria-pressed', String(muted));
  muteBtn.title = muted
    ? `Notifications muted until ${new Date(until!).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}, permission prompts included. Click to unmute.`
    : 'Mute every notification for an hour, permission prompts included. The counts here keep updating.';
  muteBtn.setAttribute('aria-label', muteBtn.title);
}

muteBtn.addEventListener('click', () => {
  const muted = notifyMute?.until !== undefined && notifyMute.until > Date.now();
  // Answered now; the next snapshot confirms it.
  notifyMute = muted ? {} : { until: Date.now() + 60 * 60_000 };
  renderMute();
  post({ type: 'muteNotifications', ms: muted ? 0 : 60 * 60_000 });
});

/** *Mute 1h* pressed on a phone's push notice (#211): sent as this pane's own, so it is resent after a drop. */
function muteFromNotice(): void {
  notifyMute = { until: Date.now() + 60 * 60_000 };
  renderMute();
  post({ type: 'muteNotifications', ms: 60 * 60_000 });
}
onNoticeMute(muteFromNotice);
/**
 * `?awMute=1` (a phone's push notice opened a window): any link on any site can carry it, so it
 * never mutes by itself. It asks in the page, and only *Mute* sends the mute (and logs it).
 */
function confirmMuteFromLink(): void {
  const box = document.createElement('div');
  box.className = 'banner warn mutelink';
  box.setAttribute('role', 'alertdialog');
  box.setAttribute('aria-label', 'Mute notifications');
  const txt = document.createElement('span');
  txt.className = 'txt';
  txt.textContent = 'Mute notifications for 1 hour?';
  const mute = document.createElement('button');
  mute.type = 'button';
  mute.className = 'bact';
  mute.textContent = 'Mute';
  const cancel = document.createElement('button');
  cancel.type = 'button';
  cancel.className = 'bsec';
  cancel.textContent = 'Cancel';
  mute.addEventListener('click', () => {
    box.remove();
    muteFromNotice();
  });
  cancel.addEventListener('click', () => box.remove());
  box.append(txt, mute, cancel);
  bar.insertAdjacentElement('afterend', box);
  cancel.focus();
}
{
  const param = muteParamOf(location.search);
  if (param) {
    // Stripped either way, so a reload or a shared link does not ask again.
    history.replaceState(history.state, '', `${location.pathname}${param.rest}${location.hash}`);
    confirmMuteFromLink();
  }
}

// Before the first snapshot there is nothing to pause, and a blank button that
// still takes a click is worse than a disabled one that says so.
renderControls();

/** The table's view switcher. Missions is the third view, there only while orchestration is on (#43). */
function tabsHtml(): string {
  const tab = (view: TableView, label: string, extra = '') =>
    `<button role="tab" aria-selected="${tableView === view}" data-table-view="${view}" data-fk="tab:${view}"${extra}>${label}</button>`;
  // The host's count (status contract A3: each ask once, open proposals
  // included); the mission phases are the fallback for an older host.
  // The rows the Waiting section holds (the v1 count): this tab describes that section, while
  // the title, favicon and `aw status` show D1's count (#204).
  const needYou = attentionV1(sessions);
  const status = tab('status', `Status${needYou > 0 ? ` <span class="tabcount">${needYou}</span>` : ''}`, needYou > 0 ? ` title="${needYou} agent${needYou === 1 ? '' : 's'} waiting for you"` : '');
  return `<div class="tabletabs" role="tablist" aria-label="Table view">${status}${tab('project', 'Project')}</div>`;
}

/** Switch to Missions, open one mission and scroll to it: the drill-down for delegated work (§10). */
function showMission(missionId: string | undefined): void {
  if (!missionsSnap) return;
  tableView = 'missions';
  announce(true);
  if (missionId) {
    missionsUi.collapsed.delete(missionId);
    missionsUi.expanded.add(missionId);
    missionsUi.reveal = missionId;
  }
  saveState();
  render();
}

function render(): void {
  // A drag owns the widths until the pointer is released; re-rendering under it
  // would replace the <th> being dragged. A swipe on an Inbox row (#212) owns its row the same way.
  if (dragging || inboxSwipe.active()) {
    renderDeferred = true;
    return;
  }

  // Clean up expanded subagents for sessions that are gone
  const liveKeys = new Set(sessions.map((s) => s.key));
  for (const key of expandedSubagents) {
    if (!liveKeys.has(key)) expandedSubagents.delete(key);
  }

  renderUsage();
  // Orchestration was turned off (or never on): there is no Missions view to be on.
  if ((tableView === 'missions' || tableView === 'analytics') && !missionsSnap) tableView = sessionGrouping;
  announce(false);
  inboxKeys.publish();
  if (tableView === 'inbox') {
    menuPosition = undefined; // no column picker here; the row menu stays (it is drawn by `rowMenuHtml`)
    const now = Date.now();
    inboxDrawn = inboxSignature(sessions, inboxSettings, inboxUi, now);
    // Its own route (the shell's Inbox link), so no session tabs above it.
    paint(
      `${bannerHtml()}${rowMenuHtml()}${inboxHtml(sessions, inboxSettings, { now, ui: inboxUi, extra: inboxRowExtra, answering: inboxAnswering, swipeHint: !swipedBefore })}`,
    );
    return;
  }
  if (tableView === 'agents') {
    // Typing in the agent form: a snapshot must not replace the field under the caret.
    const active = document.activeElement;
    if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || active instanceof HTMLSelectElement) && active.closest('.agents form')) {
      agentRenderDeferred = true;
      return;
    }
    agentRenderDeferred = false;
    menuPosition = undefined;
    rowMenu = undefined;
    // Its own route (the shell's Agents link), so no session tabs above it.
    paint(`${bannerHtml()}${agentsHtml(agentViews, agentsUi, projects, Date.now(), modelCatalog)}`);
    return;
  }
  if (tableView === 'jobs') {
    renderJobs(false);
    return;
  }
  if (tableView === 'analytics') {
    // A filter's dropdown is open: repainting would close it under the pointer.
    if (document.activeElement instanceof HTMLSelectElement && document.activeElement.closest('.analytics')) return;
    menuPosition = undefined;
    rowMenu = undefined;
    // Its own page (the shell's Analytics link), so no table tabs above it.
    paint(`${bannerHtml()}${analyticsHtml(analyticsData)}`);
    if (analyticsMoreOpen) app.querySelector<HTMLDetailsElement>('.analytics .an-more')?.setAttribute('open', '');
    return;
  }
  if (tableView === 'missions' && missionsSnap) {
    // Typing in the plan editor: a snapshot must not replace the field under the caret.
    const active = document.activeElement;
    if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && active.closest('.missions')) {
      missionRenderDeferred = true;
      return;
    }
    missionRenderDeferred = false;
    menuPosition = undefined;
    rowMenu = undefined;
    paint(`${bannerHtml()}${tabsHtml()}${missionsHtml(missionsSnap, missionsUi, Date.now(), modelCatalog)}`);
    if (missionsUi.reveal) {
      app.querySelector<HTMLElement>(`[data-mission="${CSS.escape(missionsUi.reveal)}"]`)?.scrollIntoView({ block: 'nearest' });
      missionsUi.reveal = undefined;
    }
    return;
  }
  if (sessions.length === 0) {
    menuPosition = undefined; // no table, so no button to close the picker with
    rowMenu = undefined; // and no row for a menu to belong to
    // The tabs stay when there are missions: an empty table must not hide them.
    paint(`${bannerHtml()}${missionsSnap ? tabsHtml() : ''}<div class="empty">No agent sessions found.
<div class="hint">Sessions are discovered from <code>~/.claude</code> and <code>~/.codex</code>. Start an agent session anywhere and it will appear here.</div></div>`);
    return;
  }

  // No <colgroup>: `table-layout: fixed` takes its columns from the first row,
  // so widths live on the header cells and a column that is switched off simply
  // is not rendered.
  const span = cols().length + 3; // dot + agent + data columns + actions
  let html = `${bannerHtml()}${menuHtml()}${rowMenuHtml()}${tabsHtml()}<table>${headHtml()}`;

  // The Project tab has no Archived group to put an archived row in — its
  // groups are project names — so archived means gone from it, which is what
  // its × relies on to take a finished agent off the table. The Status tab
  // still shows them, collapsed, at the bottom, so nothing is unreachable.
  const visible = tableView === 'project' ? sessions.filter((s) => !s.archived) : sessions;
  // Child conversations (#198) are not rows of their own groups: they sit
  // under their parent, whatever their own status. One whose parent is not
  // shown stays an ordinary row.
  const nest = nestChildren(visible);
  for (const kids of nest.children.values()) kids.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  const groups = new Map<string, SessionDTO[]>();
  for (const s of nest.top) {
    const group = tableView === 'status' ? sectionOf(s) : projectGroupOf(s);
    const list = groups.get(group);
    if (list) list.push(s);
    else groups.set(group, [s]);
  }
  const groupOrder = tableView === 'status' ? SECTION_ORDER : projectGroups([...groups.values()].flat());
  for (const group of groupOrder) {
    const rows = groups.get(group) ?? [];
    // A project whose every row was archived is not a project with no rows —
    // it is one that is finished with, and an empty heading is noise.
    if (rows.length === 0) continue;
    // Newest first, except that a permission prompt outranks activity inside
    // the Waiting section: it is the one row in the table where the agent is
    // stopped until you press something, and burying it under a conversation
    // that merely asked a question would be the wrong way round.
    rows.sort((a, b) => {
      const blocked = Number(b.status === 'blocked') - Number(a.status === 'blocked');
      return blocked !== 0 ? blocked : b.lastActivityAt - a.lastActivityAt;
    });
    const collapseKey = tableView === 'status' ? group : `named:${group}`;
    const isCollapsed = collapsed.has(collapseKey);
    const label = tableView === 'status' ? SECTION_LABEL[group as SectionId] : group;
    const styleClass = tableView === 'status' ? ` st-${group}` : ' named';
    html += `<tbody class="grp${isCollapsed ? ' collapsed' : ''}" data-sec="${esc(collapseKey)}">
<tr class="sec${styleClass}" tabindex="0" data-fk="sec:${esc(collapseKey)}" aria-expanded="${!isCollapsed}"><td colspan="${span}"><span class="twist">${isCollapsed ? '▸' : '▾'}</span>${esc(label)}<span class="count">${rows.length}</span></td></tr>`;
    for (const s of rows) html += rowHtml(s, span, { kids: nest.children.get(s.key) });
    html += '</tbody>';
  }
  html += '</table>';
  paint(html);
}

vscodeApi.onMessage((body) => {
  const m = body as HostToDashboard;
  if (m.type === 'showMissions') {
    showMission(m.missionId);
    return;
  }
  if (m.type === 'subagentProgress') {
    const sa = sessions.find((s) => s.key === m.key)?.subagentList?.find((x) => x.agentId === m.agentId);
    if (sa) {
      subagentProgress.set(`${m.key}|${sa.id}`, { steps: m.steps, error: m.error });
      render();
    }
    return;
  }
  if (m.type === 'analytics') {
    analyticsData = m.view;
    if (tableView === 'analytics') render();
    return;
  }
  if (m.type === 'missionError') {
    missionsUi.errors.set(m.missionId, m.text);
    if (m.requestId) missionsUi.pending.settle(m.requestId);
    render();
    return;
  }
  if (m.type === 'missionAck') {
    if (missionsUi.pending.settle(m.requestId) !== undefined) render();
    return;
  }
  if (m.type === 'projectPicked') {
    project = m.dir;
    // The scan that will contain it is still running, and a selection with no
    // option to match would show as blank; carry it until the snapshot lands.
    if (!projects.some((p) => p.dir === m.dir)) {
      projects = [{ dir: m.dir, name: m.dir.split(/[\\/]/).filter(Boolean).pop() ?? m.dir }, ...projects];
    }
    saveState();
    renderLauncher();
    return;
  }
  if (m.type === 'dismissResult') {
    inboxKeys.closed(m.key, m.ok);
    if (!m.ok && dismissals.fail(m.key)) applyDismissals();
    return;
  }
  if (m.type === 'agentSaved') {
    if (agentsUi.pendingSave !== m.requestId) return;
    agentsUi.pendingSave = undefined;
    if (m.error) agentsUi.error = m.error;
    else if (!m.cancelled) {
      agentsUi.form = undefined;
      agentsUi.error = undefined;
    }
    render();
    return;
  }
  if (m.type === 'agentResult') {
    // The row menu's assignments are answered by the host, which shows a refusal itself.
    if (agentsUi.pendingAction !== m.requestId) return;
    agentsUi.pendingAction = undefined;
    agentsUi.panelError = m.error;
    // The memory box that was saved is done with; a refused one, and the other box, keep what was typed.
    if (!m.error && agentsUi.memorySubmitted === 'add') agentsUi.memoryAdd = undefined;
    if (!m.error && agentsUi.memorySubmitted === 'edit') agentsUi.memoryEdit = undefined;
    agentsUi.memorySubmitted = undefined;
    render();
    return;
  }
  if (m.type === 'jobResult') {
    jobsView.result(m);
    return;
  }
  if (m.type === 'jobPreview') {
    jobsView.preview(m);
    return;
  }
  if (m.type === 'snapshot') {
    agentViews = m.agents;
    jobViews = m.jobs;
    hostSessions = m.sessions;
    dismissals.settle(hostSessions);
    sessions = dismissals.apply(hostSessions);
    // A sent answer is settled by now, one way or the other: redraw the rows from what happened.
    inboxAnswering.clear();
    for (const key of inboxReplyOpen) if (!sessions.some((s) => s.key === key && s.pendingQuestion)) inboxReplyOpen.delete(key);
    missionsSnap = m.missions;
    const attention = attentionTotal(sessions, missionsSnap?.attention ?? 0);
    announceAttention(attention);
    countAnnouncer.update(attention);
    if (m.inbox) inboxSettings = m.inbox;
    announceInboxState();
    // A route that asked for Missions before anything said whether there are any.
    if (!snapshotSeen && pendingView && missionsSnap) {
      tableView = pendingView;
      if (tableView === 'analytics') queryAnalytics();
    }
    snapshotSeen = true;
    pendingView = undefined;
    if (m.projects) {
      projects = m.projects;
      renderLauncher();
    }
    // A card the user opened or closed is about one prompt. Once that session
    // is no longer blocked the override has outlived its subject, and the next
    // prompt should open by itself.
    for (const key of Array.from(permOverride.keys())) {
      if (!sessions.some((s) => s.key === key && s.status === 'blocked')) permOverride.delete(key);
    }
    // A menu whose row is gone draws nothing, so leaving it open would swallow
    // the next click as a dismissal of something invisible.
    if (rowMenu && !sessions.some((s) => s.key === rowMenu!.key)) rowMenu = undefined;
    hooks = m.hooks;
    usage = m.usage;
    codexUsage = m.codexUsage;
    // Our own drag already drew this; anything else is another dashboard's.
    if (m.columns) columns = m.columns;
    if (m.discord) discord = m.discord;
    notifyMute = m.notifyMute;
    if (m.launcher) {
      renderLaunchDefaults(m.launcher);
      renderLauncher();
    }
    // The bar lives outside #app, so `render()` never touches it.
    renderControls();
    renderDiscord();
    renderMute();
    render();
    refreshOpenSubagentRows();
    tryReveal();
  }
});

// ---- resizing ----

/**
 * Drag a divider. Exactly ONE column changes width: the one the handle belongs
 * to. The handle sits on that column's LEFT edge, so dragging left grows it and
 * dragging right shrinks it, and the elastic Agent column — which has no width
 * of its own and simply takes whatever the fixed columns leave — absorbs the
 * difference. Every other column keeps the width it had.
 *
 * Agent's floor is therefore the only ceiling on growing a column: `slack` is
 * how much it has left to give, measured when the drag starts. Without it a
 * drag would push the table wider than the dock and squeeze Agent to nothing.
 */
function beginResize(e: PointerEvent, handle: HTMLElement): void {
  const id = handle.dataset.rz as ColumnId;
  const th = handle.parentElement as HTMLTableCellElement | null;
  const def = cols().find((c) => c.id === id);
  if (!th || !def) return;

  const agentTh = app.querySelector('th.h-agent');
  const startX = e.clientX;
  const startW = th.getBoundingClientRect().width;
  const slack = agentTh ? agentTh.getBoundingClientRect().width - MIN_AGENT_WIDTH : 0;

  dragging = true;
  document.body.classList.add('resizing');
  handle.classList.add('dragging'); // only THIS divider lights up, not all of them
  handle.setPointerCapture(e.pointerId);
  e.preventDefault();

  let width = startW;

  const move = (ev: PointerEvent) => {
    width = clampResizeWidth(ev.clientX - startX, {
      startWidth: startW,
      minWidth: def.minWidth,
      slack,
    });
    th.style.width = `${width}px`;
  };

  let ended = false;
  const end = () => {
    if (ended) return; // pointerup and lostpointercapture both fire
    ended = true;
    handle.removeEventListener('pointermove', move);
    handle.removeEventListener('pointerup', end);
    handle.removeEventListener('pointercancel', end);
    handle.removeEventListener('lostpointercapture', end);
    dragging = false;
    document.body.classList.remove('resizing');
    handle.classList.remove('dragging');

    saveColumns(withWidths(columns, { [id]: width }));

    if (renderDeferred) {
      renderDeferred = false;
      render();
    }
  };

  handle.addEventListener('pointermove', move);
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
  // Belt and braces: a capture lost to a window switch must not leave the table
  // frozen mid-drag, refusing every snapshot from then on.
  handle.addEventListener('lostpointercapture', end);
}

app.addEventListener('pointerdown', (e) => {
  const handle = (e.target as HTMLElement).closest('.rz') as HTMLElement | null;
  if (handle) beginResize(e, handle);
});

// ---- column picker ----

function openMenu(button: HTMLElement): void {
  const rect = button.getBoundingClientRect();
  const menuWidth = 230;
  menuPosition = {
    top: Math.max(4, Math.round(rect.bottom + 4)),
    left: Math.max(4, Math.round(Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 4))),
  };
  rowMenu = undefined; // one menu at a time, in both directions
  render();
}

function closeMenu(): void {
  if (!menuPosition) return;
  menuPosition = undefined;
  render();
}

// ---- row context menu ----

/** One menu at a time: opening this one closes the column picker and the launcher's. */
function openRowMenu(key: string, x: number, y: number): void {
  menuPosition = undefined;
  closeProjMenu();
  rowMenu = { key, x, y };
  render();
}

function closeRowMenu(): void {
  if (!rowMenu) return;
  rowMenu = undefined;
  render();
}

/** A checkbox in the picker: show or hide that column, everywhere, for good. */
app.addEventListener('change', (e) => {
  const box = (e.target as HTMLElement).closest('input[data-col]') as HTMLInputElement | null;
  if (!box) return;
  saveColumns(withHidden(columns, box.dataset.col as ColumnId, !box.checked));
  render(); // menu stays open: hiding two columns should take two clicks, not four
});

app.addEventListener('contextmenu', (e) => {
  const target = e.target as HTMLElement;

  // Right-click the header for the column menu, where a table's column menu lives.
  if (target.closest('thead')) {
    e.preventDefault();
    const button = app.querySelector<HTMLElement>('[data-cols="menu"]');
    if (button) openMenu(button);
    return;
  }
  // A permission card is a decision surface. Right-clicking it must not offer
  // to close the very session that is waiting on the answer.
  if (target.closest('tr.permrow')) return;

  // An Inbox row (#205) offers the same menu as a table row.
  const row = target.closest('tr.row, li.irow') as HTMLElement | null;
  if (!row) return;
  e.preventDefault();
  openRowMenu(row.dataset.key!, (e as MouseEvent).clientX, (e as MouseEvent).clientY);
});

// A finger has no right-click, and iOS Safari never sends `contextmenu`: a
// long-press on a row opens the same menu (#134).
onLongPress(app, 'tr.row', (row, x, y) => openRowMenu(row.dataset.key!, x, y));
onLongPress(app, 'li.irow', (row, x, y) => openRowMenu(row.dataset.key!, x, y));

// Escape closes the table's menus; with none open it lets go of the focused Inbox row (#209).
// The Inbox shortcuts (#209, §6.2) hang off this same handler rather than a second global one.
window.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') {
    inboxKeys.keydown(e);
    return;
  }
  const hadMenu = rowMenu !== undefined || menuPosition !== undefined || menuOpen;
  closeMenu();
  closeRowMenu();
  if (menuOpen) {
    closeProjMenu();
    projBtn.focus(); // Escape should leave focus somewhere, not on a hidden row
  }
  if (!hadMenu && tableView === 'inbox') inboxKeys.clearFocus();
});

// Only the fold threshold matters here: widths are absolute and do not care how
// wide the dock is. A ResizeObserver rather than a window resize listener,
// because dragging the divider between the panes changes this width without the
// window changing size at all.
let lastNarrow = narrow;
const measure = () => {
  const width = app.clientWidth;
  if (width === 0) return; // hidden pane: keep the last real answer
  narrow = width < NARROW_PX;
  // The class is the other half of the answer. `narrow` folds columns away in
  // `cols()`; `#app.narrow` is what the stylesheet keys its narrow layout on —
  // the tighter cells, and the chips dropping onto the row's second line
  // instead of pushing the title out of the pane. Both have to move together,
  // and until #34 only the first one did, so every `#app.narrow` rule in
  // `dashboard.css` was dead and a 300 px pane kept the wide chip layout.
  app.classList.toggle('narrow', narrow);
  if (narrow !== lastNarrow) {
    lastNarrow = narrow;
    render();
  }
};
app.classList.toggle('narrow', narrow);
trackTouch(app);
new ResizeObserver(measure).observe(app);
window.addEventListener('resize', measure);

// `row.peek` (#207): a mouse or pen resting on an Inbox row. Touch has no hover, so it never peeks.
// Tracked by key: the redraw on each snapshot replaces the element under a resting pointer.
app.addEventListener('pointerover', (e) => {
  if (e.pointerType === 'touch' || tableView !== 'inbox') return;
  const key = (e.target as HTMLElement).closest<HTMLElement>('li.irow')?.dataset.key;
  if (key) rowPeeks.over(key);
  else rowPeeks.out();
});
app.addEventListener('pointerleave', () => rowPeeks.out());
document.addEventListener('visibilitychange', () => {
  if (document.hidden) rowPeeks.out();
});

// A focused row or section header answers Enter and Space as it answers a
// click (#133): opening a conversation must not need a pointer. Only when the
// row itself has focus — a button inside it handles its own keys.
app.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const target = e.target as HTMLElement;
  const tableRow = target instanceof HTMLTableRowElement && target.matches('tr.row, tr.sec, tr.subrow-item.openable');
  const inboxRow = target instanceof HTMLLIElement && target.matches('li.irow');
  if (!tableRow && !inboxRow) return;
  e.preventDefault();
  // #201's records tell a keyboard open from a pointer one.
  noteOpenCause('keyboard');
  target.click();
});

app.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;

  // The row menu is checked first: while it is open it owns the next click,
  // whether that click picks an item or dismisses it. In particular a click on
  // a row must dismiss and stop there, rather than also opening that session.
  if (rowMenu) {
    const item = target.closest('[data-row-action]') as HTMLElement | null;
    const assign = target.closest<HTMLElement>('[data-row-assign],[data-row-unassign]');
    const key = rowMenu.key;
    closeRowMenu();
    if (item) {
      post({ type: 'action', key, action: item.dataset.rowAction as DashboardAction });
      // Parking from the row menu is an Inbox action (#210, §8.2 `inbox.action`).
      if (item.dataset.rowAction === 'park') noteInboxAction(key, 'park', 'menu');
      // So are review and snooze from an Inbox row's menu, the long-press twin of a swipe (#212).
      else if (tableView === 'inbox' && item.dataset.rowAction === 'markReviewed') noteInboxAction(key, 'review', 'menu');
      else if (tableView === 'inbox' && item.dataset.rowAction === 'snooze') noteInboxAction(key, 'snooze', 'menu');
    }
    else if (assign) post({ type: 'assignSession', key, ...(assign.dataset.rowAssign ? { agentId: assign.dataset.rowAssign } : {}), requestId: agentRequestId() });
    e.stopPropagation();
    return;
  }

  const viewTab = target.closest<HTMLElement>('[data-table-view]');
  if (viewTab) {
    tableView = viewTab.dataset.tableView as TableView;
    if (tableView === 'status' || tableView === 'project') sessionGrouping = tableView;
    // Before the repaint, which announces it again as a mere repaint: this one is a navigation.
    announce(true);
    saveState();
    if (tableView === 'analytics') queryAnalytics();
    render();
    return;
  }

  if (tableView === 'inbox') {
    const intent = inboxClick(target);
    if (intent?.type === 'open') {
      // The table's own row-click path, and its `pane.opened` `via: row`.
      rowPeeks.opened();
      openRow(intent.key);
      return;
    }
    if (intent?.type === 'ask') {
      runInboxAsk(intent.key, intent.button, intent.requestId);
      e.stopPropagation();
      return;
    }
    if (intent?.type === 'fold') {
      inboxUi.foldOpen = !inboxUi.foldOpen;
      render();
      return;
    }
    // The footer's ⋯ menu and its *Park everything reviewed* (#210).
    if (intent?.type === 'footMenu') {
      inboxUi.footMenuOpen = !inboxUi.footMenuOpen;
      render();
      return;
    }
    if (intent?.type === 'parkReviewed') {
      inboxUi.footMenuOpen = false;
      post({ type: 'parkReviewed' });
      render();
      return;
    }
    if (intent?.type === 'filter') {
      if (inboxUi.filter.project === intent.project) return;
      inboxUi.filter = intent.project !== undefined ? { project: intent.project } : {};
      saveInboxFilter(inboxUi);
      noteInboxFilter(intent.project !== undefined ? 'project' : 'all');
      render();
      return;
    }
  }

  if (tableView === 'jobs' && jobsView.click(target, jobViews, currentProject())) return;

  if (tableView === 'agents' && target.closest('.agents')) {
    const button = target.closest<HTMLElement>('[data-ag]');
    if (!button || (button instanceof HTMLButtonElement && button.disabled)) return;
    const id = button.dataset.id;
    const agent = id ? agentViews?.find((a) => a.id === id) : undefined;
    switch (button.dataset.ag) {
      case 'open':
        if (!id) return;
        agentsUi.selected = id;
        requestComposerFocus();
        post({ type: 'openAgent', id });
        render();
        return;
      case 'new':
        agentsUi.form = blankForm(currentProject());
        agentsUi.error = undefined;
        render();
        app.querySelector<HTMLInputElement>('.agents [data-f="name"]')?.focus();
        return;
      case 'edit':
        if (!agent) return;
        agentsUi.form = formFor(agent);
        agentsUi.error = undefined;
        render();
        app.querySelector<HTMLInputElement>('.agents [data-f="name"]')?.focus();
        return;
      case 'cancel':
        agentsUi.form = undefined;
        agentsUi.error = undefined;
        agentsUi.pendingSave = undefined;
        (document.activeElement as HTMLElement | null)?.blur();
        render();
        return;
      case 'fresh':
        if (id) post({ type: 'agentNewConversation', id });
        return;
      case 'delete':
        if (id) post({ type: 'deleteAgent', id });
        return;
      case 'pin':
        if (agent) post({ type: 'agentFlag', id: agent.id, flag: 'pinned', on: !agent.pinned });
        return;
      case 'archive':
        if (agent) post({ type: 'agentFlag', id: agent.id, flag: 'archived', on: !agent.archived });
        return;
      case 'showarchived':
        agentsUi.showArchived = !agentsUi.showArchived;
        render();
        return;
      case 'panel': {
        const tab = button.dataset.tab === 'history' ? 'history' : 'memory';
        if (!id) return;
        agentsUi.panel = agentsUi.panel?.id === id && agentsUi.panel.tab === tab ? undefined : { id, tab };
        agentsUi.panelError = undefined;
        agentsUi.memoryAdd = undefined;
        agentsUi.memoryEdit = undefined;
        render();
        return;
      }
      case 'mem': {
        // Forget, approve, reject: one click each, answered with `agentResult`.
        const op = button.dataset.op;
        if (!id || agentsUi.pendingAction) return;
        const pid = button.dataset.pid;
        const memOp: MemoryOp | undefined =
          op === 'forget' && button.dataset.item
            ? { op: 'forget', itemId: button.dataset.item }
            : op === 'approve' && pid
              ? { op: 'approve', proposalId: pid }
              : op === 'reject' && pid
                ? { op: 'reject', proposalId: pid }
                : undefined;
        if (!memOp) return;
        agentsUi.pendingAction = agentRequestId();
        agentsUi.panelError = undefined;
        post({ type: 'agentMemory', id, op: memOp, requestId: agentsUi.pendingAction });
        render();
        return;
      }
      case 'memedit': {
        const item = agent?.memory.find((i) => i.id === button.dataset.item);
        if (!agent || !item) return;
        agentsUi.memoryEdit = { agentId: agent.id, itemId: item.id, kind: item.kind, text: item.text };
        agentsUi.panelError = undefined;
        render();
        app.querySelector<HTMLInputElement>(`.agents form[data-item="${CSS.escape(item.id)}"] [data-m="text"]`)?.focus();
        return;
      }
      case 'memcancel':
        agentsUi.memoryEdit = undefined;
        agentsUi.panelError = undefined;
        (document.activeElement as HTMLElement | null)?.blur();
        render();
        return;
      case 'histopen':
        // An earlier conversation is a session like any other: the row click's path opens it.
        if (button.dataset.key) openRow(button.dataset.key);
        return;
      case 'makecurrent':
        if (!id || !button.dataset.key || agentsUi.pendingAction) return;
        agentsUi.pendingAction = agentRequestId();
        agentsUi.panelError = undefined;
        post({ type: 'agentMakeCurrent', id, key: button.dataset.key, requestId: agentsUi.pendingAction });
        render();
        return;
    }
    return;
  }

  if (tableView === 'analytics' && target.closest('.analytics')) {
    const decided = analyticsDecision(target);
    if (decided) {
      post({ type: 'analyticsProposal', ...decided });
      return;
    }
    const ref = analyticsClickRef(target);
    if (ref) {
      // The detail opens beside the table; mark which item it is about.
      for (const el of Array.from(app.querySelectorAll('.analytics .an-selected'))) el.classList.remove('an-selected');
      target.closest('[data-aref]')?.classList.add('an-selected');
      post({ type: 'analyticsDetail', selection: analyticsSel, ref });
    }
    return;
  }

  if (tableView === 'missions' && target.closest('.missions')) {
    const intent = clickIntent(target, missionsSnap);
    if (intent) runMissionIntent(intent);
    return;
  }

  const colBtn = target.closest('[data-cols]') as HTMLElement | null;
  if (colBtn?.dataset.cols === 'menu') {
    if (!menuPosition) openMenu(colBtn);
    else closeMenu();
    return;
  }
  if (colBtn?.dataset.cols === 'reset') {
    saveColumns(withDefaultWidths(columns));
    render();
    return;
  }
  // Any click outside the open menu dismisses it, and does nothing else.
  if (menuPosition && !target.closest('.colmenu')) {
    closeMenu();
    return;
  }

  const bannerBtn = target.closest('button[data-banner]') as HTMLElement | null;
  const schevron = target.closest('button.schevron') as HTMLElement | null;
  const ptoggle = target.closest('button.ptoggle') as HTMLElement | null;
  const pbtn = target.closest('button.pbtn') as HTMLButtonElement | null;
  const qnav = target.closest<HTMLButtonElement>('button[data-qnav]');
  // An Inbox question row's inline reply (#207) is the same stepper, so it takes the same path.
  const permRow = target.closest('tr.permrow, .irow-reply') as HTMLElement | null;
  const subrow = target.closest('tr.subrow') as HTMLElement | null;
  const pr = target.closest('.pr') as HTMLElement | null;
  const row = target.closest('tr.row') as HTMLElement | null;
  const secRow = target.closest('tr.sec') as HTMLElement | null;

  if (bannerBtn) {
    if (bannerBtn.dataset.banner === 'install') {
      post({ type: 'installHooks' });
    } else {
      bannerDismissed = hooks?.kind;
      saveState();
      render();
    }
    return;
  }
  if (schevron && schevron.dataset.childrenToggle) {
    // Fold or unfold a parent's child conversations (#198); never opens the row.
    const key = schevron.dataset.childrenToggle;
    if (collapsedChildren.has(key)) collapsedChildren.delete(key);
    else collapsedChildren.add(key);
    saveState();
    render();
    e.stopPropagation();
    return;
  }
  if (schevron && schevron.dataset.subagentToggle) {
    const key = schevron.dataset.subagentToggle;
    if (expandedSubagents.has(key)) {
      expandedSubagents.delete(key);
    } else {
      expandedSubagents.add(key);
    }
    saveState();
    render();
    e.stopPropagation();
    return;
  }
  // A nested row opens (or closes) its progress; it never opens the conversation.
  const saRow = target.closest<HTMLElement>('tr.subrow-item.openable');
  if (saRow) {
    toggleSubagentRow(saRow);
    e.stopPropagation();
    return;
  }
  // Clicks inside the subrow must not open the conversation
  if (subrow) {
    e.stopPropagation();
    return;
  }
  if (ptoggle && permRow) {
    // Toggled on the live element rather than by re-rendering: a fresh <div> is
    // born at its final height and the slide would never run.
    const open = !permRow.classList.contains('open');
    permOverride.set(permRow.dataset.key!, open);
    permRow.classList.toggle('open', open);
    ptoggle.setAttribute('aria-expanded', String(open));
    ptoggle.title = open ? 'Hide the details' : 'Show the command and the buttons';
    const twisty = ptoggle.querySelector('.ptw');
    if (twisty) twisty.textContent = open ? '▾' : '▸';
    e.stopPropagation();
    return;
  }
  if (qnav && permRow) {
    const stepper = qnav.closest<HTMLElement>('.qstep')!;
    const draft = saveQuestionDraft(stepper);
    if (!draft) return;
    const step = Number(stepper.dataset.step);
    const picked = draft.selected[step] ?? [];
    const other = draft.other[step] ?? '';
    if (qnav.dataset.qnav === 'back') draft.step--;
    else if (qnav.dataset.qnav === 'next') {
      if (picked.length === 0 && !other) return;
      draft.step++;
    } else {
      if (picked.length === 0 && !other) return;
      const session = sessions.find((item) => item.key === permRow.dataset.key);
      const questions = session?.pendingQuestion?.questions ?? [];
      const answers = Object.fromEntries(questions.map((question, index) => {
        const values = [...(draft.selected[index] ?? [])];
        if (draft.other[index]) values.push(draft.other[index]);
        return [question.question, values.join(', ')];
      }));
      qnav.disabled = true;
      qnav.textContent = 'Answering…';
      post({ type: 'answerQuestion', key: permRow.dataset.key!, requestId: permRow.dataset.request!, answers });
      questionDrafts.delete(stepper.dataset.draft!);
      e.stopPropagation();
      return;
    }
    render();
    e.stopPropagation();
    return;
  }
  if (pbtn && permRow) {
    // One click, one decision: disable every button until the next snapshot
    // re-renders the card from what actually happened.
    for (const b of Array.from(permRow.querySelectorAll<HTMLButtonElement>('button.pbtn'))) b.disabled = true;
    pbtn.textContent = pbtn.dataset.action === 'deny' ? 'Denying…' : 'Allowing…';
    post({
      type: 'action',
      key: permRow.dataset.key!,
      action: pbtn.dataset.action as DashboardAction,
      // Which prompt this card was drawn for. The card is re-rendered from each
      // snapshot, so this is always the one the buttons currently mean.
      requestId: permRow.dataset.request || undefined,
    });
    e.stopPropagation();
    return;
  }
  // Anywhere else on the card: leave the row alone rather than opening the
  // session out from under a decision.
  if (permRow) {
    e.stopPropagation();
    return;
  }
  if (pr) {
    post({ type: 'openExternal', url: pr.dataset.url! });
    e.stopPropagation();
    return;
  }
  // A delegated-work chip goes to its mission; planning and approval chips
  // carry no mission, so the row opens the conversation and its card instead.
  const missionChip = target.closest<HTMLElement>('[data-open-mission]');
  if (missionChip && missionsSnap) {
    showMission(missionChip.dataset.openMission);
    e.stopPropagation();
    return;
  }
  const dismissBtn = target.closest('button.dismiss') as HTMLElement | null;
  if (dismissBtn && row) {
    dismissRow(row.dataset.key!, dismissBtn.dataset.rowAction as DashboardAction);
    e.stopPropagation();
    return;
  }
  if (row) {
    openRow(row.dataset.key!);
    return;
  }
  if (secRow) {
    const sec = (secRow.parentElement as HTMLElement).dataset.sec!;
    if (!collapsed.delete(sec)) collapsed.add(sec);
    saveState();
    render();
  }
});

// Ages and the ETA countdown tick locally; data itself is pushed by the host.
// Crossing a percentile also changes the cell's colour class, which arrives
// with the next host snapshot — the text leads it by a few seconds at most.
setInterval(() => {
  const now = Date.now();
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-age-ts]'))) {
    el.textContent = formatAge(now, Number(el.dataset.ageTs));
  }
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-eta]'))) {
    const [startedAtMs, blockedMs, p50Ms, p90Ms] = el.dataset.eta!.split(',').map(Number);
    el.textContent = etaText(workingElapsedMs({ startedAtMs, blockedMs, toolCalls: 0 }, now), p50Ms, p90Ms);
  }
  // The Inbox's running rows (#207): the bar moves with the ETA it sits beside.
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-eta-bar]'))) {
    const [startedAtMs, blockedMs, p50Ms, p90Ms] = el.dataset.etaBar!.split(',').map(Number);
    const elapsed = workingElapsedMs({ startedAtMs, blockedMs, toolCalls: 0 }, now);
    el.style.width = `${etaPct(elapsed, p50Ms, p90Ms)}%`;
    el.parentElement?.classList.toggle('late', elapsed >= p90Ms);
  }
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-resets-at]'))) {
    const resetsAtMs = Number(el.dataset.resetsAt);
    const countdown = resetsInText(now, resetsAtMs);
    el.textContent = el.dataset.fiveHour === 'true' ? `${countdown} (${resetsAtLocalTime(resetsAtMs)})` : countdown;
  }
  // A snooze ending or a session parking is a matter of time, not of a snapshot (#205).
  if (tableView === 'inbox' && !rowMenu && inboxSignature(sessions, inboxSettings, inboxUi, now) !== inboxDrawn) render();
}, 10_000);

post({ type: 'ready' });
// Reopened on the Analytics view: it has nothing to draw until the host answers.
if (tableView === 'analytics') queryAnalytics();
// A browser whose connection came back is talking to a fresh host (#128):
// introduce the pane again, and ask again for what it is showing.
vscodeApi.onReconnect(() => {
  post({ type: 'ready' });
  if (tableView === 'analytics') queryAnalytics();
});

// ---- the Analytics view (#49) ----

app.addEventListener('change', (event) => {
  if (tableView !== 'analytics') return;
  const next = analyticsFilterChange(event.target as HTMLElement, analyticsSel);
  if (!next) return;
  analyticsSel = next;
  saveState();
  queryAnalytics();
  // Let go of the select so the answer can repaint the view.
  (event.target as HTMLElement).blur();
});

// `toggle` does not bubble: listen in the capture phase for "More metrics".
app.addEventListener(
  'toggle',
  (event) => {
    const d = event.target as HTMLElement;
    if (d instanceof HTMLDetailsElement && d.classList.contains('an-more')) analyticsMoreOpen = d.open;
  },
  true,
);

// ---- the Missions view (#43) ----

/** Act on a Missions view click or edit. Everything that changes a mission goes to the host. */
function runMissionIntent(intent: MissionIntent): void {
  switch (intent.kind) {
    case 'new':
      post({ type: 'newMission', cwd: currentProject() });
      return;
    case 'toggle': {
      const view = missionsSnap?.missions.find((v) => v.id === intent.missionId);
      const open = !app.querySelector(`[data-mission="${CSS.escape(intent.missionId)}"]`)?.classList.contains('shut');
      if (open) {
        missionsUi.collapsed.add(intent.missionId);
        missionsUi.expanded.delete(intent.missionId);
      } else {
        missionsUi.collapsed.delete(intent.missionId);
        if (view) missionsUi.expanded.add(intent.missionId);
      }
      render();
      return;
    }
    case 'edit-toggle':
      missionsUi.editing = missionsUi.editing === intent.taskId ? undefined : intent.taskId;
      render();
      return;
    case 'dismiss':
      missionsUi.errors.delete(intent.missionId);
      render();
      return;
    case 'op': {
      // The pending-action pattern (docs/plans/pending-actions.md): a slow action's button is busy from the
      // click, and a second press while it is in flight sends nothing. The host's answer (`missionAck`) ends it.
      const pending = pendingKeyOf(intent.missionId, intent.op);
      let requestId: string | undefined;
      if (pending) {
        missionsUi.pending.expire(Date.now(), PENDING_MAX_AGE_MS);
        requestId = missionsUi.pending.begin(pending.key, pending.label);
        if (!requestId) return;
      }
      missionsUi.errors.delete(intent.missionId);
      post({ type: 'mission', missionId: intent.missionId, op: intent.op, provider: launchProvider === 'openai' ? 'codex' : 'claude', ...(requestId ? { requestId } : {}) });
      if (requestId) render();
      return;
    }
  }
}

// A plan-editor field is sent when it is committed (blur, Enter in a single
// line, a pick in a menu), never per keystroke: every edit is a whole-plan
// validation and a new revision, and half a word is not a revision.
app.addEventListener('change', (event) => {
  if (tableView !== 'missions') return;
  const target = event.target as HTMLElement | null;
  const intent = target ? changeIntent(target) : undefined;
  if (intent) runMissionIntent(intent);
});

function agentRequestId(): string {
  return `ag-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// The agent form (#179): Save is a submit, so Return in a field saves too.
// A memory box (#180) is a form of its own: Return remembers, or saves the edit.
app.addEventListener('submit', (event) => {
  if (jobsView.submit(event)) return;
  const memForm = (event.target as HTMLElement | null)?.closest<HTMLFormElement>('.agents form[data-mem-form]');
  if (memForm) {
    event.preventDefault();
    const draft = readMemoryForm(memForm);
    if (!draft || agentsUi.pendingAction) return;
    if (draft.itemId) agentsUi.memoryEdit = draft;
    else agentsUi.memoryAdd = draft;
    agentsUi.memorySubmitted = draft.itemId ? 'edit' : 'add';
    agentsUi.pendingAction = agentRequestId();
    agentsUi.panelError = undefined;
    post({
      type: 'agentMemory',
      id: draft.agentId,
      op: draft.itemId ? { op: 'edit', itemId: draft.itemId, kind: draft.kind, text: draft.text } : { op: 'remember', kind: draft.kind, text: draft.text },
      requestId: agentsUi.pendingAction,
    });
    (document.activeElement as HTMLElement | null)?.blur();
    render();
    return;
  }
  const form = (event.target as HTMLElement | null)?.closest<HTMLFormElement>('.agents form[data-ag-form]');
  if (!form || !agentsUi.form) return;
  event.preventDefault();
  if (agentsUi.pendingSave) return;
  agentsUi.form = readForm(form, agentsUi.form);
  const requestId = agentRequestId();
  agentsUi.pendingSave = requestId;
  agentsUi.error = undefined;
  post({ type: 'saveAgent', ...(agentsUi.form.id ? { id: agentsUi.form.id } : {}), agent: formInput(agentsUi.form), requestId });
  (document.activeElement as HTMLElement | null)?.blur();
  render();
});

// Keep what was typed in the agent form and the memory boxes, so a repaint after focus leaves draws it back.
const keepAgentDrafts = (event: Event) => {
  const target = event.target as HTMLElement | null;
  const memForm = target?.closest?.<HTMLFormElement>('.agents form[data-mem-form]');
  if (memForm) {
    const draft = readMemoryForm(memForm);
    if (draft?.itemId) agentsUi.memoryEdit = draft;
    else if (draft) agentsUi.memoryAdd = draft;
    return;
  }
  const form = target?.closest?.<HTMLFormElement>('.agents form[data-ag-form]');
  if (form && agentsUi.form) {
    const before = agentsUi.form.provider;
    agentsUi.form = readForm(form, agentsUi.form);
    // Another harness has other models (#183). Swapped in place: the form is not repainted while it has focus.
    if (agentsUi.form.provider !== before) {
      agentsUi.form = { ...agentsUi.form, model: '', effort: '' };
      const select = form.querySelector<HTMLSelectElement>('[data-f="model"]');
      if (select) select.innerHTML = modelOptionsHtml(modelCatalog, agentsUi.form.provider, '');
    }
  }
};
app.addEventListener('input', keepAgentDrafts);
app.addEventListener('change', keepAgentDrafts);
app.addEventListener('input', (event) => jobsView.input(event));
app.addEventListener('change', (event) => jobsView.input(event));

// The snapshot held back while a job field had focus is drawn once focus leaves the form.
app.addEventListener('focusout', () => {
  if (!jobRenderDeferred) return;
  setTimeout(() => {
    if (!jobsView.typing()) renderJobs(false);
  }, 0);
});

// The snapshot held back while a field had focus is drawn once focus leaves the form.
app.addEventListener('focusout', () => {
  if (!agentRenderDeferred) return;
  setTimeout(() => {
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && active.closest('.agents form')) return;
    render();
  }, 0);
});

// The snapshot held back while a field had focus is drawn once focus leaves the editor.
app.addEventListener('focusout', () => {
  if (!missionRenderDeferred) return;
  setTimeout(() => {
    const active = document.activeElement;
    if ((active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && active.closest('.missions')) return;
    render();
  }, 0);
});

// Every keystroke and every tick of a radio in the question stepper, so the
// next snapshot re-renders the card with the answer still in it.
app.addEventListener('input', (event) => {
  const stepper = (event.target as HTMLElement | null)?.closest?.<HTMLElement>('.qstep');
  if (stepper) saveQuestionDraft(stepper);
});
