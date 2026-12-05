/**
 * What needs you, as one number (#144; triage inbox S2 #204, `docs/plans/triage-inbox.md` D1):
 * the count in the tab title, the badge on the favicon, `aw status`, and (S3) the Inbox nav badge
 * and the phone's bottom bar. Pure, so the wording and the rule are tested.
 */

import { isSnoozedAsk, type ReadState } from './readState';
import type { SessionStatus } from './model';

/** What the count reads off a session: the wire model (`AgentSession`) satisfies it. */
export interface AttentionRow {
  status: SessionStatus;
  archived?: boolean;
  read?: ReadState;
  snoozeUntil?: number;
  /** The requestId of the question or plan snoozed from its row (W8). */
  snoozedAsk?: string;
  /** Paused (`AgentSession.paused`): in Running, so its finished turn is not counted (§3). */
  paused?: boolean;
  /** A runner-held question or plan (its requestId is matched against `snoozedAsk`). */
  pendingQuestion?: { requestId: string };
  pendingPlan?: { requestId: string };
}

/** D1's count, split: asks (a permission, question or plan) and unread finished turns. */
export interface AttentionParts {
  asks: number;
  turns: number;
  missions: number;
  total: number;
}

/**
 * The v1 count (#144), kept because `load.sample.attention` must keep meaning it (§8.1):
 * sessions blocked on a prompt or `waiting` (archived ones excluded), plus mission attention.
 * Leaves out Done and ignores read state. Not what the badge shows any more.
 */
export function attentionV1(sessions: readonly { status: SessionStatus; archived?: boolean }[], missionAttention = 0): number {
  const rows = sessions.filter((s) => !s.archived && (s.status === 'blocked' || s.status === 'waiting')).length;
  return rows + missionAttention;
}

/**
 * Unread finished work: `waiting` or `done` and not dealt with. A snooze whose time has passed
 * counts as unread already, so the count rises at `snoozeUntil` even before the daemon's own
 * timer turns it `unread`. A session with no read state (an older host) does not count, nor a
 * paused one: the Inbox shows it in *Running* (§3), so counting it would say 1 beside an empty
 * *Your turn*.
 */
export function isUnreadTurn(s: AttentionRow, now: number): boolean {
  if (s.status !== 'waiting' && s.status !== 'done') return false;
  if (s.paused) return false;
  if (s.read === 'unread') return true;
  return s.read === 'snoozed' && s.snoozeUntil !== undefined && s.snoozeUntil <= now;
}

/**
 * D1 in parts. Asks are blocked sessions (a pending permission, question or plan is always
 * `blocked`), whatever their read state, except a question or plan the person snoozed (W8).
 * Archived sessions never count.
 */
export function attentionParts(sessions: readonly AttentionRow[], missionAttention = 0, now = Date.now()): AttentionParts {
  let asks = 0;
  let turns = 0;
  for (const s of sessions) {
    if (s.archived) continue;
    if (s.status === 'blocked') {
      // A question or plan snoozed from its row (#207, W8) leaves the count until the snooze
      // ends, and only that ask: a new one (another requestId) counts.
      if (!isSnoozedAsk(s, s, now)) asks++;
    } else if (isUnreadTurn(s, now)) turns++;
  }
  return { asks, turns, missions: missionAttention, total: asks + turns + missionAttention };
}

/**
 * Agents that need you (D1): asks + unread `waiting`/`done` − snoozed − archived + the missions
 * the host counts as asking for you. The one number every surface shows.
 */
export function attentionTotal(sessions: readonly AttentionRow[], missionAttention = 0, now = Date.now()): number {
  return attentionParts(sessions, missionAttention, now).total;
}

/**
 * The Inbox nav badge and the phone's bottom bar (S3): the same number as the title. The shell
 * gets it from `onAttention` (`src/webview/common/shellBus.ts`); this is the badge's text for it.
 */
export function inboxBadgeText(count: number): string {
  return count > 0 ? String(count) : '';
}

/** `(2) Agents · Agent Wrangler`, or without the count when nothing needs you. */
export function tabTitle(routeTitle: string, count: number): string {
  return `${count > 0 ? `(${count}) ` : ''}${routeTitle} · Agent Wrangler`;
}

/** What the badge draws: the number, `9+` past nine, nothing at zero. */
export function badgeText(count: number): string {
  if (count <= 0) return '';
  return count > 9 ? '9+' : String(count);
}

/** `aw status`'s line: the same number as the tab, with what it is made of. */
export function attentionLine(p: AttentionParts): string {
  if (p.total === 0) return 'Nothing needs you.';
  const parts = [
    p.asks > 0 ? `${p.asks} ask${p.asks === 1 ? '' : 's'}` : '',
    p.turns > 0 ? `${p.turns} unread finished` : '',
    p.missions > 0 ? `${p.missions} mission${p.missions === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return `${p.total} need${p.total === 1 ? 's' : ''} you: ${parts.join(', ')}.`;
}
