/**
 * Steering, cancelling, retrying and closing out workers (#252,
 * `docs/plans/project-workspaces.md` §13), for the panel, `aw work` and
 * `aw child`. It does nothing of its own to a session or a worktree: that is
 * `childConversations.ts`, under its per-worktree lock. This records each
 * request before running it, checks what the caller saw, and reports what
 * happened.
 *
 * Who may ask is the caller's to decide (`authorize`, in the control backend
 * and the pane host). Nothing here merges, pushes, or touches GitHub.
 */
import { randomUUID } from 'node:crypto';
import { inspectChildWorktree, doneDecision, nodeGit, type DoneFacts, type GitExec } from '../core/childWorktree';
import { AMBIGUOUS_ACTION, type WorkActionKind, type WorkActionStore } from '../core/workActions';
import type { DurableAgentStore } from '../core/durableAgentStore';
import type { StopOutcome } from '../core/control/protocol';
import type { AgentSession } from '../shared/model';
import { retryRefusal, type AgentPolicy } from '../shared/agentPolicy';
import { workItemView } from '../shared/projectViews';
import type { WorkActor } from '../shared/workEvents';
import { BUSY_EXECUTIONS, integrationOf, MAX_WORKERS, type Worker, type WorkItem, type WorkState } from '../shared/workItems';
import type { Allowed, ReviewCheck, ReviewWorker, WorkerActionGuard, WorkerActionResult, WorkerActionSpec, WorkerStopReport, WorkReview } from '../shared/workSteering';
import type { ChildConversations, ChildEntry } from './childConversations';
import type { WorkService } from './workService';

export interface WorkSteeringDeps {
  work: WorkService;
  children: ChildConversations;
  actions: WorkActionStore;
  agents: Pick<DurableAgentStore, 'get'>;
  policy: { get(agentId: string): AgentPolicy };
  rows(key: string): AgentSession | undefined;
  pathExists(path: string): boolean;
  git?: GitExec;
  log: (line: string) => void;
}

export interface ActOptions extends WorkerActionGuard {
  /** Who asks, as `authorize` admitted them. */
  actor: Extract<WorkActor, { kind: 'user' | 'agent' }>;
  /** The request's id: the same one again runs nothing and answers as before. */
  requestId?: string;
  /** The conversation it came from, for a retry an agent asks for. */
  origin?: { provider: 'claude' | 'codex'; sessionId: string };
}

export type WorkSteering = ReturnType<typeof createWorkSteering>;

const MAX_DIRTY = 20;
const refused = (message: string): WorkerActionResult => ({ outcome: 'refused', message });
const name = (w: Pick<Worker, 'childId' | 'workerId'>) => w.childId ?? w.workerId;
const no = (reason: string): Allowed => ({ ok: false, reason });
const YES: Allowed = { ok: true };

