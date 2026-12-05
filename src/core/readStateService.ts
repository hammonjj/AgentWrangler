/**
 * The daemon's read state (#203; `docs/plans/triage-inbox.md` §2 D2, §3): unread, reviewed or
 * snoozed for every live session, persisted in `state.json` and decorated onto the store, so a
 * laptop, a paired phone and `aw` all see one value.
 *
 * Transitions (the §3 table; the rules themselves are pure, in `shared/readState.ts`):
 *
 * | Event | `read` becomes | `by` |
 * |---|---|---|
 * | A turn ends in `waiting`/`done` (also while it was snoozed or reviewed) | `unread` | `auto` |
 * | A turn ended while the daemon was away (seen at the first sighting after a start) | `unread` | `auto` |
 * | Mark reviewed / unread / snooze (browser, `aw`) | as asked | `button`, `key`, `swipe` |
 * | A message sent from Agent Wrangler | `reviewed` | `reply` |
 * | A `UserPromptSubmit` from a terminal or editor | `reviewed` | `outside` |
 * | Close, archive | `reviewed` | `close`, `archive` |
 * | `snoozeUntil` passes (a timer, and checked again after a restart) | `unread` | `snooze-expired` |
 * | A snoozed session wakes (turns `busy`/`stuck`: its ask was answered, a reply went in) | `reviewed` | `auto` |
 * | First start on this build | `unread` / `reviewed` | `migration` |
 *
 * Asks and opening a conversation change nothing. Every change writes exactly one
 * `session.read` attention record; a no-op (reviewed → reviewed) writes none. A turn that ends
 * on an already unread session writes none either, but moves `unreadSince` (the digest's clock).
 * A snooze set while a question or plan is open stores its requestId (`snoozedAsk`): only that
 * ask is hidden (W8).
 *
 * Parking (#210, D4; the rules are pure, in `shared/parking.ts`). Which group a session is in
 * is `inboxGroupOf`'s call, so the idle rule (`inbox.parkAfterMinutes`) is a view state every
 * client computes for itself. The daemon notices it here, to log it once:
 *
 * | Event | Entry | Record |
 * |---|---|---|
 * | *Park* (browser, `aw park`) | `parked`, `parkedAt`; an unread or snoozed one is marked reviewed too | `session.parked {by: manual}` |
 * | *Park everything reviewed* | the same, for every reviewed row in *Your turn* | `session.parked {by: sweep}` each |
 * | The idle rule starts holding (seen at each list, and by a timer armed for the soonest one) | `parkedAt` | `session.parked {by: auto}` |
 * | The session turns busy or asks | `parked` cleared | `session.unparked {by: woke}` |
 * | A new turn ends | `unread`, `parked` cleared | `session.unparked {by: woke}` |
 * | *Unpark* (browser, `aw unpark`) | `unread`, `parked` cleared | `session.unparked {by: manual}` |
 * | *Mark unread*, *Snooze* on a parked session | as asked, `parked` cleared | `session.unparked {by: manual}` |
 * | The idle rule stops holding with no activity (the setting was raised or set to 0) | `parkedAt` cleared | `session.unparked {by: auto}` |
 * | Archived, ended | `parkedAt` cleared | none (their own records cover it) |
 *
 * `parkedAt` is persisted, so a park is logged once even across restarts: a session that
 * crossed the idle line while the daemon was down is logged at the first list after it starts.
 * `idleMs` on both records is how long the session had been idle since its last turn ended,
 * measured before whatever woke it. Parking stops no process.
 *
 * Entries are kept for live sessions only: one that has been ended or gone for
 * `PRUNE_AFTER_MS` is forgotten (a session resumed within that time keeps its state). A live
 * session with no entry is `reviewed`.
 *
 * No Node imports: storage, clock and timers come in, so a test drives all of it.
 */
