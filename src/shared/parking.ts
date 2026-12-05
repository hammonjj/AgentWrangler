/**
 * Parking (#210, `docs/plans/triage-inbox.md` §2 D4, §3): the Inbox shows the working set, not
 * history. A session is parked when it is reviewed, idle, not working and not asking, either
 * because it has been idle for `inbox.parkAfterMinutes` (auto) or because the person parked it
 * (*Park*, or *Park everything reviewed*). Parking is a view state: no process stops, and
 * `aw status` still lists a parked session as live.
 *
 * A parked session comes back by itself when it turns busy, asks, or finishes a new turn
 * (the wake rules). Manual parks are persisted with the read state (`ReadEntry.parked`).
 *
 * Which group a session is in stays `inboxGroupOf`'s call (`shared/inbox.ts`); this file holds
 * the rules around it: what may be parked, what wakes a park, and what a park record says.
 *
 * Pure: no Node and no DOM.
 */
import { hasOpenAsk, inboxGroupOf, turnEndedAt, type InboxGroup, type InboxSession } from './inbox';
import type { ReadView } from './readState';

/**
 * Why a session was parked or unparked, as `session.parked` / `session.unparked` name it (§8.2).
 *
 * - `auto`: the idle rule (`inbox.parkAfterMinutes`). On `session.unparked`, the rule stopped
 *   holding with no activity from the session: the setting was raised or set to 0.
 * - `manual`: the person's *Park* / *Unpark* (or another read action, such as *Mark unread* or
 *   *Snooze*, that took it out of Parked).
 * - `sweep`: *Park everything reviewed*.
 * - `woke`: the session turned busy, asked, or finished a new turn.
 */
export type ParkBy = 'auto' | 'manual' | 'sweep' | 'woke';

/**
 * What a park action did. `gone`: no live session by that key. `unchanged`: it already was.
 * `refused`: it is working, asking, paused or archived, so there is nothing to put away.
 */
export type ParkOutcome = 'applied' | 'unchanged' | 'gone' | 'refused';

/** What the park rules read off a session. */
export type ParkSession = InboxSession;

/**
 * Whether the person may park this session by hand: a live, finished turn (`waiting`/`done`),
 * not paused, not archived, with no ask open. Read state does not matter: parking an unread
 * session marks it reviewed too.
 */
export function canPark(s: ParkSession): boolean {
  if (s.archived || s.paused) return false;
  if (hasOpenAsk(s)) return false;
  return s.status === 'waiting' || s.status === 'done';
}

/** What *Park everything reviewed* takes: reviewed rows still in *Your turn* (W7). */
export function sweepable(s: ParkSession, read: ReadView, now: number, parkAfterMinutes: number): boolean {
  return read.read === 'reviewed' && !read.parked && inboxGroupOf(s, read, now, { parkAfterMinutes }) === 'turn';
}

/**
 * A manual park ends: the session is working, asking, or finished a new turn (a new turn also
 * sets `unread`, which takes it out of Parked on its own; this is the flag's half).
 */
export function wakesPark(s: Pick<ParkSession, 'status' | 'pendingQuestion' | 'pendingPlan'>): boolean {
  return s.status === 'busy' || s.status === 'stuck' || hasOpenAsk(s);
}

/**
 * When the idle rule will park this session, if it is heading that way: a reviewed finished
 * turn that is not parked yet. Undefined when it never will on time alone (`0` never parks).
 */
export function autoParkAt(s: ParkSession, read: ReadView, parkAfterMinutes: number): number | undefined {
  if (parkAfterMinutes <= 0 || read.read !== 'reviewed' || read.parked) return undefined;
  if (s.archived || s.paused || hasOpenAsk(s)) return undefined;
  if (s.status !== 'waiting' && s.status !== 'done') return undefined;
  return turnEndedAt(s) + parkAfterMinutes * 60_000;
}

/**
 * The `by` of a `session.unparked` record: where the session went decides it, and `hint` says
 * what moved it when that alone does not (`manual` for a person's action, `woke` for the
 * session's own activity). Back in *Your turn* still reviewed means the idle rule let go of it
 * (the setting changed): `auto`. Undefined: no record (archived or ended: their own records
 * cover that).
 */
export function unparkedBy(group: InboxGroup | undefined, read: ReadView, hint: 'manual' | 'woke'): ParkBy | undefined {
  if (group === undefined || group === 'ended') return undefined;
  if (group === 'turn' && read.read === 'reviewed' && hint === 'woke') return 'auto';
  return hint;
}

/** How long the session had been idle: since its last turn ended (or its last activity). */
export function idleMsOf(s: Pick<ParkSession, 'lastActivityAt' | 'turnDigest'>, now: number): number {
  return Math.max(0, Math.round(now - turnEndedAt(s)));
}
