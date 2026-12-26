/**
 * Child conversations (#198) as the application runs them: a durable agent's
 * conversation spawns an ordinary conversation in its own worktree, drives it,
 * and finishes it once its branch is merged. `docs/plans/child-conversations.md`.
 *
 * Who may act on which child is not decided here: the control backend asks
 * `authorize` as the calling agent's principal, with the target's child owner
 * on the resource (`core/access.ts`). This module resolves the caller and the
 * target, and does the work once that has passed.
 *
 * A child is found by its origin (`{kind: 'child'}`), on the live handle or in
 * the registry, which carries it across resumes and id changes. Its `childId`
 * is stable, so a Claude child that took a new id is still the same child.
 *
 * Every spawn is also a worker on a work item (#242): recorded before the
 * worktree exists, and kept after `done`. A worker whose session cannot be
 * found (an interrupted launch) is still a child, from its record.
 */
import { randomUUID } from 'node:crypto';
import {
  addChildWorktree,
  branchCreatedAt,
  inspectChildWorktree,
  integrationFrom,
  nodeGit,
  planChildWorktree,
  removeChildWorktree,
  repoRootOf,
  doneDecision,
  type ChildWorktreePlan,
  type DoneFacts,
  type GitExec,
} from '../core/childWorktree';
import type { DurableAgentStore } from '../core/durableAgentStore';
import type { LaunchDefaults } from '../core/launchDefaults';
import type { SessionExecutors } from '../core/session/sessionExecutors';
import type { SessionHandle } from '../core/session/sessionHandle';
import type { SessionRegistry } from '../core/session/sessionRegistry';
import type { SessionStore } from '../core/sessionStore';
import type { StopOutcome } from '../core/control/protocol';
import { resolveSessionRef } from '../core/control/protocol';
import { DISCARD_REFUSAL, refusalMessage, retryRefusal, startRefusal, type AgentPolicy } from '../shared/agentPolicy';
import type { AdmissionState } from '../shared/scheduledJobs';
import { childCallerDecision, childInstructions, childOrigin, parseChildOrigin, type AgentChildView, type ChildOrigin, type ChildRowInfo } from '../shared/childConversations';
import { sessionKeyOf, type DurableAgent } from '../shared/durableAgents';
import { displayTitle, type AgentSession } from '../shared/model';
import { projectId } from '../shared/projects';
import { BUSY_EXECUTIONS, MAX_WORK_OBJECTIVE,workerId as workerIdOf, type Worker, type WorkItem } from '../shared/workItems';
import { isWorkerOrigin, type WorkService } from './workService';

export interface ChildConversationDeps {
  agents: Pick<DurableAgentStore, 'get' | 'holderOf'>;
  store: Pick<SessionStore, 'sessions' | 'get'>;
  sessions: Pick<SessionExecutors, 'list' | 'get' | 'launch'>;
  registry: Pick<SessionRegistry, 'all' | 'get'>;
  launchDefaults: Pick<LaunchDefaults, 'request'>;
  work: WorkService;
  /** What each agent may do (#249), and the pause and plan usage a start is admitted against. */
  policy: {
    get(agentId: string): AgentPolicy;
    admission(provider: 'claude' | 'codex'): AdmissionState;
  };
  /** Whether a path exists. A child whose worktree is gone is finished, and leaves its agent's list. */
  pathExists(path: string): boolean;
  stopSession(key: string, opts: { force?: boolean }): Promise<StopOutcome | 'gone'>;
  /** Resume an idle child and send it `text`, as typing to it in the pane does. Throws with the reason. */
  resumeAndSend(key: string, text: string): Promise<void>;
  git?: GitExec;
  log: (line: string) => void;
}

/** One child: its origin, and the session that is it now. */
export interface ChildEntry {
  origin: ChildOrigin;
  provider: 'claude' | 'codex';
  sessionId: string;
  key: string;
  live?: SessionHandle;
  /** Known only from its work record: no session of it can be found. */
  recorded?: boolean;
}

export type ChildResolution = { key: string; entry?: ChildEntry } | { error: 'notFound' } | { error: 'ambiguous'; matches: { key: string; sessionId: string; title: string }[] };

export interface SpawnParams {
  prompt: string;
  provider?: 'claude' | 'codex';
  folder?: string;
  name?: string;
  /** The work item it is for; without one the daemon files an implicit item. */
  workId?: string;
  /** The request's idempotency key: the same one twice is one worker. */
  spawnKey?: string;
  /** The worker this is another attempt at. */
  retryOf?: string;
}

export interface SpawnResult {
  child: AgentChildView;
  repo: string;
  note?: string;
  workId: string;
  workerId: string;
}

