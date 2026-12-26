/**
 * Steering, cancelling, retrying and closing out workers (#252): the wire shapes
 * the page, the control socket and `aw work` share. `docs/plans/
 * project-workspaces.md` §13.
 *
 * Three different "cancels", never one button:
 *
 * | What stops | How |
 * |---|---|
 * | the agent's reply in the project chat | the conversation's own interrupt; no worker is touched |
 * | one worker | `stop` |
 * | a whole objective | `cancel`: that work item's workers, no other |
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import type { WorkItemView } from './projectViews';
import type { Disposition, Evidence, VerificationState, WorkState } from './workItems';

/** One thing to do to a work item or one of its workers. */
export type WorkerActionSpec =
  /** A message to one worker; an idle one resumes. */
  | { action: 'send'; workerId: string; text: string }
  /** Stop one worker's process, mid-turn too. Its worktree and conversation stay. */
  | { action: 'stop'; workerId: string }
  /** Cancel the objective: stop its workers and take no new ones. Removes nothing. */
  | { action: 'cancel' }
  /** Another attempt at a worker, in a new worktree. */
  | { action: 'retry'; workerId: string; prompt?: string; provider?: 'claude' | 'codex' }
  /** Remove a finished worker's worktree. `discard` throws its uncommitted work away; an unmerged branch is kept. */
  | { action: 'done'; workerId: string; discard?: boolean }
  /** The owner's judgement and closeout: what `aw work update` changes. */
  | {
      action: 'update';
      state?: Exclude<WorkState, 'planned'>;
      verification?: VerificationState;
      close?: Disposition;
      evidence?: { summary: string; result: Evidence['result']; commit?: string; workerId?: string };
      /** A worker whose unmerged work is given up. Records it; removes nothing. */
      discard?: string;
      merged?: { workerId: string; commit: string };
    };

export type WorkerActionName = WorkerActionSpec['action'];
export const WORKER_ACTION_NAMES: readonly WorkerActionName[] = ['send', 'stop', 'cancel', 'retry', 'done', 'update'];

/** The work item's `version` the caller was looking at; a change since then refuses the action as `stale`. */
export interface WorkerActionGuard {
  expectedVersion?: number;
}

/** The longest message or retry prompt, as `aw child send` takes. */
export const MAX_ACTION_TEXT = 50_000;

const id = (v: unknown): string | undefined => (typeof v === 'string' && /^[\w-]{1,128}$/.test(v) ? v : undefined);
const text = (v: unknown, max = MAX_ACTION_TEXT): string | undefined => (typeof v === 'string' && v.trim().length > 0 && v.length <= max ? v : undefined);
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | undefined => (list.includes(v as T) ? (v as T) : undefined);

