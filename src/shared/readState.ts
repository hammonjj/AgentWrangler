/**
 * Read state (#203, `docs/plans/triage-inbox.md` §2 D2, §3): whether the person has dealt with a
 * session's finished work. Owned by the daemon, persisted in `state.json`, and the same on every
 * client (laptop, phone, `aw`).
 *
 * - `unread`: a turn ended in `waiting` or `done` and nobody has reviewed it yet.
 * - `reviewed`: marked reviewed, replied to (here or in a terminal), closed or archived.
 * - `snoozed`: put off until `snoozeUntil`, when it comes back `unread`.
 *
 * Opening a conversation is a look, not a review: nothing here reacts to it.
 *
 * Pure: no Node and no DOM. The daemon's `ReadStateService` applies these rules; the Inbox
 * (S3), the attention count (S2), the handoff card (S6) and parking (S8) read the result.
 */
import type { SessionStatus } from './model';

export type ReadState = 'unread' | 'reviewed' | 'snoozed';

/**
 * What made the read state change, as the `session.read` attention record names it (§8.2).
 * `auto`: the daemon's own rule (a turn ended, or one ended while it was away).
 */
export type ReadBy =
  | 'button'
  | 'key'
  | 'swipe'
  | 'reply'
  | 'outside'
  | 'close'
  | 'archive'
  | 'snooze-expired'
  | 'migration'
  | 'auto';

/** What a read-state action did. `gone`: no live session by that key; `unchanged`: it already was. */
export type ReadOutcome = 'applied' | 'unchanged' | 'gone';

export const READ_STATES: readonly ReadState[] = ['unread', 'reviewed', 'snoozed'];
/** The `by` a client may claim for its own action. The rest are the daemon's to say. */
export const CLIENT_READ_BYS: readonly ReadBy[] = ['button', 'key', 'swipe'];

/**
 * One session's persisted entry. `at` is when `read` last changed (ms epoch): the restart rule
 * compares it with the session's last activity.
 *
 * `parked` is a park by hand (#210, D4: *Park* or *Park everything reviewed*), carried through
 * every transition here; the daemon clears it when the session wakes or comes back unread.
 * `parkedAt` is when the daemon logged the session as parked (any cause, the idle rule
 * included), so a park is recorded once, across restarts, and its unpark too.
 */
export interface ReadEntry {
  read: ReadState;
  at: number;
  /** ms epoch; only with `read: 'snoozed'`. */
  snoozeUntil?: number;
  /**
   * The ask (`pendingQuestion`/`pendingPlan` requestId) that was open when the snooze was set:
   * only that ask is hidden by the snooze (W8). Only with `read: 'snoozed'`.
   */
  snoozedAsk?: string;
  /**
   * When the latest unread turn ended, if a turn ended again while already unread (no record is
   * written for unread → unread, so `at` stays). The digest's "unread since" reads it.
   */
  unreadSince?: number;
  parked?: true;
  /** ms epoch a `session.parked` record was written; cleared with the `session.unparked` one. */
  parkedAt?: number;
}

/** What the session wire model carries (`AgentSession.read`, `.snoozeUntil`, `.parked`). */
export interface ReadView {
  read: ReadState;
  snoozeUntil?: number;
  /** The requestId of the question or plan the snooze is for (W8); a different ask is not hidden. */
  snoozedAsk?: string;
  parked?: true;
}

/** The snooze choices every client offers (§3): an hour, three, or tomorrow at 9:00 local. */
export type SnoozeChoice = '1h' | '3h' | 'tomorrow';
export const SNOOZE_CHOICES: readonly SnoozeChoice[] = ['1h', '3h', 'tomorrow'];
/** The longest snooze accepted from a client. */
export const MAX_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

const HOUR = 60 * 60 * 1000;

/** When a snooze chosen `now` ends. `tomorrow`: 9:00 on the next local calendar day. */
export function snoozeUntilFor(choice: SnoozeChoice, now: number): number {
  if (choice === '1h') return now + HOUR;
  if (choice === '3h') return now + 3 * HOUR;
  const d = new Date(now);
  d.setDate(d.getDate() + 1);
  d.setHours(9, 0, 0, 0);
  return d.getTime();
}

export function parseSnoozeChoice(value: string | undefined): SnoozeChoice | undefined {
  if (value === undefined) return '1h';
  const v = value.trim().toLowerCase();
  return (SNOOZE_CHOICES as readonly string[]).includes(v) ? (v as SnoozeChoice) : undefined;
}

/** A snooze end a client sent, checked: in the future and at most `MAX_SNOOZE_MS` away. */
export function validSnoozeUntil(until: unknown, now: number): until is number {
  return typeof until === 'number' && Number.isFinite(until) && until > now && until - now <= MAX_SNOOZE_MS;
}

export function isReadState(value: unknown): value is ReadState {
  return typeof value === 'string' && (READ_STATES as readonly string[]).includes(value);
}

/** A `by` from a client, or `button` when it named none (or one only the daemon may use). */
export function clientReadBy(value: unknown): ReadBy {
  return typeof value === 'string' && (CLIENT_READ_BYS as readonly string[]).includes(value) ? (value as ReadBy) : 'button';
}

/** Idle statuses that are someone's turn: the ones a finished turn lands in. */
export function isYourTurn(status: SessionStatus): boolean {
  return status === 'waiting' || status === 'done';
}

/**
 * A turn finished between two readings: the session was working (or asking) and is now
 * `waiting` or `done`. `waiting` ↔ `done` is a reclassification, not a new turn, and a session
 * coming back from `ended` idle has done no new work.
 */