export interface ChildConversations {
  /** The durable agent a conversation is, for a child action, or why it may not act. */
  callerOf(origin: { provider: string; sessionId: string }): { agent: DurableAgent } | { refused: string; message: string };
  /** What a session row says about the child it is (host decorates); undefined for any other. */
  rowInfo(provider: string, sessionId: string): ChildRowInfo | undefined;
  isChild(provider: string, sessionId: string): boolean;
  /** The resume instructions of a child, or undefined for any other session. */
  resumeInstructions(origin: unknown, provider: 'claude' | 'codex'): string | undefined;
  /** An agent's children that are not finished (their worktree still exists), newest first. */
  list(agentId: string): AgentChildView[];
  /** The agent's workers whose worktree is gone, from the records, newest first. */
  history(agentId: string): AgentChildView[];
  view(entry: ChildEntry): AgentChildView;
  /** A child by its id, a session id or prefix, or a key. A non-child session resolves without `entry`. */
  resolve(ref: string): ChildResolution;
  spawn(agent: DurableAgent, caller: { provider: 'claude' | 'codex'; sessionId: string }, params: SpawnParams): Promise<SpawnResult>;
  /** `byUser`: the user is steering, so the agent's own limits (#249) do not stand in the way. */
  send(entry: ChildEntry, text: string, byUser?: boolean): Promise<{ outcome: 'applied' | 'stale' | 'gone' | 'unsupported'; reason?: string }>;
  stop(entry: ChildEntry, force: boolean): Promise<StopOutcome | 'gone'>;
  /** `byUser`: the user asked, so a discard needs no policy permission. Default: the owning agent asked. */
  done(entry: ChildEntry, discard: boolean, byUser?: boolean): Promise<{ outcome: 'done' | 'refused'; message: string }>;
  /** The child a work record names, whether or not a session of it can be found. */
  entryFor(workId: string, workerId: string): ChildEntry | undefined;
  /** Settles once no worker of this item is still being launched. */
  launched(workId: string): Promise<void>;
  /** Put a child that has no work record (started before #242) on a work item of its agent's. */
  link(entry: ChildEntry, workId: string): Promise<{ outcome: 'linked' | 'refused'; message: string }>;
  /** The work record a child's own conversation is (#243), for its report; undefined for any other session. */
  workerOf(origin: { provider: string; sessionId: string }): { workId: string; ownerAgentId: string; workerId: string } | undefined;
  /** Settle what an earlier daemon left half-started. Removes nothing. */
  reconcile(): void;
  /**
   * Finish children nobody will finish (#235): no live session, no row (it
   * never had a transcript: its first prompt never ran), and a worktree that
   * is clean with nothing unmerged. Returns the child ids it finished.
   */
  expireNeverStarted(): Promise<string[]>;
}

const OTHER_PROJECT = 'That work belongs to another project; a work item has one repository.';

