/**
 * Work items (#238; `docs/plans/project-workspaces.md`): the lightweight record
 * of what a durable agent was asked to get done and who is doing it. Not a
 * mission: no plan, no routing, no ceremony, and nothing from
 * `src/orchestration`.
 *
 * The states are separate axes, on purpose. A worker finishing a turn is not
 * the work being done; the work being done is not verified; verified is not
 * merged; merged is not closed. `workEvents.ts` is the only thing that moves
 * them.
 *
 * The daemon owns every record: it alone writes, and it decides who the actor
 * of a change is from where the request came from, never from what it says.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import type { SessionProvider } from './harness';
import { parseProjectRef, projectId, type ProjectRef } from './projects';
import { stableId } from './stableId';

/** Whether the assignment is still an obligation. Only its owner or the user says it is complete. */
export const WORK_STATES = ['planned', 'active', 'completed', 'failed', 'cancelled'] as const;
export type WorkState = (typeof WORK_STATES)[number];

/**
 * What one worker's process is doing. `idle`: a turn ended, nothing more is
 * claimed. `reported`: the worker itself said it finished — a claim, not proof.
 */
export const WORKER_EXECUTIONS = ['launching', 'running', 'idle', 'blocked', 'rate-limited', 'reported', 'failed', 'stopped'] as const;
export type WorkerExecution = (typeof WORKER_EXECUTIONS)[number];

/** Executions that may still change files. */
export const BUSY_EXECUTIONS: ReadonlySet<WorkerExecution> = new Set<WorkerExecution>(['launching', 'running', 'blocked', 'rate-limited']);

/** How much to believe a worker's execution. Losing sight of a worker is not the worker failing. */
export const CERTAINTIES = ['exact', 'estimated', 'unknown'] as const;
export type Certainty = (typeof CERTAINTIES)[number];

export const VERIFICATIONS = ['unverified', 'verified', 'rejected'] as const;
export type VerificationState = (typeof VERIFICATIONS)[number];

/** `none`: nothing to merge (no branch). Only the daemon, from git, says `merged`. */
export const INTEGRATIONS = ['none', 'pending', 'merged', 'discarded'] as const;
export type Integration = (typeof INTEGRATIONS)[number];

export type Disposition = 'accepted' | 'abandoned';

/** The key is `status`: a guard test reads the other spelling, with this value, as closing a GitHub issue. */
export type Closeout = { status: 'open' } | { status: 'closed'; disposition: Disposition; at: number };

/** `permission`, `question` and `plan` mirror a worker's prompt and are answered only through `app/approvals.ts`. */
export const ASK_KINDS = ['permission', 'question', 'plan'] as const;
export type AskKind = (typeof ASK_KINDS)[number];
export const DECISION_KINDS = [...ASK_KINDS, 'review', 'merge'] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];

export interface HumanDecision {
  id: string;
  kind: DecisionKind;
  state: 'open' | 'answered' | 'withdrawn';
  /** The provider's prompt id, for a mirrored ask: what the answer must still match. */
  requestId?: string;
  workerId?: string;
  summary?: string;
  at: number;
}

/** Who says so. Set from the actor, never by the sender. */
export const EVIDENCE_SOURCES = ['worker-report', 'agent-review', 'daemon-observed', 'user'] as const;
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];
export const EVIDENCE_KINDS = ['check', 'diff', 'report', 'note'] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export interface Evidence {
  id: string;
  source: EvidenceSource;
  kind: EvidenceKind;
  result: 'passed' | 'failed' | 'none';
  summary: string;
  commit?: string;
  workerId?: string;
  at: number;
}

/**
 * One attempt by one worker, written **before** its worktree or process exists.
 * `workerId` is its identity for good; the session id is only the latest one (a
 * resume or a compaction gives Claude a new one). A retry is another worker.
 * The record outlives `aw child done`: it is the worker's history.
 */
export interface Worker {
  workerId: string;
  /** The idempotency key of the spawn: the same request twice is one worker. */
  spawnKey: string;
  /** The child conversation it is (#198). Its slug can be reused after `done`; `workerId` cannot. */
  childId?: string;
  attempt: number;
  retryOf?: string;
  provider: SessionProvider;
  sessionId?: string;
  repo?: string;
  worktree?: string;
  branch?: string;
  /** The commit the branch was cut from: a branch still at it has nothing to merge, not a merge. */
  baseCommit?: string;
  execution: WorkerExecution;
  certainty: Certainty;
  integration: Integration;
  /**
   * How far into the transcript or rollout the lifecycle has been read (a
   * message or turn id, opaque here). Turn-end callbacks are lost across a
   * daemon restart, so reconcile reads from here.
   */
  watermark?: string;
  /** When it last reported itself finished; `execution` says `reported` once that turn ends. */
  reportedAt?: number;
  /** Source time of the newest signal applied to each axis; older ones are stale. */
  executionAt: number;
  certaintyAt: number;
  integrationAt: number;
  sessionAt: number;
}

export interface Verification {
  state: VerificationState;
  at?: number;
  /** The non-worker evidence a `verified` rests on. */
  evidenceIds?: string[];
}

