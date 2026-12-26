/**
 * Whether what this tab shows is current (#241).
 *
 * A scope is confirmed only by the daemon's data arriving after the reason to
 * doubt it: a snapshot (or a conversation's `init`) on a new socket, or, on a
 * socket that survived, the answer to a `freshnessProbe` sent after the doubt
 * plus a copy at least as new as the one that answer names. A live socket, a
 * pong, or a snapshot that was already in flight proves nothing by itself.
 *
 * Ages are this device's clock only; the daemon's is never subtracted from it.
 *
 * Sync on foreground (#244): a return, the network coming back, a route that
 * shows a pane, or a focus after a quiet spell asks at once, and that probe has
 * a short deadline. A socket that answers nothing by its deadline, and has
 * carried nothing lately, is replaced (`env.reconnect`): a half-open socket
 * says nothing on either end. Each replacement that still gets no answer doubles
 * the deadline, so a busy daemon is not reconnected in a loop.
 *
 * The clock, timer and probe are injected so this is tested without a browser.
 */
import type { FreshScope, FreshView } from '../../shared/freshness';
import { supersedes } from '../../shared/freshness';

export interface FreshnessEnv {
  /** Wall clock: it keeps counting while a phone sleeps. */
  wall(): number;
  later(run: () => void, ms: number): void;
  newCid(): string;
  /** Send a `freshnessProbe` and report it with `probeSent`. False without a live socket. */
  probe(cid: string): void;
  changed(): void;
  /** How long a confirmed, visible page goes hearing nothing before it asks again. */
  ttlMs: number;
  /** How long a probe sent on a return has before the socket counts as dead. */
  returnProbeMs: number;
  /** Replace the socket: it stopped answering. */
  reconnect(why: string): void;
  /** This tab is still pushing something large, which a probe queues behind. */
  busy?(): boolean;
}

export interface Receipt {
  cid: string;
  epoch?: string;
  /** The table's revision last sent on this connection. */
  rev: number;
  /** A newer table is still waiting to go. */
  pending: boolean;
  /** The last conversation message sent on this connection. */
  convRev?: number;
}

/** A probe unanswered this long means the page no longer knows: shown as offline. */
export const PROBE_TIMEOUT_MS = 8_000;
/** While not confirmed, how often to ask again. */
export const PROBE_RETRY_MS = 5_000;
/** A tick this late means timers were stopped (a sleep with no event): doubt everything. */
export const TICK_GAP_MS = 15_000;
/** A focus or an `online` this soon after the daemon was last heard asks nothing. */
export const NUDGE_QUIET_MS = 5_000;
/** The longest the doubling return deadline gets. */
export const RETURN_PROBE_MAX_MS = 30_000;

interface Scope {
  /** The newest revision (table) or sequence number (conversation) applied. */
  applied?: number;
  /** Something has arrived on the current socket. */
  onSocket: boolean;
  everData: boolean;
  confirmed: boolean;
  confirmedAt?: number;
  /** A new socket's data confirms by itself; after a doubt on the same socket it does not. */
  byData: boolean;
  /** Only answers to probes numbered after this count. */
  since: number;
  target?: { rev: number; pending: boolean };
  /** The copy held was built before the daemon had finished looking: never current. */
  partial?: boolean;
  /** The daemon says what was on screen no longer exists. */
  gone?: boolean;
}

const newScope = (): Scope => ({ onSocket: false, everData: false, confirmed: false, byData: false, since: 0 });
const SCOPES: readonly FreshScope[] = ['priority', 'sessions', 'conversation'];

export class FreshnessTracker {
  private readonly scopes: Record<FreshScope, Scope> = { priority: newScope(), sessions: newScope(), conversation: newScope() };
  private visible = { table: true, conversation: true };
  /** The table pane shows only what the priority part holds (the project rail). */
  private priorityOnly = false;
  private epoch: string | undefined;
  private link = false;
  /** A socket has closed or the network gone: "offline" rather than "loading". */
  private lost = false;
  private online = true;
  private hidden = false;
  private unresponsive = false;
  /** A probe has been answered since the last doubt (all a page with no data pane needs). */
  private answered = false;
  private probes = new Map<string, number>();
  private probeSeq = 0;
  private outstanding: { seq: number; at: number; limit: number } | undefined;
  /** The next probe answers a return, so it has the short deadline. */
  private urgent = false;
  /** Sockets replaced since one last answered. */
  private forced = 0;
  private frameAt = 0;
  private probedAt = 0;
  private heardAt = 0;
  private tickedAt: number | undefined;

