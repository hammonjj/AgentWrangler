/**
 * What the control socket (`aw`) can ask of the app, answered from the app's
 * own services, so a command does exactly what the equivalent click does:
 * rows come from the same store as the table, `send` goes to the session's
 * handle the way the pane's composer does, and `stop` is the menu's Stop…
 * without the dialog (`AgentWranglerApp.stopSession`).
 */
import type { SessionHandle, SessionViewEvent } from '../core/session/sessionHandle';
import type { SessionExecutors } from '../core/session/sessionExecutors';
import {
  RPC_AMBIGUOUS,
  RPC_INVALID_PARAMS,
  RPC_NOT_FOUND,
  RPC_UNAUTHORIZED,
  RPC_UNSUPPORTED,
  resolveMissionRef,
  resolveSessionRef,
  type ControlCommandOutcome,
  type ControlLifecycle,
  type ControlPendingView,
  type ControlStatus,
  type ControlRecordView,
  type ControlSession,
  type ControlSessionClosed,
  type ControlSessionResult,
  type ControlStatusResult,
  type ControlWebLinkResult,
  type ControlWebDevice,
  type ControlWebPairResult,
  type ControlWorkParams,
  type ControlChildReadResult,
} from '../core/control/protocol';
import type { WebDevice, WebDeviceStore } from '../core/web/devices';
import { ControlError, type ControlBackend, type ControlSubscription } from '../core/control/server';
import { displayTitle, type AgentSession } from '../shared/model';
import { TaskError } from '../orchestration/engine/taskRunner';
import type { AgentWranglerApp } from './createApp';
import { randomUUID } from 'node:crypto';
import type { WorkItem } from '../shared/workItems';
import type { WorkActor } from '../shared/workEvents';
import { agentContext, ownerContext, workerContext, sessionRef, type AccessGate, type ActionName, type RequestContext, type ResourceRef } from '../core/access';
import type { ChildEntry } from './childConversations';
import { describePolicy } from '../shared/agentPolicy';
import { matchStray } from '../core/session/strayHosts';
import type { AgentMissionAct } from '../shared/orchestration/missionGrant';
import { scopedMethods } from '../core/requestScope';

export interface ControlBackendDeps {
  build: string;
  appPid: number;
  startedAt: number;
  /** One line of feedback in the app when a command changed something, so it never happens unseen. */
  flash?: (message: string) => void;
  /**
   * The gate every method passes before it reads or acts (#123), as `aw`:
   * `via: 'cli'`, the owner. The socket's token already says the caller is
   * this user's own process; the gate is where a policy would add more.
   */
  gate: AccessGate;
  /**
   * Mint a browser sign-in link (#127), or undefined when the browser
   * workbench is off or not listening. Looked up per call: the listener comes
   * and goes with its setting.
   */
  webLink?: () => ControlWebLinkResult | undefined;
  /**
   * Start pairing a device (#137), or undefined while LAN access is not
   * listening. Looked up per call, like `webLink`.
   */
  webPair?: () => ControlWebPairResult | undefined;
  /** The process's browser devices (#137). Revoking closes the device's connections (the server listens). */
  webDevices?: Pick<WebDeviceStore, 'list' | 'revoke'>;
  /** Remote control over the relay (#173), for `aw status`. Looked up per call. */
  remoteStatus?: () => { ok: boolean; lines: string[] } | undefined;
}

/** What `aw` is, to `authorize`. One context for every connection: the token is per user, not per client. */
export const CLI_CONTEXT: RequestContext = ownerContext('cli');

