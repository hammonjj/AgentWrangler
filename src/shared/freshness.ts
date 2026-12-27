/**
 * What a client may say about how current its data is (#241;
 * `docs/plans/project-workspaces.md` §8). The states, how two stamps compare,
 * what the indicator says, and which messages need current state.
 *
 * "Current" is about the daemon's view reaching this page. It says nothing
 * about how certain that view is: an estimated provider status stays estimated.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import type { SyncStamp } from './sync';

/**
 * `loading`: nothing to show yet. `validating`: shown, not confirmed. `unavailable`: the rest is
 * current, but the conversation on screen no longer exists.
 */
export type FreshState = 'loading' | 'validating' | 'live' | 'offline' | 'unavailable';

/**
 * What a page can hold a confirmed or unconfirmed copy of. `priority` is the part of the table
 * that arrives first (#246): live rows, projects and attention. It carries the table's revision,
 * and is current no later than `sessions`, which is all of it.
 */
export type FreshScope = 'priority' | 'sessions' | 'conversation';

export interface FreshView {
  state: FreshState;
  /** When what is on screen was last confirmed current, on this device's clock. Absent: never. */
  confirmedAt?: number;
}

/**
 * Whether state stamped `incoming` may replace state stamped `applied`: another
 * epoch always does (the daemon restarted), and within one only a revision that
 * is not older. Equal is the same state again; a gap is normal, since each
 * snapshot is whole.
 */
export function supersedes(applied: SyncStamp | undefined, incoming: SyncStamp): boolean {
  return !applied || applied.epoch !== incoming.epoch || incoming.revision >= applied.revision;
}

/** How long ago, coarsely. A clock that stepped backwards reads as now. */
export function ageLabel(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 10) return 'just now';
  if (s < 60) return `${s - (s % 5)} s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

const STATE_WORDS: Record<FreshState, string> = { loading: 'Loading…', validating: 'Checking…', live: 'Live', offline: 'Offline', unavailable: 'Conversation gone' };

/** The indicator's words. Short: it has to fit a phone's width. */
export function freshnessLabel(view: FreshView, now: number): { state: string; age: string } {
  const age = view.state === 'live' || view.confirmedAt === undefined ? '' : `confirmed ${ageLabel(now - view.confirmedAt)}`;
  return { state: STATE_WORDS[view.state], age };
}

/** A row action that answers an ask or ends or stops a live agent: its row is in the priority part. */
const GUARDED_LIVE_ACTIONS: readonly string[] = ['allow', 'deny', 'always', 'close', 'dismiss', 'pause', 'unpause'];
/** A row action on an ended row, which arrives with the rest of the table. */
const GUARDED_ENDED_ACTIONS: readonly string[] = ['resume', 'resumeHere'];

/**
 * The state a pane message must be acting on current knowledge of, or undefined
 * for one that is safe from an old view (reading, drafts, view state, sending a
 * message). Approvals and anything destructive. The daemon still revalidates
 * every one (`approvals.ts`, first answer wins): this only keeps a page from
 * offering as current what it cannot know is.
 */
export function guardedScope(pane: unknown, body: unknown): FreshScope | undefined {
  const m = (body && typeof body === 'object' ? body : {}) as { type?: unknown; action?: unknown };
  const action = typeof m.action === 'string' ? m.action : '';
  if (pane === 'dashboard') {
    if (m.type === 'action') return GUARDED_LIVE_ACTIONS.includes(action) ? 'priority' : GUARDED_ENDED_ACTIONS.includes(action) ? 'sessions' : undefined;
    // Every worker action (#252), a message too: it was chosen from what the panel showed.
    if (m.type === 'answerQuestion' || m.type === 'pauseAll' || m.type === 'workAction') return 'priority';
    return m.type === 'mission' || m.type === 'deleteAgent' ? 'sessions' : undefined;
  }
  if (pane !== 'conversation') return undefined;
  switch (m.type) {
    case 'decide':
    case 'answer':
    case 'plan':
    case 'interrupt':
    case 'adopt':
    case 'release':
    case 'setPermissionMode':
    case 'proposalDecision':
      return 'conversation';
    case 'delegationAction':
      return action === 'open-mission' ? undefined : 'conversation';
    case 'taskAction':
      return action === 'show-session' || action === 'open-diff' ? undefined : 'conversation';
    default:
      return undefined;
  }
}
