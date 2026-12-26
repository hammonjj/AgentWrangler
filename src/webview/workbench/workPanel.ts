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
  /** Lying over the panes, so the table must keep being sent. */
  covering(): boolean;
}

export function createWorkPanel(workbench: HTMLElement, changed: () => void): WorkPanel | undefined {
  const aside = workbench.querySelector<HTMLElement>('#wbWork');
  if (!aside) return undefined;
  const dashboard = paneApi('dashboard');
  const send = (m: DashboardToHost) => dashboard.post(m);

  const state: PanelState = { rows: new Map(), now: Date.now(), seen: false, scanning: false, tab: 'conversation', answered: new Set(), open: new Set() };
  const open = state.open as Set<string>;
  const answered = state.answered as Set<string>;
  let projects: readonly NonNullable<PanelState['project']>[] = [];
  let routeShown = false;
  let overlay = false;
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
    // What the overlay covers takes no typing or clicks.
    for (const id of ['wbTable', 'wbConv']) {
      const pane = document.getElementById(id);
      if (pane) pane.inert = shown && overlay && overlayOpen;
    }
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
    if (!visible()) return;
    heading.textContent = state.project ? `Work · ${state.project.label}` : 'Work';
    counts.textContent = state.project ? countsText(state.project) : '';
    const html = panelHtml(state);
    if (html === drawn) return;
    drawn = html;
    const focused = body.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.fk : undefined;
    const top = body.scrollTop;
    body.innerHTML = html;
    body.scrollTop = top;
    if (focused) focusKey(focused);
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

  function inspect(workId: string, workerId: string): void {
    state.inspected = { workId, workerId };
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
    render();
    if (focus && was) focusKey(`worker:${was}`);
  }

  function setOverlayOpen(next: boolean): void {
    if (next === overlayOpen) return;
    overlayOpen = next;
    layout();
    render();
    changed();
    if (next) close.focus();
    else if (!opener.hidden) opener.focus();
  }

  function setCollapsed(next: boolean): void {
    collapsed = next;
    store(COLLAPSED_KEY, next ? '1' : '0');
    layout();
    render();
    (next ? strip : close).focus();
  }

  opener.addEventListener('click', () => setOverlayOpen(!overlayOpen));
  close.addEventListener('click', () => (overlay ? setOverlayOpen(false) : setCollapsed(true)));
  strip.addEventListener('click', () => setCollapsed(false));

  body.addEventListener('click', (e) => {
    const b = (e.target as Element).closest<HTMLElement>('button');
    if (!b) return;
    const d = b.dataset;
    if (d.wpInspect && d.work) inspect(d.work, d.wpInspect);
    else if (d.wp === 'back') leaveInspector();
    else if (d.wp === 'refresh') {
      read();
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
  aside.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || e.defaultPrevented) return;
    if (state.inspected) leaveInspector();
    else if (overlay) setOverlayOpen(false);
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
    if (next !== overlay) {
      overlay = next;
      overlayOpen = false;
    }
    layout();
    render();
    if (wasOpen && !overlayOpen) changed();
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
      leaveInspector(false);
      body.scrollTop = 0;
    }
    if (overlayOpen) setOverlayOpen(false);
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
      if (!shown) overlayOpen = false;
      layout();
      render();
    },
    covering: () => routeShown && overlay && overlayOpen,
  };
}