export function createControlBackend(app: AgentWranglerApp, deps: ControlBackendDeps): ControlBackend {
  /** Authorise, or refuse the RPC. Called first in every method below except `describe` (the handshake's build info). */
  const admit = (action: ActionName, key?: string): void => {
    if (!deps.gate.admit(CLI_CONTEXT, action, sessionRef(key))) {
      throw new ControlError(RPC_UNAUTHORIZED, `not permitted: ${action}`);
    }
  };
  const row = (s: AgentSession): ControlSession => ({
    key: s.key,
    sessionId: s.sessionId,
    title: displayTitle(s),
    provider: s.provider,
    // A UI status the wire does not list is a type error here, not a silent wire change.
    status: s.status satisfies ControlStatus,
    projectName: s.projectName,
    cwd: s.cwd,
    gitBranch: s.gitBranch,
    worktree: s.worktree,
    model: s.model,
    pid: s.pid,
    lastActivityAt: s.lastActivityAt,
    runBy: app.runBy(s.sessionId),
    blockedOn: s.status === 'blocked' ? s.blockedReason : undefined,
    ...(s.read ? { read: s.read } : {}),
    ...(s.snoozeUntil !== undefined ? { snoozeUntil: s.snoozeUntil } : {}),
    // Parked (#210) is a view state: the row stays live, with its process untouched.
    ...(app.readState.isParked(s) ? { parked: true as const } : {}),
  });

  /** Any row, archived or not: a command naming an id means that id. */
  const find = (ref: string): AgentSession => {
    const found = resolveSessionRef(app.store.sessions, ref);
    if ('match' in found) return found.match;
    if (found.error === 'ambiguous') {
      throw new ControlError(RPC_AMBIGUOUS, `"${ref}" matches ${found.matches.length} sessions`, {
        matches: found.matches.map((s) => ({ key: s.key, sessionId: s.sessionId, title: displayTitle(s) })),
      });
    }
    throw new ControlError(RPC_NOT_FOUND, `no session matches "${ref}"`);
  };

  /** A mission by id, unique prefix or unique suffix. A read: nothing acts on it before its own `admit`. */
  const resolveMission = (ref: string): string => {
    const found = resolveMissionRef(app.taskMissions(), ref);
    if ('match' in found) return found.match.id;
    if (found.error === 'ambiguous') {
      throw new ControlError(RPC_AMBIGUOUS, `"${ref}" matches ${found.matches.length} missions`, {
        matches: found.matches.map((m) => ({ key: m.id, sessionId: m.id, title: m.title })),
      });
    }
    throw new ControlError(RPC_NOT_FOUND, `no mission matches "${ref}"`);
  };

  const handleFor = (s: AgentSession, what: string): SessionHandle => {
    const handle = app.sessions.get(s.sessionId);
    if (!handle) {
      throw new ControlError(
        RPC_UNSUPPORTED,
        `Agent Wrangler does not run ${displayTitle(s)}, so it cannot ${what} it. Open it in the app and take it over first.`,
      );
    }
    return handle;
  };

  /** The durable agent the calling conversation is, or refuse: a child, or no agent's conversation, has no children to act on. */
  const childCaller = (origin: { provider: string; sessionId: string }) => {
    const caller = app.children.callerOf(origin);
    if ('refused' in caller) throw new ControlError(RPC_UNAUTHORIZED, caller.message);
    return caller.agent;
  };
  /** Authorise as the agent, or refuse the RPC. */
  const admitChild = (agentId: string, action: ActionName, resource: ResourceRef): void => {
    if (!deps.gate.admit(agentContext(agentId), action, resource)) {
      throw new ControlError(RPC_UNAUTHORIZED, `not permitted: ${action} (an agent may act only on child conversations it started)`);
    }
  };
  /**
   * The child `ref` names, once the agent may act on it. Resolved first (a
   * read), so the audit names the session and whose child it is; a session
   * that is no child carries no owner, and `authorize` refuses it.
   */
  const childTarget = (agentId: string, action: ActionName, ref: string): ChildEntry => {
    const found = app.children.resolve(ref);
    if ('error' in found) {
      if (found.error === 'ambiguous') throw new ControlError(RPC_AMBIGUOUS, `"${ref}" matches ${found.matches.length} sessions`, { matches: found.matches });
      throw new ControlError(RPC_NOT_FOUND, `no child or session matches "${ref}"`);
    }
    admitChild(agentId, action, { kind: 'session', id: found.key, ...(found.entry ? { agentId: found.entry.origin.agentId } : {}) });
    // `authorize` let it through, so it is this agent's child.
    return found.entry!;
  };

  /**
   * Who a `work.*` request is (#242): the owner from the user's own terminal,
   * else the durable agent whose conversation it came from, and nobody else.
   */
  const workCaller = (params: ControlWorkParams): { actor: WorkActor; context: RequestContext; agentId?: string; agentName?: string } => {
    if (!params.origin) return { actor: { kind: 'user' }, context: CLI_CONTEXT };
    const agent = childCaller(params.origin);
    return { actor: { kind: 'agent', agentId: agent.id }, context: agentContext(agent.id), agentId: agent.id, agentName: agent.name };
  };
  const admitWork = (context: RequestContext, action: ActionName, resource: ResourceRef): void => {
    if (!deps.gate.admit(context, action, resource)) {
      throw new ControlError(RPC_UNAUTHORIZED, `not permitted: ${action} (an agent may act only on its own work)`);
    }
  };
  /** The item `ref` names, once the caller may act on it. Another agent's is found, then refused, so it is audited. */
  const workTarget = (context: RequestContext, action: ActionName, ref: string): WorkItem => {
    const found = resolveMissionRef(app.work.store.list, ref);
    if (!('match' in found)) {
      throw found.error === 'ambiguous'
        ? new ControlError(RPC_AMBIGUOUS, `"${ref}" matches ${found.matches.length} work items`)
        : new ControlError(RPC_NOT_FOUND, `no work item matches "${ref}"`);
    }
    admitWork(context, action, { kind: 'work', id: found.match.id, agentId: found.match.ownerAgentId });
    return found.match;
  };

  const describe = () => ({ build: deps.build, appPid: deps.appPid, startedAt: deps.startedAt });
  // Pinned: the wire's unions must cover the UI's (see protocol.ts's header).
  const lifecycleOf = (h: SessionHandle | undefined): ControlLifecycle | undefined => h?.lifecycle;

  // Every method runs as `aw` (#126): it has no window of its own, so a prompt
  // anything here causes takes its default rather than appearing on whichever
  // client last did something, and its feedback goes to every client.
  return scopedMethods<ControlBackend>(CLI_CONTEXT, {
    describe,

    status(): ControlStatusResult {
      admit('view.read');
      const byStatus: Partial<Record<ControlStatus, number>> = {};
      for (const s of app.store.sessions) {
        byStatus[s.status] = (byStatus[s.status] ?? 0) + 1;
      }
      const counts = app.sessionCounts();
      const remote = deps.remoteStatus?.();
      const { total, asks, turns, missions } = app.attentionNow();
      // Optional call: test doubles of the app predate it.
      const strays = app.strayHosts?.() ?? [];
      return {
        ...describe(),
        byStatus,
        attention: { total, asks, turns, missions },
        running: { hosted: counts.hosted, app: counts.local },
        strayHosts: {
          foreign: strays.filter((h) => h.kind === 'foreign').length,
          neverStarted: strays.filter((h) => h.kind === 'neverStarted').length,
        },
        ...(remote ? { remote } : {}),
      };
    },

    sessions: () => {
      admit('view.read');
      return app.store.sessions.map(row);
    },

    session(ref): ControlSessionResult {
      admit('view.read');
      const s = find(ref);
      const handle = app.sessions.get(s.sessionId);
      const r = app.sessionRegistry.get(s.sessionId);
      const record: ControlRecordView | undefined = r && {
        state: r.state,
        endedReason: r.endedReason,
        createdAt: r.createdAt,
        launch: { model: r.launch.model, effort: r.launch.effort, permissionMode: r.launch.permissionMode },
      };
      return { session: row(s), record, lifecycle: lifecycleOf(handle), pending: pendingOf(s, handle) };
    },

    subscribe(ref, maxBlocks, onEvent: (event: SessionViewEvent) => void, onClosed: (reason: ControlSessionClosed['reason']) => void): ControlSubscription {
      admit('view.read');
      const s = find(ref);
      const handle = handleFor(s, 'attach to');
      const snap = handle.snapshot();
      const subs = [
        handle.subscribe(snap.seq, (event) => {
          onEvent(event);
          if (event.type === 'lifecycle' && (event.lifecycle === 'ended' || event.lifecycle === 'error')) onClosed('ended');
        }),
        app.sessions.onDidChange(() => onClosedIfGone(app.sessions, handle, onClosed)),
      ];
      const blocks = maxBlocks > 0 ? snap.blocks.slice(-maxBlocks) : [];
      return {
        result: {
          key: s.key,
          sessionId: snap.sessionId,
          lifecycle: snap.lifecycle satisfies ControlLifecycle,
          blocks,
          truncated: snap.truncated || blocks.length < snap.blocks.length,
        },
        dispose: () => subs.forEach((d) => d.dispose()),
      };
    },

    // Resolve the reference first (a read), so the audit names the session
    // rather than whatever prefix was typed; nothing acts before `admit`.
    async send(ref, text) {
      const s = find(ref);
      admit('session.send', s.key);
      const handle = handleFor(s, 'send to');
      if (!handle.canSend) {
        return handle.readOnlyReason ? { outcome: 'unsupported', reason: handle.readOnlyReason } : { outcome: 'stale' };
      }
      const outcome: ControlCommandOutcome = await handle.send(text);
      if (outcome === 'applied') deps.flash?.(`aw sent a message to ${displayTitle(s)}`);
      // Replying is reviewing (#203).
      if (outcome === 'applied') app.readState.noteSent(s.key, 'cli');
      // The offers were for the turn this message answers (#231).
      if (outcome === 'applied') app.shortcuts.offers.clear(s.key);
      return { outcome };
    },

    async stop(ref, force) {
      // A host with no row (#236): named by host id or session id, as `aw status` points out.
      const inTable = resolveSessionRef(app.store.sessions, ref);
      if ('error' in inTable && inTable.error === 'notFound') {
        const stray = matchStray(ref, app.strayHosts?.() ?? []);
        if (stray === 'ambiguous') throw new ControlError(RPC_AMBIGUOUS, `"${ref}" matches more than one session host`);
        if (stray) {
          admit('session.close', stray.sessionId ? `claude:${stray.sessionId}` : undefined);
          const outcome = await app.stopStrayHost(stray);
          return outcome === 'refused' ? 'hostRefused' : 'stopped';
        }
      }
      const s = find(ref);
      admit('session.close', s.key);
      const outcome = await app.stopSession(s.key, { force });
      if (outcome === 'gone') throw new ControlError(RPC_NOT_FOUND, `no session matches "${ref}"`);
      if (outcome === 'stopped') deps.flash?.(`aw stopped ${displayTitle(s)}`);
      // Closing is dealing with it (#203).
      if (outcome === 'stopped') app.readState.set(s.key, 'reviewed', 'close', { client: 'cli' });
      return outcome;
    },

    setRead(ref, read, until) {
      const s = find(ref);
      admit(read === 'reviewed' ? 'session.markReviewed' : read === 'unread' ? 'session.markUnread' : 'session.snooze', s.key);
      const outcome = app.readState.set(s.key, read, 'button', { until, client: 'cli' });
      const view = app.readState.view(s.key);
      return { outcome, read: view.read, ...(view.snoozeUntil !== undefined ? { snoozeUntil: view.snoozeUntil } : {}) };
    },

    setParked(ref, park) {
      const s = find(ref);
      admit(park ? 'session.park' : 'session.unpark', s.key);
      const outcome = park ? app.readState.park(s.key, 'button', { client: 'cli' }) : app.readState.unpark(s.key, 'button', { client: 'cli' });
      return { outcome };
    },

    rename(ref, name) {
      const s = find(ref);
      admit('session.rename', s.key);
      app.nicknames.set(s.key, name);
      const title = displayTitle({ title: s.title, nickname: app.nicknames.get(s.key) });
      deps.flash?.(`aw renamed ${displayTitle(s)} to ${title}`);
      return { title };
    },

    offer(ref, offers) {
      const s = find(ref);
      admit('session.offer', s.key);
      const views = app.shortcuts.offers.set(s.key, offers);
      return { count: views.length };
    },

    projects: () => {
      admit('view.read');
      return app.projects.value.map((p) => ({ dir: p.dir, name: p.name, lastUsedAt: p.lastUsedAt, favourite: p.favourite, occupiedBy: p.occupiedBy }));
    },

    async proposeTask(params) {
      admit('task.propose');
      try {
        return await app.proposeTask(params);
      } catch (err) {
        // Refusals the caller can act on (orchestration off, not a repository) keep their wording.
        if (err instanceof TaskError) throw new ControlError(RPC_UNSUPPORTED, err.message);
        throw err;
      }
    },

    async delegate(params) {
      admit('task.delegate');
      try {
        return await app.delegate(params);
      } catch (err) {
        if (err instanceof TaskError) throw new ControlError(RPC_UNSUPPORTED, err.message);
        throw err;
      }
    },

    tasks: () => {
      admit('view.read');
      return app.taskList();
    },

    proposeAgentMemory(params) {
      admit('agent.propose', `${params.origin.provider}:${params.origin.sessionId}`);
      try {
        const r = app.proposeAgentMemory(params.origin, params);
        if (r.proposalId) deps.flash?.(`${r.agentName} proposed a memory update: approve or reject it in Agents or its conversation`);
        return { agent: r.agentName, ...(r.proposalId ? { proposalId: r.proposalId } : {}) };
      } catch (err) {
        throw new ControlError(RPC_UNSUPPORTED, err instanceof Error ? err.message : String(err));
      }
    },

    webLink: () => {
      admit('web.link');
      const link = deps.webLink?.();
      if (!link) {
        throw new ControlError(
          RPC_UNSUPPORTED,
          'The browser workbench is not running. Turn on "Open in a browser" in Preferences (web.enabled), or check the log for a port in use.',
        );
      }
      return link;
    },

    webPair: () => {
      admit('web.pair.start');
      const offer = deps.webPair?.();
      if (!offer) {
        throw new ControlError(
          RPC_UNSUPPORTED,
          'Home-network access is not listening, so there is nowhere to pair a device. Turn on "Allow devices on my home network" in Preferences (web.lan.enabled), or check the log.',
        );
      }
      deps.flash?.('aw started pairing a device');
      return offer;
    },

    webDevices: () => {
      admit('view.read');
      return (deps.webDevices?.list() ?? []).map(deviceView);
    },

    // ---- agent mission control (docs/plans/agent-mission-control.md) ----

    // Reads, as every other read: the owner's `view.read`. The origin only
    // decides which missions are `yours`; it grants nothing here.
    missions: (params) => {
      admit('view.read');
      const caller = app.missionGrants.callerOf(params.origin);
      return {
        missions: app.missionGrants.inspect({ all: params.all === true, mine: params.mine === true, ...(caller ? { caller } : {}) }),
        ...(caller ? { caller: { agent: caller.name, granted: app.missionGrants.isGranted(caller.id) } } : {}),
      };
    },

    mission: (params) => {
      admit('view.read');
      const caller = app.missionGrants.callerOf(params.origin);
      const id = resolveMission(params.ref);
      const mission = app.missionGrants.inspectOne(id, caller);
      if (!mission) throw new ControlError(RPC_NOT_FOUND, `no mission matches "${params.ref}"`);
      return { mission, ...(caller ? { caller: { agent: caller.name, granted: app.missionGrants.isGranted(caller.id) } } : {}) };
    },

    // The one mutation an agent may ask for. Not the owner's context: the
    // request is made as the durable agent's own principal, so `authorize`
    // decides it as that agent (`mission.agent`, nothing else), and the audit
    // names the agent. The grant decision then scopes it to the agent's own,
    // verified mission. A conversation that is not an agent's is refused
    // before anything is resolved or run.
    async missionAct(params) {
      const caller = app.missionGrants.callerOf(params.origin);
      if (!caller) {
        throw new ControlError(
          RPC_UNSUPPORTED,
          "This conversation is not a durable agent's, so no mission grant applies. Act on the mission in the app's Missions page.",
        );
      }
      const id = resolveMission(params.ref);
      if (!deps.gate.admit(agentContext(caller.id), 'mission.agent', { kind: 'mission', id })) {
        throw new ControlError(RPC_UNAUTHORIZED, 'not permitted: mission.agent');
      }
      const m = app.taskMission(id);
      const taskId = params.task !== undefined && m ? (m.tasks.find((t) => t.id === params.task || t.key.toLowerCase() === params.task!.toLowerCase())?.id ?? params.task) : undefined;
      const act: AgentMissionAct =
        params.act === 'cancel'
          ? { kind: 'cancel' }
          : params.act === 'finish'
            ? { kind: 'finish', how: params.how! }
            : { kind: 'accept', ...(taskId ? { taskId } : {}), ...(params.how ? { finish: params.how } : {}) };
      return app.missionGrants.act(caller, id, act);
    },

    // The owner's own cancel, from their terminal: `mission.act` as `aw`, on any mission. The
    // CLI refuses it in an agent's shell; an agent uses `missionAct` under its grant instead.
    async missionCancel(params) {
      const id = resolveMission(params.ref);
      if (!deps.gate.admit(CLI_CONTEXT, 'mission.act', { kind: 'mission', id })) {
        throw new ControlError(RPC_UNAUTHORIZED, 'not permitted: mission.act');
      }
      const m = app.taskMission(id);
      if (!m) throw new ControlError(RPC_NOT_FOUND, `no mission matches "${params.ref}"`);
      if (['completed', 'failed', 'cancelled'].includes(m.state)) {
        return { outcome: 'refused', missionId: id, title: m.title, message: `Already ${m.state}.` };
      }
      await app.cancelMission(id);
      deps.flash?.(`aw cancelled the mission “${m.title.slice(0, 60)}”`);
      return { outcome: 'done', missionId: id, title: m.title, message: 'Cancelled. Its session is ended; its worktrees and branches are kept.' };
    },

    // The owner deletes a finished mission's record (diffs and logs with it): `mission.act` as
    // `aw`, from any shell. Irreversible, so only a mission that has already ended.
    async missionRemove(params) {
      // Against everything on disk: a finished mission is not loaded after a restart.
      const found = resolveMissionRef(app.storedMissions(), params.ref);
      if (!('match' in found)) {
        throw found.error === 'ambiguous'
          ? new ControlError(RPC_AMBIGUOUS, `"${params.ref}" matches ${found.matches.length} missions`)
          : new ControlError(RPC_NOT_FOUND, `no mission matches "${params.ref}"`);
      }
      const m = found.match;
      const id = m.id;
      if (!deps.gate.admit(CLI_CONTEXT, 'mission.act', { kind: 'mission', id })) {
        throw new ControlError(RPC_UNAUTHORIZED, 'not permitted: mission.act');
      }
      if (!['completed', 'failed', 'cancelled'].includes(m.state)) {
        return { outcome: 'refused', missionId: id, title: m.title, message: `Still ${m.state}: cancel it first.` };
      }
      await app.removeMission(id);
      return { outcome: 'done', missionId: id, title: m.title, message: 'Removed. Its worktrees and branches were not touched.' };
    },

    // ---- child conversations (#198, docs/plans/child-conversations.md) ----

    // Every one runs as the calling durable agent's own principal, never the
    // owner's: the conversation (`origin`) says which agent, a child or a
    // conversation that is no agent's is refused before anything is resolved,
    // and `authorize` allows the action only on that agent's own children
    // (the target's child owner rides on the resource). Not refused in an
    // agent's shell: scoped here instead.
    async childSpawn(params) {
      const agent = childCaller(params.origin);
      admitChild(agent.id, 'child.spawn', { kind: 'agent', id: agent.id });
      // Adding a worker to a work item is a write to it: another agent's is refused and audited.
      const workId = params.workId === undefined ? undefined : workTarget(agentContext(agent.id), 'work.write', params.workId).id;
      try {
        const r = await app.children.spawn(agent, params.origin, { ...params, ...(workId ? { workId } : {}) });
        deps.flash?.(`${agent.name} started a child conversation (${r.child.branch})`);
        return r;
      } catch (err) {
        throw new ControlError(RPC_UNSUPPORTED, err instanceof Error ? err.message : String(err));
      }
    },

    childList(params) {
      const agent = childCaller(params.origin);
      admitChild(agent.id, 'child.read', { kind: 'agent', id: agent.id });
      const policy = app.agentPolicies && describePolicy(app.agentPolicies.get(agent.id)).map((l) => (l.kind === 'guidance' ? `${l.text} (not enforced)` : l.text));
      return { agent: agent.name, children: [...app.children.list(agent.id), ...app.children.history(agent.id)], ...(policy ? { policy } : {}) };
    },

    async childSend(params) {
      const agent = childCaller(params.origin);
      const entry = childTarget(agent.id, 'child.send', params.ref);
      // Recorded before it is done (#252).
      return app.steering ? app.steering.childSend(entry, params.text) : app.children.send(entry, params.text);
    },

    childRead(params) {
      const agent = childCaller(params.origin);
      const entry = childTarget(agent.id, 'child.read', params.ref);
      const handle = entry.live && app.sessions.list().includes(entry.live) ? entry.live : undefined;
      const snap = handle?.snapshot();
      const last = params.last ?? 20;
      const row = app.store.get(entry.key) ?? handle?.liveSession;
      const pending = row ? pendingOf(row, handle) : undefined;
      const result = (all: ControlChildReadResult['blocks'], cut: boolean): ControlChildReadResult => ({
        child: app.children.view(entry),
        ...(handle ? { lifecycle: lifecycleOf(handle) } : {}),
        blocks: all.slice(-last),
        truncated: cut || all.length > last,
        ...(pending ? { pending } : {}),
      });
      // Not run here just now: what it said is in its transcript or rollout.
      if (!snap && app.childHistory) return app.childHistory(entry).then((h) => result(h.blocks, h.truncated));
      return result(snap?.blocks ?? [], snap?.truncated ?? false);
    },

    async childStop(params) {
      const agent = childCaller(params.origin);
      const entry = childTarget(agent.id, 'child.stop', params.ref);
      const force = params.force === true;
      const outcome = await (app.steering ? app.steering.childStop(entry, force) : app.children.stop(entry, force));
      if (outcome === 'gone') throw new ControlError(RPC_NOT_FOUND, `no session matches "${params.ref}"`);
      return outcome;
    },

    async childDone(params) {
      const agent = childCaller(params.origin);
      const entry = childTarget(agent.id, 'child.done', params.ref);
      try {
        const discard = params.discard === true;
        const r = await (app.steering ? app.steering.childDone(entry, discard) : app.children.done(entry, discard));
        if (r.outcome === 'done') deps.flash?.(`${agent.name} finished the child conversation ${entry.origin.childId}`);
        return { ...r, child: app.children.view(entry) };
      } catch (err) {
        throw new ControlError(RPC_UNSUPPORTED, err instanceof Error ? err.message : String(err));
      }
    },

    // ---- work items (#242, docs/plans/project-workspaces.md) ----

    workCreate(params) {
      const caller = workCaller(params);
      const owner = caller.agentId ?? params.agent;
      if (!owner) throw new ControlError(RPC_INVALID_PARAMS, 'say which agent owns it: --agent <id>');
      admitWork(caller.context, 'work.write', { kind: 'agent', id: params.agent ?? owner });
      const agent = app.agentRecords.get(owner);
      if (!agent) throw new ControlError(RPC_NOT_FOUND, `no durable agent ${owner}`);
      const origin = params.origin;
      const cwd = origin ? (app.store.get(`${origin.provider}:${origin.sessionId}`)?.cwd ?? app.sessions.get(origin.sessionId)?.cwd) : undefined;
      const folder = params.folder ?? cwd ?? (agent.scope.kind === 'folder' ? agent.scope.dir : undefined);
      const made = app.work.create(owner, {
        objective: params.objective,
        createKey: params.createKey ?? randomUUID(),
        ...(params.title !== undefined ? { title: params.title } : {}),
        ...(params.criteria ? { criteria: params.criteria } : {}),
        ...(folder !== undefined ? { folder } : {}),
      });
      if ('error' in made) throw new ControlError(RPC_INVALID_PARAMS, made.error);
      return app.work.detail(made.item);
    },

    workList(params) {
      const caller = workCaller(params);
      if (caller.agentId) admitWork(caller.context, 'work.read', { kind: 'agent', id: caller.agentId });
      else admit('view.read');
      return { work: app.work.list({ ...(caller.agentId ? { ownerAgentId: caller.agentId } : {}), all: params.all === true }) };
    },

    async workRead(params) {
      const caller = workCaller(params);
      const item = workTarget(caller.context, 'work.read', params.ref);
      const found = await app.work.read(item.id);
      if (!found) throw new ControlError(RPC_NOT_FOUND, `no work item matches "${params.ref}"`);
      return found;
    },

    async workUpdate(params) {
      const caller = workCaller(params);
      const item = workTarget(caller.context, 'work.write', params.ref);
      const { origin: _origin, ref: _ref, ...update } = params;
      const result = await app.work.update(item.id, update, caller.actor);
      if (!result) throw new ControlError(RPC_NOT_FOUND, `no work item matches "${params.ref}"`);
      return result;
    },

    async workLink(params) {
      const caller = workCaller(params);
      const item = workTarget(caller.context, 'work.write', params.ref);
      const found = app.children.resolve(params.child);
      if ('error' in found) {
        if (found.error === 'ambiguous') throw new ControlError(RPC_AMBIGUOUS, `"${params.child}" matches ${found.matches.length} sessions`, { matches: found.matches });
        throw new ControlError(RPC_NOT_FOUND, `no child or session matches "${params.child}"`);
      }
      // An agent links only its own children; the user, a child to work of the agent that started it.
      if (caller.agentId) admitChild(caller.agentId, 'child.read', { kind: 'session', id: found.key, ...(found.entry ? { agentId: found.entry.origin.agentId } : {}) });
      if (!found.entry) throw new ControlError(RPC_UNSUPPORTED, `"${params.child}" is not a child conversation`);
      return app.children.link(found.entry, item.id);
    },

    // ---- review and steering (#252) ----

    async workReview(params) {
      const caller = workCaller(params);
      const item = workTarget(caller.context, 'work.read', params.ref);
      const review = await app.steering.review(item.id);
      if (!review) throw new ControlError(RPC_NOT_FOUND, `no work item matches "${params.ref}"`);
      return review;
    },

    async workAct(params) {
      const caller = workCaller(params);
      const item = workTarget(caller.context, 'work.write', params.ref);
      const spec = params.spec;
      // What touches a child passes the child rule too, as `aw child` does.
      if (caller.agentId && (spec.action === 'send' || spec.action === 'stop' || spec.action === 'done')) {
        const entry = app.children.entryFor(item.id, spec.workerId);
        if (entry) admitChild(caller.agentId, `child.${spec.action}`, { kind: 'session', id: entry.key, agentId: entry.origin.agentId });
      }
      if (caller.agentId && spec.action === 'retry') admitChild(caller.agentId, 'child.spawn', { kind: 'agent', id: caller.agentId });
      const result = await app.steering.act(item.id, spec, {
        actor: caller.actor as Extract<WorkActor, { kind: 'user' | 'agent' }>,
        ...(params.origin ? { origin: params.origin } : {}),
        ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
        ...(params.expectedVersion !== undefined ? { expectedVersion: params.expectedVersion } : {}),
      });
      if (result.outcome === 'done') deps.flash?.(`aw: ${spec.action} on work “${(item.title ?? item.objective).slice(0, 60)}”`);
      return result;
    },

    // The child speaking for itself (#243): its own principal, on its own worker only.
    workReport(params) {
      const worker = app.children.workerOf(params.origin);
      if (!worker) throw new ControlError(RPC_UNAUTHORIZED, 'Only a child conversation with a work record reports, from its own shell.');
      admitWork(workerContext(worker.workerId), 'work.report', { kind: 'work', id: worker.workerId });
      const r = app.work.report(worker.workId, worker.workerId, params.summary, params.requestId);
      return { ...r, workId: worker.workId, workerId: worker.workerId };
    },

    // Always OFF: `save` never enables, and no control method does. The user turns it on in Jobs.
    jobCreate(params) {
      admit('job.write');
      const saved = app.jobs.save(undefined, params.job);
      if ('error' in saved) throw new ControlError(RPC_INVALID_PARAMS, saved.error);
      const view = app.jobs.views().find((j) => j.id === saved.id);
      deps.flash?.(`aw added the job "${view?.name ?? 'new job'}" (off): review and turn it on in Jobs`);
      return { id: saved.id, name: view?.name ?? '', enabled: false, scheduleText: view?.scheduleText ?? '' };
    },

    webRevoke: (ref) => {
      // Resolve first (a read), so the audit names the device, not a prefix.
      const id = resolveDeviceRef(deps.webDevices?.list() ?? [], ref);
      if (!deps.gate.admit(CLI_CONTEXT, 'web.device.revoke', { kind: 'device', id })) {
        throw new ControlError(RPC_UNAUTHORIZED, 'not permitted: web.device.revoke');
      }
      const gone = deps.webDevices?.revoke(id);
      if (!gone) throw new ControlError(RPC_NOT_FOUND, `no device matches "${ref}"`);
      deps.flash?.(`aw revoked the browser device "${gone.name}"`);
      return { device: deviceView(gone) };
    },
  });
}

