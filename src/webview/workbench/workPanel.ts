/**
 * The work panel (#248), mounted in `#wbWork` beside the project's conversation:
 * open and finished work, its workers, and one worker's inspector. It never
 * moves the conversation pane: the inspector is inside the panel, and *Open
 * conversation* opens another tab.
 *
 * It reads the table's own messages, so it shows what the rail shows and goes
 * stale when the table does. With room it is docked, collapsible and resizable;
 * without (a phone, a narrow window) it lies over the panes, which stay as they
 * are underneath.
 */
import './workPanel.css';
import { paneApi } from '../common/paneApi';
import { onWorkspaceSelection } from '../common/shellBus';
import { showPatchView } from '../common/hostView';
import type { DashboardToHost, HostToDashboard } from '../../shared/messages';
import type { SessionDTO } from '../../shared/model';
import type { WorkerActionResult, WorkerActionSpec } from '../../shared/workSteering';
import { actionKey, type PendingAction } from './workPanelControls';
import { inspectedOf, isBusy, openerLabel, panelHtml, countsText, type PanelState } from './workPanelView';

/** Below this width of the workbench the panel cannot sit beside both panes. */
export const DOCK_MIN_PX = 900;
const MIN_WIDTH = 260;
const MAX_WIDTH = 640;
const DEFAULT_WIDTH = 340;
/** What the rail and the conversation keep when the panel is dragged wider. */
const REST_PX = 240 + 260;
const WIDTH_KEY = 'aw.work.width';
const COLLAPSED_KEY = 'aw.work.collapsed';
const DETAIL_TIMEOUT_MS = 20_000;
/** A busy worker's transcript is re-read no more often than this. */
const REREAD_MS = 5_000;
/** A review asks git about every attempt. */
const REVIEW_TIMEOUT_MS = 30_000;
/** A retry makes a worktree and starts a worker; a cancel stops several. */
const ACTION_TIMEOUT_MS = 120_000;
const NO_ANSWER = 'No answer from the daemon. It may or may not have happened: check the worker before asking again.';

function stored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function store(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Not remembered.
  }
}

export interface WorkPanel {
  /** Whether the route on screen has a project's work beside it. */
  setRoute(shown: boolean): void;
  /**
   * Whether the browser's history entry has the work open over the panes (#254): the shell keeps
   * that there, so Back closes it.
   */
  setSheet(open: boolean): void;
  /** Lying over the panes, so the table must keep being sent. */
  covering(): boolean;
}

export interface WorkPanelDeps {
  /** The panel's layout changed by itself: repaint. */
  changed(): void;
  /** Open or close it over the panes: the shell writes history, then calls `setSheet`. */
  requestOpen(open: boolean): void;
  /** The selected project's label and counts, for the phone's *Work* tab. */
  label(text: string, project: PanelState['project']): void;
  /** Closed with the focus inside it, and the bar's button is not on screen. */
  returnFocus(): void;
}