import { Emitter, type Disposable, type Listener } from './events';
import type { KeyValueStorage } from './archive';
import type { AttentionClient } from '../shared/attention';
import type { AgentSession } from '../shared/model';
import {
  finishedWhileAway,
  migratedRead,
  openAskId,
  parseReadEntry,
  readViewOf,
  snoozeExpired,
  turnEnded,
  withRead,
  woke,
  type ReadBy,
  type ReadEntry,
  type ReadOutcome,
  type ReadState,
  type ReadView,
} from '../shared/readState';
import { inboxGroupOf, turnEndedAt } from '../shared/inbox';
import { autoParkAt, canPark, idleMsOf, sweepable, unparkedBy, wakesPark, type ParkBy, type ParkOutcome } from '../shared/parking';

export const READ_STATE_STORAGE_KEY = 'agentWrangler.readState';
const DOC_VERSION = 1;
/** Sessions found this soon after the first list were already there: the migration applies to them. */
export const READ_SETTLE_MS = 60_000;
/** An entry outlives its session's end by this long, so a quick resume keeps it. */
export const PRUNE_AFTER_MS = 10 * 60_000;
/** A `UserPromptSubmit` this soon after a send from Agent Wrangler is that send, not outside work. */
export const OWN_SEND_WINDOW_MS = 30_000;
/** Timers are re-armed at most this far ahead (setTimeout's limit is ~24.8 days). */
const MAX_TIMER_MS = 24 * 60 * 60_000;

interface StoredDoc {
  v: number;
  entries: Record<string, unknown>;
}

export interface ReadStateServiceOptions {
  storage: KeyValueStorage;
  /** One `session.read` record per transition (the attention recorder). */
  record?: (key: string, read: ReadState, by: ReadBy, extra: { client?: AttentionClient; snoozeMs?: number }) => void;
  /** One `session.parked` / `session.unparked` record per park and unpark (#210). */
  recordPark?: (key: string, kind: 'parked' | 'unparked', by: ParkBy, extra: { client?: AttentionClient; idleMs: number }) => void;
  now?: () => number;
  /** `inbox.parkAfterMinutes` in ms: the migration and the idle rule (#210). `0`: never. Default 120 minutes. */
  parkAfterMs?: () => number;
  setTimer?: (run: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  log?: (message: string) => void;
}

interface Seen {
  status: AgentSession['status'];
  archived: boolean;
  runnerOwned: boolean;
  sessionId: string;
}

export class ReadStateService implements Disposable {
  private readonly now: () => number;
  private entries = new Map<string, ReadEntry>();
  /** No document on disk at start: this is the first start on this build. */
  private migrating: boolean;
  private firstObservedAt?: number;
  private seen = new Map<string, Seen>();
  /** When each entry's session was first seen ended or gone, for pruning. */
  private goneSince = new Map<string, number>();
  private lastSentAt = new Map<string, number>();
  /** The live sessions at the last list, for the park rules (#210) and the park timer. */
  private live = new Map<string, AgentSession>();
  /** When each live session's last turn ended, as of the last park check: an unpark's `idleMs` is measured from it. */
  private idleFrom = new Map<string, number>();
  private emitter = new Emitter<void>();
  private timer: unknown;
  private timerAt?: number;
  private dirty = false;
  private changed = false;

  constructor(private readonly opts: ReadStateServiceOptions) {
    this.now = opts.now ?? (() => Date.now());
    const doc = opts.storage.get<StoredDoc | undefined>(READ_STATE_STORAGE_KEY, undefined);
    this.migrating = !doc || typeof doc !== 'object';
    if (doc && typeof doc === 'object' && doc.entries && typeof doc.entries === 'object') {
      for (const [key, value] of Object.entries(doc.entries)) {
        const e = parseReadEntry(value);
        if (e) this.entries.set(key, e);
      }
    }
    this.armTimer();
  }

  readonly onDidChange = (listener: Listener<void>): Disposable => this.emitter.event(listener);