function deviceView(d: WebDevice): ControlWebDevice {
  return { id: d.id, name: d.name, scope: d.scope, createdAt: d.createdAt, lastSeen: d.lastSeen };
}

/** A device by id, or by a unique prefix of four characters or more (any case). */
export function resolveDeviceRef(devices: readonly WebDevice[], ref: string): string {
  const wanted = ref.trim().toLowerCase();
  const exact = devices.find((d) => d.id.toLowerCase() === wanted);
  if (exact) return exact.id;
  const matches = wanted.length >= 4 ? devices.filter((d) => d.id.toLowerCase().startsWith(wanted)) : [];
  if (matches.length === 1) return matches[0].id;
  if (matches.length > 1) {
    throw new ControlError(RPC_AMBIGUOUS, `"${ref}" matches ${matches.length} devices`, {
      matches: matches.map((d) => ({ key: d.id, sessionId: d.id, title: d.name })),
    });
  }
  throw new ControlError(RPC_NOT_FOUND, `no device matches "${ref}"`);
}

/**
 * After a change in who runs what: close the subscription as `gone` if the
 * handle is no longer one AW runs (released, closed, taken over elsewhere).
 * Looked up by the handle itself, not the id the attach began with: Claude
 * Code issues a new id on compaction and resume, and the handle follows it.
 * An ended handle is left to its own `lifecycle` event, which says `ended`.
 */
