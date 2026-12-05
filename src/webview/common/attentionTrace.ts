/**
 * This tab's half of the attention records (#201; `docs/plans/attention-metrics.md`).
 *
 * Watches the envelopes the shim already carries: a row click or *Open in tab* going out, a
 * conversation's `init` coming in, a composer `send`. From those it reports which conversation
 * was shown and why (`pane.opened`), how long it was actually looked at (`pane.left`, counted
 * only while the tab is visible and focused), messages sent (`compose.sent`, never their text),
 * the tab being shown or hidden (`tab.visibility`) and a tapped notice (`notify.clicked`).
 * The daemon validates each report (`parseAttentionReport`), stamps the time and client, and
 * appends it to a local log. Only ids, enums and durations leave the page.
 *
 * The clock, the DOM reads and the timer are injected so this is tested without a browser.
 */
import {
  newReportId,
  type AttentionReport,
  type HandoffEvidence,
  type InboxActionKind,
  type InboxActionWhere,
  type InboxFilterKind,
  type InboxNextTarget,
  type InboxNextVia,
  type PaneVia,
  type RowPeekHow,
  type TabRoute,
  type TabState,
} from '../../shared/attention';
import type { ReadState } from '../../shared/readState';

export interface AttentionTraceEnv {
  now(): number;
  report(report: AttentionReport): void;
  /** The tab is visible and has focus: time counts as looking. */
  looking(): boolean;
  /** The conversation is scrolled to its end. */
  scrolledToEnd(): boolean;
  route(): TabRoute;
  /** Run `run` after `ms`. */
  later(run: () => void, ms: number): void;
  random?: () => number;
}

/** A report before its id, each kind keeping its own fields. */
type ReportBody = AttentionReport extends infer R ? (R extends unknown ? Omit<R, 'id'> : never) : never;

/** A cause noted this long before the click it explains still explains it. */
const CAUSE_MS = 2_000;
/** A click is still waiting for its conversation this long. */
const AWAIT_MS = 30_000;
/** At most one `tab.visibility` a second; the last state in a burst is the one sent. */
const VISIBILITY_MS = 1_000;

interface Shown {
  key: string;
  status?: string;
  visibleMs: number;
  /** When the current stretch of looking began; undefined while not looking. */
  since?: number;
  replied: boolean;
}

/**
 * The route a hash names, as the records spell it. `home`: what the bare URL opens, the Inbox
 * unless `inbox.enabled` is off (#205).
 */