  /** What the wire model shows for a live session: its entry, or `reviewed` when it has none. */
  view(key: string): ReadView {
    const e = this.entries.get(key);
    return e ? readViewOf(e) : { read: 'reviewed' };
  }

  /** The persisted entry, if any (tests, and S8's park flag). */
  entry(key: string): ReadEntry | undefined {
    return this.entries.get(key);
  }

  /**
   * The decorated session list changed (archive applied, so an archive is seen). The first
   * call starts the settle window in which the migration, and the "finished while away"
   * check, apply.
   */
  observe(sessions: readonly AgentSession[]): void {
    const at = this.now();
    this.firstObservedAt ??= at;
    const settling = at < this.firstObservedAt + READ_SETTLE_MS;
    const live = new Set<string>();
    for (const s of sessions) {
      const prev = this.seen.get(s.key);
      this.seen.set(s.key, { status: s.status, archived: s.archived === true, runnerOwned: s.runnerOwned === true, sessionId: s.sessionId });
      if (s.status === 'ended') continue;
      live.add(s.key);
      this.goneSince.delete(s.key);
      const entry = this.entries.get(s.key);
      if (!entry) {
        if (this.migrating && settling) {
          this.change(s.key, migratedRead(s, at, this.parkAfterMs()), 'migration', { at });
        } else {
          // New since: reviewed until its first turn ends. Stored so a restart has its `at`.
          this.entries.set(s.key, withRead(undefined, 'reviewed', at));
          this.dirty = true;
        }
        continue;
      }
      // A park by hand ends when the session works or asks (#210, W9). A new turn ending
      // clears it below, with the change to unread.
      if (entry.parked && wakesPark(s)) {
        const { parked: _p, ...rest } = entry;
        this.entries.set(s.key, rest);
        this.dirty = true;
        this.changed = true;
      }
      if (snoozeExpired(entry, at)) {
        this.change(s.key, 'unread', 'snooze-expired', { at });
        continue;
      }
      if (!prev) {
        // The first sighting since this daemon started: a turn may have ended while it was away.
        if (finishedWhileAway(entry, s)) this.change(s.key, 'unread', 'auto', { at });
        continue;
      }
      // A snooze is for the work as it stood: once the session works again (the snoozed ask
      // was answered, a reply went in) it is over. Reviewed, so the next turn end makes it
      // unread as usual and a new ask shows at once.
      if (entry.read === 'snoozed' && woke(prev.status, s.status)) {
        this.change(s.key, 'reviewed', 'auto', { at });
        continue;
      }
      if (turnEnded(prev.status, s.status)) {
        if (entry.read !== 'unread') this.change(s.key, 'unread', 'auto', { at });
        else {
          // Unread → unread writes no record, but the digest's clock restarts: new work.
          this.entries.set(s.key, { ...entry, unreadSince: at });
          this.dirty = true;
        }
        continue;
      }
      if (!prev.archived && s.archived === true) this.change(s.key, 'reviewed', 'archive', { at });
    }
    const listed = new Set(sessions.map((s) => s.key));
    for (const key of [...this.seen.keys()]) if (!listed.has(key)) this.seen.delete(key);
    this.live = new Map(sessions.filter((s) => s.status !== 'ended').map((s) => [s.key, s]));
    this.syncParks(at);
    if (!settling) {
      for (const key of [...this.entries.keys()]) {
        if (live.has(key)) continue;
        const since = this.goneSince.get(key);
        if (since === undefined) this.goneSince.set(key, at);
        else if (at - since >= PRUNE_AFTER_MS) {
          this.entries.delete(key);
          this.goneSince.delete(key);
          this.lastSentAt.delete(key);
          this.dirty = true;
        }
      }
      // The migration is over once the first list has settled, even with nothing live to migrate.
      if (this.migrating) {
        this.migrating = false;
        this.dirty = true;
      }
    }
    this.flush();
    // The idle line moves with every list (a fresh turn, a changed setting): keep the timer on it.
    this.armTimer();
  }