export interface WorkItem {
  id: string;
  /** Recorded at creation and never re-derived from a session's folder. */
  projectId: string;
  project: ProjectRef;
  /** The durable agent responsible. A Global agent may own work in any project. */
  ownerAgentId: string;
  title?: string;
  objective: string;
  criteria: string[];
  /** Filed by the daemon for a spawn that named no work item. */
  implicit?: boolean;
  state: WorkState;
  workers: Worker[];
  verification: Verification;
  closeout: Closeout;
  decisions: HumanDecision[];
  evidence: Evidence[];
  /** When a worker last started a turn: older evidence no longer describes the work. */
  changedAt: number;
  createdAt: number;
  updatedAt: number;
  /** Counts applied events. An owner command may name the version it saw. */
  version: number;
  /** Ids of events already applied, newest last, bounded. */
  appliedEventIds: string[];
}

export const MAX_WORK_TITLE = 120;
export const MAX_WORK_OBJECTIVE = 4000;
export const MAX_WORK_CRITERIA = 20;
export const MAX_WORK_CRITERION = 500;
export const MAX_WORK_SUMMARY = 2000;
export const MAX_WORKERS = 50;
export const MAX_EVIDENCE = 100;
export const MAX_DECIDED_KEPT = 50;
export const MAX_APPLIED_EVENT_IDS = 500;
export const MAX_CLOSED_ITEMS = 200;

/** One id per creation intent, so an ambiguous `create` sent twice makes one item. */
export function workItemId(ownerAgentId: string, createKey: string): string {
  return stableId('w', ownerAgentId, createKey);
}

export function workerId(workId: string, spawnKey: string): string {
  return stableId('wk', workId, spawnKey);
}

export interface NewWorkItem {
  id: string;
  ownerAgentId: string;
  project: ProjectRef;
  title?: string;
  objective: string;
  criteria?: readonly string[];
  implicit?: boolean;
}

/** Check and tidy what `create` sent. */
export function createWorkItem(input: NewWorkItem, now: number): { value: WorkItem } | { error: string } {
  const objective = input.objective.trim();
  if (!input.id || !input.ownerAgentId) return { error: 'A work item needs an id and an owning agent.' };
  if (!objective) return { error: 'Say what the work is.' };
  if (objective.length > MAX_WORK_OBJECTIVE) return { error: `Keep the objective to ${MAX_WORK_OBJECTIVE} characters or fewer.` };
  const criteria = (input.criteria ?? []).map((c) => c.trim()).filter(Boolean);
  if (criteria.length > MAX_WORK_CRITERIA || criteria.some((c) => c.length > MAX_WORK_CRITERION)) {
    return { error: `Keep it to ${MAX_WORK_CRITERIA} criteria of ${MAX_WORK_CRITERION} characters each.` };
  }
  const title = input.title?.trim().slice(0, MAX_WORK_TITLE);
  return {
    value: {
      id: input.id,
      projectId: projectId(input.project),
      project: input.project,
      ownerAgentId: input.ownerAgentId,
      ...(title ? { title } : {}),
      objective,
      criteria,
      ...(input.implicit ? { implicit: true } : {}),
      state: 'planned',
      workers: [],
      verification: { state: 'unverified' },
      closeout: { status: 'open' },
      decisions: [],
      evidence: [],
      changedAt: now,
      createdAt: now,
      updatedAt: now,
      version: 0,
      appliedEventIds: [],
    },
  };
}

/** The item's integration, from its workers': anything unmerged keeps it `pending`. */
export function integrationOf(item: Pick<WorkItem, 'workers'>): Integration {
  const has = (i: Integration) => item.workers.some((w) => w.integration === i);
  return has('pending') ? 'pending' : has('merged') ? 'merged' : has('discarded') ? 'discarded' : 'none';
}

/** Drop the oldest closed items over the cap. An item still open is never dropped. */
export function pruneWorkItems(items: readonly WorkItem[], maxClosed = MAX_CLOSED_ITEMS): WorkItem[] {
  const closed = items.filter((i) => i.closeout.status === 'closed').sort((a, b) => b.updatedAt - a.updatedAt);
  const dropped = new Set(closed.slice(maxClosed));
  return items.filter((i) => !dropped.has(i));
}

// ---- stored records ----

type Raw = Record<string, unknown>;
const obj = (v: unknown): Raw | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : undefined);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | undefined => (list.includes(v as T) ? (v as T) : undefined);
const opt = <K extends string>(key: K, v: string | undefined) => (v === undefined ? {} : ({ [key]: v } as Record<K, string>));
const unique = <T>(list: (T | undefined)[], key: (t: T) => string): T[] => {
  const seen = new Set<string>();
  return list.filter((t): t is T => t !== undefined && !seen.has(key(t)) && !!seen.add(key(t)));
};