  constructor(private readonly env: FreshnessEnv) {}

  /** The daemon's `hello` matched on a new socket. */
  connected(epoch: string | undefined): void {
    if (epoch !== this.epoch) this.scopes.priority.applied = this.scopes.sessions.applied = undefined;
    this.epoch = epoch;
    this.link = true;
    this.unresponsive = false;
    this.doubt();
    for (const name of SCOPES) {
      const s = this.scopes[name];
      s.onSocket = false;
      s.byData = true;
      s.partial = false;
      s.gone = false;
    }
    this.scopes.conversation.applied = undefined;
    this.urgent = false;
    this.soon();
    this.env.changed();
  }

  disconnected(): void {
    this.link = false;
    this.lost = true;
    this.doubt();
    this.env.changed();
  }

  /** The browser says the network went or came back. */
  setOnline(online: boolean): void {
    if (online === this.online) return;
    this.online = online;
    if (!online) {
      this.lost = true;
      this.doubt();
    } else this.soon(true);
    this.env.changed();
  }

  /** Hidden, frozen or gone: whatever is on screen is unconfirmed from here. */
  away(): void {
    this.hidden = true;
    this.doubt();
    this.env.changed();
  }

  /** Back. Asks after the current event, so the daemon has first heard the tab is visible. */
  back(): void {
    if (!this.hidden) return;
    this.hidden = false;
    this.tickedAt = this.env.wall();
    this.soon(true);
    this.env.changed();
  }

  /**
   * A focus, `pageshow` or `online` that may or may not follow an absence: on a
   * page that has heard nothing for a moment, check the link. Any number of
   * these share the one probe out.
   */
  nudge(): void {
    if (this.hidden || !this.link || !this.online) return;
    if (!this.unresponsive && this.env.wall() - this.heardAt < NUDGE_QUIET_MS) return;
    this.soon(true);
  }

  /** Which panes are on screen. The daemon holds back tables for one that is not. */
  surface(table: boolean, conversation: boolean): void {
    const was = this.visible;
    if (was.table === table && was.conversation === conversation) return;
    this.visible = { table, conversation };
    if (was.table !== table) {
      this.unconfirm(this.scopes.priority);
      this.unconfirm(this.scopes.sessions);
      if (table) this.soon(true);
    }
    if (conversation && !was.conversation) this.nudge();
    this.env.changed();
  }

  /** Which view the table pane shows: one served by the priority part alone does not wait for the rest. */
  tableView(priorityOnly: boolean): void {
    if (priorityOnly === this.priorityOnly) return;
    this.priorityOnly = priorityOnly;
    this.env.changed();
  }

  /**
   * A whole table snapshot. False: older than what is applied, so it must not be shown.
   * `partial`: built before the daemon's first scan finished, so it is shown and
   * not taken as current.
   */
  snapshot(revision: number | undefined, partial = false): boolean {
    this.table(this.scopes.priority, revision, partial);
    return this.table(this.scopes.sessions, revision, partial);
  }

  /** The priority part of revision `revision` (#246). The rest is still on its way. */
  priority(revision: number | undefined, partial = false): boolean {
    return this.table(this.scopes.priority, revision, partial);
  }

  private table(s: Scope, revision: number | undefined, partial: boolean): boolean {
    if (revision !== undefined) {
      const epoch = this.epoch ?? '';
      if (s.applied !== undefined && !supersedes({ epoch, revision: s.applied }, { epoch, revision })) return false;
      s.applied = revision;
    }
    s.partial = partial;
    if (partial) s.confirmed = false;
    this.data(s, true);
    return true;
  }

