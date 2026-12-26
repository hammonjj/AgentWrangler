/**
 * Work records as the application keeps them (#242,
 * `docs/plans/project-workspaces.md`): the one writer of `WorkStore`, turning
 * what the daemon sees and what an owner asks into `applyWorkEvent` events.
 *
 * Who may ask is decided by the caller (`authorize`, in the control backend);
 * `applyWorkEvent` checks the actor again.
 *
 * Turns are captured from each worker's live session (`workCapture.ts`, #243).
 * `observe` reads them off the row only where there is no session to listen to
 * (one taken over in a terminal).
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { checkoutFor } from '../core/checkout';
import { inspectChildWorktree, integrationFrom, nodeGit, type DoneFacts, type GitExec } from '../core/childWorktree';
import type { ControlWorkDetail, ControlWorkUpdateResult } from '../core/control/protocol';
import type { SessionHandle } from '../core/session/sessionHandle';
import type { SessionExecutors } from '../core/session/sessionExecutors';
import type { SessionRegistry } from '../core/session/sessionRegistry';
import type { SessionStore } from '../core/sessionStore';
import type { WorkEventVia, WorkStore } from '../core/workStore';
import { DISCARD_REFUSAL } from '../shared/agentPolicy';
import { parseChildOrigin, type ChildOrigin } from '../shared/childConversations';
import { sessionKeyOf } from '../shared/durableAgents';
import type { AgentSession } from '../shared/model';
import { workItemView, type WorkItemView } from '../shared/projectViews';
import { resolveProject, type ProjectRef } from '../shared/projects';
import { workEventId, type WorkActor, type WorkEvent, type WorkEventBody } from '../shared/workEvents';
import { BUSY_EXECUTIONS, workItemId, type Disposition, type Evidence, type VerificationState, type Worker, type WorkItem, type WorkState } from '../shared/workItems';

/** The project a folder is in, every path resolved as `projects.ts` asks. */
export function projectRefFor(dir: string | undefined, opts: { globalDir?: string; home?: string } = {}): ProjectRef {
  const real = (p: string | undefined) => {
    if (!p) return undefined;
    try {
      return fs.realpathSync(p);
    } catch {
      return p;
    }
  };
  const repoRoot = dir ? checkoutFor(dir).repoRoot : undefined;
  return resolveProject({ cwd: real(dir), repoRoot: real(repoRoot), home: real(opts.home ?? os.homedir()), globalDir: real(opts.globalDir) });
}

export interface WorkServiceDeps {
  store: WorkStore;
  sessions: Pick<SessionExecutors, 'list'>;
  registry: Pick<SessionRegistry, 'all'>;
  rows: Pick<SessionStore, 'get'>;
  pathExists(path: string): boolean;
  projectRef(dir: string | undefined): ProjectRef;
  git?: GitExec;
  /** Whether an agent's policy lets it record work as thrown away (#249). Absent: it may not. */
  mayDiscard?(agentId: string): boolean;
  /** Whether turns are being captured instead (`WorkCapture.defers`). Absent: read them off the row. */
  defers?(live: SessionHandle | undefined): boolean;
  now?: () => number;
  log: (line: string) => void;
}

export interface WorkerSession {
  sessionId: string;
  key: string;
  live?: SessionHandle;
}

/** What an owner changes in one `work.update`. All of it applies, or none. */
export interface WorkUpdate {
  criteria?: readonly string[];
  evidence?: { summary: string; result: Evidence['result']; commit?: string; workerId?: string };
  /** A worker whose unmerged or uncommitted work is given up. Records it; removes nothing. */
  discard?: string;
  /** A worker whose merge git cannot see by itself, with a commit in the default branch that holds it. */
  merged?: { workerId: string; commit: string };
  state?: Exclude<WorkState, 'planned'>;
  verification?: VerificationState;
  close?: Disposition;
  expectedVersion?: number;
  /** The command's own id: the same command twice applies once. */
  requestId?: string;
}

export type WorkUpdateResult = ControlWorkUpdateResult;

