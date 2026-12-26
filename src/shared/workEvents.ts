/**
 * The only way a work item changes (#238): one event, one pure function. Its
 * tables are in `docs/plans/project-workspaces.md` §4 and §5.
 *
 * Every event has an id made from what happened (`workEventId`), so the same
 * signal seen twice — a replay, a restart, a second listener — applies once.
 * Every axis remembers the source time of the newest signal it took, so a late
 * one cannot move it back.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import { stableId } from './stableId';
import {
  BUSY_EXECUTIONS,
  MAX_APPLIED_EVENT_IDS,
  MAX_DECIDED_KEPT,
  MAX_EVIDENCE,
  MAX_WORKERS,
  MAX_WORK_CRITERIA,
  MAX_WORK_CRITERION,
  MAX_WORK_SUMMARY,
  type AskKind,
  type Certainty,
  type Disposition,
  type Evidence,
  type EvidenceKind,
  type EvidenceSource,
  type HumanDecision,
  type VerificationState,
  type Worker,
  type WorkerExecution,
  type WorkItem,
  type WorkState,
} from './workItems';

/** Decided by the daemon from the request's origin. `agent`: a durable agent's conversation. */
export type WorkActor =
  | { kind: 'user' }
  | { kind: 'agent'; agentId: string }
  /** A worker's own conversation: it may report on itself, nothing else. */
  | { kind: 'worker'; workerId: string }
  | { kind: 'daemon' };

export type NewWorker = Pick<Worker, 'workerId' | 'spawnKey' | 'childId' | 'retryOf' | 'provider' | 'sessionId' | 'repo' | 'worktree' | 'branch' | 'baseCommit'>;

export type WorkEventBody =
  /** Persisted before the worktree and the launch: the intent survives a crash during either. */
  | { type: 'worker-added'; worker: NewWorker }
  | { type: 'session-linked'; workerId: string; sessionId: string }
  | {
      type: 'execution';
      workerId: string;
      signal: 'turn-started' | 'turn-ended' | 'rate-limited' | 'failed' | 'stopped';
      /** On `turn-ended`: background work still running. Above zero the worker is not idle. */
      backgroundTasks?: number;
      /** Where in the transcript or rollout this was read. */
      watermark?: string;
      /** On `turn-ended`: the start of its final reply, for the journal. Untrusted; not kept on the item. */
      reply?: string;
    }
  | { type: 'certainty'; workerId: string; certainty: Certainty }
  | { type: 'ask-raised'; workerId: string; requestId: string; ask: AskKind }
  | { type: 'ask-resolved'; workerId: string; requestId: string; ask: AskKind; outcome: 'answered' | 'withdrawn' }
  /** The worker's own completion report: a claim, kept as `worker-report` evidence. */
  | { type: 'report'; workerId: string; summary: string }
  | { type: 'evidence'; kind: EvidenceKind; result: Evidence['result']; summary: string; commit?: string; workerId?: string }
  /** Replace the acceptance criteria. Checks made against the old ones no longer count. */
  | { type: 'criteria'; criteria: readonly string[] }
  | { type: 'verification'; verdict: VerificationState }
  | { type: 'integration'; workerId: string; integration: 'none' | 'pending' | 'merged' | 'discarded' }
  | { type: 'work-state'; state: Exclude<WorkState, 'planned'> }
  | { type: 'decision-raised'; decisionId: string; ask: 'review' | 'merge'; summary: string }
  | { type: 'decision-answered'; decisionId: string }
  | { type: 'close'; disposition: Disposition };

export type WorkEventType = WorkEventBody['type'];

export type WorkEvent = WorkEventBody & {
  id: string;
  workId: string;
  /** Source time, ms: when it happened, not when it arrived. */
  at: number;
  actor: WorkActor;
  /** An owner's command may name the version it was looking at. */
  expectedVersion?: number;
};