function parseWorker(raw: unknown): Worker | undefined {
  const w = obj(raw);
  const id = str(w?.workerId);
  const provider = oneOf(['claude', 'codex'] as const, w?.provider);
  if (!w || !id || !provider) return undefined;
  const execution = oneOf(WORKER_EXECUTIONS, w.execution);
  const branch = str(w.branch);
  return {
    workerId: id,
    spawnKey: str(w.spawnKey) ?? id,
    ...opt('childId', str(w.childId)),
    attempt: num(w.attempt) || 1,
    ...opt('retryOf', str(w.retryOf)),
    provider,
    ...opt('sessionId', str(w.sessionId)),
    ...opt('repo', str(w.repo)),
    ...opt('worktree', str(w.worktree)),
    ...opt('branch', branch),
    ...opt('baseCommit', str(w.baseCommit)),
    // A state this build does not know is one it cannot vouch for.
    execution: execution ?? 'idle',
    certainty: execution ? (oneOf(CERTAINTIES, w.certainty) ?? 'unknown') : 'unknown',
    integration: oneOf(INTEGRATIONS, w.integration) ?? (branch ? 'pending' : 'none'),
    ...opt('watermark', str(w.watermark)),
    ...(typeof w.reportedAt === 'number' ? { reportedAt: w.reportedAt } : {}),
    executionAt: num(w.executionAt),
    certaintyAt: num(w.certaintyAt),
    integrationAt: num(w.integrationAt),
    sessionAt: num(w.sessionAt),
  };
}

function parseDecision(raw: unknown): HumanDecision | undefined {
  const d = obj(raw);
  const id = str(d?.id);
  const kind = oneOf(DECISION_KINDS, d?.kind);
  const state = oneOf(['open', 'answered', 'withdrawn'] as const, d?.state);
  if (!d || !id || !kind || !state) return undefined;
  return { id, kind, state, ...opt('requestId', str(d.requestId)), ...opt('workerId', str(d.workerId)), ...opt('summary', str(d.summary)), at: num(d.at) };
}

function parseEvidence(raw: unknown): Evidence | undefined {
  const e = obj(raw);
  const id = str(e?.id);
  const source = oneOf(EVIDENCE_SOURCES, e?.source);
  const kind = oneOf(EVIDENCE_KINDS, e?.kind);
  if (!e || !id || !source || !kind) return undefined;
  return {
    id,
    source,
    kind,
    result: oneOf(['passed', 'failed', 'none'] as const, e.result) ?? 'none',
    summary: str(e.summary)?.slice(0, MAX_WORK_SUMMARY) ?? '',
    ...opt('commit', str(e.commit)),
    ...opt('workerId', str(e.workerId)),
    at: num(e.at),
  };
}

function parseCloseout(raw: unknown): Closeout {
  const c = obj(raw);
  const disposition = oneOf(['accepted', 'abandoned'] as const, c?.disposition);
  return c?.status === 'closed' && disposition ? { status: 'closed', disposition, at: num(c.at) } : { status: 'open' };
}

/**
 * Work items as stored, read tolerantly: a record with no id, owner, project or
 * objective is dropped; a bad part of a good one is dropped or read as the less
 * certain value. An unreadable state stays `active`, so no obligation is lost.
 */
export function parseStoredWorkItems(raw: unknown): WorkItem[] {
  return unique(
    arr(raw).map((item): WorkItem | undefined => {
      const r = obj(item);
      const id = str(r?.id);
      const ownerAgentId = str(r?.ownerAgentId);
      const project = parseProjectRef(r?.project);
      const objective = str(r?.objective);
      if (!r || !id || !ownerAgentId || !project || !objective) return undefined;
      const evidence = unique(arr(r.evidence).map(parseEvidence), (e) => e.id);
      const verification = obj(r.verification);
      const state = oneOf(VERIFICATIONS, verification?.state) ?? 'unverified';
      const evidenceIds = arr(verification?.evidenceIds).filter((e): e is string => typeof e === 'string');
      const backed = evidence.some((e) => evidenceIds.includes(e.id) && e.source !== 'worker-report' && e.result === 'passed');
      return {
        id,
        projectId: str(r.projectId) ?? projectId(project),
        project,
        ownerAgentId,
        ...opt('title', str(r.title)),
        objective,
        criteria: arr(r.criteria).filter((c): c is string => typeof c === 'string' && c.length > 0).slice(0, MAX_WORK_CRITERIA),
        ...(r.implicit === true ? { implicit: true } : {}),
        state: oneOf(WORK_STATES, r.state) ?? 'active',
        workers: unique(arr(r.workers).map(parseWorker), (w) => w.workerId),
        // A `verified` nothing but the worker backs is not one.
        verification: state === 'verified' && !backed ? { state: 'unverified' } : { state, ...(verification?.at !== undefined ? { at: num(verification.at) } : {}), ...(evidenceIds.length ? { evidenceIds } : {}) },
        closeout: parseCloseout(r.closeout),
        decisions: unique(arr(r.decisions).map(parseDecision), (d) => d.id),
        evidence,
        changedAt: num(r.changedAt),
        createdAt: num(r.createdAt),
        updatedAt: num(r.updatedAt),
        version: num(r.version),
        appliedEventIds: arr(r.appliedEventIds).filter((e): e is string => typeof e === 'string').slice(-MAX_APPLIED_EVENT_IDS),
      };
    }),
    (i) => i.id,
  );
}