export function createChildConversations(deps: ChildConversationDeps): ChildConversations {
  const git = deps.git ?? nodeGit;
  const work = deps.work;

  const originOfSession = (sessionId: string): unknown => deps.sessions.get(sessionId)?.origin ?? deps.registry.get(sessionId)?.origin;

  const recordOf = (o: ChildOrigin) => work.store.findWorker((w) => isWorkerOrigin(o, w));

  /** A child from its record alone, or from the session that is that worker now. */
  const entryOfWorker = (item: WorkItem, w: Worker): ChildEntry | undefined => {
    if (!w.childId || !w.worktree || !w.branch || !w.repo) return undefined;
    const s = work.sessionFor(w);
    const sessionId = s?.sessionId ?? w.sessionId;
    const origin = childOrigin({
      agentId: item.ownerAgentId,
      childId: w.childId,
      parent: { provider: w.provider, sessionId: sessionId ?? w.childId },
      worktree: w.worktree,
      branch: w.branch,
      repo: w.repo,
      workItemId: item.id,
      workerId: w.workerId,
    });
    return {
      origin,
      provider: w.provider,
      sessionId: sessionId ?? w.childId,
      key: `${w.provider}:${sessionId ?? w.childId}`,
      ...(s?.live ? { live: s.live } : {}),
      ...(s ? {} : { recorded: true }),
    };
  };

  /**
   * Every child, by child id: the live handle when there is one, else its newest
   * record. A child id is free again after `done`, so where a worktree exists
   * the worker that record puts in it wins over an older session of that id.
   */
  const entries = (): Map<string, ChildEntry> => {
    const out = new Map<string, ChildEntry>();
    for (const h of deps.sessions.list()) {
      const o = parseChildOrigin(h.origin);
      if (!o || !h.sessionId || out.has(o.childId)) continue;
      out.set(o.childId, { origin: o, provider: h.provider, sessionId: h.sessionId, key: sessionKeyOf({ provider: h.provider, sessionId: h.sessionId }), live: h });
    }
    const newest = new Map<string, { at: number; entry: ChildEntry }>();
    for (const r of deps.registry.all()) {
      const o = parseChildOrigin(r.origin);
      if (!o || out.has(o.childId)) continue;
      const seen = newest.get(o.childId);
      if (seen && seen.at >= r.updatedAt) continue;
      newest.set(o.childId, { at: r.updatedAt, entry: { origin: o, provider: r.provider, sessionId: r.sessionId, key: sessionKeyOf({ provider: r.provider, sessionId: r.sessionId }) } });
    }
    for (const [id, { entry }] of newest) out.set(id, entry);

    const claimed = new Set<string>();
    const workers = work.store.list
      .flatMap((item) => item.workers.map((worker) => ({ item, worker })))
      .sort((a, b) => Number(b.item.closeout.status === 'open') - Number(a.item.closeout.status === 'open') || b.worker.sessionAt - a.worker.sessionAt);
    for (const { item, worker } of workers) {
      const id = worker.childId;
      if (!id || !worker.worktree || claimed.has(id)) continue;
      const exists = deps.pathExists(worker.worktree);
      if (!exists && item.closeout.status !== 'open') continue;
      const held = out.get(id);
      if (held && isWorkerOrigin(held.origin, worker)) {
        claimed.add(id);
        continue;
      }
      if (held && !exists) continue;
      const entry = entryOfWorker(item, worker);
      if (!entry) continue;
      claimed.add(id);
      out.set(id, entry);
    }
    return out;
  };

  const rowOf = (entry: ChildEntry): AgentSession | undefined => deps.store.get(entry.key) ?? entry.live?.liveSession;

  const view = (entry: ChildEntry): AgentChildView => {
    const row = rowOf(entry);
    const needsYou = row?.status === 'blocked' || entry.live?.pendingQuestion !== undefined || entry.live?.pendingPlan !== undefined;
    const record = recordOf(entry.origin);
    return {
      childId: entry.origin.childId,
      key: entry.key,
      provider: entry.provider,
      branch: entry.origin.branch,
      worktree: entry.origin.worktree,
      ...(row ? { title: displayTitle(row), status: row.status, lastActivityAt: row.lastActivityAt } : {}),
      ...(needsYou ? { needsYou: true } : {}),
      ...(record ? { workId: record.item.id, workerId: record.worker.workerId, execution: record.worker.execution } : {}),
      ...(deps.pathExists(entry.origin.worktree) ? {} : { finished: true }),
    };
  };

  // ---- policy (#249) ----

  /** Messages being delivered to a worker that was not busy: each holds a slot until its turn is on record. */
  const sending = new Set<string>();

  /**
   * The agent's workers that are busy now, by child id, `except` aside. An
   * idle or reported child takes no slot. A finished one (worktree gone) takes
   * none either; one whose state is unknown does, until it is stopped.
   */
  const busyChildren = (agentId: string, except?: string): string[] => {
    const items = work.store.list.filter((i) => i.ownerAgentId === agentId);
    for (const i of items) if (i.closeout.status === 'open') work.observe(i.id);
    const busy = new Map<string, string>();
    for (const item of work.store.list) {
      if (item.ownerAgentId !== agentId) continue;
      for (const w of item.workers) {
        const launching = inFlight.has(w.workerId);
        const working = BUSY_EXECUTIONS.has(w.execution) && (launching || !w.worktree || deps.pathExists(w.worktree));
        if (working || sending.has(w.workerId)) busy.set(w.workerId, w.childId ?? w.workerId);
      }
    }
    // Children from before work records (#242) are known only by their rows.
    for (const e of entries().values()) {
      if (e.origin.agentId !== agentId || recordOf(e.origin) || !deps.pathExists(e.origin.worktree)) continue;
      const status = rowOf(e)?.status;
      if (status === 'busy' || status === 'stuck' || status === 'blocked') busy.set(e.origin.childId, e.origin.childId);
    }
    if (except !== undefined) busy.delete(except);
    return [...busy.values()];
  };

  const refused = (agentId: string, what: string, reason: string): string => {
    deps.log(`policy: refused ${what} for durable agent ${agentId}: ${reason}`);
    return refusalMessage(reason);
  };

  // ---- spawn ----

  /** Choosing a name and recording it happen one spawn at a time, so two never choose the same. */
  let planning: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = planning.then(fn, fn);
    planning = run.catch(() => undefined);
    return run;
  };
  /** Spawns running now, by owner and key: a retry that overtakes the first joins it. */
  const spawning = new Map<string, Promise<SpawnResult>>();
  const inFlight = new Set<string>();
  const launches = new Map<string, { workId: string; done: Promise<unknown> }>();

  /**
   * Everything that changes one worktree or the session in it (send, stop, done,
   * expiry) happens one at a time, so `done` never removes a tree a message is
   * on its way to.
   */
  const queues = new Map<string, Promise<unknown>>();
  const onWorktree = <T>(worktree: string, fn: () => Promise<T>): Promise<T> => {
    const run = (queues.get(worktree) ?? Promise.resolve()).then(fn, fn);
    const tail: Promise<unknown> = run
      .catch(() => undefined)
      .then(() => {
        if (queues.get(worktree) === tail) queues.delete(worktree);
      });
    queues.set(worktree, tail);
    return run;
  };

  /** Why work recorded as over takes nothing more. */
  const overReason = (item: WorkItem): string | undefined =>
    item.closeout.status === 'closed' ? 'That work is closed.' : item.state === 'cancelled' ? 'That work was cancelled; reopen it first (aw work update --state active).' : undefined;

  /** The worker this agent's spawn key already made, if any. */
  const priorSpawn = (agentId: string, spawnKey: string) => work.store.findWorker((w, item) => item.ownerAgentId === agentId && w.spawnKey === spawnKey);

  const priorResult = (item: WorkItem, w: Worker): SpawnResult => {
    const entry = entryOfWorker(item, w);
    if (!entry) throw new Error('That spawn key names a worker with no child to show.');
    const failed = w.execution === 'failed' && !deps.pathExists(w.worktree ?? '');
    if (failed) throw new Error(`That spawn already failed (${w.childId}); start it again with a new key.`);
    return { child: view(entry), repo: w.repo!, workId: item.id, workerId: w.workerId, note: 'This spawn had already been made; nothing new was started.' };
  };

  /** A launch that did not happen: the record says so, and an implicit item ends with it. */
  const failSpawn = (workId: string, id: string, worktree: string) => {
    work.record(workId, { type: 'execution', workerId: id, signal: 'failed' });
    if (deps.pathExists(worktree)) return;
    work.record(workId, { type: 'integration', workerId: id, integration: 'none' });
    work.closeImplicit(workId, 'failed');
  };

  const launchChild = async (agent: DurableAgent, caller: { provider: 'claude' | 'codex'; sessionId: string }, params: SpawnParams, spawnKey: string): Promise<SpawnResult> => {
    const provider = params.provider ?? agent.provider;
    const callerKey = sessionKeyOf(caller);
    const folder = params.folder ?? deps.store.get(callerKey)?.cwd ?? deps.sessions.get(caller.sessionId)?.cwd;
    if (!folder) throw new Error('Could not tell which folder this conversation is in; pass --folder <dir>.');
    const root = await repoRootOf(folder, git);
    if ('error' in root) throw new Error(root.error);

    // Intent first: the record exists before the worktree does.
    const planned = await oneAtATime(async (): Promise<{ plan: ChildWorktreePlan; item: WorkItem; id: string }> => {
      let item = params.workId === undefined ? undefined : work.store.get(params.workId);
      if (params.workId !== undefined) {
        if (!item || item.ownerAgentId !== agent.id) throw new Error(`You have no work item ${params.workId}.`);
        if (!sameProject(item, root.root)) throw new Error(OTHER_PROJECT);
      } else if (params.retryOf !== undefined) {
        throw new Error('A retry needs the work item it belongs to (--work).');
      }
      // One attempt follows one attempt, and only once it is over. Inside the
      // queue, so two retries of one worker cannot both get through.
      if (item && params.retryOf !== undefined) {
        work.observe(item.id);
        const workers = work.store.get(item.id)!.workers;
        const next = workers.find((w) => w.retryOf === params.retryOf);
        if (next) throw new Error(`That attempt was already retried as ${next.childId ?? next.workerId} (${next.workerId}); retry that one instead.`);
        const old = workers.find((w) => w.workerId === params.retryOf);
        if (old && BUSY_EXECUTIONS.has(old.execution)) throw new Error(`${old.childId ?? old.workerId} may still be working; stop it before retrying it.`);
      }
      // Policy, before anything is created. Inside the queue, so the spawn
      // ahead of this one is already on record as a busy worker.
      const policy = deps.policy.get(agent.id);
      const why =
        startRefusal(policy, { busy: busyChildren(agent.id), admission: deps.policy.admission(provider), now: work.now() }) ??
        (item ? retryRefusal(policy, item.workers, params.retryOf) : undefined);
      if (why) throw new Error(refused(agent.id, `a ${provider} child start`, why));
      const reserved = new Set(entries().keys());
      for (const i of work.store.list) if (i.closeout.status === 'open') for (const w of i.workers) if (w.childId) reserved.add(w.childId);
      const plan = await planChildWorktree(root.root, params.name ?? params.prompt, { reserved, git });
      if (!item) {
        const made = work.create(agent.id, {
          objective: params.prompt.trim().slice(0, MAX_WORK_OBJECTIVE),
          ...(params.name ? { title: params.name } : {}),
          createKey: spawnKey,
          folder: root.root,
          implicit: true,
        });
        if ('error' in made) throw new Error(made.error);
        item = made.item;
      }
      const id = workerIdOf(item.id, spawnKey);
      const added = work.record(item.id, {
        type: 'worker-added',
        worker: {
          workerId: id,
          spawnKey,
          childId: plan.slug,
          ...(params.retryOf !== undefined ? { retryOf: params.retryOf } : {}),
          provider,
          repo: root.root,
          worktree: plan.path,
          branch: plan.branch,
          baseCommit: plan.baseCommit,
        },
      });
      if (added.outcome !== 'applied') throw new Error(added.outcome === 'refused' ? added.reason : 'The work record could not be written.');
      inFlight.add(id);
      return { plan, item, id };
    });
    const { plan, item, id } = planned;

    let settled: () => void = () => undefined;
    launches.set(id, { workId: item.id, done: new Promise<void>((resolve) => (settled = resolve)) });
    try {
      try {
        await addChildWorktree(plan, git);
      } catch (error) {
        failSpawn(item.id, id, plan.path);
        throw error;
      }
      const origin = childOrigin({ agentId: agent.id, childId: plan.slug, parent: { provider: caller.provider, sessionId: caller.sessionId }, worktree: plan.path, branch: plan.branch, repo: root.root, workItemId: item.id, workerId: id });
      const instructions = childInstructions(origin, agent.name, provider);
      let handle: SessionHandle;
      const preferred = deps.policy.get(agent.id)[provider];
      try {
        handle = await deps.sessions.launch(
          deps.launchDefaults.request(provider, plan.path, {
            ...preferred,
            ...(provider === 'claude'
              ? { sessionId: randomUUID(), policy: { claude: { conversationInstructions: instructions } } }
              : { policy: { codex: { developerInstructions: instructions } } }),
            origin,
          }),
        );
      } catch (error) {
        // Nothing ran in it: take the fresh worktree and branch away again.
        await removeChildWorktree({ repoRoot: root.root, path: plan.path, branch: plan.branch }, { registered: true, clean: false, deleteBranch: true }, git).catch(() => undefined);
        failSpawn(item.id, id, plan.path);
        throw error;
      }
      deps.log(`durable agent ${agent.id} started a ${provider} child conversation ${plan.slug}`);
      const linkSession = () => {
        if (handle.sessionId) work.record(item.id, { type: 'session-linked', workerId: id, sessionId: handle.sessionId });
      };
      linkSession();
      // Cancelled while it was starting: it is never given the work.
      const cancelled = work.store.get(item.id)?.state === 'cancelled';
      const outcome = cancelled ? ('unsupported' as const) : await handle.send(params.prompt).catch(() => 'unsupported' as const);
      if (outcome === 'applied') work.turnStarted(item.id, id);
      // Codex may name the thread only once it has a turn.
      if (work.store.get(item.id)?.workers.find((w) => w.workerId === id)?.sessionId !== handle.sessionId) linkSession();
      const sessionId = handle.sessionId;
      const entry: ChildEntry = sessionId
        ? { origin, provider, sessionId, key: sessionKeyOf({ provider, sessionId }), live: handle }
        : { origin, provider, sessionId: plan.slug, key: `${provider}:${plan.slug}`, live: handle };
      return {
        child: view(entry),
        repo: root.root,
        workId: item.id,
        workerId: id,
        ...(outcome !== 'applied' ? { note: cancelled ? 'The work was cancelled while it was starting, so it was not given the prompt.' : 'The child started but did not take the prompt; send it again with aw child send.' } : {}),
      };
    } finally {
      inFlight.delete(id);
      launches.delete(id);
      settled();
    }
  };

  return {
    callerOf(origin) {
      const held = deps.agents.holderOf(origin.provider, origin.sessionId);
      const decision = childCallerDecision(held?.agent.id, originOfSession(origin.sessionId));
      if ('refused' in decision) return decision;
      return { agent: held!.agent };
    },

    rowInfo(_provider, sessionId) {
      const o = parseChildOrigin(originOfSession(sessionId));
      if (!o) return undefined;
      const agent = deps.agents.get(o.agentId);
      const workId = o.workItemId ?? recordOf(o)?.item.id;
      return {
        agentId: o.agentId,
        agentName: agent?.name ?? 'a deleted agent',
        childId: o.childId,
        ...(agent?.current ? { parentKey: sessionKeyOf(agent.current) } : {}),
        ...(workId ? { workId } : {}),
      };
    },

    isChild: (_provider, sessionId) => parseChildOrigin(originOfSession(sessionId)) !== undefined,

    resumeInstructions(origin, provider) {
      const o = parseChildOrigin(origin);
      return o ? childInstructions(o, deps.agents.get(o.agentId)?.name, provider) : undefined;
    },

    list(agentId) {
      return [...entries().values()]
        .filter((e) => e.origin.agentId === agentId && deps.pathExists(e.origin.worktree))
        .map(view)
        .sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0));
    },

    history(agentId) {
      return work.store.list
        .filter((item) => item.ownerAgentId === agentId)
        .flatMap((item) => item.workers.map((w) => ({ item, w })))
        .filter(({ w }) => w.childId && w.branch && w.worktree && !deps.pathExists(w.worktree))
        .sort((a, b) => b.w.executionAt - a.w.executionAt)
        .map(({ item, w }) => ({
          childId: w.childId!,
          key: `${w.provider}:${w.sessionId ?? w.childId}`,
          provider: w.provider,
          branch: w.branch!,
          worktree: w.worktree!,
          ...(item.title ? { title: item.title } : {}),
          lastActivityAt: w.executionAt,
          workId: item.id,
          workerId: w.workerId,
          execution: w.execution,
          finished: true,
        }));
    },

    view,

    resolve(ref) {
      const wanted = ref.trim().toLowerCase();
      const all = entries();
      const byId = [...all.values()].filter((e) => e.origin.childId.toLowerCase() === wanted);
      if (byId.length === 1) return { key: byId[0].key, entry: byId[0] };
      const live = deps.sessions.list().flatMap((h) => (h.liveSession && !deps.store.get(h.liveSession.key) ? [h.liveSession] : []));
      const found = resolveSessionRef([...deps.store.sessions, ...live], ref);
      if ('error' in found) {
        if (found.error === 'ambiguous') return { error: 'ambiguous', matches: found.matches.map((s) => ({ key: s.key, sessionId: s.sessionId, title: displayTitle(s) })) };
        return { error: 'notFound' };
      }
      const s = found.match;
      const o = parseChildOrigin(originOfSession(s.sessionId));
      // The child as it is now (it may have taken a new id since this row).
      const entry = o ? all.get(o.childId) : undefined;
      return entry ? { key: entry.key, entry } : { key: s.key };
    },

    spawn(agent, caller, params) {
      const spawnKey = params.spawnKey ?? randomUUID();
      const flight = `${agent.id}\0${spawnKey}`;
      const running = spawning.get(flight);
      if (running) return running;
      const prior = priorSpawn(agent.id, spawnKey);
      if (prior) return Promise.resolve().then(() => priorResult(prior.item, prior.worker));
      const made = launchChild(agent, caller, params, spawnKey).finally(() => spawning.delete(flight));
      spawning.set(flight, made);
      return made;
    },

    send: (entry, text, byUser) => onWorktree(entry.origin.worktree, () => sendNow(entry, text, byUser === true)),

    stop: (entry, force) => onWorktree(entry.origin.worktree, () => stopNow(entry, force)),

    done: (entry, discard, byUser) => onWorktree(entry.origin.worktree, () => doneNow(entry, discard, byUser === true)),

    entryFor(workId, workerId) {
      const item = work.store.get(workId);
      const worker = item?.workers.find((w) => w.workerId === workerId);
      return item && worker ? entryOfWorker(item, worker) : undefined;
    },

    async launched(workId) {
      await Promise.all([...launches.values()].filter((l) => l.workId === workId).map((l) => l.done));
    },

    async link(entry, workId) {
      const o = entry.origin;
      const item = work.store.get(workId);
      if (!item || item.ownerAgentId !== o.agentId) return { outcome: 'refused', message: `That agent has no work item ${workId}.` };
      const held = recordOf(o);
      if (held) return held.item.id === workId ? { outcome: 'linked', message: 'It is already on that work.' } : { outcome: 'refused', message: `${o.childId} is already on work ${held.item.id}.` };
      if (!deps.pathExists(o.worktree)) return { outcome: 'refused', message: 'That child is finished: its worktree is gone.' };
      if (!sameProject(item, o.repo)) return { outcome: 'refused', message: OTHER_PROJECT };
      const baseCommit = await branchCreatedAt(o.repo, o.branch, git);
      const spawnKey = `link:${o.childId}:${o.worktree}`;
      const id = workerIdOf(workId, spawnKey);
      const added = work.record(workId, {
        type: 'worker-added',
        worker: {
          workerId: id,
          spawnKey,
          childId: o.childId,
          provider: entry.provider,
          sessionId: entry.sessionId,
          repo: o.repo,
          worktree: o.worktree,
          branch: o.branch,
          ...(baseCommit ? { baseCommit } : {}),
        },
      });
      if (added.outcome !== 'applied') return { outcome: 'refused', message: added.outcome === 'refused' ? added.reason : 'The work record could not be written.' };
      // It was not just launched, and with nothing to observe it must not stay busy for good: idle, and unknown.
      if (!rowOf(entry) && !entry.live) {
        work.record(workId, { type: 'execution', workerId: id, signal: 'turn-ended' });
        work.record(workId, { type: 'certainty', workerId: id, certainty: 'unknown' });
      }
      await work.refresh(workId);
      return { outcome: 'linked', message: `Linked ${o.childId} to work ${workId}.` };
    },

    workerOf(origin) {
      const o = parseChildOrigin(originOfSession(origin.sessionId));
      const found = o && recordOf(o);
      if (!found || found.worker.provider !== origin.provider) return undefined;
      return { workId: found.item.id, ownerAgentId: found.item.ownerAgentId, workerId: found.worker.workerId };
    },

    reconcile: () => work.reconcile((w) => inFlight.has(w.workerId)),

    async expireNeverStarted() {
      const finished: string[] = [];
      for (const entry of entries().values()) {
        const live = entry.live && entry.live.lifecycle !== 'ended' && entry.live.lifecycle !== 'error';
        // A record with no session is an interrupted launch: its owner's to discard, never removed here.
        if (live || entry.recorded || rowOf(entry) || !deps.pathExists(entry.origin.worktree)) continue;
        await onWorktree(entry.origin.worktree, async () => {
          const o = entry.origin;
          const c = { repoRoot: o.repo, path: o.worktree, branch: o.branch };
          const facts = await inspectChildWorktree(c, git).catch(() => undefined);
          // A message may have reached it while it waited its turn.
          if (!facts || facts.dirty.length > 0 || rowOf(entry)) return;
          // Only what `aw child done` would do without --discard: nothing unmerged is lost.
          const decision = doneDecision({ ...facts, working: false, discard: false, branch: o.branch });
          if (!decision.ok) return;
          const record = settleRecord(o, facts, false, 'failed');
          const removed = await removeChildWorktree(c, { registered: facts.registered, clean: false, deleteBranch: decision.deleteBranch }, git).catch(() => undefined);
          if (record && removed) finishRecord(record, facts);
          deps.log(`child conversation ${o.childId} never started; removed its clean worktree`);
          finished.push(o.childId);
        });
      }
      return finished;
    },
  };

  async function sendNow(entry: ChildEntry, text: string, byUser: boolean): ReturnType<ChildConversations['send']> {
    const agentId = entry.origin.agentId;
    if (!deps.pathExists(entry.origin.worktree)) return { outcome: 'unsupported', reason: `${entry.origin.childId} is finished: its worktree is gone.` };
    const held = recordOf(entry.origin);
    const over = held && overReason(held.item);
    if (over) return { outcome: 'unsupported', reason: over };
    if (held) work.observe(held.item.id);
    const worker = held && recordOf(entry.origin)?.worker;
    const status = rowOf(entry)?.status;
    const running = worker
      ? BUSY_EXECUTIONS.has(worker.execution) && worker.certainty !== 'unknown'
      : status === 'busy' || status === 'stuck' || status === 'blocked';
    const slot = worker?.workerId ?? entry.origin.childId;
    const why = byUser
      ? undefined
      : startRefusal(deps.policy.get(agentId), { busy: busyChildren(agentId, slot), admission: deps.policy.admission(entry.provider), now: work.now() }, running);
    if (why) return { outcome: 'unsupported', reason: refused(agentId, `a message to ${entry.origin.childId}`, why) };
    // Nothing was awaited since the check, so two sends cannot take one slot.
    if (!running) sending.add(slot);
    try {
      const result = await deliver(entry, text);
      const record = result.outcome === 'applied' ? recordOf(entry.origin) : undefined;
      // More work was given: recorded now, so no earlier check survives it even if nobody looks until it is over.
      if (record) work.turnStarted(record.item.id, record.worker.workerId);
      return result;
    } finally {
      sending.delete(slot);
    }
  }

  async function stopNow(entry: ChildEntry, force: boolean): Promise<StopOutcome | 'gone'> {
    let outcome = await deps.stopSession(entry.key, { force });
    const record = recordOf(entry.origin);
    let live = entry.live && entry.live.lifecycle !== 'ended' && entry.live.lifecycle !== 'error';
    // Just launched, with no row yet: it is ended by its handle.
    if (outcome === 'gone' && live && force) {
      await entry.live!.end();
      outcome = 'stopped';
      live = false;
    }
    const notRunning = outcome === 'nothing' || (outcome === 'gone' && !live);
    if (record && (outcome === 'stopped' || (notRunning && BUSY_EXECUTIONS.has(record.worker.execution)))) {
      work.record(record.item.id, { type: 'execution', workerId: record.worker.workerId, signal: 'stopped' });
    }
    // A child with a record but no row has nothing running: not an unknown session.
    return record && outcome === 'gone' && !live ? 'nothing' : outcome;
  }

  async function doneNow(entry: ChildEntry, asked: boolean, byUser: boolean): ReturnType<ChildConversations['done']> {
    const o = entry.origin;
    const id = recordOf(o)?.worker.workerId;
    if (id && inFlight.has(id)) return { outcome: 'refused', message: 'Not done: it is still starting.' };
    // Without the permission, `--discard` is read as a plain done: it goes through only if nothing would be lost.
    const discard = asked && (byUser || deps.policy.get(o.agentId).mayDiscard);
    const c = { repoRoot: o.repo, path: o.worktree, branch: o.branch };
    const refusal = (reasons: string[]) => {
      if (asked && !discard) deps.log(`policy: refused a discard of ${o.childId} for durable agent ${o.agentId}`);
      return { outcome: 'refused' as const, message: `Not done: ${reasons.join('; ')}.${asked && !discard ? ` ${DISCARD_REFUSAL}` : ''}` };
    };
    let facts = await inspectChildWorktree(c, git);
    const row = rowOf(entry);
    const working = row?.status === 'busy' || row?.status === 'stuck' || row?.status === 'blocked';
    let decision = doneDecision({ ...facts, working, discard, branch: o.branch });
    if (!decision.ok) return refusal(decision.reasons);
    if (row && row.status !== 'ended') {
      const stopped = await deps.stopSession(entry.key, { force: discard });
      if (stopped === 'working') return { outcome: 'refused', message: 'Not done: it is still working; pass --discard to stop it anyway.' };
      if (stopped === 'refused' || stopped === 'hostRefused') return { outcome: 'refused', message: 'Not done: its process could not be stopped, so its worktree was left alone. See the app log.' };
      // It may have written or committed up to the moment it stopped: judge what is there now.
      facts = await inspectChildWorktree(c, git);
      decision = doneDecision({ ...facts, working: false, discard, branch: o.branch });
      if (!decision.ok) return refusal(decision.reasons);
    }
    const record = settleRecord(o, facts, discard);
    const removed = await removeChildWorktree(c, { registered: facts.registered, clean: decision.clean, deleteBranch: decision.deleteBranch }, git);
    const unsettled = record ? finishRecord(record, facts) : '';
    deps.log(`child conversation ${o.childId} finished${discard ? ' (discarded)' : ''}`);
    const branchText = removed.branchKept ? `kept ${o.branch}${facts.merged === false ? ' (unmerged)' : ''}` : `deleted ${o.branch}`;
    return { outcome: 'done', message: `Removed the worktree ${o.worktree}, ${branchText}, and finished the child.${unsettled}` };
  }

  async function deliver(entry: ChildEntry, text: string): ReturnType<ChildConversations['send']> {
    const h = entry.live;
    if (h && h.lifecycle !== 'ended' && h.lifecycle !== 'error') {
      if (!h.canSend) return h.readOnlyReason ? { outcome: 'unsupported', reason: h.readOnlyReason } : { outcome: 'stale' };
      return { outcome: await h.send(text) };
    }
    if (entry.recorded) return { outcome: 'unsupported', reason: 'No conversation of this child can be found (its launch was interrupted). Start it again with aw child spawn --work.' };
    try {
      await deps.resumeAndSend(entry.key, text);
      return { outcome: 'applied' };
    } catch (error) {
      return { outcome: 'unsupported', reason: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Before a removal: the child's worker is stopped, and what git shows now is
   * written while the branch still exists. A discard is not written here.
   */
  function settleRecord(o: ChildOrigin, facts: DoneFacts, discard: boolean, signal: 'stopped' | 'failed' = 'stopped') {
    const record = recordOf(o);
    if (!record) return undefined;
    const { item, worker } = record;
    work.record(item.id, { type: 'execution', workerId: worker.workerId, signal });
    const found = integrationFrom(facts, worker.baseCommit);
    // A clean branch with no commits has nothing to lose, merged or not.
    const lost = discard && (facts.dirty.length > 0 || (found !== 'none' && facts.merged !== true));
    if (!lost && found && found !== worker.integration && worker.integration !== 'discarded') {
      work.record(item.id, { type: 'integration', workerId: worker.workerId, integration: found });
    }
    return { item, worker, lost };
  }

  /**
   * After a removal that succeeded: a discard is now true, and a finished
   * implicit item closes. Returns what to add to the message when whether the
   * work was merged is still open.
   */
  function finishRecord({ item, worker, lost }: { item: WorkItem; worker: Worker; lost: boolean }, facts: DoneFacts): string {
    if (lost && worker.integration !== 'discarded') {
      // Only the owner discards.
      work.record(item.id, { type: 'integration', workerId: worker.workerId, integration: 'discarded' }, { kind: 'agent', agentId: item.ownerAgentId });
    }
    work.closeFinished(item.id);
    const now = work.store.get(item.id)?.workers.find((w) => w.workerId === worker.workerId);
    if (now?.integration !== 'pending' || facts.merged !== true) return '';
    return ` Git cannot say whether its work was merged${facts.head ? ` (its branch was at ${facts.head.slice(0, 12)})` : ''}; record it with aw work update ${item.id} --merged ${worker.workerId} --commit <sha in ${facts.defaultBranch ?? 'the default branch'}>.`;
  }

  /** A work item has one repository (contract invariant 3). */
  function sameProject(item: WorkItem, repo: string): boolean {
    return item.project.kind === 'global' || item.project.kind === 'unknown' || item.projectId === projectId(work.projectRef(repo));
  }
}