/** How long a session may lag behind a send or a launch before what it shows is believed. */
export const UNSEEN_GRACE_MS = 15_000;

/** Whether a child origin is this worker's. A linked older child has no `workerId` in it. */
export function isWorkerOrigin(o: ChildOrigin, w: Worker): boolean {
  return o.workerId !== undefined ? o.workerId === w.workerId : o.childId === w.childId && o.worktree === w.worktree;
}

export type WorkService = ReturnType<typeof createWorkService>;

export function createWorkService(deps: WorkServiceDeps) {
  const git = deps.git ?? nodeGit;
  const now = deps.now ?? Date.now;
  const store = deps.store;
  /** Workers recorded before this are an earlier daemon's: what `reconcile` may judge. */
  const bootedAt = now();

  const event = (workId: string, actor: WorkActor, body: WorkEventBody, sourceKey: string = randomUUID(), at: number = now()): WorkEvent => {
    const subject = 'workerId' in body && body.workerId !== undefined ? body.workerId : body.type === 'worker-added' ? body.worker.workerId : workId;
    return { ...body, id: workEventId(workId, body.type, subject, sourceKey), workId, at, actor };
  };

  /** Apply one change, logging a refusal. */
  const record = (workId: string, body: WorkEventBody, actor: WorkActor = { kind: 'daemon' }, opts: { sourceKey?: string; at?: number; via?: WorkEventVia } = {}) => {
    const result = store.apply(workId, [event(workId, actor, body, opts.sourceKey, opts.at)], opts.via);
    if (result.outcome === 'refused') deps.log(`work ${workId}: ${body.type} refused: ${result.reason}`);
    return result;
  };

  /** The session that is this worker now: its live handle, else its newest registry record. */
  const sessionFor = (w: Worker): WorkerSession | undefined => {
    const at = (sessionId: string, live?: SessionHandle): WorkerSession => ({ sessionId, key: sessionKeyOf({ provider: w.provider, sessionId }), ...(live ? { live } : {}) });
    for (const h of deps.sessions.list()) {
      const o = parseChildOrigin(h.origin);
      if (o && h.sessionId && h.provider === w.provider && isWorkerOrigin(o, w)) return at(h.sessionId, h);
    }
    let newest: { sessionId: string; updatedAt: number } | undefined;
    for (const r of deps.registry.all()) {
      const o = parseChildOrigin(r.origin);
      if (o && r.provider === w.provider && isWorkerOrigin(o, w) && (!newest || r.updatedAt > newest.updatedAt)) newest = r;
    }
    return newest ? at(newest.sessionId) : undefined;
  };

  const rowFor = (w: Worker, s: WorkerSession | undefined): AgentSession | undefined => {
    const key = s?.key ?? (w.sessionId ? sessionKeyOf({ provider: w.provider, sessionId: w.sessionId }) : undefined);
    return (key ? deps.rows.get(key) : undefined) ?? s?.live?.liveSession;
  };

  /** A resume or compaction gives Claude a new id; the worker stays. */
  const link = (workId: string, w: Worker, s: WorkerSession | undefined): void => {
    if (s && s.sessionId !== w.sessionId) record(workId, { type: 'session-linked', workerId: w.workerId, sessionId: s.sessionId });
  };

  /** A turn began: what was checked or verified before it no longer describes the work. */
  const turnStarted = (workId: string, workerId: string, at: number = now(), via: WorkEventVia = 'daemon'): void => {
    store.apply(workId, [event(workId, { kind: 'daemon' }, { type: 'execution', workerId, signal: 'turn-started' }, randomUUID(), at)], via);
  };

  /**
   * Bring an item's workers up to what their sessions show now. A waiting prompt
   * is a turn still going. A turn nobody saw (typed in the UI, over before this
   * look) shows as session activity newer than what the record last took.
   */
  const observe = (workId: string): void => {
    for (const { workerId } of store.get(workId)?.workers ?? []) {
      const worker = () => store.get(workId)!.workers.find((x) => x.workerId === workerId)!;
      let w = worker();
      const s = sessionFor(w);
      link(workId, w, s);
      // Its session says its turns itself, and better than a row can.
      if (deps.defers?.(s?.live)) continue;
      const row = rowFor(w, s);
      if (!row) {
        // Nothing can see it. That is not a failure or a finished turn, only unknown.
        const live = s?.live && s.live.lifecycle !== 'ended' && s.live.lifecycle !== 'error';
        if (!live && BUSY_EXECUTIONS.has(w.execution) && w.certainty !== 'unknown' && now() - w.executionAt > UNSEEN_GRACE_MS) {
          record(workId, { type: 'certainty', workerId, certainty: 'unknown' }, undefined, { via: 'observed' });
        }
        continue;
      }
      const working = row.status === 'busy' || row.status === 'stuck' || row.status === 'blocked';
      const activity = Math.max(row.turnStartedAt ?? 0, row.lastActivityAt ?? 0);
      // A finished worker (its worktree gone) can do no more work.
      const newer = activity > w.executionAt && (w.worktree === undefined || deps.pathExists(w.worktree));
      // A row can lag the end of the turn that reported: that turn is not new work.
      const sameTurn = w.execution === 'reported' && row.turnStartedAt !== undefined && row.turnStartedAt <= w.executionAt;
      // Mid-turn under an earlier daemon, no session to ask and no sign of life
      // since: it may have died with the turn open. Unknown, not a finished turn.
      const live = s?.live !== undefined && s.live.lifecycle !== 'ended' && s.live.lifecycle !== 'error';
      if (!live && !working && BUSY_EXECUTIONS.has(w.execution) && (row.status === 'ended' || (w.executionAt < bootedAt && activity < bootedAt))) {
        // Just launched or sent to: the row may not have caught up.
        if (now() - w.executionAt < UNSEEN_GRACE_MS && w.executionAt >= bootedAt) continue;
        if (w.certainty !== 'unknown') record(workId, { type: 'certainty', workerId, certainty: 'unknown' }, undefined, { via: 'observed' });
        continue;
      }
      if (working) {
        if (sameTurn) continue;
        if (newer) turnStarted(workId, workerId, activity, 'observed');
        else if (!BUSY_EXECUTIONS.has(w.execution) || w.execution === 'launching') turnStarted(workId, workerId, now(), 'observed');
      } else {
        if (newer && !sameTurn) turnStarted(workId, workerId, activity, 'observed');
        // Just sent, and the session has not moved since: its row has not caught up yet.
        else if (BUSY_EXECUTIONS.has(w.execution) && row.status !== 'ended' && activity < w.executionAt && now() - w.executionAt < UNSEEN_GRACE_MS) continue;
        const backgroundTasks = s?.live?.backgroundTasks ?? 0;
        // Idle is not done while background work runs, and saying "running" again changes nothing.
        if (BUSY_EXECUTIONS.has(worker().execution) && !(backgroundTasks > 0 && worker().execution === 'running')) {
          record(workId, { type: 'execution', workerId, signal: 'turn-ended', backgroundTasks }, undefined, { via: 'observed' });
        }
      }
      w = worker();
      if (w.certainty === 'unknown') record(workId, { type: 'certainty', workerId, certainty: 'exact' }, undefined, { via: 'observed' });
    }
  };

  /** What git shows for each branch. Reads only, so a command can check and write with nothing in between. */
  const gather = async (workId: string): Promise<Map<string, DoneFacts>> => {
    const out = new Map<string, DoneFacts>();
    for (const w of store.get(workId)?.workers ?? []) {
      if (!w.branch || !w.repo || !w.worktree) continue;
      const facts = await inspectChildWorktree({ repoRoot: w.repo, path: w.worktree, branch: w.branch }, git).catch(() => undefined);
      if (facts) out.set(w.workerId, facts);
    }
    return out;
  };

  /** Write what `gather` found, then what the sessions show: a newer turn wins over a merge. */
  const settle = (workId: string, found: ReadonlyMap<string, DoneFacts>): void => {
    for (const w of store.get(workId)?.workers ?? []) {
      const facts = found.get(w.workerId);
      const integration = facts && integrationFrom(facts, w.baseCommit);
      if (integration && integration !== w.integration && w.integration !== 'discarded') {
        record(workId, { type: 'integration', workerId: w.workerId, integration });
      }
    }
    observe(workId);
  };

  /** `observe`, plus whether each branch is merged, read from git. */
  const refresh = async (workId: string): Promise<void> => settle(workId, await gather(workId));

  /**
   * Whether the commit an owner names can stand for a worker's merged work, when
   * git alone cannot say (branch removed by hand, or no known base). It must be
   * in the default branch, come after the worker's base, and contain the branch
   * if that still exists.
   */
  const proveMerged = async (w: Worker, commit: string): Promise<{ sha: string; into: string } | { error: string }> => {
    if (!w.branch || !w.repo || !w.worktree) return { error: 'That worker has no branch.' };
    const facts = await inspectChildWorktree({ repoRoot: w.repo, path: w.worktree, branch: w.branch }, git);
    const into = facts.defaultBranch;
    if (!into) return { error: 'There is no main or master branch to check against.' };
    if (facts.dirty.length > 0) return { error: 'Its worktree has uncommitted changes, which are not merged.' };
    const parsed = await git(['rev-parse', '--verify', '--quiet', `${commit}^{commit}`], w.repo);
    if (parsed.code !== 0) return { error: `There is no commit ${commit} in that repository.` };
    const sha = parsed.stdout.trim();
    const contains = async (older: string, newer: string) => (await git(['merge-base', '--is-ancestor', older, newer], w.repo!)).code === 0;
    if (!(await contains(sha, `refs/heads/${into}`))) return { error: `${commit} is not in ${into}.` };
    if (w.baseCommit && (sha === w.baseCommit || !(await contains(w.baseCommit, sha)))) return { error: `${commit} is not newer than the commit this worker started from.` };
    if (facts.head && !(await contains(facts.head, sha))) return { error: `${w.branch} has commits that ${commit} does not contain.` };
    return { sha, into };
  };

  const detail = (item: WorkItem): ControlWorkDetail => ({
    work: workItemView(item),
    evidence: item.evidence,
    ...(item.closeout.status === 'closed' ? { disposition: item.closeout.disposition } : {}),
    ...(item.implicit ? { implicit: true } : {}),
  });

  /** Close an item the daemon filed for a spawn, as that spawn ended. */
  const closeImplicit = (workId: string, ending: 'completed' | 'failed' | 'cancelled'): void => {
    const item = store.get(workId);
    if (!item?.implicit || item.closeout.status === 'closed') return;
    const actor: WorkActor = { kind: 'agent', agentId: item.ownerAgentId };
    // Cancelled stays cancelled (#252), whatever its workers came to.
    if (item.state === 'cancelled') {
      record(workId, { type: 'close', disposition: 'abandoned' }, actor);
      return;
    }
    if (item.state !== ending) record(workId, { type: 'work-state', state: ending }, actor);
    record(workId, { type: 'close', disposition: ending === 'completed' ? 'accepted' : 'abandoned' }, actor);
  };

  /** An implicit item ends once its workers are finished and nothing of theirs is unsettled. */
  const closeFinished = (workId: string): void => {
    const item = store.get(workId);
    const done = (w: Worker) => !BUSY_EXECUTIONS.has(w.execution) && w.integration !== 'pending' && !(w.worktree && deps.pathExists(w.worktree));
    if (!item?.implicit || item.workers.length === 0 || !item.workers.every(done)) return;
    const last = item.workers[item.workers.length - 1];
    closeImplicit(workId, last.execution === 'failed' ? 'failed' : last.integration === 'discarded' ? 'cancelled' : 'completed');
  };

  return {
    store,
    now,
    event,
    record,
    turnStarted,
    sessionFor,
    observe,
    refresh,
    closeImplicit,
    closeFinished,

    create(ownerAgentId: string, input: { objective: string; title?: string; criteria?: readonly string[]; createKey: string; folder?: string; implicit?: boolean }) {
      return store.create({
        id: workItemId(ownerAgentId, input.createKey),
        ownerAgentId,
        project: deps.projectRef(input.folder),
        objective: input.objective,
        ...(input.title !== undefined ? { title: input.title } : {}),
        ...(input.criteria ? { criteria: input.criteria } : {}),
        ...(input.implicit ? { implicit: true } : {}),
      });
    },

    projectRef: deps.projectRef,

    /** The worker's own completion report (`aw work report`): a claim, never proof. The same request twice is one. */
    report(workId: string, workerId: string, summary: string, requestId: string = randomUUID()): { outcome: 'applied' | 'unchanged' | 'refused'; message: string } {
      const held = store.get(workId)?.workers.find((w) => w.workerId === workerId);
      if (held && !BUSY_EXECUTIONS.has(held.execution)) {
        // Its turn is running but not on record yet: record it first, or the report would read as the turn over.
        const s = sessionFor(held);
        const status = rowFor(held, s)?.status;
        if (s?.live?.lifecycle === 'running' || status === 'busy' || status === 'stuck' || status === 'blocked') turnStarted(workId, workerId);
      }
      const result = record(workId, { type: 'report', workerId, summary }, { kind: 'worker', workerId }, { sourceKey: requestId, via: 'report' });
      if (result.outcome === 'applied') return { outcome: 'applied', message: 'Reported.' };
      if (result.outcome === 'refused') return { outcome: 'refused', message: result.reason };
      if (result.outcome === 'missing') return { outcome: 'refused', message: 'Its work record is gone.' };
      return { outcome: 'unchanged', message: 'Already reported.' };
    },

    /** Newest first. `all`: closed items too. */
    list(filter: { ownerAgentId?: string; all?: boolean } = {}): WorkItemView[] {
      const wanted = () => store.list.filter((i) => (filter.ownerAgentId === undefined || i.ownerAgentId === filter.ownerAgentId) && (filter.all || i.closeout.status === 'open'));
      for (const item of wanted()) if (item.closeout.status === 'open') observe(item.id);
      return wanted()
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map(workItemView);
    },

    detail,

    async read(workId: string): Promise<ControlWorkDetail | undefined> {
      await refresh(workId);
      const item = store.get(workId);
      return item && detail(item);
    },

    async update(workId: string, update: WorkUpdate, actor: WorkActor): Promise<WorkUpdateResult | undefined> {
      const seen = store.get(workId);
      if (!seen) return undefined;
      // Recording work as thrown away is the user's, unless the agent's policy says otherwise (#249).
      if (actor.kind === 'agent' && update.discard && deps.mayDiscard?.(actor.agentId) !== true) {
        deps.log(`policy: refused a discard on work ${workId} for durable agent ${actor.agentId}`);
        return { outcome: 'refused', message: DISCARD_REFUSAL, work: detail(seen) };
      }
      // Everything slow first. From the version check to the write nothing else can run.
      const found = await gather(workId);
      let proof: { workerId: string; sha: string; into: string } | undefined;
      let unproven: string | undefined;
      if (update.merged) {
        const worker = store.get(workId)?.workers.find((w) => w.workerId === update.merged!.workerId);
        const checked = worker ? await proveMerged(worker, update.merged.commit) : { error: 'This work has no such worker.' };
        if ('error' in checked) unproven = checked.error;
        else proof = { workerId: worker!.workerId, ...checked };
      }
      const current = store.get(workId);
      if (!current) return undefined;
      // Against what the caller saw, before this command's own refresh moves the version.
      if (update.expectedVersion !== undefined && update.expectedVersion !== current.version) {
        return { outcome: 'stale', message: `The work changed since version ${update.expectedVersion}; read it again.`, work: detail(current) };
      }
      settle(workId, found);
      if (unproven) return { outcome: 'refused', message: unproven, work: detail(store.get(workId)!) };
      const merging = proof && store.get(workId)!.workers.find((w) => w.workerId === proof.workerId)!;
      if (merging && (BUSY_EXECUTIONS.has(merging.execution) || merging.integration === 'discarded')) {
        return { outcome: 'refused', message: BUSY_EXECUTIONS.has(merging.execution) ? 'That worker is still working.' : 'That work was discarded.', work: detail(store.get(workId)!) };
      }
      const bodies: WorkEventBody[] = [];
      if (update.criteria) bodies.push({ type: 'criteria', criteria: update.criteria });
      if (update.evidence) {
        const e = update.evidence;
        bodies.push({ type: 'evidence', kind: e.result === 'none' ? 'note' : 'check', result: e.result, summary: e.summary, ...(e.commit ? { commit: e.commit } : {}), ...(e.workerId ? { workerId: e.workerId } : {}) });
      }
      if (proof) {
        // The claim is the caller's, so it is kept as their note; `merged` itself is what git confirmed.
        bodies.push({ type: 'evidence', kind: 'note', result: 'none', summary: `Merged: ${proof.sha.slice(0, 12)} is in ${proof.into}.`, commit: proof.sha, workerId: proof.workerId });
        bodies.push({ type: 'integration', workerId: proof.workerId, integration: 'merged' });
      }
      if (update.discard) bodies.push({ type: 'integration', workerId: update.discard, integration: 'discarded' });
      if (update.state) bodies.push({ type: 'work-state', state: update.state });
      if (update.verification) bodies.push({ type: 'verification', verdict: update.verification });
      if (update.close) bodies.push({ type: 'close', disposition: update.close });
      const at = now();
      const requestId = update.requestId ?? randomUUID();
      const byDaemon = (body: WorkEventBody) => proof !== undefined && body.type === 'integration' && body.integration === 'merged';
      const result = store.apply(workId, bodies.map((body) => event(workId, byDaemon(body) ? { kind: 'daemon' } : actor, body, requestId, at)));
      if (result.outcome === 'missing') return undefined;
      const outcome = result.outcome === 'applied' || result.outcome === 'refused' ? result.outcome : 'unchanged';
      const message = result.outcome === 'refused' ? result.reason : outcome === 'applied' ? 'Updated.' : 'Nothing to change.';
      if (outcome === 'applied') closeFinished(workId);
      return { outcome, message, work: detail(store.get(workId) ?? result.item) };
    },

    /** Keep open records current as sessions change: their ids, and turns as they start and end. */
    syncSessions(): void {
      for (const item of store.list) {
        if (item.closeout.status === 'open') observe(item.id);
      }
    },

    /**
     * After a restart: settle the workers an earlier daemon left `launching`
     * (contract §5), and mark what nothing can see as unknown. Removes nothing.
     * `inFlight`: spawns this daemon is still running.
     */
    reconcile(inFlight: (w: Worker) => boolean = () => false): void {
      for (const item of store.list) {
        if (item.closeout.status !== 'open') continue;
        for (const w of item.workers) {
          if (!BUSY_EXECUTIONS.has(w.execution) || w.sessionAt >= bootedAt || inFlight(w)) continue;
          const s = sessionFor(w);
          if (s) {
            link(item.id, w, s);
          } else if (w.sessionId || w.execution !== 'launching') {
            if (!rowFor(w, undefined)) record(item.id, { type: 'certainty', workerId: w.workerId, certainty: 'unknown' });
          } else {
            const orphan = w.worktree !== undefined && deps.pathExists(w.worktree);
            record(item.id, { type: 'execution', workerId: w.workerId, signal: 'failed' });
            deps.log(`work ${item.id}: worker ${w.childId ?? w.workerId} was interrupted while starting${orphan ? '; its worktree is kept' : ''}`);
            if (!orphan) {
              record(item.id, { type: 'integration', workerId: w.workerId, integration: 'none' });
              closeImplicit(item.id, 'failed');
            }
          }
        }
        observe(item.id);
      }
    },
  };
}
