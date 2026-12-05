/**
 * The Inbox view (#205, `docs/plans/triage-inbox.md` §5.1, §6): the table pane's default view,
 * sessions grouped by what the person has to do. The grouping and order are
 * `shared/inbox.ts`; this file draws them and reads clicks on them.
 *
 * Layout, top to bottom: a heading with the counts, the project filter chips, the groups
 * *Needs a decision*, *Your turn* and *Running*, and the folded footer
 * *Parked · Snoozed · Ended* that opens in place.
 *
 * Rows are drawn by one function, `inboxRowHtml`, which later stories extend: S4 (#207) added
 * the summary and evidence lines and the inline ask buttons (`shared/inboxRow.ts`; the `extra`
 * hook carries a question's inline reply), S7 keyboard focus and the next item, S10 the phone
 * layout.
 *
 * Rules it follows: the pane may be 300 px wide, so the title ellipsises first and the chip,
 * age and dot always show; narrow styles hang off `#app.narrow`; no inline styles (CSP);
 * every selector is scoped to `#app`. Opening a row is the table's own row-click path.
 */
import {
  INBOX_FOLD_GROUPS,
  INBOX_GROUP_LABEL,
  INBOX_GROUPS,
  INBOX_MAIN_GROUPS,
  buildInbox,
  inboxAgeSince,
  inboxCountsText,
  isUnread,
  projectHue,
  sessionReadView,
  type InboxFilter,
  type InboxGroup,
  type InboxSettings,
  type InboxView,
} from '../../shared/inbox';
import { sweepable } from '../../shared/parking';
import { swipeActionsOf } from '../../shared/inboxSwipe';
import { caughtUpText } from '../../shared/inboxNext';
import {
  etaProgressPct,
  filesText,
  inboxAskButtons,
  inboxEvidence,
  inboxRowTooltip,
  inboxSummary,
  testsText,
  type InboxAskButton,
} from '../../shared/inboxRow';
import { displayTitle, etaText, formatAge, projectGroupOf, workingElapsedMs, type SessionDTO } from '../../shared/model';

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const FILTER_KEY = 'aw.inbox.filter';

/** What the view keeps between repaints. The filter is remembered per browser. */
export interface InboxUiState {
  filter: InboxFilter;
  /** The folded footer is open. */
  foldOpen: boolean;
  /** The footer's ⋯ menu (*Park everything reviewed*, #210) is open. */
  footMenuOpen?: boolean;
  /** The conversation the pane is showing: its row is marked as the open one. */
  selectedKey?: string;
  /** A row a tapped notice landed on (#212): marked until `revealUntil`. */
  revealKey?: string;
  revealUntil?: number;
}

export function newInboxUiState(): InboxUiState {
  let project: string | undefined;
  try {
    project = localStorage.getItem(FILTER_KEY) ?? undefined;
  } catch {
    project = undefined;
  }
  return { filter: project ? { project } : {}, foldOpen: false };
}

export function saveInboxFilter(ui: InboxUiState): void {
  try {
    if (ui.filter.project !== undefined) localStorage.setItem(FILTER_KEY, ui.filter.project);
    else localStorage.removeItem(FILTER_KEY);
  } catch {
    // Not remembered: the next load starts on All.
  }
}

/** What a later story adds to a row, by group (S4: summary, evidence, ask buttons). */
export type InboxRowExtra = (s: SessionDTO, group: InboxGroup) => string;

export interface InboxRenderContext {
  now: number;
  ui: InboxUiState;
  extra?: InboxRowExtra;
  /** Rows whose answer is on its way: their ask buttons are disabled until the next snapshot. */
  answering?: ReadonlySet<string>;
  /** Say under *Your turn* that rows swipe (#212): shown on touch only, until the first swipe. */
  swipeHint?: boolean;
}

/** The project chip: one of six hues by a stable hash of the name. */
function projectChip(s: SessionDTO): string {
  const name = projectGroupOf(s);
  return `<span class="pchip h${projectHue(name)}">${esc(name)}</span>`;
}

