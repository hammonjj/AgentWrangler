/**
 * Spike #120: the preload, for an ordinary browser.
 *
 * `createWebviewBridge` looks for `globalThis.agentWranglerHost` before
 * anything else, so supplying that object over a WebSocket is the whole
 * browser-side port. This script is
 * loaded before the workbench bundle and must have defined the host by the time
 * `paneApi` evaluates.
 *
 * Served by `core/web/server.ts` (#127); the other end of the socket is
 * `core/web/browserConnections.ts` (#128, plan §7.2):
 *
 * - **Handshake.** Both sides say `hello {protocol, build}`. A server on
 *   another build than this page (`<meta name="aw-build">`) means the page is
 *   stale, and it reloads; that is the only time it does.
 * - **Reconnect.** A dropped socket is reopened with backoff (0.5 s doubling
 *   to 10 s, jittered; at once when the tab comes back or the network does).
 *   Once the handshake is done the panes are told (`RECONNECT_EVENT`) and send
 *   `ready` again, so the table and the same conversation come back in place.
 * - **Resend.** Every pane envelope carries a `commandId` (`paneApi`). Each is
 *   kept until the server acknowledges it, and those not acknowledged when the
 *   socket dropped are sent again on the next one. The server acts on a
 *   mutating one once however often it arrives.
 * - **Visibility.** The tab says when it is hidden, and gets the table less often.
 * - **Freshness.** What the tab shows counts as current only once the daemon's
 *   data or receipt says so (#241, `common/freshness.ts`); until then approvals
 *   and destructive actions are refused here.
 *
 * The `shell` channel (#126) is split: the connection's own messages (`hello`,
 * `ack`, `visibility`) are handled here, and everything else — prompts the host
 * asks *this* browser, toasts, navigation notices — is delivered to the page as
 * a `message` event, like pane traffic, for the app shell (#133,
 * `workbench/shell.ts`) to answer through `paneApi`'s `shellApi`.
 */

import {
  RECONNECT_EVENT,
  SHELL_PANE,
  WIRE_PROTOCOL,
  isCommandId,
  parseShellNotice,
  type HostToShell,
  type ShellToHost,
} from '../../shared/shellProtocol';
import {
  NOTIFY_BANNER_DISMISS_KEY,
  NoticeDeduper,
  parseBannerDismissedAt,
  secureContextProblem,
  shouldShowNotice,
  shouldShowNotifyBanner,
  type NotificationState,
} from '../../shared/webCapabilities';
import { formatRoute, parseRoute, tableShownForClasses } from '../../shared/appRoutes';
import type { AttentionReport } from '../../shared/attention';
import { holdStartupTap, noteNoticeTap, noticeParamOf, onNoticeTap } from '../common/noticeTap';
import { MAX_1009_CLOSES, MAX_ASSEMBLED_CHARS, envelopeLabel, mb, oversizedResends, splitLine } from '../../shared/wireParts';
import { REAUTH_STORAGE_KEY, REAUTH_TOKEN_PATH } from '../../shared/webReauth';
import { ClickTrace } from '../common/clickTrace';
import { ResumeTrace } from '../common/resumeTrace';
import { FreshnessTracker } from '../common/freshness';
import { STALE_REFUSAL, installStaleClickGuard, renderFreshness } from '../common/freshnessUi';
import { guardedScope } from '../../shared/freshness';
import { TableReceiver } from '../../shared/snapshotDelta';
import { newTraceId } from '../../shared/trace';
import { takeBootMarks } from '../common/bootMark';
import type { ResumeReport, ResumeSurface } from '../../shared/resumeTrace';
import { AttentionTrace, routeOfHash } from '../common/attentionTrace';
import { onHandoffShown, onInboxAction, onInboxFilter, onInboxNext, onOpenCause, onRowPeek } from '../common/attentionCause';
import { rememberedHome } from '../common/homeRoute';
import { openUrlHere, showHostView } from '../common/hostView';
import { overlayDock, reserveDockSpace } from '../common/overlayDock';

interface Bridge {
  /** A remote browser: a path here is not a host path (#139). `paneApi.isRemoteHost` reads it. */
  remote?: boolean;
  postMessage(message: unknown): void;
  getState(): unknown;
  setState(state: unknown): void;
}

/**
 * View state is per browser, not per host: two devices may look at different
 * conversations with the divider in different places. `localStorage` is also
 * synchronous, which `getState` has to be.
 */
const STATE_KEY = 'aw.workbench.state';