  /** A table delta was missed (#246): what is shown is behind until the whole table arrives. */
  tableMissed(): void {
    for (const s of [this.scopes.priority, this.scopes.sessions]) {
      this.unconfirm(s);
      s.byData = true;
    }
    this.env.changed();
  }

  /** Something, anything, arrived on the socket. It is alive; nothing is confirmed. */
  frame(): void {
    this.frameAt = this.env.wall();
  }

  /** The daemon no longer has the conversation this pane was showing. */
  conversationMissing(): void {
    const s = this.scopes.conversation;
    s.confirmed = false;
    s.byData = false;
    s.gone = true;
    this.env.changed();
  }

  /** A conversation message; `init` is a whole conversation, the rest add to one. */
  conversation(seq: number | undefined, init: boolean): void {
    const s = this.scopes.conversation;
    if (seq !== undefined) s.applied = Math.max(seq, s.applied ?? 0);
    // Without an `init` on this socket the pane holds nothing this socket can vouch for.
    if (!init && !s.onSocket) return;
    if (init) s.gone = false;
    this.data(s, init);
  }

  probeSent(cid: string): void {
    const seq = ++this.probeSeq;
    this.probes.set(cid, seq);
    while (this.probes.size > 16) this.probes.delete(this.probes.keys().next().value as string);
    this.probedAt = this.env.wall();
    if (!this.outstanding) {
      const limit = this.urgent ? this.returnLimit() : Math.max(PROBE_TIMEOUT_MS, this.returnLimit());
      this.outstanding = { seq, at: this.probedAt, limit };
      this.deadline(limit);
    }
    this.urgent = false;
  }

  receipt(r: Receipt): void {
    const seq = this.probes.get(r.cid);
    if (seq === undefined || !this.link || this.hidden) return;
    if (r.epoch !== undefined && this.epoch !== undefined && r.epoch !== this.epoch) return;
    this.probes.delete(r.cid);
    if (this.outstanding && seq >= this.outstanding.seq) this.outstanding = undefined;
    this.unresponsive = false;
    this.forced = 0;
    this.heardAt = this.env.wall();
    const targets: Record<FreshScope, { rev: number; pending: boolean }> = {
      priority: { rev: r.rev, pending: r.pending },
      sessions: { rev: r.rev, pending: r.pending },
      conversation: { rev: r.convRev ?? 0, pending: false },
    };
    for (const name of SCOPES) {
      const s = this.scopes[name];
      if (seq <= s.since) continue;
      const target = targets[name];
      s.target = target;
      if (this.satisfied(s)) this.confirm(s);
      // Told of something newer that is not merely waiting its turn: this copy is behind.
      else if (s.confirmed && !target.pending) this.unconfirm(s, target);
    }
    if (seq > this.scopes.conversation.since) this.answered = true;
    this.env.changed();
  }

  /** About once a second: timeouts, asking again, and ages moving on. */
  tick(): void {
    const now = this.env.wall();
    const gap = this.tickedAt === undefined ? 0 : now - this.tickedAt;
    this.tickedAt = now;
    if (this.hidden) return;
    if (gap > TICK_GAP_MS) {
      this.doubt();
      this.urgent = true;
      this.request();
    } else if (this.outstanding) {
      this.expire();
    } else {
      const confirmed = !this.unresponsive && this.view().state === 'live';
      const due = confirmed ? now - Math.max(this.heardAt, this.probedAt) > this.env.ttlMs : now - this.probedAt > PROBE_RETRY_MS;
      if (due) this.request();
    }
    this.env.changed();
  }

  /** Ask the daemon what this tab is still owed, unless an answer that would count is on its way. */
  request(): void {
    if (!this.link || !this.online || this.hidden) return;
    const out = this.outstanding;
    if (out && SCOPES.every((name) => out.seq > this.scopes[name].since)) {
      // The one out will do, but the user is waiting on it now.
      const limit = this.env.wall() - out.at + this.returnLimit();
      if (this.urgent && limit < out.limit) {
        out.limit = limit;
        this.deadline(this.returnLimit());
      }
      this.urgent = false;
      return;
    }
    this.outstanding = undefined;
    this.env.probe(this.env.newCid());
  }

