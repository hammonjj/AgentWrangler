/**
 * Work records as the application keeps them (#242,
 * `docs/plans/project-workspaces.md`): the one writer of `WorkStore`, turning
 * what the daemon sees and what an owner asks into `applyWorkEvent` events.
 *
 * Who may ask is decided by the caller (`authorize`, in the control backend);
 * `applyWorkEvent` checks the actor again.
 *
 * Lifecycle capture is #243's. Until then the records catch up when they are
 * read or changed (`observe`): a turn that started and ended between two looks
 * is not seen.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import { checkoutFor } from '../core/checkout';
import { inspectChildWorktree, integrationFrom, nodeGit, type GitExec } from '../core/childWorktree';
import type { ControlWorkDetail, ControlWorkUpdateResult } from '../core/control/protocol';
import type { SessionHandle } from '../core/session/sessionHandle';
import type { SessionExecutors } from '../core/session/sessionExecutors';
import type { SessionRegistry } from '../core/session/sessionRegistry';
import type { SessionStore } from '../core/sessionStore';
import type { WorkStore } from '../core/workStore';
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
  state?: Exclude<WorkState, 'planned'>;
  verification?: VerificationState;
  close?: Disposition;
  expectedVersion?: number;
  /** The command's own id: the same command twice applies once. */
  requestId?: string;
}

export type WorkUpdateResult = ControlWorkUpdateResult;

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
  const record = (workId: string, body: WorkEventBody, actor: WorkActor = { kind: 'daemon' }) => {
    const result = store.apply(workId, [event(workId, actor, body)]);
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

  /** Bring an item's workers up to what their sessions show now. */
  const observe = (workId: string): void => {
    for (const w of store.get(workId)?.workers ?? []) {
      const s = sessionFor(w);
      link(workId, w, s);
      const status = rowFor(w, s)?.status;
      if (status === undefined || status === 'blocked') continue;
      const working = status === 'busy' || status === 'stuck';
      if (working && w.execution !== 'running') record(workId, { type: 'execution', workerId: w.workerId, signal: 'turn-started' });
      else if (!working && (w.execution === 'launching' || w.execution === 'running' || w.execution === 'blocked' || w.execution === 'rate-limited')) record(workId, { type: 'execution', workerId: w.workerId, signal: 'turn-ended' });
      else if (w.certainty === 'unknown') record(workId, { type: 'certainty', workerId: w.workerId, certainty: 'exact' });
    }
  };

  /** `observe`, plus whether each branch is merged, read from git. */
  const refresh = async (workId: string): Promise<void> => {
    observe(workId);
    for (const w of store.get(workId)?.workers ?? []) {
      if (!w.branch || !w.repo || !w.worktree || w.integration === 'discarded') continue;
      const facts = await inspectChildWorktree({ repoRoot: w.repo, path: w.worktree, branch: w.branch }, git).catch(() => undefined);
      const integration = facts && integrationFrom(facts, w.baseCommit);
      // Read again: it may have moved while git ran.
      const current = store.get(workId)?.workers.find((x) => x.workerId === w.workerId);
      if (integration && current && current.integration !== integration && current.integration !== 'discarded') {
        record(workId, { type: 'integration', workerId: w.workerId, integration });
      }
    }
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
    if (item.state !== ending) record(workId, { type: 'work-state', state: ending }, actor);
    record(workId, { type: 'close', disposition: ending === 'completed' ? 'accepted' : 'abandoned' }, actor);
  };

  return {
    store,
    now,
    event,
    record,
    sessionFor,
    observe,
    refresh,
    closeImplicit,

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
      // Checked against what the caller saw, before refreshing moves the version itself.
      if (update.expectedVersion !== undefined && update.expectedVersion !== seen.version) {
        return { outcome: 'stale', message: `The work changed since version ${update.expectedVersion}; read it again.`, work: detail(seen) };
      }
      await refresh(workId);
      const bodies: WorkEventBody[] = [];
      if (update.criteria) bodies.push({ type: 'criteria', criteria: update.criteria });
      if (update.evidence) {
        const e = update.evidence;
        bodies.push({ type: 'evidence', kind: e.result === 'none' ? 'note' : 'check', result: e.result, summary: e.summary, ...(e.commit ? { commit: e.commit } : {}), ...(e.workerId ? { workerId: e.workerId } : {}) });
      }
      if (update.discard) bodies.push({ type: 'integration', workerId: update.discard, integration: 'discarded' });
      if (update.state) bodies.push({ type: 'work-state', state: update.state });
      if (update.verification) bodies.push({ type: 'verification', verdict: update.verification });
      if (update.close) bodies.push({ type: 'close', disposition: update.close });
      const at = now();
      const requestId = update.requestId ?? randomUUID();
      const result = store.apply(workId, bodies.map((body) => event(workId, actor, body, requestId, at)));
      if (result.outcome === 'missing') return undefined;
      const outcome = result.outcome === 'applied' || result.outcome === 'refused' ? result.outcome : 'unchanged';
      const message = result.outcome === 'refused' ? result.reason : outcome === 'applied' ? 'Updated.' : 'Nothing to change.';
      return { outcome, message, work: detail(result.item) };
    },

    /** Link the current session id of every open worker. */
    syncSessions(): void {
      for (const item of store.list) {
        if (item.closeout.status !== 'open') continue;
        for (const w of item.workers) link(item.id, w, sessionFor(w));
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