export function createWorkSteering(deps: WorkSteeringDeps) {
  const { work, children, actions } = deps;
  const git = deps.git ?? nodeGit;

  const workerOf = (item: WorkItem, workerId: string) => item.workers.find((w) => w.workerId === workerId);
  const entryOf = (workId: string, w: Worker): ChildEntry | undefined => children.entryFor(workId, w.workerId);
  const gone = (w: Worker) => w.worktree !== undefined && !deps.pathExists(w.worktree);

  // ---- the actions ----

  const send = async (item: WorkItem, w: Worker, text: string, byUser: boolean): Promise<WorkerActionResult> => {
    const entry = entryOf(item.id, w);
    if (!entry) return refused('There is no conversation of that worker to send to.');
    const r = await children.send(entry, text, byUser);
    return r.outcome === 'applied' ? { outcome: 'done', message: `Sent to ${name(w)}.` } : refused(r.reason ?? `Not sent (${r.outcome}).`);
  };

  const stopOne = async (workId: string, w: Worker): Promise<WorkerStopReport> => {
    const of = { workerId: w.workerId, ...(w.childId ? { childId: w.childId } : {}) };
    if (gone(w)) return { ...of, outcome: 'finished', message: 'Already finished.' };
    const entry = entryOf(workId, w);
    if (!entry) return { ...of, outcome: 'not-running', message: 'There is no conversation of it.' };
    let outcome: StopOutcome | 'gone';
    try {
      outcome = await children.stop(entry, true);
    } catch (error) {
      deps.log(`work ${workId}: could not stop ${name(w)}: ${String(error)}`);
      return { ...of, outcome: 'failed', message: 'It could not be stopped. See the app log.' };
    }
    if (outcome === 'stopped') return { ...of, outcome: 'stopped', message: 'Stopped. Its worktree and conversation are kept.' };
    if (outcome === 'nothing' || outcome === 'gone') return { ...of, outcome: 'not-running', message: 'It was not running. Its worktree is kept.' };
    return { ...of, outcome: 'failed', message: 'It could not be stopped. See the app log.' };
  };

  const stop = async (item: WorkItem, w: Worker): Promise<WorkerActionResult> => {
    const r = await stopOne(item.id, w);
    return r.outcome === 'failed' ? refused(r.message) : { outcome: 'done', message: r.message };
  };

  const cancel = async (item: WorkItem, actor: WorkActor): Promise<WorkerActionResult> => {
    if (item.closeout.status === 'closed') return refused('The work is closed.');
    const busy = item.workers.some((w) => BUSY_EXECUTIONS.has(w.execution));
    if (item.state === 'completed' && !busy) return refused('The work is already completed.');
    // Recorded first: from here no new attempt and no message is accepted.
    if (item.state === 'planned' || item.state === 'active') {
      const marked = work.record(item.id, { type: 'work-state', state: 'cancelled' }, actor);
      if (marked.outcome === 'refused') return refused(marked.reason);
    }
    await children.launched(item.id);
    const reports: WorkerStopReport[] = [];
    for (const w of work.store.get(item.id)?.workers ?? []) reports.push(await stopOne(item.id, w));
    const failed = reports.filter((r) => r.outcome === 'failed').length;
    const stopped = reports.filter((r) => r.outcome === 'stopped').length;
    return {
      outcome: failed > 0 ? 'partial' : 'done',
      message: `${failed > 0 ? `${failed} could not be stopped. ` : ''}Stopped ${stopped} of ${reports.length} workers. No worktree or branch was removed.`,
      workers: reports,
    };
  };

  const retryPrompt = (item: WorkItem, w: Worker): string => {
    const report = [...item.evidence].reverse().find((e) => e.workerId === w.workerId && e.kind === 'report')?.summary;
    return [
      `This is another attempt at: ${item.objective}`,
      ...(item.criteria.length ? [`It must satisfy:\n${item.criteria.map((c) => `- ${c}`).join('\n')}`] : []),
      `The previous attempt ended as "${w.execution}"${w.branch ? ` on the branch ${w.branch}, which is kept and may be read` : ''}.`,
      ...(report ? [`Its own report, which has not been checked:\n${report}`] : []),
    ].join('\n\n');
  };

  const retry = async (item: WorkItem, w: Worker, spec: Extract<WorkerActionSpec, { action: 'retry' }>, opts: ActOptions, requestId: string): Promise<WorkerActionResult> => {
    const agent = deps.agents.get(item.ownerAgentId);
    if (!agent) return refused('The agent that owns this work no longer exists.');
    if (item.closeout.status === 'closed') return refused('The work is closed; start new work instead.');
    if (!w.repo) return refused('That attempt has no repository on record.');
    // A finished item takes no new worker until it is reopened; put back if nothing starts.
    const was: WorkState = item.state;
    const reopened = was !== 'planned' && was !== 'active';
    if (reopened) {
      const r = work.record(item.id, { type: 'work-state', state: 'active' }, opts.actor);
      if (r.outcome === 'refused') return refused(r.reason);
    }
    const caller = opts.origin ?? agent.current ?? { provider: w.provider, sessionId: w.sessionId ?? w.workerId };
    try {
      const r = await children.spawn(agent, caller, {
        prompt: spec.prompt ?? retryPrompt(item, w),
        provider: spec.provider ?? w.provider,
        folder: w.repo,
        ...(w.childId ? { name: w.childId } : {}),
        workId: item.id,
        retryOf: w.workerId,
        spawnKey: `retry-${requestId}`,
      });
      return { outcome: 'done', message: r.note ?? `Started ${r.child.childId} as another attempt.`, workerId: r.workerId, childId: r.child.childId };
    } catch (error) {
      const added = work.store.get(item.id)?.workers.some((x) => x.spawnKey === `retry-${requestId}`);
      if (reopened && !added) work.record(item.id, { type: 'work-state', state: was }, opts.actor);
      return refused(error instanceof Error ? error.message : String(error));
    }
  };

  const done = async (item: WorkItem, w: Worker, discard: boolean, byUser: boolean): Promise<WorkerActionResult> => {
    if (gone(w)) return { outcome: 'done', message: 'It was already finished.' };
    const entry = entryOf(item.id, w);
    if (!entry) return refused('That attempt has no worktree of its own to remove.');
    const r = await children.done(entry, discard, byUser);
    return r.outcome === 'done' ? { outcome: 'done', message: r.message } : refused(r.message);
  };

  const update = async (item: WorkItem, spec: Extract<WorkerActionSpec, { action: 'update' }>, opts: ActOptions, requestId: string): Promise<WorkerActionResult> => {
    const { action: _action, ...change } = spec;
    const r = await work.update(item.id, { ...change, requestId, ...(opts.expectedVersion !== undefined ? { expectedVersion: opts.expectedVersion } : {}) }, opts.actor);
    if (!r) return refused('That work is gone.');
    if (r.outcome === 'stale') return { outcome: 'stale', message: r.message };
    return r.outcome === 'refused' ? refused(r.message) : { outcome: 'done', message: r.message };
  };

  const perform = (item: WorkItem, spec: WorkerActionSpec, opts: ActOptions, requestId: string): Promise<WorkerActionResult> => {
    if (spec.action === 'cancel') return cancel(item, opts.actor);
    if (spec.action === 'update') return update(item, spec, opts, requestId);
    const w = workerOf(item, spec.workerId);
    if (!w) return Promise.resolve(refused('This work has no such worker.'));
    switch (spec.action) {
      case 'send':
        return send(item, w, spec.text, opts.actor.kind === 'user');
      case 'stop':
        return stop(item, w);
      case 'retry':
        return retry(item, w, spec, opts, requestId);
      case 'done':
        return done(item, w, spec.discard === true, opts.actor.kind === 'user');
    }
  };

  // ---- aw child: the same record around the same calls ----

  /** Record one `aw child` action, and hand back what the call itself answered. */
  const logged = async <T>(kind: WorkActionKind, entry: ChildEntry, payload: string, run: () => Promise<T>, summary: (r: T) => WorkerActionResult): Promise<T> => {
    const found = work.store.findWorker((w) => w.childId === entry.origin.childId && w.worktree === entry.origin.worktree);
    let value: { r: T } | undefined;
    await actions.run(
      { kind, by: `agent:${entry.origin.agentId}`, childId: entry.origin.childId, payload, ...(found ? { workId: found.item.id, workerId: found.worker.workerId } : {}) },
      async () => {
        value = { r: await run() };
        return summary(value.r);
      },
    );
    return value!.r;
  };

  // ---- review ----

  const branchFacts = async (w: Worker): Promise<{ branch?: ReviewWorker['branch']; facts?: DoneFacts }> => {
    if (!w.branch || !w.repo || !w.worktree) return {};
    const facts = await inspectChildWorktree({ repoRoot: w.repo, path: w.worktree, branch: w.branch }, git).catch(() => undefined);
    const branch: NonNullable<ReviewWorker['branch']> = {
      name: w.branch,
      worktree: w.worktree,
      worktreeExists: deps.pathExists(w.worktree),
      dirty: facts?.dirty.slice(0, MAX_DIRTY) ?? [],
      dirtyCount: facts?.dirty.length ?? 0,
      ...(facts?.head ? { head: facts.head } : {}),
      ...(facts?.defaultBranch ? { defaultBranch: facts.defaultBranch } : {}),
      // A branch that is gone is not one git calls merged.
      ...(facts?.head && facts.merged !== undefined ? { merged: facts.merged } : {}),
    };
    if (w.baseCommit && facts?.head) {
      const count = await git(['rev-list', '--count', `${w.baseCommit}..refs/heads/${w.branch}`], w.repo);
      if (count.code === 0) branch.commits = Number(count.stdout.trim()) || 0;
      const stat = await git(['diff', '--numstat', '--no-ext-diff', '--no-textconv', `${w.baseCommit}...refs/heads/${w.branch}`, '--'], w.repo);
      if (stat.code === 0) {
        const lines = stat.stdout.split('\n').filter(Boolean).map((l) => l.split('\t'));
        branch.files = lines.length;
        branch.insertions = lines.reduce((n, l) => n + (Number(l[0]) || 0), 0);
        branch.deletions = lines.reduce((n, l) => n + (Number(l[1]) || 0), 0);
      }
    }
    return { branch, ...(facts ? { facts } : {}) };
  };

  const reviewWorker = async (item: WorkItem, w: Worker): Promise<ReviewWorker> => {
    const { branch, facts } = await branchFacts(w);
    const retriedBy = item.workers.find((x) => x.retryOf === w.workerId)?.workerId;
    const busy = BUSY_EXECUTIONS.has(w.execution);
    const entry = entryOf(item.id, w);
    const finished = no('It is finished: its worktree is gone.');
    const there = !gone(w) && entry !== undefined;
    const closed = item.closeout.status === 'closed';
    const row = entry ? deps.rows(entry.key) : undefined;
    const working = row?.status === 'busy' || row?.status === 'stuck' || row?.status === 'blocked';
    const live = entry?.live !== undefined && entry.live.lifecycle !== 'ended' && entry.live.lifecycle !== 'error';
    const policy = deps.policy.get(item.ownerAgentId);

    const canSend = !there ? finished : closed || item.state === 'cancelled' ? no('The work is closed or cancelled.') : entry!.recorded ? no('No conversation of it can be found.') : YES;
    const canStop = !there ? finished : busy || live ? YES : no('It is not running.');
    const retryWhy = closed
      ? 'The work is closed.'
      : retriedBy
        ? 'It was already retried.'
        : busy
          ? 'It may still be working; stop it first.'
          : !w.repo
            ? 'It has no repository on record.'
            : item.workers.length >= MAX_WORKERS
              ? 'This work has too many workers.'
              : retryRefusal(policy, item.workers, w.workerId);
    let canDone: Allowed = finished;
    if (there && facts) {
      const d = doneDecision({ ...facts, working: working || busy, discard: false, branch: w.branch! });
      canDone = d.ok ? YES : no(d.reasons.join('; '));
    }
    return {
      workerId: w.workerId,
      ...(w.childId ? { childId: w.childId } : {}),
      attempt: w.attempt,
      ...(w.retryOf ? { retryOf: w.retryOf } : {}),
      ...(retriedBy ? { retriedBy } : {}),
      provider: w.provider,
      execution: w.execution,
      certainty: w.certainty,
      integration: w.integration,
      reports: item.evidence.filter((e) => e.workerId === w.workerId && e.kind === 'report').map((e) => ({ summary: e.summary, at: e.at })),
      ...(branch ? { branch } : {}),
      can: { send: canSend, stop: canStop, retry: retryWhy ? no(retryWhy) : YES, done: canDone },
    };
  };

  return {
    /** Do one thing, recorded before it is done. Never throws for a refusal. */
    async act(workId: string, spec: WorkerActionSpec, opts: ActOptions): Promise<WorkerActionResult> {
      const item = work.store.get(workId);
      if (!item) return refused('There is no such work.');
      if (opts.actor.kind === 'agent' && opts.actor.agentId !== item.ownerAgentId) {
        deps.log(`work ${workId}: refused ${spec.action} by an agent that does not own it`);
        return refused('That work is another agent’s.');
      }
      const requestId = opts.requestId ?? randomUUID();
      const workerId = 'workerId' in spec ? spec.workerId : undefined;
      try {
        return await actions.run(
          {
            requestId,
            kind: spec.action,
            by: opts.actor.kind === 'agent' ? `agent:${opts.actor.agentId}` : 'user',
            workId,
            ...(workerId ? { workerId } : {}),
            payload: JSON.stringify(spec),
          },
          async () => {
            const current = work.store.get(workId)!;
            // Against what the caller saw, before anything here moves the version.
            if (opts.expectedVersion !== undefined && opts.expectedVersion !== current.version) {
              return { outcome: 'stale', message: `The work changed since version ${opts.expectedVersion}; look again, then ask again.` };
            }
            return perform(current, spec, opts, requestId);
          },
        );
      } catch (error) {
        deps.log(`work ${workId}: ${spec.action} failed: ${String(error)}`);
        return { outcome: 'unknown', message: `${error instanceof Error ? error.message : String(error)} ${AMBIGUOUS_ACTION}` };
      }
    },

    childSend: (entry: ChildEntry, text: string) =>
      logged('send', entry, text, () => children.send(entry, text), (r) => (r.outcome === 'applied' ? { outcome: 'done', message: 'Sent.' } : refused(r.reason ?? r.outcome))),
    childStop: (entry: ChildEntry, force: boolean) =>
      logged('stop', entry, String(force), () => children.stop(entry, force), (r) => (r === 'stopped' || r === 'nothing' ? { outcome: 'done', message: r } : refused(r))),
    childDone: (entry: ChildEntry, discard: boolean) =>
      logged('done', entry, String(discard), () => children.done(entry, discard), (r) => ({ outcome: r.outcome, message: r.message })),

    /** What the records and git show, and what has not been shown. Changes nothing on disk. */
    async review(workId: string): Promise<WorkReview | undefined> {
      if (!work.store.get(workId)) return undefined;
      await work.refresh(workId);
      const item = work.store.get(workId);
      if (!item) return undefined;
      const workers: ReviewWorker[] = [];
      for (const w of item.workers) workers.push(await reviewWorker(item, w));

      const checks: ReviewCheck[] = item.evidence
        .filter((e) => e.source !== 'worker-report' && e.kind !== 'report')
        .map((e) => ({
          source: e.source,
          result: e.result,
          summary: e.summary,
          ...(e.commit ? { commit: e.commit } : {}),
          ...(e.workerId ? { workerId: e.workerId } : {}),
          at: e.at,
          outdated: e.at < item.changedAt,
        }));
      const current = checks.filter((c) => !c.outdated && c.result !== 'none');
      const latest = workers.filter((w) => !w.retriedBy);
      const verified = item.verification.state === 'verified';
      const missing: string[] = [];
      if (!current.some((c) => c.result === 'passed')) missing.push('No passing check of the current work that is not a worker’s own report.');
      for (const c of current) if (c.result === 'failed') missing.push(`A current check failed: ${c.summary}`);
      if (!verified) for (const c of item.criteria) missing.push(`Criterion not confirmed: ${c}`);
      for (const w of workers) {
        const who = w.childId ?? w.workerId;
        const busy = BUSY_EXECUTIONS.has(w.execution as Worker['execution']);
        if (busy) missing.push(`${who} is still working.`);
        if (w.certainty === 'unknown') missing.push(`Nothing can see what ${who} is doing.`);
        if (w.branch && w.branch.dirtyCount > 0) missing.push(`${who} has uncommitted changes.`);
        else if (w.integration === 'pending') missing.push(`${who}’s branch is not merged.`);
        if (!w.retriedBy && !busy && w.reports.length === 0) missing.push(`${who} sent no report.`);
      }
      const failed = latest.filter((w) => w.execution === 'failed');
      const merged = latest.filter((w) => w.integration === 'merged');
      return {
        work: workItemView(item),
        outcome: {
          failed: item.state === 'failed' || (latest.length > 0 && failed.length === latest.length),
          partial:
            (failed.length > 0 && failed.length < latest.length) ||
            (merged.length > 0 && latest.some((w) => w.integration === 'pending' || w.execution === 'failed' || w.execution === 'stopped')),
          verified,
          merged: integrationOf(item) === 'merged',
        },
        checks,
        missing,
        workers,
        canCancel:
          item.closeout.status === 'closed'
            ? no('The work is closed.')
            : item.state === 'planned' || item.state === 'active' || item.workers.some((w) => BUSY_EXECUTIONS.has(w.execution))
              ? YES
              : no(`The work is ${item.state}.`),
      };
    },
  };
}