/** The right-hand figure: the wait for an ask, the time since the turn ended, the ETA while running. */
function ageHtml(s: SessionDTO, group: InboxGroup, now: number): string {
  if (group === 'running') {
    if (s.paused) return ''; // the Paused chip says it
    if (s.status === 'stuck') return '<span class="irow-eta late">stuck?</span>';
    const p = s.progress;
    if (s.status !== 'busy' || !p?.pace) return '<span class="irow-eta">—</span>';
    const { p50Ms, p90Ms } = p.pace;
    const elapsed = workingElapsedMs(p, now);
    // Same format as the table's ETA cell, so the page's ticker counts it down too.
    return `<span class="irow-eta${elapsed >= p90Ms ? ' late' : ''}" data-eta="${p.startedAtMs},${p.blockedMs},${p50Ms},${p90Ms}">${esc(etaText(elapsed, p50Ms, p90Ms))}</span>`;
  }
  if (group === 'snoozed' && s.snoozeUntil !== undefined) {
    const at = new Date(s.snoozeUntil).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    return `<span class="irow-age">until ${esc(at)}</span>`;
  }
  const since = inboxAgeSince(s, group);
  const prefix = group === 'decision' ? 'waiting ' : '';
  return `<span class="irow-age">${prefix}<span data-age-ts="${since}">${esc(formatAge(now, since))}</span></span>`;
}

/** The running row's progress bar against the ETA. Its width rides in `data-w` (CSP), and the ticker moves it. */
function etaBarHtml(s: SessionDTO, now: number): string {
  const pct = etaProgressPct(s, now);
  const p = s.progress;
  if (pct === undefined || !p?.pace) return '';
  const late = workingElapsedMs(p, now) >= p.pace.p90Ms;
  return `<span class="irow-bar${late ? ' late' : ''}" aria-hidden="true"><span class="irow-bar-fill" data-w="${pct}%" data-eta-bar="${p.startedAtMs},${p.blockedMs},${p.pace.p50Ms},${p.pace.p90Ms}"></span></span>`;
}

/** The evidence line (§5.1): tests, files and lines, cost. Hidden on a narrow pane (it is in the tooltip). */
function evidenceHtml(s: SessionDTO): string {
  const e = inboxEvidence(s);
  if (!e) return '';
  const tests = `<span class="ev-tests ${e.tests}">${esc(testsText(e.tests))}</span>`;
  const files = e.files ? `<span class="ev-files">${esc(filesText(e.files))}</span>` : '';
  const cost = e.cost ? `<span class="ev-cost">${esc(e.cost)}</span>` : '';
  return `<div class="irow-evidence">${tests}${files}${cost}</div>`;
}

const ASK_BUTTON: Record<InboxAskButton, { label: string; tone: string; tip: string }> = {
  allow: { label: 'Allow', tone: 'primary', tip: 'Allow this once, as if you had clicked Allow in Claude Code' },
  deny: { label: 'Deny', tone: 'secondary', tip: 'Deny, as if you had clicked Deny in Claude Code' },
  always: { label: 'Always allow', tone: 'secondary', tip: 'Allow this and stop asking, as Claude Code’s own “don’t ask again” would' },
  reply: { label: 'Reply', tone: 'primary', tip: 'Answer it here' },
  snooze: { label: 'Snooze', tone: 'secondary', tip: 'Snooze for an hour: it leaves the count and comes back unread' },
  open: { label: 'Open', tone: 'quiet', tip: 'Open the conversation' },
};

/** The ask row's inline buttons (§5.1). Answers go through the daemon's approval path, like the table's card. */
function askActionsHtml(s: SessionDTO, busy: boolean): string {
  const buttons = inboxAskButtons(s);
  if (buttons.length === 0) return '';
  const html = buttons
    .map((b) => {
      const def = ASK_BUTTON[b];
      const title = b === 'always' && s.alwaysAllow ? `Allow this and stop asking: adds ${s.alwaysAllow.rules.join(', ')} to ${s.alwaysAllow.destination}` : def.tip;
      const disabled = busy && b !== 'open' ? ' disabled' : '';
      return `<button type="button" class="ibtn ${def.tone}" data-inbox-ask="${b}" data-fk="iask:${esc(s.key)}:${b}" title="${esc(title)}"${disabled}>${esc(def.label)}</button>`;
    })
    .join('');
  return `<div class="irow-actions" data-request="${esc(s.permissionRequestId ?? s.pendingQuestion?.requestId ?? s.pendingPlan?.requestId ?? '')}">${html}</div>`;
}