  /** Whether an action on this scope is being taken on current knowledge. */
  current(scope: FreshScope): boolean {
    return this.link && this.online && !this.hidden && !this.unresponsive && this.scopes[scope].confirmed;
  }

  view(): FreshView {
    const gone = this.visible.conversation && this.scopes.conversation.gone === true;
    const required: Scope[] = [];
    if (this.visible.table) required.push(this.priorityOnly ? this.scopes.priority : this.scopes.sessions);
    if (this.visible.conversation && this.scopes.conversation.everData && !gone) required.push(this.scopes.conversation);
    const stamps = required.map((s) => s.confirmedAt).filter((at): at is number => at !== undefined);
    const confirmedAt = stamps.length > 0 ? Math.min(...stamps) : undefined;
    const at = confirmedAt !== undefined ? { confirmedAt } : {};
    if (!this.online || (!this.link && this.lost) || this.unresponsive) return { state: 'offline', ...at };
    if (!this.link) return { state: 'loading', ...at };
    const live = !this.hidden && (required.length > 0 ? required.every((s) => s.confirmed) : this.answered);
    // Not stuck at Checking for something that will never arrive, and not Live over it either.
    if (live) return { state: gone ? 'unavailable' : 'live', ...at };
    return { state: required.some((s) => !s.everData) ? 'loading' : 'validating', ...at };
  }

  private soon(urgent = false): void {
    if (urgent) this.urgent = true;
    this.env.later(() => this.request(), 0);
  }

  private returnLimit(): number {
    return Math.min(RETURN_PROBE_MAX_MS, this.env.returnProbeMs * 2 ** this.forced);
  }

  private deadline(ms: number): void {
    this.env.later(() => this.expire(), ms);
  }

  /** The probe out has had its time. Safe to call early or late: it reads the clock. */
  private expire(): void {
    const out = this.outstanding;
    if (!out || this.hidden || !this.link || !this.online) return;
    const now = this.env.wall();
    if (now - out.at < out.limit) return;
    // A timer that slept through: the tick's gap rule asks again instead.
    if (now - out.at > out.limit + TICK_GAP_MS) return void (this.outstanding = undefined);
    const extend = (limit: number) => {
      out.limit = now - out.at + limit;
      this.deadline(limit);
    };
    const carrying = this.frameAt > out.at && now - this.frameAt < this.env.returnProbeMs;
    // Short deadline, but the socket is delivering: the answer is behind what it is sending.
    if (out.limit < PROBE_TIMEOUT_MS && carrying) return extend(PROBE_TIMEOUT_MS - out.limit);
    if (this.env.busy?.()) return extend(PROBE_TIMEOUT_MS);
    this.outstanding = undefined;
    this.unresponsive = true;
    for (const name of SCOPES) this.unconfirm(this.scopes[name]);
    if (!carrying) {
      this.forced++;
      this.env.reconnect('no answer');
    }
    this.env.changed();
  }

  private data(s: Scope, whole: boolean): void {
    s.onSocket = true;
    s.everData = true;
    this.heardAt = this.env.wall();
    if (s.confirmed) s.confirmedAt = this.heardAt;
    else if (!s.partial && ((s.byData && whole) || this.satisfied(s))) this.confirm(s);
    this.env.changed();
  }

  private satisfied(s: Scope): boolean {
    const t = s.target;
    if (!t || !s.onSocket || s.partial || s.gone) return false;
    const applied = s.applied ?? 0;
    return t.pending ? applied > t.rev : applied >= t.rev;
  }

  private confirm(s: Scope): void {
    if (this.hidden || !this.link) return;
    s.confirmed = true;
    s.confirmedAt = this.env.wall();
    this.unresponsive = false;
  }

  private unconfirm(s: Scope, target?: Scope['target']): void {
    s.confirmed = false;
    s.byData = false;
    s.target = target;
    if (!target) s.since = this.probeSeq;
  }

  /** Everything is unconfirmed, and no probe already sent can confirm it. */
  private doubt(): void {
    for (const name of SCOPES) this.unconfirm(this.scopes[name]);
    this.outstanding = undefined;
    this.answered = false;
  }
}