  /**
   * A person's action: mark reviewed, mark unread, or snooze until `until`. `gone`: no live
   * session by that key. `unchanged`: it already was (no record).
   */
  set(key: string, read: ReadState, by: ReadBy, opts: { until?: number; client?: AttentionClient } = {}): ReadOutcome {
    const s = this.seen.get(key);
    if (!s || s.status === 'ended') return 'gone';
    const at = this.now();
    if (read === 'snoozed' && (opts.until === undefined || opts.until <= at)) return 'unchanged';
    const cur = this.entries.get(key);
    const same = cur?.read === read && (read !== 'snoozed' || cur.snoozeUntil === opts.until);
    if (same || (!cur && read === 'reviewed')) return 'unchanged';
    // A snooze set while a question or plan is open is for that ask only (W8).
    const live = this.live.get(key);
    const ask = read === 'snoozed' && live ? openAskId(live) : undefined;
    this.change(key, read, by, { at, until: opts.until, ask, client: opts.client });
    // Mark unread or snooze on a parked session takes it out of Parked: the person's doing.
    this.syncParks(at, { key, client: opts.client });
    this.flush();
    return 'applied';
  }

  /**
   * Park by hand (#210): *Park* in the row menu, `aw park`. An unread or snoozed session is
   * marked reviewed too (`by` says how), since putting it away is dealing with it. A session
   * working, asking or paused is `refused`: it would come straight back.
   */
  park(key: string, by: ReadBy, opts: { client?: AttentionClient } = {}): ParkOutcome {
    const s = this.live.get(key);
    if (!s || this.seen.get(key)?.status === 'ended') return 'gone';
    if (!canPark(s)) return 'refused';
    const cur = this.entries.get(key);
    if (cur?.parked && cur.read === 'reviewed') return 'unchanged';
    const at = this.now();
    // No entry reads as reviewed already: no read record for that.
    if (cur && cur.read !== 'reviewed') this.change(key, 'reviewed', by, { at, client: opts.client });
    this.markParked(key, s, at, 'manual', opts.client);
    this.flush();
    return 'applied';
  }

  /**
   * *Park everything reviewed* (#210, W7): every reviewed session still in *Your turn*. Never
   * an unread, working or asking one. How many it parked.
   */
  parkReviewed(opts: { client?: AttentionClient } = {}): number {
    const at = this.now();
    const minutes = this.parkAfterMinutes();
    let n = 0;
    for (const [key, s] of this.live) {
      const e = this.entries.get(key);
      if (!e || !sweepable(s, readViewOf(e), at, minutes)) continue;
      this.markParked(key, s, at, 'sweep', opts.client);
      n++;
    }
    this.flush();
    return n;
  }

  /**
   * Unpark (#210): back to *Your turn*, marked unread so the idle rule does not park it again
   * at once. `unchanged` when it is not parked.
   */
  unpark(key: string, by: ReadBy, opts: { client?: AttentionClient } = {}): ParkOutcome {
    const s = this.live.get(key);
    if (!s || this.seen.get(key)?.status === 'ended') return 'gone';
    const at = this.now();
    const cur = this.entries.get(key);
    if (!cur || inboxGroupOf(s, readViewOf(cur), at, { parkAfterMinutes: this.parkAfterMinutes() }) !== 'parked') return 'unchanged';
    // Unread drops the hand-park flag (`change`), and the sync logs the unpark as the person's.
    this.change(key, 'unread', by, { at, client: opts.client });
    this.syncParks(at, { key, client: opts.client });
    this.flush();
    return 'applied';
  }

  /** In the Inbox's Parked group now, by hand or by the idle rule (`aw status`, #210). */
  isParked(s: AgentSession): boolean {
    if (s.status === 'ended') return false;
    return inboxGroupOf(s, this.view(s.key), this.now(), { parkAfterMinutes: this.parkAfterMinutes() }) === 'parked';
  }