/**
 * `sourceKey` is what makes the occurrence itself unique at its source: a
 * provider's prompt id or turn id, a command's client id, a git commit. Never a
 * provider session id, which changes under the same worker.
 */
export function workEventId(workId: string, type: WorkEventType, subject: string, sourceKey: string): string {
  return stableId('e', workId, type, subject, sourceKey);
}

export function decisionId(workerId: string, ask: AskKind, requestId: string): string {
  return stableId('d', workerId, ask, requestId);
}

export type ApplyResult =
  | { outcome: 'applied'; item: WorkItem }
  /** Already applied, or older than what the item holds. Nothing changed. */
  | { outcome: 'duplicate' | 'stale'; item: WorkItem }
  /** Not allowed for this actor or in this state. Nothing changed. */
  | { outcome: 'refused'; reason: string; item: WorkItem };

type Who = 'user' | 'owner' | 'worker' | 'daemon';

/** Who may send each event. `owner` is the item's own agent; another agent is nobody here. */
const ACTORS: Record<WorkEventType, readonly Who[]> = {
  'worker-added': ['daemon'],
  'session-linked': ['daemon'],
  execution: ['daemon'],
  certainty: ['daemon'],
  'ask-raised': ['daemon'],
  'ask-resolved': ['daemon'],
  report: ['worker'],
  evidence: ['user', 'owner', 'worker', 'daemon'],
  criteria: ['user', 'owner'],
  verification: ['user', 'owner'],
  integration: ['user', 'owner', 'daemon'],
  'work-state': ['user', 'owner'],
  'decision-raised': ['owner'],
  'decision-answered': ['user'],
  close: ['user', 'owner'],
};

const SOURCE: Record<Who, EvidenceSource> = {
  user: 'user',
  owner: 'agent-review',
  worker: 'worker-report',
  daemon: 'daemon-observed',
};

/**
 * Where a signal may move a worker from. A report made mid-turn takes effect
 * when that turn ends; `reported` survives the process going.
 */
const LIVE: readonly WorkerExecution[] = ['launching', 'running', 'idle', 'blocked', 'rate-limited'];
const FROM: Record<'turn-started' | 'turn-ended' | 'rate-limited' | 'failed' | 'stopped' | 'ask', ReadonlySet<WorkerExecution>> = {
  'turn-started': new Set<WorkerExecution>([...LIVE, 'reported', 'failed', 'stopped']),
  'turn-ended': new Set<WorkerExecution>(LIVE),
  'rate-limited': new Set<WorkerExecution>(LIVE),
  ask: new Set<WorkerExecution>([...LIVE, 'reported']),
  failed: new Set<WorkerExecution>([...LIVE, 'stopped', 'failed']),
  stopped: new Set<WorkerExecution>([...LIVE, 'stopped']),
};

const AFTER = { 'turn-started': 'running', 'turn-ended': 'idle', 'rate-limited': 'rate-limited', failed: 'failed', stopped: 'stopped' } as const;

const terminal = (s: WorkState) => s === 'completed' || s === 'failed' || s === 'cancelled';

type Change = Partial<WorkItem> | { stale: true } | { refused: string };
const STALE: Change = { stale: true };
const no = (refused: string): Change => ({ refused });

const bounded = (s: string) => s.trim().slice(0, MAX_WORK_SUMMARY);

/** Over the cap, the oldest worker claims go first. */
function addEvidence(all: readonly Evidence[], e: Evidence): Evidence[] {
  const out = [...all.filter((x) => x.id !== e.id), e];
  while (out.length > MAX_EVIDENCE) {
    const claim = out.findIndex((x) => x.source === 'worker-report');
    out.splice(claim === -1 ? 0 : claim, 1);
  }
  return out;
}

/** Open decisions are always kept; only the newest decided ones are. */
function boundDecisions(all: HumanDecision[]): HumanDecision[] {
  let extra = all.filter((d) => d.state !== 'open').length - MAX_DECIDED_KEPT;
  return all.filter((d) => d.state === 'open' || extra-- <= 0);
}