/**
 * One Inbox row. The one place a row is drawn, whatever its group: extend it here (or through
 * `extra`) rather than adding a second row renderer.
 *
 * Line 1: dot, project chip, title, age. Line 2: the summary (the ask, or the first sentence of
 * the last reply). Line 3: the evidence (finished turns) or the ask buttons (decisions). A
 * running row is one compact line with the current tool, a progress bar and the ETA. The
 * tooltip has the full summary and the evidence, so a narrow pane loses nothing.
 */
export function inboxRowHtml(s: SessionDTO, group: InboxGroup, ctx: InboxRenderContext): string {
  const unread = group === 'turn' && isUnread(s, ctx.now);
  const selected = ctx.ui.selectedKey === s.key;
  const revealed = ctx.ui.revealKey === s.key && (ctx.ui.revealUntil ?? 0) > ctx.now;
  const swipe = swipeActionsOf(s, group, ctx.now);
  const classes = [
    'irow',
    `g-${group}`,
    group === 'decision' ? 'ask' : '',
    group === 'running' ? 'running' : '',
    INBOX_FOLD_GROUPS.includes(group as (typeof INBOX_FOLD_GROUPS)[number]) ? 'folded' : '',
    unread ? 'unread' : '',
    selected ? 'selected' : '',
    revealed ? 'revealed' : '',
    // Touch-only in effect (dashboard.css): sideways movement on these rows is a swipe (#212).
    swipe.right ? 'swipe-r' : '',
    swipe.left ? 'swipe-l' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const title = displayTitle(s);
  // Unread is said in words as well as by the dot and the weight (§6.3).
  const dot = `<span class="irow-dot${unread ? ' unread' : ''}" aria-hidden="true"></span>${unread ? '<span class="aw-sr">Unread: </span>' : ''}`;
  const paused = s.paused ? '<span class="irow-chip">Paused</span>' : '';
  const running = group === 'running';
  const tool = running && s.activeTool ? `<span class="irow-tool">${esc(s.activeTool.name)}</span>` : '';
  const bar = running ? etaBarHtml(s, ctx.now) : '';
  const summary = inboxSummary(s, group);
  const summaryHtml = summary ? `<div class="irow-summary${group === 'decision' ? ' ask' : ''}">${esc(summary)}</div>` : '';
  const below = group === 'decision' ? askActionsHtml(s, ctx.answering?.has(s.key) ?? false) : running ? '' : evidenceHtml(s);
  const extra = ctx.extra?.(s, group) ?? '';
  const tip = inboxRowTooltip(title, s, group);
  return `<li class="${classes}" data-key="${esc(s.key)}" data-fk="irow:${esc(s.key)}" tabindex="0"${selected ? ' aria-current="true"' : ''} title="${esc(tip)}">
  ${dot}<div class="irow-main"><div class="irow-line">${projectChip(s)}<span class="irow-title">${esc(title)}</span>${paused}${tool}${bar}${ageHtml(s, group, ctx.now)}</div>${summaryHtml}${below}${extra}</div>
</li>`;
}

function groupHtml(view: InboxView<SessionDTO>, group: InboxGroup, ctx: InboxRenderContext): string {
  const rows = view.groups[group];
  if (rows.length === 0) return '';
  const tone = group === 'decision' ? 'ask' : group === 'turn' ? 'turn' : 'running';
  const id = `inboxGroup-${group}`;
  const count = group === 'running' || INBOX_FOLD_GROUPS.includes(group as (typeof INBOX_FOLD_GROUPS)[number]) ? ` (${rows.length})` : '';
  // Touch only (dashboard.css hides it elsewhere), and only until this browser has swiped once (#212).
  const hint = group === 'turn' && ctx.swipeHint ? '<p class="irow-swipe-hint">Swipe right: reviewed · left: snooze. Or hold a row for its menu.</p>' : '';
  return `<section class="inbox-group g-${group}" aria-labelledby="${id}">
<h3 class="inbox-group-head ${tone}" id="${id}">${esc(INBOX_GROUP_LABEL[group])}${count}</h3>${hint}
<ul class="inbox-list">${rows.map((s) => inboxRowHtml(s, group, ctx)).join('')}</ul>
</section>`;
}

function filtersHtml(view: InboxView<SessionDTO>, ui: InboxUiState): string {
  // One project and no filter set: a chip row with nothing to choose is noise.
  if (view.projects.length < 2 && ui.filter.project === undefined) return '';
  const chip = (label: string, count: number, project: string | undefined) => {
    const pressed = ui.filter.project === project;
    return `<button type="button" class="inbox-filter" aria-pressed="${pressed}" data-inbox-filter="${project === undefined ? '' : esc(project)}" data-fk="ifilter:${esc(project ?? '')}">${esc(label)} <span class="inbox-filter-n">${count}</span></button>`;
  };
  return `<div class="inbox-filters" role="group" aria-label="Filter by project">${chip('All', view.total, undefined)}${view.projects.map((p) => chip(p.name, p.count, p.name)).join('')}</div>`;
}

/**
 * The footer: the fold (*Parked · Snoozed · Ended*) and its menu (#210), which holds
 * *Park everything reviewed* while anything reviewed is still in *Your turn*. The sweep counts
 * every project, whatever the filter, and so does the daemon's action.
 */
function foldHtml(view: InboxView<SessionDTO>, ctx: InboxRenderContext, sweepN: number): string {
  const parts = INBOX_FOLD_GROUPS.filter((g) => view.groups[g].length > 0).map((g) => `${INBOX_GROUP_LABEL[g]} (${view.groups[g].length})`);
  if (parts.length === 0 && sweepN === 0) return '';
  const open = ctx.ui.foldOpen;
  const button =
    parts.length > 0
      ? `<button type="button" class="inbox-fold" data-inbox-fold aria-expanded="${open}" aria-controls="inboxFoldBody" data-fk="ifold"><span class="twist" aria-hidden="true">${open ? '▾' : '▸'}</span> ${esc(parts.join(' · '))}</button>`
      : '<span class="inbox-fold-spacer"></span>';
  const menuOpen = ctx.ui.footMenuOpen === true && sweepN > 0;
  const menuButton =
    sweepN > 0
      ? `<button type="button" class="inbox-footmenu-btn" data-inbox-footmenu aria-haspopup="menu" aria-expanded="${menuOpen}" aria-label="More Inbox actions" title="More Inbox actions" data-fk="ifootmenu">⋯</button>`
      : '';
  const menu = menuOpen
    ? `<div class="inbox-footmenu" role="menu" aria-label="Inbox actions"><button type="button" class="rmrow" role="menuitem" data-inbox-parkall data-fk="iparkall" title="Put every reviewed session in Your turn away in Parked. Nothing stops; each comes back by itself when it works, asks or finishes a new turn.">Park everything reviewed (${sweepN})</button></div>`
    : '';
  const body = open && parts.length > 0 ? `<div class="inbox-fold-body" id="inboxFoldBody">${INBOX_FOLD_GROUPS.map((g) => groupHtml(view, g, ctx)).join('')}</div>` : '';
  return `<div class="inbox-foot">${button}${menuButton}</div>${menu}${body}`;
}

/** How many sessions *Park everything reviewed* would take, across every project. */
export function sweepableCount(sessions: readonly SessionDTO[], settings: Pick<InboxSettings, 'parkAfterMinutes'>, now: number): number {
  return sessions.filter((s) => sweepable(s, sessionReadView(s), now, settings.parkAfterMinutes)).length;
}

/** The Inbox for one snapshot. */
export function inboxHtml(sessions: readonly SessionDTO[], settings: Pick<InboxSettings, 'parkAfterMinutes'>, ctx: InboxRenderContext): string {
  const view = buildInbox(sessions, ctx.now, settings, ctx.ui.filter);
  const working = INBOX_MAIN_GROUPS.some((g) => view.groups[g].length > 0);
  const sweepN = sweepableCount(sessions, settings, ctx.now);
  const head = `<div class="inbox-head"><h2>Inbox</h2><span class="inbox-counts">${esc(inboxCountsText(view))}</span></div>`;
  // §5.3: nothing waiting on you (no decision, no unread turn) is *All caught up*, with the
  // soonest running ETA and, when anything reviewed is still out, *Park everything reviewed*.
  const nothingWaiting = view.groups.decision.length === 0 && view.unread === 0;
  const parkAll =
    sweepN > 0
      ? ` <button type="button" class="ibtn quiet inbox-caughtup-park" data-inbox-parkall data-fk="iparkall-empty" title="Put every reviewed session in Your turn away in Parked. Nothing stops.">Park everything reviewed (${sweepN})</button>`
      : '';
  const caughtUp =
    nothingWaiting && ctx.ui.filter.project === undefined ? `<div class="inbox-caughtup" role="note"><span>${esc(caughtUpText(view, ctx.now))}</span>${parkAll}</div>` : '';
  const main = working
    ? caughtUp + INBOX_MAIN_GROUPS.map((g) => groupHtml(view, g, ctx)).join('')
    : ctx.ui.filter.project !== undefined
      ? '<div class="inbox-empty">Nothing here for this project.</div>'
      : caughtUp || '<div class="inbox-empty">All caught up.</div>';
  return `<div class="inbox">${head}${filtersHtml(view, ctx.ui)}${main}${foldHtml(view, ctx, sweepN)}</div>`;
}

/** Which keys are in which group: when it changes between ticks, the view is redrawn. */
export function inboxSignature(sessions: readonly SessionDTO[], settings: Pick<InboxSettings, 'parkAfterMinutes'>, ui: InboxUiState, now: number): string {
  const view = buildInbox(sessions, now, settings, ui.filter);
  return INBOX_GROUPS.map((g) => `${g}:${view.groups[g].map((s) => `${s.key}${isUnread(s, now) ? '*' : ''}`).join(',')}`)
    .join('|');
}

/** What a click inside the Inbox means. */
export type InboxIntent =
  | { type: 'filter'; project?: string }
  | { type: 'fold' }
  | { type: 'open'; key: string }
  /** The footer's ⋯ menu opened or closed (#210). */
  | { type: 'footMenu' }
  /** *Park everything reviewed* (#210). */
  | { type: 'parkReviewed' }
  /** An inline ask button (#207). `requestId`: the ask the row was drawn from. */
  | { type: 'ask'; key: string; button: InboxAskButton; requestId?: string };

const ASK_BUTTONS: readonly InboxAskButton[] = ['allow', 'deny', 'always', 'reply', 'snooze', 'open'];

export function inboxClick(target: HTMLElement): InboxIntent | undefined {
  if (!target.closest('.inbox')) return undefined;
  if (target.closest('[data-inbox-parkall]')) return { type: 'parkReviewed' };
  if (target.closest('[data-inbox-footmenu]')) return { type: 'footMenu' };
  const askBtn = target.closest<HTMLButtonElement>('button[data-inbox-ask]');
  if (askBtn) {
    const key = askBtn.closest<HTMLElement>('li.irow')?.dataset.key;
    const button = askBtn.dataset.inboxAsk as InboxAskButton;
    if (!key || askBtn.disabled || !ASK_BUTTONS.includes(button)) return undefined;
    const requestId = askBtn.closest<HTMLElement>('.irow-actions')?.dataset.request || undefined;
    return { type: 'ask', key, button, ...(requestId ? { requestId } : {}) };
  }
  // The inline reply (a question's stepper) handles its own clicks; it never opens the row.
  if (target.closest('.irow-reply, .irow-actions')) return undefined;
  const filter = target.closest<HTMLElement>('[data-inbox-filter]');
  if (filter) {
    const project = filter.dataset.inboxFilter;
    return project ? { type: 'filter', project } : { type: 'filter' };
  }
  if (target.closest('[data-inbox-fold]')) return { type: 'fold' };
  const row = target.closest<HTMLElement>('li.irow');
  if (row?.dataset.key) return { type: 'open', key: row.dataset.key };
  return undefined;
}