  /** `inbox.parkAfterMinutes` changed: park or let go of what the new line says, now. */
  recheck(): void {
    this.syncParks(this.now());
    this.flush();
    this.armTimer();
  }

  /** A message went to the session from Agent Wrangler (any client): replying is reviewing. */
  noteSent(key: string, client?: AttentionClient): void {
    this.lastSentAt.set(key, this.now());
    const cur = this.entries.get(key);
    if (!cur || cur.read === 'reviewed' || this.seen.get(key)?.status === 'ended') return;
    this.change(key, 'reviewed', 'reply', { at: this.now(), client });
    this.flush();
  }

  /**
   * Claude Code reported a person's `UserPromptSubmit` (never a task notification, never a
   * backlog replay). One Agent Wrangler runs, or one it just sent, is its own send; anything
   * else was typed in a terminal or an editor (D8, W5).
   */
  promptSubmitted(provider: string, sessionId: string): void {
    const id = sessionId.toLowerCase();
    let key: string | undefined;
    for (const [k, s] of this.seen) {
      if (s.sessionId.toLowerCase() === id && k.startsWith(`${provider}:`)) {
        key = k;
        if (s.runnerOwned) return;
        break;
      }
    }
    if (!key) return;
    const at = this.now();
    if (at - (this.lastSentAt.get(key) ?? -Infinity) < OWN_SEND_WINDOW_MS) return;
    const cur = this.entries.get(key);
    if (!cur || cur.read === 'reviewed') return;
    this.change(key, 'reviewed', 'outside', { at });
    this.flush();
  }

  dispose(): void {
    this.stopTimer();
    this.emitter.dispose();
  }

  private parkAfterMs(): number {
    return this.opts.parkAfterMs?.() ?? 120 * 60_000;
  }

  private parkAfterMinutes(): number {
    return Math.max(0, this.parkAfterMs()) / 60_000;
  }

  /** Set the hand-park flag, and log the park unless the idle rule already had (its record stands). */
  private markParked(key: string, s: AgentSession, at: number, by: 'manual' | 'sweep', client?: AttentionClient): void {
    const e = this.entries.get(key) ?? withRead(undefined, 'reviewed', at);
    const logged = e.parkedAt !== undefined;
    this.entries.set(key, { ...e, parked: true, ...(logged ? {} : { parkedAt: at }) });
    this.dirty = true;
    this.changed = true;
    if (!logged) this.opts.recordPark?.(key, 'parked', by, { ...(client ? { client } : {}), idleMs: idleMsOf(s, at) });
  }

  /**
   * Log what moved into or out of Parked since the last check (#210). `inboxGroupOf` decides,
   * so the daemon's record and every client's view agree. `manual`: the session a person just
   * acted on, whose move out of Parked is theirs; any other move out is the session's own
   * (`woke`), or the idle rule letting go (`auto`, see `unparkedBy`).
   */
  private syncParks(at: number, manual?: { key: string; client?: AttentionClient }): void {
    const minutes = this.parkAfterMinutes();
    for (const [key, s] of this.live) {
      const hint = manual?.key === key ? 'manual' : 'woke';
      const client = hint === 'manual' ? manual?.client : undefined;
      const e = this.entries.get(key);
      if (!e) continue;
      const view = readViewOf(e);
      const group = inboxGroupOf(s, view, at, { parkAfterMinutes: minutes });
      if (group === 'parked' && e.parkedAt === undefined) {
        this.entries.set(key, { ...e, parkedAt: at });
        this.dirty = true;
        this.opts.recordPark?.(key, 'parked', e.parked ? 'manual' : 'auto', { idleMs: idleMsOf(s, at) });
      } else if (group !== 'parked' && e.parkedAt !== undefined) {
        const { parkedAt: _at, ...rest } = e;
        this.entries.set(key, rest);
        this.dirty = true;
        const by = unparkedBy(group, view, hint);
        const from = this.idleFrom.get(key) ?? turnEndedAt(s);
        if (by) this.opts.recordPark?.(key, 'unparked', by, { ...(client ? { client } : {}), idleMs: Math.max(0, Math.round(at - from)) });
      }
    }
    this.idleFrom = new Map([...this.live].map(([key, s]) => [key, turnEndedAt(s)]));
  }