export function onClosedIfGone(
  sessions: Pick<SessionExecutors, 'list'>,
  handle: SessionHandle,
  onClosed: (reason: ControlSessionClosed['reason']) => void,
): void {
  if (handle.lifecycle === 'ended' || handle.lifecycle === 'error') {
    onClosed('ended');
    return;
  }
  if (!sessions.list().includes(handle)) onClosed('gone');
}

/** What it is waiting on the user for, in one line, when anything. */
export function pendingOf(s: AgentSession, handle: SessionHandle | undefined): ControlPendingView | undefined {
  if (handle?.pendingQuestion) {
    const q = handle.pendingQuestion.questions[0];
    return { kind: 'question', summary: q ? q.question : 'a question' };
  }
  if (handle?.pendingPlan) {
    const first = handle.pendingPlan.plan.split('\n').find((l) => l.trim().length > 0) ?? 'a plan';
    return { kind: 'plan', summary: first.replace(/^#+\s*/, '').slice(0, 200) };
  }
  const ask = handle ? [...handle.blocks].reverse().find((b) => b.kind === 'permission' && b.state === 'pending') : undefined;
  if (ask && ask.kind === 'permission') {
    const what = ask.summary ?? ask.body ?? '';
    return { kind: 'permission', summary: `${ask.toolName}${what ? `: ${what.split('\n')[0].slice(0, 200)}` : ''}` };
  }
  if (s.status === 'blocked') return { kind: 'permission', summary: s.blockedReason ?? 'a permission prompt' };
  return undefined;
}