const withdrawAsks = (all: readonly HumanDecision[], workerId: string): HumanDecision[] =>
  all.map((d) => (d.workerId === workerId && d.state === 'open' ? { ...d, state: 'withdrawn' as const } : d));

function change(item: WorkItem, event: WorkEvent, who: Who): Change {
  const closed = item.closeout.status === 'closed';
  const worker = 'workerId' in event && event.workerId !== undefined ? item.workers.find((w) => w.workerId === event.workerId) : undefined;
  if ('workerId' in event && event.workerId !== undefined && !worker) return no('This work has no such worker.');
  const patch = (next: Partial<Worker>) => item.workers.map((w) => (w === worker ? { ...w, ...next } : w));

  switch (event.type) {
    case 'worker-added': {
      if (terminal(item.state) || closed) return no(`The work is ${closed ? 'closed' : item.state}; reopen it before adding a worker.`);
      const n = event.worker;
      if (item.workers.some((w) => w.workerId === n.workerId || w.spawnKey === n.spawnKey)) return STALE;
      if (item.workers.length >= MAX_WORKERS) return no('This work has too many workers.');
      const retried = n.retryOf === undefined ? undefined : item.workers.find((w) => w.workerId === n.retryOf);
      if (n.retryOf !== undefined && !retried) return no('The attempt being retried is not on this work.');
      const added: Worker = {
        ...n,
        attempt: (retried?.attempt ?? 0) + 1,
        execution: 'launching',
        certainty: 'exact',
        integration: n.branch ? 'pending' : 'none',
        executionAt: event.at,
        certaintyAt: event.at,
        integrationAt: event.at,
        sessionAt: event.at,
      };
      return { workers: [...item.workers, added], state: 'active', verification: { state: 'unverified' }, changedAt: Math.max(item.changedAt, event.at) };
    }
    case 'session-linked':
      if (event.at < worker!.sessionAt) return STALE;
      return { workers: patch({ sessionId: event.sessionId, sessionAt: event.at }) };
    case 'execution': {
      if (event.at < worker!.executionAt || !FROM[event.signal].has(worker!.execution)) return STALE;
      // A turn that ended with shells or subagents still going can start another by itself.
      let execution: WorkerExecution = event.signal === 'turn-ended' && (event.backgroundTasks ?? 0) > 0 ? 'running' : AFTER[event.signal];
      // It said during the turn that it had finished, and the turn is now over.
      if (execution === 'idle' && worker!.reportedAt !== undefined) execution = 'reported';
      const own: Partial<Worker> = { execution, executionAt: event.at, certainty: 'exact', certaintyAt: Math.max(event.at, worker!.certaintyAt), ...(event.watermark ? { watermark: event.watermark } : {}) };
      // A failure, a stop or another turn makes an earlier report no longer the last word.
      const carriesOn = event.signal === 'turn-started' && BUSY_EXECUTIONS.has(worker!.execution) && worker!.execution !== 'rate-limited';
      if (event.signal === 'failed' || event.signal === 'stopped' || (event.signal === 'turn-started' && !carriesOn)) own.reportedAt = undefined;
      const next: Partial<WorkItem> = {};
      if (event.signal === 'failed' || event.signal === 'stopped') next.decisions = withdrawAsks(item.decisions, worker!.workerId);
      if (event.signal === 'turn-started') {
        // More work happened: what was checked before no longer describes it.
        next.changedAt = Math.max(item.changedAt, event.at);
        next.verification = { state: 'unverified' };
        if (worker!.integration === 'merged') Object.assign(own, { integration: 'pending', integrationAt: event.at });
      }
      return { ...next, workers: patch(own) };
    }
    case 'certainty':
      if (event.at < worker!.certaintyAt) return STALE;
      return { workers: patch({ certainty: event.certainty, certaintyAt: event.at }) };
    case 'ask-raised': {
      const id = decisionId(worker!.workerId, event.ask, event.requestId);
      if (event.at < worker!.executionAt || !FROM.ask.has(worker!.execution) || item.decisions.some((d) => d.id === id)) return STALE;
      return {
        workers: patch({ execution: 'blocked', executionAt: event.at }),
        decisions: [...item.decisions, { id, kind: event.ask, state: 'open', requestId: event.requestId, workerId: worker!.workerId, at: event.at }],
      };
    }
    case 'ask-resolved': {
      const id = decisionId(worker!.workerId, event.ask, event.requestId);
      const held = item.decisions.find((d) => d.id === id);
      if (held && held.state !== 'open') return STALE;
      // Resolved before it was seen raised: remember it, so the late raise opens nothing.
      const decided: HumanDecision = { ...(held ?? { id, kind: event.ask, requestId: event.requestId, workerId: worker!.workerId, at: event.at }), state: event.outcome };
      const decisions = held ? item.decisions.map((d) => (d === held ? decided : d)) : [...item.decisions, decided];
      const others = decisions.some((d) => d.workerId === worker!.workerId && d.state === 'open');
      const resume = worker!.execution === 'blocked' && !others && event.at >= worker!.executionAt;
      return { decisions, ...(resume ? { workers: patch({ execution: 'running', executionAt: event.at }) } : {}) };
    }
    case 'report': {
      if (event.actor.kind !== 'worker' || event.actor.workerId !== event.workerId) return no('A worker reports only on itself.');
      const evidence = addEvidence(item.evidence, { id: event.id, source: 'worker-report', kind: 'report', result: 'none', summary: bounded(event.summary), workerId: event.workerId, at: event.at });
      // A report older than the newest turn is kept, but that turn is what the worker is doing.
      if (event.at < worker!.executionAt) return { evidence };
      // Made mid-turn, it does not end the turn: the worker stays busy until that ends.
      const busy = BUSY_EXECUTIONS.has(worker!.execution);
      return { evidence, workers: patch(busy ? { reportedAt: event.at } : { execution: 'reported', executionAt: event.at, reportedAt: event.at }) };
    }
    case 'evidence': {
      if (event.actor.kind === 'worker' && event.workerId !== event.actor.workerId) return no('A worker adds evidence only about itself.');
      const e: Evidence = {
        id: event.id,
        source: SOURCE[who],
        kind: event.kind,
        result: event.result,
        summary: bounded(event.summary),
        ...(event.commit ? { commit: event.commit } : {}),
        ...(event.workerId ? { workerId: event.workerId } : {}),
        at: event.at,
      };
      return { evidence: addEvidence(item.evidence, e) };
    }
    case 'criteria': {
      if (closed) return no('The work is closed.');
      const criteria = event.criteria.map((c) => c.trim()).filter(Boolean);
      if (criteria.length > MAX_WORK_CRITERIA || criteria.some((c) => c.length > MAX_WORK_CRITERION)) return no(`Keep it to ${MAX_WORK_CRITERIA} criteria of ${MAX_WORK_CRITERION} characters each.`);
      if (criteria.length === item.criteria.length && criteria.every((c, i) => c === item.criteria[i])) return STALE;
      return { criteria, verification: { state: 'unverified' }, changedAt: Math.max(item.changedAt, event.at) };
    }
    case 'verification': {
      if (closed) return no('The work is closed.');
      if (event.at < item.changedAt) return STALE;
      if (event.verdict !== 'verified') return { verification: { state: event.verdict, at: event.at } };
      if (item.workers.some((w) => BUSY_EXECUTIONS.has(w.execution))) return no('A worker is still working.');
      const checks = item.evidence.filter((e) => e.source !== 'worker-report' && e.result !== 'none' && e.at >= item.changedAt);
      if (checks.length === 0 || checks.some((e) => e.result === 'failed')) return no('Verification needs a passing check of the current work that is not the worker’s own report, and no failing one.');
      return { verification: { state: 'verified', at: event.at, evidenceIds: checks.map((e) => e.id) } };
    }
    case 'integration': {
      if (event.integration === 'discarded' && who === 'daemon') return no('Only the owner or the user discards work.');
      if (event.integration !== 'discarded' && who !== 'daemon') return no('Whether work is merged is read from git by the daemon.');
      if (!worker!.branch) return no('That worker has no branch.');
      if (event.integration === 'discarded' && BUSY_EXECUTIONS.has(worker!.execution)) return no('That worker is still working.');
      if (event.at < worker!.integrationAt) return STALE;
      return { workers: patch({ integration: event.integration, integrationAt: event.at }) };
    }
    case 'work-state': {
      if (closed) return no('The work is closed.');
      if (event.state === item.state) return STALE;
      if (event.state === 'active') return { state: 'active' };
      if (terminal(item.state)) return no(`The work is ${item.state}; reopen it first.`);
      if (event.state === 'completed' && item.workers.some((w) => BUSY_EXECUTIONS.has(w.execution))) return no('A worker is still working.');
      return { state: event.state };
    }
    case 'decision-raised':
      if (closed) return no('The work is closed.');
      if (item.decisions.some((d) => d.id === event.decisionId)) return STALE;
      return { decisions: [...item.decisions, { id: event.decisionId, kind: event.ask, state: 'open', summary: bounded(event.summary), at: event.at }] };
    case 'decision-answered': {
      const held = item.decisions.find((d) => d.id === event.decisionId);
      if (!held) return no('No such decision.');
      if (held.state !== 'open') return STALE;
      if (held.requestId !== undefined) return no('A permission, question or plan is answered through approvals.');
      return { decisions: item.decisions.map((d) => (d === held ? { ...d, state: 'answered' as const } : d)) };
    }
    case 'close': {
      if (closed) return STALE;
      if (!terminal(item.state)) return no('Finish or cancel the work first.');
      if (item.workers.some((w) => BUSY_EXECUTIONS.has(w.execution))) return no('A worker is still working.');
      if (item.workers.some((w) => w.integration === 'pending')) return no('A worker has unmerged work: merge it or discard it first.');
      if (event.disposition === 'accepted') {
        if (item.state !== 'completed') return no('Only completed work can be accepted.');
        if (item.decisions.some((d) => d.state === 'open')) return no('A decision is still waiting on you.');
      }
      return {
        closeout: { status: 'closed', disposition: event.disposition, at: event.at },
        decisions: item.decisions.map((d) => (d.state === 'open' ? { ...d, state: 'withdrawn' as const } : d)),
      };
    }
  }
}