/** A request from a page or the socket, checked for shape. A field that is there and wrong is an error, never dropped. */
export function parseWorkerAction(raw: unknown): WorkerActionSpec | { error: string } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const action = oneOf(WORKER_ACTION_NAMES, r.action);
  if (!action) return { error: `action must be ${WORKER_ACTION_NAMES.join(', ')}` };
  if (action === 'cancel') return { action };
  if (action === 'update') {
    const bad: string[] = [];
    const opt = <T>(key: string, v: unknown, read: (v: unknown) => T | undefined): T | undefined => {
      if (v === undefined) return undefined;
      const out = read(v);
      if (out === undefined) bad.push(key);
      return out;
    };
    const state = opt('state', r.state, (v) => oneOf(['active', 'completed', 'failed', 'cancelled'] as const, v));
    const verification = opt('verification', r.verification, (v) => oneOf(['unverified', 'verified', 'rejected'] as const, v));
    const close = opt('close', r.close, (v) => oneOf(['accepted', 'abandoned'] as const, v));
    const discard = opt('discard', r.discard, id);
    const evidence = opt('evidence', r.evidence, (v) => {
      const e = v as Record<string, unknown> | null;
      const summary = text(e?.summary, 2000);
      const result = oneOf(['passed', 'failed', 'none'] as const, e?.result ?? 'none');
      if (!summary || !result) return undefined;
      const commit = id(e?.commit);
      const workerId = id(e?.workerId);
      return { summary, result, ...(commit ? { commit } : {}), ...(workerId ? { workerId } : {}) };
    });
    const merged = opt('merged', r.merged, (v) => {
      const m = v as Record<string, unknown> | null;
      const workerId = id(m?.workerId);
      const commit = id(m?.commit);
      return workerId && commit && !commit.startsWith('-') ? { workerId, commit } : undefined;
    });
    if (bad.length > 0) return { error: `not valid: ${bad.join(', ')}` };
    if (!state && !verification && !close && !discard && !evidence && !merged) return { error: 'nothing to change' };
    return {
      action,
      ...(state ? { state } : {}),
      ...(verification ? { verification } : {}),
      ...(close ? { close } : {}),
      ...(discard ? { discard } : {}),
      ...(evidence ? { evidence } : {}),
      ...(merged ? { merged } : {}),
    };
  }
  const workerId = id(r.workerId);
  if (!workerId) return { error: `${action} needs a workerId` };
  if (action === 'send') {
    const message = text(r.text);
    return message ? { action, workerId, text: message } : { error: 'send needs a message' };
  }
  if (action === 'stop') return { action, workerId };
  if (action === 'done') return { action, workerId, ...(r.discard === true ? { discard: true } : {}) };
  const prompt = r.prompt === undefined ? undefined : text(r.prompt);
  const provider = r.provider === undefined ? undefined : oneOf(['claude', 'codex'] as const, r.provider);
  if ((r.prompt !== undefined && !prompt) || (r.provider !== undefined && !provider)) return { error: 'retry: the prompt or provider is not valid' };
  return { action, workerId, ...(prompt ? { prompt } : {}), ...(provider ? { provider } : {}) };
}

/** What became of one worker in a `cancel`. */
export interface WorkerStopReport {
  workerId: string;
  childId?: string;
  outcome: 'stopped' | 'not-running' | 'finished' | 'failed';
  message: string;
}

export interface WorkerActionResult {
  /**
   * `done`; `partial` (a cancel that could not stop everything); `refused`
   * (nothing was done); `stale` (the work changed); `unknown` (cut off by a
   * restart: it may or may not have happened, and was not run again).
   */
  outcome: 'done' | 'partial' | 'refused' | 'stale' | 'unknown';
  message: string;
  /** `cancel`: one line per worker. */
  workers?: WorkerStopReport[];
  /** `retry`: the new attempt. */
  workerId?: string;
  childId?: string;
}

export interface ReviewCheck {
  source: Evidence['source'];
  result: Evidence['result'];
  summary: string;
  commit?: string;
  workerId?: string;
  at: number;
  /** Made before the newest turn or criteria change: it no longer describes the work. */
  outdated: boolean;
}

export interface Allowed {
  ok: boolean;
  /** Why not. */
  reason?: string;
}

/** What git and the record show for one attempt. */
export interface ReviewWorker {
  workerId: string;
  childId?: string;
  attempt: number;
  retryOf?: string;
  /** The attempt that replaced it, when there is one. */
  retriedBy?: string;
  provider: 'claude' | 'codex';
  execution: string;
  certainty: string;
  integration: string;
  /** The worker's own words about the work: a claim, never a check. */
  reports: { summary: string; at: number }[];
  /** Absent: it has no branch. */
  branch?: {
    name: string;
    worktree: string;
    worktreeExists: boolean;
    /** Uncommitted paths, at most 20; `dirtyCount` is all of them. */
    dirty: string[];
    dirtyCount: number;
    head?: string;
    defaultBranch?: string;
    /** Git's answer; absent when it cannot say. */
    merged?: boolean;
    /** Since the commit the branch was cut from; absent when that is unknown or gone. */
    commits?: number;
    files?: number;
    insertions?: number;
    deletions?: number;
  };
  can: { send: Allowed; stop: Allowed; retry: Allowed; done: Allowed };
}

/** Independent of one another: work can be failed and partly merged, or merged and unverified. */
export interface ReviewOutcome {
  failed: boolean;
  partial: boolean;
  verified: boolean;
  merged: boolean;
}

export interface WorkReview {
  work: WorkItemView;
  outcome: ReviewOutcome;
  /** Checks on record, the worker's reports not among them. */
  checks: ReviewCheck[];
  /** What has not been shown, in words. */
  missing: string[];
  workers: ReviewWorker[];
  canCancel: Allowed;
}