  private change(key: string, read: ReadState, by: ReadBy, o: { at: number; until?: number; ask?: string; client?: AttentionClient }): void {
    const prev = this.entries.get(key);
    const next = withRead(prev, read, o.at, o.until, o.ask);
    // Unread or snoozed is back on the person's list: a park by hand does not outlive it (#210).
    if (read !== 'reviewed') delete next.parked;
    this.entries.set(key, next);
    this.dirty = true;
    this.changed = true;
    const snoozeMs = read === 'snoozed' && o.until !== undefined ? o.until - o.at : undefined;
    this.opts.record?.(key, read, by, { ...(o.client ? { client: o.client } : {}), ...(snoozeMs !== undefined ? { snoozeMs } : {}) });
  }

  private flush(): void {
    if (this.dirty) {
      this.dirty = false;
      const entries: Record<string, ReadEntry> = {};
      for (const [k, e] of this.entries) entries[k] = e;
      try {
        void this.opts.storage.update(READ_STATE_STORAGE_KEY, { v: DOC_VERSION, entries } satisfies StoredDoc);
      } catch (err) {
        this.opts.log?.(`read state: could not save: ${String(err)}`);
      }
      this.armTimer();
    }
    if (this.changed) {
      this.changed = false;
      this.emitter.fire();
    }
  }

  /**
   * One timer, for the soonest snooze still to end or the soonest session to cross the idle
   * line (#210). One already past is left to `observe` (after a restart, before the first
   * list, there is no session to wake yet), so the timer never spins on a time that has gone.
   */
  private armTimer(): void {
    const now = this.now();
    let soonest: number | undefined;
    for (const e of this.entries.values()) {
      const u = e.snoozeUntil;
      if (e.read === 'snoozed' && u !== undefined && u > now && (soonest === undefined || u < soonest)) soonest = u;
    }
    const minutes = this.parkAfterMinutes();
    for (const [key, s] of this.live) {
      const e = this.entries.get(key);
      const t = e && e.parkedAt === undefined ? autoParkAt(s, readViewOf(e), minutes) : undefined;
      if (t !== undefined && t > now && (soonest === undefined || t < soonest)) soonest = t;
    }
    if (soonest === this.timerAt && this.timer !== undefined) return;
    this.stopTimer();
    if (soonest === undefined) return;
    const set = this.opts.setTimer ?? ((run, ms) => setTimeout(run, ms).unref());
    this.timerAt = soonest;
    this.timer = set(() => {
      this.timer = undefined;
      this.timerAt = undefined;
      this.expireSnoozes();
    }, Math.min(MAX_TIMER_MS, Math.max(1, soonest - now)));
  }

  private stopTimer(): void {
    if (this.timer !== undefined) (this.opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>)))(this.timer);
    this.timer = undefined;
    this.timerAt = undefined;
  }

  /** Snoozes whose time came: back to unread, for live sessions (an ended one is pruned in time). */
  private expireSnoozes(): void {
    const at = this.now();
    for (const [key, e] of this.entries) {
      if (!snoozeExpired(e, at)) continue;
      const s = this.seen.get(key);
      if (!s || s.status === 'ended') continue;
      this.change(key, 'unread', 'snooze-expired', { at });
    }
    // Time alone parks a session that has sat reviewed past the idle line (#210).
    this.syncParks(at);
    this.flush();
    this.armTimer();
  }
}