function readState(): unknown {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

// ---- the connection ----

/** The build this page was served as; the server's `hello` must match it. */
const BUILD = document.querySelector<HTMLMetaElement>('meta[name="aw-build"]')?.content ?? '';
const SOCKET_URL = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`;
/**
 * The remote-control loader (#175) supplies its own sockets, carried over the relay instead
 * of to this page's origin. Its origin is the loader's site, not the Mac, so nothing here may
 * fetch from `location` then: there is no sign-in to probe and no recovery token to keep.
 */
const relaySocket = (globalThis as { agentWranglerSocket?: () => WebSocket }).agentWranglerSocket;
const openSocket = (): WebSocket => (relaySocket ? relaySocket() : new WebSocket(SOCKET_URL));
const BACKOFF_FIRST_MS = 500;
const BACKOFF_MAX_MS = 10_000;
/** Envelopes kept for resending. A tab offline for long enough loses the oldest. */
const MAX_UNACKED = 500;
/** After this many attempts that never opened, check whether the device is still signed in. */
const AUTH_PROBE_AFTER = 3;

interface Unacked {
  line: string;
  /** `pane.type`, for the parts' log line. */
  label: string;
  /** A pane's `ready`: never resent, since every pane sends a fresh one on reconnect. */
  ready: boolean;
}

/** Pane envelopes the server has not acknowledged, by commandId, oldest first. */
const unacked = new Map<string, Unacked>();
/** Part ids for an envelope without a `commandId` (one is never resent). */
let partSeq = 0;
let socket: WebSocket | undefined;
/** The current socket has opened and the server's `hello` matched. */
let live = false;
/** Tapped-notice reports from before the first `hello` (#202), sent once live. */
const earlyTaps: AttentionReport[] = [];
/** Some earlier socket got that far: the next handshake is a reconnect. */
let connectedBefore = false;
let attempt = 0;
let failedOpens = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
/** Why the last live socket closed, and when: reported on the next handshake. */
let lastDrop: { reason: string; at: number } | undefined;
/** Sockets in a row the server closed with 1009 (message too big). */
let tooBigCloses = 0;
/** When the current socket was asked for, and when a long envelope last went out on one. */
let socketAt = 0;
let longSentAt = 0;
/** A LAN socket still opening this long after it was asked for, when the user returns, is stuck. */
const STUCK_OPEN_MS = 3_000;
/** An envelope long enough that a probe queued behind it may be slow, and how long that excuses. */
const LONG_ENVELOPE_CHARS = 64 * 1024;
const LONG_ENVELOPE_GRACE_MS = 120_000;

function connect(): void {
  retryTimer = undefined;
  resumeTrace.socketStart();
  const ws = openSocket();
  socket = ws;
  socketAt = Date.now();
  let opened = false;
  ws.addEventListener('open', () => {
    if (socket !== ws) return;
    opened = true;
    failedOpens = 0;
    resumeTrace.socketOpen();
    sendRaw({ pane: SHELL_PANE, body: { type: 'hello', protocol: WIRE_PROTOCOL, build: BUILD } });
  });
  ws.addEventListener('message', (event) => {
    if (socket !== ws) return;
    freshness.frame();
    onFrame(String(event.data));
  });
  ws.addEventListener('close', (event: CloseEvent) => {
    if (socket !== ws) return;
    // 1009: something this tab sent was too big. Resent as it is, it would close the next
    // socket too, so back off, and after a few give the long envelopes up. Counted until the
    // long envelopes are acknowledged (a 1006 in between is the same loop seen less cleanly).
    if (event.code === 1009) tooBigCloses++;
    if (tooBigCloses >= MAX_1009_CLOSES) {
      const dropped = oversizedResends(unacked);
      for (const id of dropped) unacked.delete(id);
      if (dropped.length > 0) toast('A message was too large for the connection and was not sent. Try fewer or smaller images.');
      tooBigCloses = 0;
    }
    if (!opened) failedOpens++;
    lost(event.reason || `code ${event.code ?? 'none'}`);
    scheduleReconnect();
  });
}

/** The current socket is finished with, whether it said so or not. */
function lost(reason: string): void {
  // Told to the daemon once this tab is back, so its log says why tabs drop.
  if (live) lastDrop = { reason: reason.slice(0, 120), at: Date.now() };
  socket = undefined;
  live = false;
  clickTrace.reset();
  freshness.disconnected();
  resumeTrace.socketClosed(typeof document !== 'undefined' && !document.hidden);
}

/**
 * Give up a socket that answers nothing and open another at once. A half-open one may not fire
 * `close` for minutes, so it is let go of here first; what was not acknowledged is resent.
 */
function replaceSocket(reason: string): void {
  const old = socket;
  if (!old || typeof window === 'undefined') return;
  lost(reason);
  try {
    old.close();
  } catch {
    // Already closing.
  }
  attempt = 0;
  scheduleReconnect();
  reconnectNow();
}

/** The user may be back: do not sit on a backoff timer, or on a handshake that went nowhere. */
function onReturn(): void {
  // The relay's connect has its own timeouts, and dropping one half made would leave it behind.
  if (socket && !live && !relaySocket && Date.now() - socketAt > STUCK_OPEN_MS) replaceSocket('stuck opening');
  else reconnectNow();
}

function scheduleReconnect(): void {
  if (retryTimer !== undefined) return;
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_FIRST_MS * 2 ** attempt);
  attempt++;
  // Jittered, so every tab of a restarted server does not come back in step.
  const delay = ceiling / 2 + Math.random() * (ceiling / 2);
  retryTimer = setTimeout(() => void reconnect(), delay);
}

async function reconnect(): Promise<void> {
  // A server that answers but will not upgrade us has most likely signed this
  // device out; the page itself says so, and how to sign in again.
  if (failedOpens >= AUTH_PROBE_AFTER && !relaySocket) {
    try {
      const res = await fetch('/', { method: 'HEAD', cache: 'no-store', credentials: 'same-origin' });
      if (res.status === 401) {
        location.reload();
        return;
      }
    } catch {
      // Not reachable at all: keep trying.
    }
  }
  connect();
}

/** Waiting to reconnect, and there is reason to think it would work now: try at once. */
function reconnectNow(): void {
  if (socket || retryTimer === undefined) return;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  attempt = 0;
  void reconnect();
}
for (const type of ['online', 'focus', 'pageshow'] as const) window.addEventListener(type, onReturn);
document.addEventListener('resume', onReturn);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) onReturn();
  if (live) {
    sendVisibility();
    // The permission may have been changed in the browser's settings meanwhile.
    reportNotifications();
    renderBanner();
  }
});

/** What the daemon was last told, so a class change that moves nothing says nothing. */
let lastVisibility: string | undefined;

/**
 * Tell the daemon whether this tab is hidden and whether the table's pane is on screen (#191):
 * a phone showing a conversation, or a Preferences page, has no use for table snapshots.
 */
function sendVisibility(): void {
  if (!live) return;
  const table = document.body ? tableShownForClasses(document.body.classList) : true;
  noteSurface();
  const key = `${document.hidden}|${table}`;
  if (key === lastVisibility) return;
  lastVisibility = key;
  sendRaw({ pane: SHELL_PANE, body: { type: 'visibility', hidden: document.hidden, table } });
}

// The shell moves between surfaces by changing `aw-surface-*` on the body.
if (typeof MutationObserver === 'function') {
  const watch = () => {
    if (document.body) new MutationObserver(sendVisibility).observe(document.body, { attributes: true, attributeFilter: ['class'] });
  };
  if (document.body) watch();
  else window.addEventListener('DOMContentLoaded', watch, { once: true });
}

function sendRaw(envelope: unknown): void {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(envelope));
}

/**
 * Keep a recovery token (LAN devices only: the loopback listener answers 404),
 * so a browser that loses its device cookie can sign itself back in.
 */
function keepRecoveryToken(): void {
  if (location.protocol !== 'https:' || relaySocket) return;
  try {
    if (localStorage.getItem(REAUTH_STORAGE_KEY)) return;
  } catch {
    return;
  }
  void fetch(REAUTH_TOKEN_PATH, { method: 'POST', credentials: 'same-origin' })
    .then((r) => (r.ok ? (r.json() as Promise<{ token?: unknown }>) : undefined))
    .then((body) => {
      if (typeof body?.token === 'string') localStorage.setItem(REAUTH_STORAGE_KEY, body.token);
    })
    .catch(() => undefined);
}

/** The server's `hello`: on this build, the connection is live; on another, reload. */
function onHello(protocol: number, build: string, epoch: string | undefined): void {
  if (protocol !== WIRE_PROTOCOL || build !== BUILD) {
    location.reload();
    return;
  }
  live = true;
  // No delta builds on what an earlier socket sent (#246).
  tableReceiver.connected();
  // First: the probe the trace sends next must count as asked after this socket opened.
  freshness.connected(epoch);
  // Before anything else is said, so the daemon puts the table it sends next down to this trace.
  resumeTrace.live();
  flushResumeReports();
  // A socket that opens only to be closed for a message too big is not a recovery: keep backing off.
  if (tooBigCloses === 0) attempt = 0;
  keepRecoveryToken();
  lastVisibility = undefined;
  sendVisibility();
  // The route this tab opened on (a later change is reported on `hashchange`; a repeat is not).
  attentionTrace.navigated();
  reportNotifications();
  for (const report of earlyTaps.splice(0)) sendShell({ type: 'attention', report });
  // What was not acknowledged before the drop. A pane's old `ready` is
  // dropped: each pane sends a new one now, ahead of anything resent, so the
  // conversation is bound again before a resent `send` arrives for it.
  // The first connection sends the `ready`s the panes queued while it opened.
  const reconnecting = connectedBefore;
  connectedBefore = true;
  const resend = [...unacked].filter(([id, u]) => {
    if (!reconnecting || !u.ready) return true;
    unacked.delete(id);
    return false;
  });
  if (reconnecting) window.dispatchEvent(new Event(RECONNECT_EVENT));
  if (lastDrop) {
    sendShell({ type: 'reconnected', reason: lastDrop.reason, downMs: Math.max(0, Date.now() - lastDrop.at) });
    lastDrop = undefined;
  }
  for (const [id, u] of resend) if (unacked.has(id) && socket) sendLine(socket, u.line, id, u.label);
}

/** One envelope line, in parts when it is longer than one socket message may be (`wireParts.ts`). */
function sendLine(ws: WebSocket, line: string, id: string, label: string): void {
  if (line.length > LONG_ENVELOPE_CHARS) longSentAt = Date.now();
  for (const piece of splitLine(line, id, label)) ws.send(piece);
}

function onFrame(data: string): void {
  let message: unknown;
  try {
    message = JSON.parse(data);
  } catch {
    return; // A frame that is not JSON is not ours.
  }
  const envelope = message as { pane?: unknown; body?: unknown } | null;
  if (!envelope || typeof envelope !== 'object') return;
  if (envelope.pane === SHELL_PANE) {
    const body = envelope.body as HostToShell | undefined;
    if (body?.type === 'hello') return onHello(body.protocol, body.build, body.epoch);
    if (body?.type === 'ack') {
      for (const id of body.ids) unacked.delete(id);
      // Every long envelope got through: whatever was closing sockets for size is over.
      if (tooBigCloses > 0 && oversizedResends(unacked).length === 0) tooBigCloses = 0;
      return;
    }
    if (body?.type === 'freshness') {
      resumeTrace.freshness(body.cid, body.rev, body.pending);
      freshness.receipt(body);
      return;
    }
    // Notices and host views are this shim's; prompts, toasts and navigation
    // are the app shell's, delivered as pane traffic is.
    if (onShell(body)) return;
  }
  const table = tableMessage(message);
  if (table === 'hold') return;
  if (table) message = table.message;
  // Before anything else sees it: a table older than the one applied is not shown.
  if (!noteData(message, table?.partial === true)) return;
  clickTrace.received(message);
  // Half a table is not what the trace waits for, unless the view on screen needs only that half.
  if (!table?.partial || priorityView()) resumeTrace.received(message);
  attentionTrace.incoming(message);
  // Same delivery as the preload: a `message` event on the window, which is
  // what `paneApi.onMessage` listens for. Same-origin target, not `*`.
  // A frame can still arrive after the page has gone (a torn-down tab, a test).
  if (typeof window !== 'undefined') window.postMessage(message, location.origin);
}

/** The table, put back together from what the daemon sends of it (#246, `shared/snapshotDelta.ts`). */
const tableReceiver = new TableReceiver();

function routeKind(): string {
  // A tick can outlive the page (a torn-down tab, a test).
  return parseRoute(typeof location === 'undefined' ? '' : (location.hash ?? ''), rememberedHome()).kind;
}

/** The project rail is drawn from the priority part alone. */
const priorityView = () => routeKind() === 'projects';

/** Views that read well while the rest of a first load is on its way; the others would look empty. */
const PARTIAL_VIEWS: readonly string[] = ['projects', 'sessions', 'inbox'];

/**
 * A table message as the whole snapshot it now makes. Undefined: not a table message. `hold`: nothing
 * to show yet (a repeat, a gap being repaired, or half a first load on a view that needs all of it).
 */
function tableMessage(message: unknown): { message: unknown; partial: boolean } | 'hold' | undefined {
  const m = message as { pane?: unknown; seq?: unknown; body?: { type?: unknown; partial?: unknown } } | null;
  if (m?.pane !== 'dashboard' || (m.body?.type !== 'snapshot' && m.body?.type !== 'snapshotDelta')) return undefined;
  const receipt = tableReceiver.receive(m.body, typeof m.seq === 'number' ? m.seq : undefined);
  if (receipt.kind === 'resync') {
    freshness.tableMissed();
    sendShell({ type: 'resync' });
  }
  if (receipt.kind !== 'table' || (receipt.incomplete && !PARTIAL_VIEWS.includes(routeKind()))) return 'hold';
  const body = receipt.partial ? { ...receipt.body, partial: true } : receipt.body;
  return { message: { ...m, body }, partial: receipt.partial };
}

/** How many times this tab has reconnected: part of the reconnect rate #190 reports. */
let reconnectCount = 0;
window.addEventListener(RECONNECT_EVENT, () => {
  reconnectCount++;
});

/** Times a row click from the click to the first content (#190); the numbers go to the daemon. */
const clickTrace = new ClickTrace({
  now: () => performance.now(),
  // A task, then a frame, then a task: after the pane has handled the message and painted it.
  afterPaint: (run) => setTimeout(() => requestAnimationFrame(() => setTimeout(run, 0)), 0),
  afterIdle: (run) => {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => run(), { timeout: 500 });
    else setTimeout(run, 0);
  },
  report: (report) => sendShell({ type: 'trace', ...report }),
  reconnects: () => reconnectCount,
});

// ---- load and resume timing (#239; `docs/mobile-latency-baseline.md`) ----

/** Reports waiting for a live socket, and across a page the phone throws away. Enums and numbers only. */
const RESUME_QUEUE_KEY = 'aw.resume.queue';
const MAX_RESUME_QUEUE = 10;
/** The build this browser last loaded, to tell a load after an update from an ordinary one. */
const LAST_BUILD_KEY = 'aw.resume.build';

function queuedResumeReports(): ResumeReport[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RESUME_QUEUE_KEY) ?? '[]') as unknown;
    return Array.isArray(raw) ? (raw as ResumeReport[]) : [];
  } catch {
    return [];
  }
}

function flushResumeReports(): void {
  if (!live) return;
  const queued = queuedResumeReports();
  if (queued.length === 0) return;
  try {
    localStorage.removeItem(RESUME_QUEUE_KEY);
  } catch {
    return;
  }
  for (const report of queued) sendShell({ type: 'resumeReport', report });
}

function surfaceNow(): ResumeSurface {
  if (typeof document === 'undefined' || !document.body?.classList) return 'table';
  // A phone's conversation still has the table sent (#254): the surface is what is on screen.
  if (!document.body.classList.contains('aw-surface-conversation') && tableShownForClasses(document.body.classList)) return 'table';
  return parseRoute(location.hash).kind === 'conversation' ? 'conversation' : 'other';
}

/** After the event's own handlers, then a frame, then a task: what was changed is on the screen. */
const afterPaint = (run: () => void) =>
  void setTimeout(() => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => setTimeout(run, 0)) : run()), 0);

const resumeTrace = new ResumeTrace({
  now: () => performance.now(),
  wall: () => Date.now(),
  afterPaint,
  later: (run, ms) => {
    const timer = setTimeout(run, ms);
    return () => clearTimeout(timer);
  },
  probe: (cid) => sendProbe(cid, false),
  // A trace that ended fresh has just proved the link, so it and anything queued go now. One
  // that did not may be on a link that looks open and is dead, where a send is lost without a
  // word: it waits for the next handshake or the next fresh one, so slow samples are not dropped.
  report: (report) => {
    try {
      localStorage.setItem(RESUME_QUEUE_KEY, JSON.stringify([...queuedResumeReports(), report].slice(-MAX_RESUME_QUEUE)));
    } catch {
      // Private browsing or a full quota: sent now or not at all.
      if (live) sendShell({ type: 'resumeReport', report });
      return;
    }
    if (report.outcome === 'fresh') flushResumeReports();
  },
  surface: surfaceNow,
  // A trace can end on a timer after the page has gone (a torn-down tab, a test).
  form: () => (typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 600 ? 'phone' : 'desktop'),
  standalone: () =>
    typeof window !== 'undefined' &&
    (window.matchMedia?.('(display-mode: standalone)').matches === true || (navigator as { standalone?: boolean }).standalone === true),
});

if (!document.hidden) {
  let lastBuild: string | null = null;
  try {
    lastBuild = localStorage.getItem(LAST_BUILD_KEY);
    localStorage.setItem(LAST_BUILD_KEY, BUILD);
  } catch {
    // Without storage every load reads as the first.
  }
  resumeTrace.cold(!lastBuild ? 'first' : lastBuild === BUILD ? 'same' : 'new', relaySocket ? undefined : 'http');
}
// The relay loader's marks from before this script ran, and its connection's from now on.
takeBootMarks((mark) => resumeTrace.external(mark));
// Capture, so the trace has started before the handlers that probe and reconnect run.
document.addEventListener('visibilitychange', () => (document.hidden ? resumeTrace.away() : resumeTrace.back('visibilitychange', live)), true);
document.addEventListener('freeze', () => resumeTrace.away(), true);
document.addEventListener('resume', () => resumeTrace.back('resume', live), true);
window.addEventListener('pagehide', () => resumeTrace.away(), true);
window.addEventListener('pageshow', () => resumeTrace.back('pageshow', live), true);
window.addEventListener('focus', () => resumeTrace.back('focus', live), true);
window.addEventListener('offline', () => resumeTrace.away(), true);
window.addEventListener('online', () => resumeTrace.back('online', live), true);

// ---- freshness (#241) ----

/** How long a quiet, visible page trusts its last confirmation. The relay bills every message. */
const FRESH_TTL_MS = relaySocket ? 90_000 : 30_000;
/**
 * How long the daemon has to answer on a return before the socket is replaced. The relay's covers
 * a batch wait and four legs through Supabase on a poor link (simulated: about 0.7 s).
 */
const RETURN_PROBE_MS = relaySocket ? 2_000 : 1_500;

/** One probe message for both the timing trace and freshness. */
function sendProbe(cid: string, quiet: boolean): boolean {
  if (!live || socket?.readyState !== WebSocket.OPEN) return false;
  sendRaw({ pane: SHELL_PANE, body: { type: 'freshnessProbe', cid, ...(quiet ? { quiet } : {}) } satisfies ShellToHost });
  freshness.probeSent(cid);
  return true;
}

const freshness = new FreshnessTracker({
  wall: () => Date.now(),
  later: (run, ms) => void setTimeout(run, ms),
  newCid: () => newTraceId(),
  probe: (cid) => void sendProbe(cid, true),
  changed: () => showFreshness(),
  ttlMs: FRESH_TTL_MS,
  returnProbeMs: RETURN_PROBE_MS,
  reconnect: (why) => replaceSocket(why),
  busy: () => Date.now() - longSentAt < LONG_ENVELOPE_GRACE_MS && [...unacked.values()].some((u) => u.line.length > LONG_ENVELOPE_CHARS),
});

function showFreshness(): void {
  // The route says which table view is up, and so what the indicator waits for. The shell moves
  // with `pushState`, which fires no event, so it is read here (every change, and once a second).
  freshness.tableView(priorityView());
  renderFreshness(
    freshness.view(),
    { priority: !freshness.current('priority'), sessions: !freshness.current('sessions'), conversation: !freshness.current('conversation') },
    Date.now(),
  );
}
window.addEventListener('hashchange', showFreshness);

/** Which panes are on screen, from the shell's `aw-surface-*` class. */
function noteSurface(): void {
  if (typeof document === 'undefined' || !document.body?.classList) return;
  const classes = document.body.classList;
  freshness.surface(tableShownForClasses(classes), !classes.contains('aw-surface-table') && !classes.contains('aw-surface-page'));
}

/** Tell the tracker what arrived. False for a table older than the one shown. */
function noteData(message: unknown, partial: boolean): boolean {
  const m = message as { pane?: unknown; rev?: unknown; body?: { type?: unknown; scanning?: unknown } } | null;
  const rev = typeof m?.rev === 'number' ? m.rev : undefined;
  if (m?.pane === 'dashboard' && m.body?.type === 'snapshot') {
    const scanning = m.body.scanning === true;
    return partial ? freshness.priority(rev, scanning) : freshness.snapshot(rev, scanning);
  }
  if (m?.pane === 'conversation') {
    if (m.body?.type === 'missing') freshness.conversationMissing();
    else freshness.conversation(rev, m.body?.type === 'init');
  }
  return true;
}

// Registered after the trace's listeners, so its probe goes first and serves both.
document.addEventListener('visibilitychange', () => (document.hidden ? freshness.away() : freshness.back()), true);
document.addEventListener('freeze', () => freshness.away(), true);
/** A return, or an event that may be one: ask if away, else check a link gone quiet (#244). */
const foreground = (e: Event) => {
  freshness.back();
  // Captured on `window`, `focus` also fires for every element: only the window's own counts.
  if (e.type !== 'focus' || e.target === window) freshness.nudge();
};
document.addEventListener('resume', foreground, true);
window.addEventListener('pagehide', () => freshness.away(), true);
window.addEventListener('pageshow', foreground, true);
window.addEventListener('focus', foreground, true);
window.addEventListener('offline', () => freshness.setOnline(false), true);
window.addEventListener('online', () => {
  freshness.setOnline(true);
  freshness.nudge();
}, true);
if (document.hidden) freshness.away();
installStaleClickGuard(() => toast(STALE_REFUSAL));
// Timeouts and ages. A page with no window left (a torn-down test) does nothing.
const freshTick = setInterval(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return clearInterval(freshTick);
  freshness.tick();
}, 1_000);
if (document.body) showFreshness();
else window.addEventListener('DOMContentLoaded', showFreshness, { once: true });

/** How sessions get noticed and handled in this tab (#201); ids, enums and durations go to the daemon. */
const attentionTrace = new AttentionTrace({
  now: () => Date.now(),
  report: (report) => {
    // A tap that opened this page arrives before the connection: kept until it is live (#202).
    if (!live && report.kind === 'notify.clicked') {
      if (earlyTaps.length < 5) earlyTaps.push(report);
      return;
    }
    sendShell({ type: 'attention', report });
  },
  looking: () =>!document.hidden && (document.hasFocus?.() ?? true),
  scrolledToEnd: () => {
    const scroller = document.getElementById('scroll');
    return !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  },
  route: () => routeOfHash(location.hash, rememberedHome()),
  later: (run, ms) => void setTimeout(run, ms),
});
onOpenCause((via) => attentionTrace.noteCause(via));
onInboxFilter((filter) => attentionTrace.inboxFilter(filter));
onInboxAction((d) => attentionTrace.inboxAction(d.session, d.action, d.where));
onRowPeek((d) => attentionTrace.rowPeek(d.session, d.how, d.ms));
onHandoffShown((n) => attentionTrace.handoffShown(n.session, n.read, n.evidence));
onInboxNext((d) => attentionTrace.inboxNext(d.via, d.target, d.session));
// A tapped Web Push notice (#202): from the relay loader on an open page, or in the address of
// the window the service worker opened for it.
onNoticeTap((tap) => attentionTrace.notificationClicked(tap.tag, tap.key));
{
  const param = noticeParamOf(location.search);
  if (param) {
    history.replaceState(history.state, '', `${location.pathname}${param.rest}${location.hash}`);
    const route = parseRoute(location.hash);
    const key = route.kind === 'conversation' ? route.key : undefined;
    attentionTrace.notificationClicked(param.tag, key);
    // For the app shell, which starts after this: it lands on the Inbox at the row (#212).
    holdStartupTap({ tag: param.tag, ...(key ? { key } : {}) });
  }
}
document.addEventListener('visibilitychange', () => attentionTrace.visibility(document.hidden ? 'hidden' : 'visible'));
window.addEventListener('focus', () => attentionTrace.visibility('focus'));
window.addEventListener('blur', () => attentionTrace.visibility('blur'));
window.addEventListener('pagehide', () => attentionTrace.leave());
window.addEventListener('hashchange', () => attentionTrace.navigated());

function sendShell(body: ShellToHost): void {
  // Not kept for a resend: a prompt is cancelled server-side when its socket drops.
  if (live) sendRaw({ pane: SHELL_PANE, body });
}

/**
 * The shell messages this shim answers itself. Everything else (prompts,
 * toasts, navigation) goes on to the page for the app shell (#133).
 * True when handled here.
 */
function onShell(body: HostToShell | undefined): boolean {
  if (!body || typeof body !== 'object') return false;
  switch (body.type) {
    case 'notify':
      showNotice(body);
      return true;
    // Former host-local actions, answered in this browser (#140).
    case 'openUrl':
      openUrlHere(body.url);
      return true;
    case 'openTab': {
      // This page's own origin, so no `noopener`: it is how a blocked pop-up shows (#146).
      const tab = window.open(`${location.origin}${location.pathname}${formatRoute({ kind: 'conversation', key: body.key })}`, '_blank');
      if (!tab) toast('The browser blocked the new tab. Allow pop-ups for this page and try again.');
      return true;
    }
    case 'showFile':
    case 'showCommand':
      // Offered to the app shell's modal host first (`aw:host-view`), drawn
      // plainly if it does not take it.
      showHostView(body, { sendShell, toast });
      return true;
    default:
      return false;
  }
}

/** A line of feedback for the host-view code: the app shell's toast host, as an event. */
function toast(text: string): void {
  window.postMessage({ pane: SHELL_PANE, body: { type: 'toast', text } satisfies HostToShell }, location.origin);
}

// ---- notifications (#141) ----

/** The panes ask which microphone to use by looking at this. */
if (document.documentElement) document.documentElement.dataset.awHost = 'browser';

const deduper = new NoticeDeduper();

/** Why notifications cannot work in this page, or undefined. Computed once: a page does not become secure. */
const insecureReason = secureContextProblem({
  isSecureContext: window.isSecureContext,
  protocol: location.protocol,
  hostname: location.hostname,
});

function notificationState(): NotificationState {
  if (insecureReason || typeof Notification === 'undefined') return 'unsupported';
  return Notification.permission;
}

/** Tell the host what this tab can do; it sends notices only to a tab that said `granted`. */
function reportNotifications(): void {
  sendShell({ type: 'notifications', permission: notificationState() });
}

/**
 * A "needs you" notice from the host. Shown only while the user is not
 * looking at this page; the tag collapses the same ask arriving twice, here
 * and in the browser's own notification list.
 */
function showNotice(raw: HostToShell): void {
  const notice = parseShellNotice(raw);
  if (!notice) return;
  const state = {
    permission: notificationState(),
    hidden: document.hidden,
    focused: document.hasFocus?.() ?? true,
  };
  if (!shouldShowNotice(state) || !deduper.first(notice.tag, Date.now())) return;
  try {
    const n = new Notification(notice.title, { body: notice.body, tag: notice.tag });
    n.onclick = () => {
      window.focus();
      n.close();
      // With the app shell running, the tap is told on the page like a Web Push tap is: this
      // shim's own listener logs it, and the shell lands on the Inbox at its row (#212).
      if (document.body.classList.contains('aw-app')) {
        noteNoticeTap({ tag: notice.tag, ...(notice.sessionKey ? { key: notice.sessionKey } : {}) });
        return;
      }
      attentionTrace.notificationClicked(notice.tag, notice.sessionKey);
      // The same flow as a click in the table: the host points this tab's conversation at it.
      if (notice.sessionKey) sendShell({ type: 'show', key: notice.sessionKey });
    };
  } catch {
    // Some mobile browsers refuse `new Notification()` outside a service worker.
  }
}

function readBannerDismissedAt(): number | undefined {
  try {
    return parseBannerDismissedAt(localStorage.getItem(NOTIFY_BANNER_DISMISS_KEY));
  } catch {
    return undefined;
  }
}

function dismissBanner(): void {
  try {
    localStorage.setItem(NOTIFY_BANNER_DISMISS_KEY, String(Date.now()));
  } catch {
    // Private browsing or a full quota: dismissed for this page only.
    bannerDismissedHere = true;
  }
  renderBanner();
}

/** Dismissed in a page that could not remember it. */
let bannerDismissedHere = false;

function span(className: string, text: string): HTMLSpanElement {
  const s = document.createElement('span');
  s.className = className;
  s.textContent = text;
  return s;
}

/**
 * One line: "Enable notifications" while permission can still be asked, or why
 * it cannot be here, with a × that puts it away for 30 days (#134). While it
 * shows, the page keeps its height clear (`reserveDockSpace`), so it never
 * covers the composer or a page's last line.
 */
function renderBanner(): void {
  const state = notificationState();
  let banner = document.getElementById('awBanner');
  const wanted =
    !bannerDismissedHere &&
    shouldShowNotifyBanner({ permission: state, insecure: insecureReason !== undefined, dismissedAt: readBannerDismissedAt(), now: Date.now() });
  if (!wanted) {
    banner?.remove();
    reserveDockSpace(undefined);
    return;
  }
  if (banner) return;
  banner = document.createElement('div');
  banner.id = 'awBanner';
  banner.setAttribute('role', 'status');
  if (insecureReason) {
    const label = span('aw-banner-text aw-banner-why', insecureReason);
    banner.appendChild(label);
  } else {
    // The long form on a wide screen, the short one on a phone (CSS picks).
    const label = document.createElement('span');
    label.className = 'aw-banner-text';
    label.append(
      span('aw-banner-long', 'Get a notification when an agent needs you.'),
      span('aw-banner-short', 'Get notified when an agent needs you.'),
    );
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'aw-banner-enable';
    button.append('Enable', span('aw-banner-long', ' notifications'));
    button.setAttribute('aria-label', 'Enable notifications');
    // A user gesture: browsers only show the permission prompt for one.
    button.addEventListener('click', () => {
      void Notification.requestPermission().then(() => {
        reportNotifications();
        renderBanner();
      });
    });
    banner.append(label, button);
  }
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'aw-banner-close';
  close.textContent = '×';
  close.title = 'Dismiss';
  close.setAttribute('aria-label', 'Dismiss');
  close.addEventListener('click', dismissBanner);
  banner.appendChild(close);
  // In the dock, stacked with the app shell's toasts rather than over them.
  overlayDock().prepend(banner);
  reserveDockSpace(banner);
}

if (document.body) renderBanner();
else window.addEventListener('DOMContentLoaded', renderBanner, { once: true });

const host: Bridge = {
  remote: true,
  postMessage(original) {
    // Approvals and destructive actions from an unconfirmed view are refused, never queued for
    // later: what they were aimed at may be gone. The daemon revalidates what is sent anyway.
    const out = original as { pane?: unknown; body?: { type?: unknown; action?: unknown; key?: unknown } } | null;
    const scope = guardedScope(out?.pane, out?.body);
    if (scope && !freshness.current(scope)) {
      toast(STALE_REFUSAL);
      // The table took the row away as it asked; give it back.
      if (out?.body?.action === 'dismiss') {
        window.postMessage({ pane: 'dashboard', body: { type: 'dismissResult', key: out.body.key, ok: false } }, location.origin);
      }
      return;
    }
    const message = clickTrace.stamp(original);
    if ((original as { body?: { type?: unknown } } | null)?.body?.type === 'ready') resumeTrace.shellReady();
    attentionTrace.outgoing(message);
    const line = JSON.stringify(message);
    const label = envelopeLabel(message);
    if (line.length > MAX_ASSEMBLED_CHARS) {
      // Refused here, where the user can still do something about it: kept, it would be
      // sent again on every socket and refused every time.
      toast(`That was too large to send (${mb(line.length)}; the limit is ${mb(MAX_ASSEMBLED_CHARS)}). Try fewer or smaller images.`);
      sendShell({ type: 'oversized', label, chars: line.length });
      return;
    }
    const m = message as { commandId?: unknown; body?: { type?: unknown } } | null;
    const partId = m && isCommandId(m.commandId) ? m.commandId : `p${++partSeq}`;
    // Every pane envelope has an id (`paneApi`); kept until acknowledged, so a
    // drop between sending and arriving is made good on the next socket.
    if (m && isCommandId(m.commandId)) {
      unacked.set(m.commandId, { line, label, ready: m.body?.type === 'ready' });
      while (unacked.size > MAX_UNACKED) unacked.delete(unacked.keys().next().value as string);
    }
    if (live && socket?.readyState === WebSocket.OPEN) sendLine(socket, line, partId, label);
  },
  getState: readState,
  setState(state) {
    try {
      localStorage.setItem(STATE_KEY, JSON.stringify(state));
    } catch {
      // Private browsing or a full quota: view state is a convenience.
    }
  },
};

(globalThis as { agentWranglerHost?: Bridge }).agentWranglerHost = host;
connect();
