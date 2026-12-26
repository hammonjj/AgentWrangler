/**
 * The revision envelope projections travel in (#238; used by #241, #244, #246;
 * `docs/plans/project-workspaces.md` §8). Types only: the freshness states a
 * client shows, and how it compares stamps, are #241's.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */

/**
 * `epoch`: a random id per daemon start, compared for equality only.
 * `revision`: rises with every change to the projection within an epoch.
 * Revisions of different epochs or scopes are not comparable.
 */
export interface SyncStamp {
  epoch: string;
  revision: number;
}

export type ProjectionScope = 'projects' | 'work' | 'approvals' | 'sessions';

/** A client's sync request: the newest stamp it has applied, per scope it wants (null: none). */
export type SyncHave = Partial<Record<ProjectionScope, SyncStamp | null>>;

/**
 * The daemon's answer for one scope. `observedAt` is the daemon's clock when it
 * confirmed this state, which is not when the message was sent or received.
 */
export type SyncReply<T> =
  | { kind: 'unchanged'; scope: ProjectionScope; stamp: SyncStamp; observedAt: number }
  | { kind: 'snapshot'; scope: ProjectionScope; stamp: SyncStamp; observedAt: number; data: T };