export function createWorkPanel(workbench: HTMLElement, deps: WorkPanelDeps): WorkPanel | undefined {
  const aside = workbench.querySelector<HTMLElement>('#wbWork');
  if (!aside) return undefined;
  const dashboard = paneApi('dashboard');
  const send = (m: DashboardToHost) => dashboard.post(m);

  const state: PanelState = { rows: new Map(), now: Date.now(), seen: false, scanning: false, tab: 'conversation', answered: new Set(), open: new Set() };
  const open = state.open as Set<string>;
  const answered = state.answered as Set<string>;
  const pending = new Map<string, PendingAction>();
  const results = new Map<string, WorkerActionResult>();
  state.pending = pending;
  state.results = results;
  /** Actions sent, by request id: kept after a timeout so a late answer still lands. */
  const requests = new Map<string, { key: string; workId: string; text?: string; timer: number }>();
  /** The newest request per key; an older one's answer says nothing about it. */
  const latest = new Map<string, string>();
  /** Unsent messages, by `actionKey`: a repaint must not lose them. */
  const drafts = new Map<string, string>();
  let composing = false;
  let reviewing: { id: string; workId: string; timer: number } | undefined;
  let reviewSignature = '';
  let reviewAt = 0;
  let projects: readonly NonNullable<PanelState['project']>[] = [];
  let routeShown = false;
  let overlay = false;
  let wanted = false;
  let overlayOpen = false;
  let collapsed = stored(COLLAPSED_KEY) === '1';
  let width = Number(stored(WIDTH_KEY)) || DEFAULT_WIDTH;
  let drawn = '';
  /** The request whose answer is awaited, per kind, and what the transcript was read at. */
  let reading: { id: string; timer: number } | undefined;
  let diffing: { id: string; title: string } | undefined;
  let readSignature = '';
  let readAt = 0;
  let seq = 0;

  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string) => {
    const e = document.createElement(tag);
    e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const handle = el('div', 'wp-resize');
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', 'Resize the work panel');
  handle.tabIndex = 0;
  const main = el('div', 'wp-main');
  const head = el('header', 'wp-head');
  const titles = el('div', 'wp-titles');
  const heading = el('h2', 'wp-heading', 'Work');
  const counts = el('div', 'wp-counts wp-dim');
  titles.append(heading, counts);
  const close = el('button', 'wp-btn wp-close');
  close.type = 'button';
  head.append(titles, close);
  const stale = el('p', 'wp-stale', 'Not confirmed current: this is the last known state.');
  stale.setAttribute('role', 'status');
  const body = el('div', 'wp-body');
  main.append(head, stale, body);
  const strip = el('button', 'wp-strip', 'Work');
  strip.type = 'button';
  aside.append(handle, main, strip);

  /** The same panel, opened from the bar where it cannot be docked. */
  const opener = el('button', 'aw-bar-work', 'Work');
  opener.type = 'button';
  opener.id = 'awWork';
  opener.hidden = true;
  opener.setAttribute('aria-controls', 'wbWork');
  document.getElementById('awBar')?.appendChild(opener);

  const visible = () => routeShown && !!state.projectId && (overlay ? overlayOpen : !collapsed);

  function layout(): void {
    const shown = routeShown && !!state.projectId;
    aside!.hidden = !shown || (overlay && !overlayOpen);
    aside!.classList.toggle('wp-overlay', overlay);
    aside!.classList.toggle('wp-collapsed', !overlay && collapsed);
    // Through the CSSOM: the CSP has no inline styles.
    aside!.style.flexBasis = !overlay && !collapsed ? `${clampWidth(width)}px` : '';
    opener.hidden = !shown || !overlay;
    opener.setAttribute('aria-expanded', String(overlay && overlayOpen));
    close.textContent = overlay ? 'Close' : 'Hide ›';
    close.setAttribute('aria-label', overlay ? 'Close the work panel' : 'Collapse the work panel');
    // What the overlay covers takes no typing or clicks; on one pane that is the top bar too.
    const covered = shown && overlay && overlayOpen;
    const whole = document.body.classList.contains('aw-surface-table') || document.body.classList.contains('aw-surface-conversation');
    for (const id of ['wbTable', 'wbConv', 'awBar']) {
      const pane = document.getElementById(id);
      if (pane) pane.inert = covered && (id !== 'awBar' || whole);
    }
  }

  /** Open over the panes: wanted by the history entry, and there is something to open. */
  function syncOverlay(): boolean {
    const next = wanted && overlay && routeShown && !!state.projectId;
    if (next === overlayOpen) return false;
    overlayOpen = next;
    return true;
  }

  function clampWidth(px: number): number {
    const room = (workbench.clientWidth || 1200) - REST_PX;
    return Math.round(Math.max(MIN_WIDTH, Math.min(px, MAX_WIDTH, Math.max(MIN_WIDTH, room))));
  }

  function render(): void {
    state.now = Date.now();
    state.project = projects.find((p) => p.id === state.projectId);
    opener.textContent = openerLabel(state.project);
    strip.textContent = openerLabel(state.project);
    deps.label(openerLabel(state.project), state.project);
    if (!visible()) return;
    heading.textContent = state.project ? `Work · ${state.project.label}` : 'Work';
    counts.textContent = state.project ? countsText(state.project) : '';
    // Replacing a box mid-composition would break the text being typed.
    if (composing) return;
    const html = panelHtml(state);
    if (html === drawn) return fillDrafts();
    drawn = html;
    const active = body.contains(document.activeElement) ? (document.activeElement as HTMLElement) : undefined;
    const focused = active?.dataset.fk;
    const caret = active instanceof HTMLTextAreaElement ? [active.selectionStart, active.selectionEnd] : undefined;
    const top = body.scrollTop;
    body.innerHTML = html;
    fillDrafts();
    body.scrollTop = top;
    if (!focused) return;
    focusKey(focused);
    if (caret && document.activeElement instanceof HTMLTextAreaElement) document.activeElement.setSelectionRange(caret[0], caret[1]);
  }

  /** The text is set as a value, never written into the markup. */
  function fillDrafts(): void {
    for (const box of body.querySelectorAll<HTMLTextAreaElement>('textarea[data-wp-draft]')) {
      const text = drafts.get(box.dataset.wpDraft!) ?? '';
      if (box.value !== text) box.value = text;
    }
  }

  function focusKey(key: string): void {
    body.querySelector<HTMLElement>(`[data-fk="${CSS.escape(key)}"]`)?.focus({ preventScroll: true });
  }

  // ---- one worker ----

  function signature(): string {
    const at = inspectedOf(state);
    if (!at) return '';
    const row = at.worker.key ? state.rows.get(at.worker.key) : undefined;
    return `${at.worker.since}|${at.worker.milestone?.at ?? 0}|${isBusy(at.worker) ? (row?.lastActivityAt ?? 0) : 0}`;
  }

  function read(): void {
    const at = state.inspected;
    if (!at) return;
    if (reading) window.clearTimeout(reading.timer);
    const id = `wp${++seq}.${Date.now().toString(36)}`;
    reading = {
      id,
      timer: window.setTimeout(() => {
        reading = undefined;
        state.detail = { ...state.detail, loading: false, error: 'No answer from the daemon. Try Refresh.' };
        render();
      }, DETAIL_TIMEOUT_MS),
    };
    readSignature = signature();
    readAt = Date.now();
    state.detail = { loading: true, ...(state.detail?.value ? { value: state.detail.value } : {}) };
    send({ type: 'workerDetail', requestId: id, workId: at.workId, workerId: at.workerId, part: 'transcript' });
  }

  // ---- one work item's review, and acting on it (#252) ----

  const targetWork = () => state.inspected?.workId ?? state.reviewing;

  /** What, when it changes, makes the review held out of date. */
  function workSignature(workId: string): string {
    const work = state.data?.items.find((i) => i.id === workId);
    if (!work) return '';
    return `${work.version}|${work.workers.map((w) => `${w.execution},${w.certainty},${(w.key && state.rows.get(w.key)?.status) || ''}`).join(';')}`;
  }

  function readReview(workId: string): void {
    if (reviewing) window.clearTimeout(reviewing.timer);
    const id = `wr${++seq}.${Date.now().toString(36)}`;
    const held = state.review?.workId === workId ? state.review : undefined;
    reviewing = {
      id,
      workId,
      timer: window.setTimeout(() => {
        reviewing = undefined;
        state.review = { ...state.review!, loading: false, error: 'No answer from the daemon. Try again.' };
        render();
      }, REVIEW_TIMEOUT_MS),
    };
    reviewSignature = workSignature(workId);
    reviewAt = Date.now();
    state.review = { workId, loading: true, ...(held?.value ? { value: held.value, fetchedAt: held.fetchedAt } : {}) };
    send({ type: 'workReview', requestId: id, workId });
  }

  /** A new id for every click: a resend is the same request, a second click is not. */
  const newRequestId = () => `wa-${Date.now().toString(36)}-${++seq}-${Math.random().toString(36).slice(2, 10)}`;

  function act(workId: string, spec: WorkerActionSpec, expectedVersion?: number): void {
    const workerId = 'workerId' in spec ? spec.workerId : '';
    const key = actionKey(workId, workerId);
    // One at a time for a worker, and nothing beside a cancel of the whole item.
    if (pending.has(key) || pending.has(actionKey(workId))) return;
    const requestId = newRequestId();
    const settle = () => {
      pending.delete(key);
      results.set(key, { outcome: 'unknown', message: NO_ANSWER });
      render();
    };
    requests.set(requestId, { key, workId, ...(spec.action === 'send' ? { text: spec.text } : {}), timer: window.setTimeout(settle, ACTION_TIMEOUT_MS) });
    latest.set(key, requestId);
    pending.set(key, { action: spec.action });
    results.delete(key);
    state.confirm = undefined;
    send({ type: 'workAction', requestId, workId, spec, ...(expectedVersion !== undefined ? { expectedVersion } : {}) });
    render();
  }

  function answeredAction(requestId: string, result: WorkerActionResult): void {
    const request = requests.get(requestId);
    if (!request) return;
    window.clearTimeout(request.timer);
    requests.delete(requestId);
    if (latest.get(request.key) !== requestId) return;
    pending.delete(request.key);
    results.set(request.key, result);
    // Sent: clear the box, unless more has been typed since.
    if (request.text !== undefined && result.outcome === 'done' && drafts.get(request.key) === request.text) drafts.delete(request.key);
    if (targetWork() === request.workId) {
      readReview(request.workId);
      if (state.inspected && !reading) read();
    }
    render();
  }

  /** A click on a control: `data-wp-act`. */
  function control(what: string, workId: string, workerId: string | undefined): void {
    const version = state.review?.workId === workId ? state.review.value?.work.version : undefined;
    if (what === 'cancel' || (what === 'discard' && workerId)) {
      state.confirm = { kind: what, workId, ...(workerId ? { workerId } : {}), ready: false };
      // What the step names is read again, now.
      readReview(workId);
      render();
      focusKey('keep');
      return;
    }
    if (what === 'confirm') {
      const c = state.confirm;
      if (!c?.ready || c.workId !== workId) return;
      if (c.kind === 'cancel') act(workId, { action: 'cancel' }, version);
      else if (c.workerId) act(workId, { action: 'done', workerId: c.workerId, discard: true }, version);
      return;
    }
    if (!workerId) return;
    if (what === 'send') {
      const text = drafts.get(actionKey(workId, workerId)) ?? '';
      if (!text.trim()) return focusKey(`draft:${actionKey(workId, workerId)}`);
      act(workId, { action: 'send', workerId, text });
    } else if (what === 'stop') act(workId, { action: 'stop', workerId });
    else if (what === 'retry' || what === 'done') act(workId, { action: what, workerId }, version);
  }

  function review(workId: string): void {
    state.reviewing = workId;
    state.confirm = undefined;
    body.scrollTop = 0;
    readReview(workId);
    render();
    body.scrollTop = 0;
    focusKey('inspect-title');
  }

  function leaveReview(focus = true): void {
    const was = state.reviewing;
    state.reviewing = undefined;
    state.confirm = undefined;
    render();
    if (focus && was) focusKey(`review:${was}`);
  }

  function inspect(workId: string, workerId: string): void {
    state.inspected = { workId, workerId };
    state.confirm = undefined;
    readReview(workId);
    state.tab = 'conversation';
    state.detail = undefined;
    state.changesNote = undefined;
    diffing = undefined;
    body.scrollTop = 0;
    read();
    render();
    body.scrollTop = 0;
    focusKey('inspect-title');
  }

  function leaveInspector(focus = true): void {
    const was = state.inspected?.workerId;
    state.inspected = undefined;
    state.detail = undefined;
    state.changesNote = undefined;
    diffing = undefined;
    if (reading) window.clearTimeout(reading.timer);
    reading = undefined;
    state.confirm = undefined;
    if (state.reviewing && was) readReview(state.reviewing);
    render();
    if (focus && was) focusKey(`worker:${was}`);
  }

  /** After `syncOverlay` changed it: lay out, draw, and move the focus. */
  function showOverlay(): void {
    const had = aside!.contains(document.activeElement);
    layout();
    render();
    if (overlayOpen) close.focus();
    else if (had) {
      if (opener.offsetParent) opener.focus();
      else deps.returnFocus();
    }
  }

  function setCollapsed(next: boolean): void {
    collapsed = next;
    store(COLLAPSED_KEY, next ? '1' : '0');
    layout();
    render();
    (next ? strip : close).focus();
  }

  opener.addEventListener('click', () => deps.requestOpen(!overlayOpen));
  close.addEventListener('click', () => (overlay ? deps.requestOpen(false) : setCollapsed(true)));
  strip.addEventListener('click', () => setCollapsed(false));

  body.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('button');
    if (!b) return;
    const d = b.dataset;
    if (d.wpInspect && d.work) inspect(d.work, d.wpInspect);
    else if (d.wpReview) review(d.wpReview);
    else if (d.wpAct && d.work) control(d.wpAct, d.work, d.worker);
    else if (d.wp === 'back') {
      if (state.inspected) leaveInspector();
      else leaveReview();
    } else if (d.wp === 'dismiss-confirm') {
      state.confirm = undefined;
      render();
    } else if (d.wp === 'reread' && state.reviewing) {
      readReview(state.reviewing);
      render();
    } else if (d.wp === 'refresh') {
      read();
      if (state.inspected) readReview(state.inspected.workId);
      render();
    } else if (d.wp === 'changes' && state.inspected) {
      const id = `wp${++seq}.${Date.now().toString(36)}`;
      diffing = { id, title: `Changes: ${inspectedOf(state)?.worker.childId ?? 'worker'}` };
      state.changesNote = 'Reading the changes…';
      send({ type: 'workerDetail', requestId: id, workId: state.inspected.workId, workerId: state.inspected.workerId, part: 'changes' });
      render();
    } else if (d.wpTab) {
      state.tab = d.wpTab === 'log' ? 'log' : 'conversation';
      render();
    } else if ((d.wpDecide === 'allow' || d.wpDecide === 'deny') && d.key && d.request) {
      // The same message the table's card sends: one approval path, guarded when stale.
      answered.add(d.request);
      send({ type: 'action', action: d.wpDecide, key: d.key, requestId: d.request });
      render();
    }
  });
  // `toggle` does not bubble; capture it, so a repaint keeps what was opened.
  body.addEventListener(
    'toggle',
    (e) => {
      const d = e.target as HTMLDetailsElement;
      const id = d.dataset?.wpDetails;
      if (!id) return;
      if (d.open) open.add(id);
      else open.delete(id);
    },
    true,
  );
  body.addEventListener('input', (e) => {
    const box = e.target as HTMLTextAreaElement;
    if (box.dataset?.wpDraft) drafts.set(box.dataset.wpDraft, box.value);
  });
  body.addEventListener('compositionstart', () => (composing = true));
  body.addEventListener('compositionend', () => {
    composing = false;
    render();
  });
  // Through the button, so a stale view's click guard applies to the keyboard too.
  body.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey) || !(e.target instanceof HTMLTextAreaElement)) return;
    e.preventDefault();
    e.target.closest('.wp-controls')?.querySelector<HTMLButtonElement>('[data-wp-act="send"]')?.click();
  });
  aside.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (state.confirm) {
      state.confirm = undefined;
      render();
    } else if (state.inspected) leaveInspector();
    else if (state.reviewing) leaveReview();
    else if (overlay) deps.requestOpen(false);
    else return;
    e.preventDefault();
  });

  // ---- width ----

  let dragging = false;
  const resize = (px: number) => {
    width = clampWidth(px);
    aside.style.flexBasis = `${width}px`;
    handle.setAttribute('aria-valuenow', String(width));
  };
  handle.addEventListener('pointerdown', (e) => {
    dragging = true;
    handle.setPointerCapture(e.pointerId);
    workbench.classList.add('dragging');
    e.preventDefault();
  });
  handle.addEventListener('pointermove', (e) => {
    if (dragging) resize(aside.getBoundingClientRect().right - e.clientX);
  });
  const endDrag = (e: PointerEvent) => {
    if (!dragging) return;
    dragging = false;
    handle.releasePointerCapture(e.pointerId);
    workbench.classList.remove('dragging');
    store(WIDTH_KEY, String(width));
  };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
  handle.addEventListener('keydown', (e) => {
    const step = e.shiftKey ? 80 : 20;
    if (e.key === 'ArrowLeft') resize(width + step);
    else if (e.key === 'ArrowRight') resize(width - step);
    else if (e.key === 'Home') resize(DEFAULT_WIDTH);
    else return;
    e.preventDefault();
    store(WIDTH_KEY, String(width));
  });

  const measure = () => {
    const w = workbench.clientWidth;
    // Zero while a page hides the workbench: keep the layout it had.
    const next = w === 0 ? overlay : w < DOCK_MIN_PX;
    // Only when an open overlay goes away: the first measure runs while the
    // shell is still building, before there is anything to repaint.
    const wasOpen = overlayOpen;
    const crossed = next !== overlay;
    overlay = next;
    syncOverlay();
    layout();
    render();
    if (wasOpen !== overlayOpen || (crossed && wanted)) deps.changed();
  };
  if (typeof ResizeObserver !== 'undefined') new ResizeObserver(measure).observe(workbench);

  // ---- what arrives ----

  dashboard.onMessage((raw) => {
    const m = raw as HostToDashboard;
    if (m.type === 'snapshot') {
      state.seen = true;
      state.scanning = m.scanning === true;
      state.data = m.work;
      projects = m.workspaces ?? [];
      state.rows = new Map(m.sessions.map((s: SessionDTO) => [s.key, s]));
      // A prompt no row still holds has been settled, one way or the other.
      const waiting = new Set(m.sessions.map((s) => s.permissionRequestId));
      for (const id of answered) if (!waiting.has(id)) answered.delete(id);
      if (state.inspected && visible() && !reading && Date.now() - readAt >= REREAD_MS && signature() !== readSignature) read();
      const target = targetWork();
      if (target && visible() && !reviewing && Date.now() - reviewAt >= REREAD_MS && workSignature(target) !== reviewSignature) readReview(target);
      render();
      return;
    }
    if (m.type === 'workActionResult') {
      const { type: _type, requestId, ...result } = m;
      answeredAction(requestId, result);
      return;
    }
    if (m.type === 'workReviewResult') {
      // An older read's answer is dropped: the newer one was asked for later.
      if (!reviewing || m.requestId !== reviewing.id) return;
      window.clearTimeout(reviewing.timer);
      const { workId } = reviewing;
      reviewing = undefined;
      const held = state.review?.value;
      state.review = m.review
        ? { workId, loading: false, value: m.review, fetchedAt: Date.now() }
        : { workId, loading: false, ...(held ? { value: held } : {}), error: m.error ?? 'The review could not be read.' };
      if (state.confirm?.workId === workId && !m.error) state.confirm = { ...state.confirm, ready: true };
      render();
      return;
    }
    if (m.type !== 'workerDetail') return;
    if (reading && m.requestId === reading.id) {
      window.clearTimeout(reading.timer);
      reading = undefined;
      state.detail = { loading: false, value: m, fetchedAt: Date.now() };
      render();
      return;
    }
    if (diffing && m.requestId === diffing.id) {
      const { title } = diffing;
      diffing = undefined;
      state.changesNote = m.error ?? (m.patch ? undefined : `No changes to show. ${m.note ?? ''}`);
      render();
      if (!m.error && m.patch) showPatchView(title, m.patch, m.note);
    }
  });

  onWorkspaceSelection((s) => {
    const moved = s.projectId !== state.projectId;
    state.projectId = s.projectId;
    state.agentId = s.agentId;
    if (moved) {
      state.reviewing = undefined;
      leaveInspector(false);
      body.scrollTop = 0;
    }
    syncOverlay();
    layout();
    render();
  });

  // Ages move on without a snapshot.
  window.setInterval(() => {
    if (!document.hidden && visible()) render();
  }, 15_000);

  measure();
  return {
    setRoute(shown) {
      if (shown === routeShown) return;
      routeShown = shown;
      syncOverlay();
      layout();
      render();
    },
    setSheet(next) {
      wanted = next;
      if (syncOverlay()) showOverlay();
      else layout();
    },
    covering: () => routeShown && overlay && overlayOpen,
  };
}