export function turnEnded(prev: SessionStatus, next: SessionStatus): boolean {
  return isYourTurn(next) && (prev === 'busy' || prev === 'stuck' || prev === 'blocked');
}

/**
 * The session started working again between two readings (`busy`/`stuck` from anything else):
 * an answered ask, a reply, an outside prompt. It ends a snooze, whose work is now moving.
 */
export function woke(prev: SessionStatus, next: SessionStatus): boolean {
  const running = (st: SessionStatus): boolean => st === 'busy' || st === 'stuck';
  return running(next) && !running(prev);
}

/** The open question's or plan's requestId (a runner holds it), if any. */
export function openAskId(s: { pendingQuestion?: { requestId: string }; pendingPlan?: { requestId: string } }): string | undefined {
  return s.pendingQuestion?.requestId ?? s.pendingPlan?.requestId;
}

/**
 * A question or plan snoozed from its row (#207, W8), so hidden from the count and kept out of
 * *Needs a decision* until the snooze ends. Only the very ask that was snoozed: a new question
 * or plan (another requestId) shows, and a permission prompt is never snoozed.
 */
export function isSnoozedAsk(
  s: { pendingQuestion?: { requestId: string }; pendingPlan?: { requestId: string } },
  read: { read?: ReadState; snoozeUntil?: number; snoozedAsk?: string },
  now: number,
): boolean {
  if (read.read !== 'snoozed' || read.snoozeUntil === undefined || read.snoozeUntil <= now) return false;
  const id = openAskId(s);
  return id !== undefined && read.snoozedAsk === id;
}

/** When the session's finished work became unread (the digest's clock); undefined unless unread. */
export function unreadSinceOf(e: ReadEntry | undefined): number | undefined {
  if (!e || e.read !== 'unread') return undefined;
  return e.unreadSince ?? e.at;
}

/** A snooze whose time has come. */
export function snoozeExpired(e: ReadEntry, now: number): boolean {
  return e.read === 'snoozed' && (e.snoozeUntil === undefined || e.snoozeUntil <= now);
}

/**
 * The read state a session starts with at the first start on this build (§3 migration): live
 * `waiting`/`done` sessions are unread, except those idle past `parkAfterMs`, which start
 * reviewed so they park instead of filling the first view. Everything else is reviewed.
 */
export function migratedRead(
  s: { status: SessionStatus; lastActivityAt: number },
  now: number,
  parkAfterMs: number,
): ReadState {
  if (!isYourTurn(s.status)) return 'reviewed';
  if (parkAfterMs > 0 && now - s.lastActivityAt >= parkAfterMs) return 'reviewed';
  return 'unread';
}

/**
 * Coming back after the daemon was away: a reviewed (or still snoozed) session that is now
 * someone's turn and has activity after its entry last changed finished a turn while nobody
 * watched, so it is unread. Unread stays unread.
 */
export function finishedWhileAway(e: ReadEntry, s: { status: SessionStatus; lastActivityAt: number }): boolean {
  if (e.read === 'unread' || !isYourTurn(s.status)) return false;
  // A second of slack: an entry written in the same instant as the last transcript write.
  return s.lastActivityAt > e.at + 1000;
}

/** The entry after a change to `read`, keeping what is not about `read` (the S8 park flag). */
export function withRead(e: ReadEntry | undefined, read: ReadState, at: number, snoozeUntil?: number, snoozedAsk?: string): ReadEntry {
  return {
    read,
    at,
    ...(read === 'snoozed' && snoozeUntil !== undefined ? { snoozeUntil } : {}),
    ...(read === 'snoozed' && snoozedAsk !== undefined ? { snoozedAsk } : {}),
    ...(e?.parked ? { parked: true as const } : {}),
    ...(e?.parkedAt !== undefined ? { parkedAt: e.parkedAt } : {}),
  };
}

/** The wire view of an entry. */
export function readViewOf(e: ReadEntry): ReadView {
  return {
    read: e.read,
    ...(e.read === 'snoozed' && e.snoozeUntil !== undefined ? { snoozeUntil: e.snoozeUntil } : {}),
    ...(e.read === 'snoozed' && e.snoozedAsk !== undefined ? { snoozedAsk: e.snoozedAsk } : {}),
    ...(e.parked ? { parked: true as const } : {}),
  };
}

/** A persisted entry off disk, checked. Anything malformed is dropped rather than trusted. */
export function parseReadEntry(value: unknown): ReadEntry | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  if (!isReadState(v.read) || typeof v.at !== 'number' || !Number.isFinite(v.at)) return undefined;
  const until = typeof v.snoozeUntil === 'number' && Number.isFinite(v.snoozeUntil) ? v.snoozeUntil : undefined;
  return {
    read: v.read,
    at: v.at,
    ...(v.read === 'snoozed' && until !== undefined ? { snoozeUntil: until } : {}),
    ...(v.read === 'snoozed' && typeof v.snoozedAsk === 'string' ? { snoozedAsk: v.snoozedAsk } : {}),
    ...(v.read === 'unread' && typeof v.unreadSince === 'number' && Number.isFinite(v.unreadSince) ? { unreadSince: v.unreadSince } : {}),
    ...(v.parked === true ? { parked: true as const } : {}),
    ...(typeof v.parkedAt === 'number' && Number.isFinite(v.parkedAt) ? { parkedAt: v.parkedAt } : {}),
  };
}