export function routeOfHash(hash: string | undefined, home: 'inbox' | 'sessions' = 'sessions'): TabRoute {
  const h = (hash ?? '').replace(/^#\/?/, '');
  const first = h.split(/[/?]/)[0] ?? '';
  if (first === 'c') return 'conversation';
  if (first === 'agents' || first === 'inbox' || first === 'jobs' || first === 'missions' || first === 'analytics' || first === 'preferences') return first;
  if (first === 'pair' || first === 'connect') return 'preferences';
  return first === '' ? home : 'sessions';
}

export class AttentionTrace {
  private cause?: { via: PaneVia; at: number };
  private awaiting?: { key: string; via: PaneVia; at: number };
  private shown?: Shown;
  private lastState?: TabState;
  private lastRoute?: TabRoute;
  private visibilityAt = -Infinity;
  private visibilityPending = false;

  constructor(private readonly env: AttentionTraceEnv) {}

  /** What is about to open the next conversation: the table's keyboard, the shell's route. */
  noteCause(via: PaneVia): void {
    this.cause = { via, at: this.env.now() };
  }

  /** A notice was tapped: its session's conversation is about to arrive because of it. */
  notificationClicked(tag: string | undefined, key: string | undefined): void {
    this.send({ kind: 'notify.clicked', ...(key ? { session: key } : {}), ...(tag ? { tag } : {}) });
    if (key) this.awaiting = { key, via: 'notification', at: this.env.now() };
  }

  /** A pane envelope on its way to the daemon. */
  outgoing(envelope: unknown): void {
    const m = envelope as { pane?: unknown; body?: Record<string, unknown> } | null;
    const body = m?.body;
    if (!body || typeof body !== 'object') return;
    const now = this.env.now();
    if (m.pane === 'dashboard' && body.type === 'rowClick' && typeof body.key === 'string') {
      const cause = this.cause && now - this.cause.at <= CAUSE_MS ? this.cause.via : 'row';
      this.cause = undefined;
      // The notice that caused this click still names it.
      if (this.awaiting?.key === body.key && this.awaiting.via === 'notification' && now - this.awaiting.at <= AWAIT_MS) return;
      this.awaiting = { key: body.key, via: cause, at: now };
      return;
    }
    if (m.pane === 'dashboard' && body.type === 'action' && body.action === 'openInTab' && typeof body.key === 'string') {
      this.awaiting = { key: body.key, via: 'new-tab', at: now };
      return;
    }
    if (m.pane === 'conversation' && body.type === 'send') {
      const key = typeof body.sessionKey === 'string' ? body.sessionKey : this.shown?.key;
      if (!key) return;
      const images = body.images;
      const shown = this.shown?.key === key ? this.shown : undefined;
      if (shown) shown.replied = true;
      this.send({
        kind: 'compose.sent',
        session: key,
        queued: shown?.status === 'busy' || shown?.status === 'stuck',
        hadAttachment: Array.isArray(images) && images.length > 0,
      });
    }
  }

  /** A pane envelope from the daemon, about to be handed to the panes. */
  incoming(envelope: unknown): void {
    const m = envelope as { pane?: unknown; body?: { type?: unknown; session?: { key?: unknown; status?: unknown } } } | null;
    if (m?.pane !== 'conversation') return;
    const type = m.body?.type;
    if (type !== 'init' && type !== 'session') return;
    const key = m.body?.session?.key;
    if (typeof key !== 'string') return;
    const status = typeof m.body?.session?.status === 'string' ? m.body.session.status : undefined;
    if (type === 'session' || this.shown?.key === key) {
      // A status update, or the conversation already shown sent again (a reconnect): not a new look.
      if (this.shown?.key === key) this.shown.status = status;
      if (this.awaiting?.key === key) this.awaiting = undefined;
      return;
    }
    const now = this.env.now();
    const awaited = this.awaiting && this.awaiting.key === key && now - this.awaiting.at <= AWAIT_MS ? this.awaiting.via : undefined;
    this.awaiting = undefined;
    this.leave();
    const via: PaneVia = awaited ?? (status === 'blocked' ? 'auto-ask' : 'other');
    this.shown = { key, ...(status ? { status } : {}), visibleMs: 0, replied: false, ...(this.env.looking() ? { since: now } : {}) };
    this.send({ kind: 'pane.opened', session: key, via });
  }

  /** The tab was shown, hidden, focused or blurred. */
  visibility(state: TabState): void {
    const now = this.env.now();
    const shown = this.shown;
    if (shown) {
      if (shown.since !== undefined) {
        shown.visibleMs += now - shown.since;
        shown.since = undefined;
      }
      if (this.env.looking()) shown.since = now;
    }
    this.lastState = state;
    this.flushVisibility();
  }

  /** The tab's route may have changed (#214): one `feature.used` each time it enters a different route. */
  navigated(): void {
    const route = this.env.route();
    if (route === this.featureRoute) return;
    this.featureRoute = route;
    this.send({ kind: 'feature.used', route });
  }

  /** The Inbox's project filter changed (#205): which kind, never which project. */
  inboxFilter(filter: InboxFilterKind): void {
    this.send({ kind: 'inbox.filter', filter });
  }

  /** An Inbox or handoff action (#207, #208): what and where, on which session. Never the reply or the command. */
  inboxAction(session: string, action: InboxActionKind, where: InboxActionWhere): void {
    this.send({ kind: 'inbox.action', session, action, where });
  }

  /** A row looked at without being opened (#207); `rowPeekOf` has already decided it counts. */
  rowPeek(session: string, how: RowPeekHow, ms: number): void {
    this.send({ kind: 'row.peek', session, how, ms });
  }

  /** The next Inbox item was asked for (#209): what asked, what it found, and the session it opened. */
  inboxNext(via: InboxNextVia, target: InboxNextTarget, session?: string): void {
    this.send({ kind: 'inbox.next', via, target, ...(session !== undefined && target !== 'none' ? { session } : {}) });
  }

  /** A handoff card was shown for a finished turn (#208). The pane sends it once per turn. */
  handoffShown(session: string, read: ReadState, evidence: HandoffEvidence[]): void {
    this.send({ kind: 'handoff.shown', session, read, evidence });
  }

  private featureRoute?: TabRoute;

  /** The conversation shown is going away: the tab is closing, or another replaces it. */
  leave(): void {
    const shown = this.shown;
    if (!shown) return;
    this.shown = undefined;
    const now = this.env.now();
    const visibleMs = shown.visibleMs + (shown.since !== undefined ? now - shown.since : 0);
    this.send({ kind: 'pane.left', session: shown.key, visibleMs: Math.round(visibleMs), scrolledToEnd: this.env.scrolledToEnd(), replied: shown.replied });
  }

  private flushVisibility(): void {
    if (this.visibilityPending) return;
    const now = this.env.now();
    const wait = this.visibilityAt + VISIBILITY_MS - now;
    if (wait > 0) {
      this.visibilityPending = true;
      this.env.later(() => {
        this.visibilityPending = false;
        this.flushVisibility();
      }, wait);
      return;
    }
    const state = this.lastState;
    const route = this.env.route();
    if (!state || (state === this.sentState && route === this.lastRoute)) return;
    this.sentState = state;
    this.lastRoute = route;
    this.visibilityAt = now;
    this.send({ kind: 'tab.visibility', state, route });
  }

  private sentState?: TabState;

  private send(report: ReportBody): void {
    this.env.report({ id: newReportId(this.env.random), ...report } as AttentionReport);
  }
}
