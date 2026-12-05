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
 * | First start on this build | `unread` / `reviewed` | `migration` |
 *
 * Asks and opening a conversation change nothing. Every change writes exactly one
 * `session.read` attention record; a no-op (reviewed → reviewed) writes none.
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
  parseReadEntry,
  readViewOf,
  snoozeExpired,
  turnEnded,
  withRead,
  type ReadBy,
  type ReadEntry,
  type ReadOutcome,
  type ReadState,
  type ReadView,
} from '../shared/readState';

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
  now?: () => number;
  /** `inbox.parkAfterMinutes` in ms, for the migration (S8 owns the setting). Default 120 minutes. */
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
      if (snoozeExpired(entry, at)) {
        this.change(s.key, 'unread', 'snooze-expired', { at });
        continue;
      }
      if (!prev) {
        // The first sighting since this daemon started: a turn may have ended while it was away.
        if (finishedWhileAway(entry, s)) this.change(s.key, 'unread', 'auto', { at });
        continue;
      }
      if (turnEnded(prev.status, s.status) && entry.read !== 'unread') {
        this.change(s.key, 'unread', 'auto', { at });
        continue;
      }
      if (!prev.archived && s.archived === true) this.change(s.key, 'reviewed', 'archive', { at });
    }
    const listed = new Set(sessions.map((s) => s.key));
    for (const key of [...this.seen.keys()]) if (!listed.has(key)) this.seen.delete(key);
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
    this.change(key, read, by, { at, until: opts.until, client: opts.client });
    this.flush();
    return 'applied';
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

  private change(key: string, read: ReadState, by: ReadBy, o: { at: number; until?: number; client?: AttentionClient }): void {
    const prev = this.entries.get(key);
    this.entries.set(key, withRead(prev, read, o.at, o.until));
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
   * One timer, for the soonest snooze still to end. One already past is left to `observe`
   * (after a restart, before the first list, there is no session to wake yet), so the timer
   * never spins on a time that has gone.
   */
  private armTimer(): void {
    const now = this.now();
    let soonest: number | undefined;
    for (const e of this.entries.values()) {
      const u = e.snoozeUntil;
      if (e.read === 'snoozed' && u !== undefined && u > now && (soonest === undefined || u < soonest)) soonest = u;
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
    this.flush();
    this.armTimer();
  }
}