/** Apply one event. Never throws, never mutates `item`. */
export function applyWorkEvent(item: WorkItem, event: WorkEvent): ApplyResult {
  if (event.workId !== item.id) return { outcome: 'refused', reason: 'That event is for other work.', item };
  if (item.appliedEventIds.includes(event.id)) return { outcome: 'duplicate', item };
  const a = event.actor;
  const who = a.kind === 'agent' ? (a.agentId === item.ownerAgentId ? 'owner' : undefined) : a.kind;
  if (!who || !ACTORS[event.type].includes(who)) return { outcome: 'refused', reason: `Not allowed: ${event.type} by ${a.kind}.`, item };
  if (event.expectedVersion !== undefined && event.expectedVersion !== item.version) return { outcome: 'stale', item };
  const c = change(item, event, who);
  if ('stale' in c) return { outcome: 'stale', item };
  if ('refused' in c) return { outcome: 'refused', reason: c.refused, item };
  return {
    outcome: 'applied',
    item: {
      ...item,
      ...c,
      ...(c.decisions ? { decisions: boundDecisions(c.decisions) } : {}),
      updatedAt: Math.max(item.updatedAt, event.at),
      version: item.version + 1,
      appliedEventIds: [...item.appliedEventIds, event.id].slice(-MAX_APPLIED_EVENT_IDS),
    },
  };
}
