/**
 * Who is acting, through what, and whether they may (#123).
 *
 * Agent Wrangler has one user. This module does not change that: there is no
 * login, no account and no role. What it adds is the *boundary* accounts would
 * need, so that adding them later is a change of policy and storage rather
 * than a hunt for every place an action can start (`docs/plans/
 * browser-workbench.md` §9):
 *
 * - every request carries a `RequestContext` naming its `Principal` and the
 *   channel it came through (`via`);
 * - every dispatcher calls `authorize` once per request, before anything in
 *   `SessionActions` or orchestration runs. The dispatchers are the pane hosts
 *   (`DashboardHost`, `ConversationHost`), the control socket's backend, the
 *   remote-control service and the app's end of the remote daemon;
 * - every mutating action that passes, and every refusal, leaves an audit line
 *   with the principal and `via`. Ids only, never content.
 *
 * The single-user policy allows the owner and denies everything else. The
 * point is the call site, not the policy.
 *
 * **Device and connection ids are attribution, never identity.** A context
 * carries them so the audit can say which tab or which paired phone acted, and
 * so later work (#126) can send a prompt back to the connection that caused
 * it. `authorize` does not read them. A device is *bound to* a principal at
 * pairing; it does not become one.
 *
 * Ownership, for whoever adds accounts (plan §9). Everything below is shared by
 * the machine today, and the left column stays shared:
 *
 * | Host-wide (stays shared) | Potentially user-owned later |
 * |---|---|
 * | Agent runtimes, session hosts, hooks, Codex, local model endpoints, orchestration and routing policy, remote-control config, secrets, the web listener and devices list, nicknames (labels on shared sessions) | Column prefs, favourite and hidden projects, notification preferences, view state (already per browser), drafts. Arguably sessions and missions themselves (an `owner` field defaulting to `local-owner`). |
 *
 * Adding accounts would then mean a principal store and login, keying the
 * right-hand column by principal (migrating today's values to `local-owner`),
 * an `owner` on sessions and missions, and a real policy in `authorize`. None
 * of that is built.
 *
 * Kept here rather than in `src/shared/`: no webview needs these types. A
 * browser never asserts who it is; the daemon decides that from its credential.
 */

/** Branded so a session id or device id cannot be passed where a principal is meant. */
export type PrincipalId = string & { readonly __principal: true };

export interface Principal {
  readonly id: PrincipalId;
  /**
   * `owner`: the user. `agent`: a durable agent acting under its scoped
   * mission grant (`docs/plans/agent-mission-control.md`), the one place a
   * second kind exists. An agent principal may read, ask for
   * `mission.agent`, and take the child actions on its own children (#198);
   * nothing else.
   * `worker`: a child conversation speaking for itself (#243). It may only
   * report on its own work (`work.report`).
   */
  readonly kind: 'owner' | 'agent' | 'worker';
  /** For `agent`: the durable agent's id. */
  readonly agentId?: string;
  /** For `worker`: the worker record it is. */
  readonly workerId?: string;
}

/** The one principal there is: whoever owns this Mac's Agent Wrangler. */
export const LOCAL_OWNER: Principal = Object.freeze({ id: 'local-owner' as PrincipalId, kind: 'owner' as const });

/** A durable agent, as the principal of its own mission-control requests. Its id is `agent:<agentId>`. */
export function agentPrincipal(agentId: string): Principal {
  return Object.freeze({ id: `agent:${agentId}` as PrincipalId, kind: 'agent' as const, agentId });
}

/** A request a durable agent makes under its grant, through `via` (`aw` today). */
export function agentContext(agentId: string, via: Via = 'cli'): RequestContext {
  return Object.freeze({ principal: agentPrincipal(agentId), via });
}

/** A child conversation, as the principal of its own report (#243). Its id is `worker:<workerId>`. */
export function workerPrincipal(workerId: string): Principal {
  return Object.freeze({ id: `worker:${workerId}` as PrincipalId, kind: 'worker' as const, workerId });
}

/** A request a child conversation makes about itself, through `via`. */
export function workerContext(workerId: string, via: Via = 'cli'): RequestContext {
  return Object.freeze({ principal: workerPrincipal(workerId), via });
}

/**
 * What an agent principal may ask for at all. Which mission it may act on,
 * and when, is the grant decision's (`grantDecision`), checked after this.
 * The child actions (#198) are scoped here, by `authorize`, to the agent's
 * own children: see `childTargetAllowed`.
 */
export const AGENT_ACTIONS: ReadonlySet<ActionName> = new Set<ActionName>(['view.read', 'mission.agent', 'child.spawn', 'child.send', 'child.read', 'child.stop', 'child.done', 'work.read', 'work.write']);

/** The work-record actions (#242): an agent principal may take them only on work it owns. */
export const WORK_ACTIONS: ReadonlySet<ActionName> = new Set<ActionName>(['work.read', 'work.write']);

/**
 * Whether agent `agentId` may take a work action on `resource`: its own items
 * (`work`, carrying the owner), or itself (`agent`: to create and to list).
 */
export function workTargetAllowed(agentId: string, resource: ResourceRef | undefined): boolean {
  if (resource?.kind === 'agent') return resource.id === agentId;
  return resource?.kind === 'work' && resource.agentId === agentId;
}

/** The child-conversation actions (#198): an agent principal may take them only on its own children. */
export const CHILD_ACTIONS: ReadonlySet<ActionName> = new Set<ActionName>(['child.spawn', 'child.send', 'child.read', 'child.stop', 'child.done']);

/**
 * Whether agent `agentId` may take child action `action` on `resource`.
 * `child.spawn` and the listing read (`child.read` on an agent) name the
 * agent itself; everything else names a session, which must be a child whose
 * origin is that agent's. A session that is no child (no `agentId`), or
 * another agent's child, is refused.
 */
export function childTargetAllowed(agentId: string, action: ActionName, resource: ResourceRef | undefined): boolean {
  if (!resource) return false;
  if (resource.kind === 'agent') return (action === 'child.spawn' || action === 'child.read') && resource.id === agentId;
  if (resource.kind === 'session') return action !== 'child.spawn' && resource.agentId !== undefined && resource.agentId === agentId;
  return false;
}

/**
 * The channel a request arrived through.
 *
 * - `browser`: a workbench client: a browser tab, on this Mac or a paired device.
 * - `cli`: the `aw` command over the control socket.
 * - `daemon`: the app acting on its own (auto-pause), with nobody's click behind it.
 */
export type Via = 'browser' | 'cli' | 'daemon';

export interface RequestContext {
  readonly principal: Principal;
  readonly via: Via;
  /** Browser: which paired device. Attribution only, never identity. */
  readonly deviceId?: string;
  /** Browser: which tab. Attribution only, never identity. */
  readonly connectionId?: string;
  /**
   * Browser: which listener the device signed in on, or `relay` for a remote-control device
   * (#173). Where the client is, so the host-local actions (#140) know whether "this Mac" is
   * in front of it: only `loopback` is. Not authority: `authorize` never reads it. Absent is
   * treated as `lan`.
   */
  readonly deviceScope?: 'loopback' | 'lan' | 'relay';
}

/** A context for the owner, through `via`. Device and connection ids ride along for the audit only. */
export function ownerContext(
  via: Via,
  ids: { deviceId?: string; connectionId?: string; deviceScope?: 'loopback' | 'lan' | 'relay' } = {},
): RequestContext {
  return Object.freeze({
    principal: LOCAL_OWNER,
    via,
    ...(ids.deviceScope !== undefined ? { deviceScope: ids.deviceScope } : {}),
    ...(ids.deviceId !== undefined ? { deviceId: ids.deviceId } : {}),
    ...(ids.connectionId !== undefined ? { connectionId: ids.connectionId } : {}),
  });
}

/**
 * What an action does, which decides whether it is audited.
 *
 * - `read`: looks, changes nothing (a snapshot, a transcript page, a list).
 * - `ui`: changes only what the requester sees, or uses this Mac's own UI on
 *   its behalf (opening a pane, a URL or a file, copying an id, dictation).
 * - `mutate`: changes sessions, missions, settings or files. Audited.
 */
export type ActionKind = 'read' | 'ui' | 'mutate';

/**
 * Every action a dispatcher can authorise, and its kind. Coarse on purpose: a
 * policy would grant these, and a list of one per button would be a list
 * nobody could write a policy against.
 */
export const ACTIONS = {
  'view.read': 'read',
  'session.open': 'ui',
  'host.open': 'ui',
  'dictation.use': 'ui',
  /**
   * A browser's attention report (#201): one metadata line appended to the local attention
   * log, nothing else. `ui` so a line per conversation switch is not audited; refusals are.
   */
  'attention.report': 'ui',
  'session.start': 'mutate',
  'session.send': 'mutate',
  'session.interrupt': 'mutate',
  /** Answer a permission prompt, a question or a plan. */
  'session.decide': 'mutate',
  /** Permission mode, model, effort of a running session. */
  'session.configure': 'mutate',
  'session.adopt': 'mutate',
  'session.release': 'mutate',
  'session.resume': 'mutate',
  'session.close': 'mutate',
  'session.pause': 'mutate',
  'session.rename': 'mutate',
  /**
   * Offer one-click next steps under a session's last turn (`aw offer`, #231): replies, links,
   * and commands the owner may run with a press. Stores buttons; runs nothing.
   */
  'session.offer': 'mutate',
  /** Press a `run` button an agent offered (#231): its stored command runs on the Mac, in the session's folder. */
  'session.offerRun': 'mutate',
  /** Triage read state (#203): mark a session reviewed, unread, or snooze it. Daemon-owned, shared by every client. */
  'session.markReviewed': 'mutate',
  'session.markUnread': 'mutate',
  'session.snooze': 'mutate',
  /** Parking (#210): put a finished session away, or bring it back. A view state: no process stops. */
  'session.park': 'mutate',
  'session.unpark': 'mutate',
  'sessions.pauseAll': 'mutate',
  'hooks.install': 'mutate',
  /** Take Agent Wrangler's block out of Claude Code's settings (#146). */
  'hooks.remove': 'mutate',
  /** Restart the background Codex server (#146). It confirms first when that would interrupt a turn. */
  'codex.restart': 'mutate',
  /** Host-wide settings (runner defaults, notification channels). */
  'settings.write': 'mutate',
  /** Potentially user-owned preferences: columns, favourite and hidden projects. */
  'prefs.write': 'mutate',
  /** Create, edit or delete a durable agent, or start it afresh (#179). Never a session or a permission. */
  'agent.write': 'mutate',
  /** A durable agent proposes a memory update (`aw remember`, #180). Stores nothing until the user approves it with `agent.write`. */
  'agent.propose': 'mutate',
  /** Create, edit, enable, disable or delete a scheduled job (#165). Never a session or a permission. */
  'job.write': 'mutate',
  /** Rewrite an installed skill's SKILL.md (the Skills view). Changes what Claude Code runs, so it is audited. */
  'skill.write': 'mutate',
  /** Run a scheduled job now (#165). Starts a session the way `session.start` does. */
  'job.run': 'mutate',
  /** A PR sweep job that opted in posts a finished review as a PENDING GitHub review the user submits (#170). Never an approval. */
  'job.post': 'mutate',
  'task.propose': 'mutate',
  'task.delegate': 'mutate',
  'task.act': 'mutate',
  'mission.create': 'mutate',
  'mission.act': 'mutate',
  /** Turn a durable agent's mission grant on or off (Preferences, owner only). */
  'mission.grant': 'mutate',
  /**
   * Change what a durable agent may do on its own (#249). The owner only: it is
   * in no agent's or worker's list, so neither a prompt nor a child can widen it.
   */
  'agent.policy': 'mutate',
  /**
   * A durable agent accepts, finishes or cancels a mission it delegated, under
   * its grant (`aw mission accept|finish|cancel`). The only mutating action an
   * agent principal is allowed; the grant decision then scopes it to the
   * agent's own, verified missions, and a local merge waits for the user.
   */
  'mission.agent': 'mutate',
  /**
   * Child conversations (#198): a durable agent starts, messages, reads, stops
   * and finishes conversations it spawned itself (`aw child …`). Asked as the
   * agent's own principal; `authorize` allows them only on the agent's own
   * children (`childTargetAllowed`).
   */
  'child.spawn': 'mutate',
  'child.send': 'mutate',
  'child.read': 'read',
  'child.stop': 'mutate',
  'child.done': 'mutate',
  /**
   * Work records (#242): read and change what a durable agent was asked to get
   * done. The owner may; an agent only on its own (`workTargetAllowed`).
   */
  'work.read': 'read',
  'work.write': 'mutate',
  /** A child conversation reports on its own work (#243). The resource's id is its worker id. */
  'work.report': 'mutate',
  /** Mint a single-use browser login link (`aw web open`, #127). */
  'web.link': 'mutate',
  /** Exchange a login link, or a device cookie at `/login`, for a signed-in browser (#127). */
  'web.login': 'mutate',
  /** A browser became a new device: a credential was issued and stored (#127). */
  'web.device.add': 'mutate',
  /** Start pairing a device: a five-minute, single-use code and its QR (`aw web pair`, `/pair/new`, #137). */
  'web.pair.start': 'mutate',
  /** A device exchanged a pairing code for a LAN credential on `/pair` (#137). */
  'web.pair.redeem': 'mutate',
  /** Revoke a device: its credential stops working and its connections close (#137). */
  'web.device.revoke': 'mutate',
  /** A remote browser put a file on the host (#139). Audited with the size, never the name. */
  'file.upload': 'mutate',
  /** A remote browser took a file off the host (#139). Audited by an id of the file, never its path. */
  'file.download': 'mutate',
  /** A remote browser listed host directories to choose a folder (#139). */
  'dirs.list': 'read',
} as const satisfies Record<string, ActionKind>;

export type ActionName = keyof typeof ACTIONS;

export function actionKind(action: ActionName): ActionKind {
  return ACTIONS[action];
}

/** What an action is about, by id. Never a path or any content: it is written to the audit log. */
export interface ResourceRef {
  readonly kind: 'session' | 'mission' | 'setting' | 'proposal' | 'device' | 'file' | 'agent' | 'job' | 'skill' | 'work';
  readonly id: string;
  /** A file's size in bytes (#139). A number says nothing about what is in it. */
  readonly size?: number;
  /**
   * A session: the durable agent whose child it is (#198), from its origin;
   * absent when it is no child. Work (#242): its owning agent. What scopes an
   * agent's child and work actions.
   */
  readonly agentId?: string;
}

export type AccessDecision = 'allow' | 'deny';

export type Authorizer = (ctx: RequestContext, action: ActionName, resource?: ResourceRef) => AccessDecision;

/**
 * The single-user policy: the owner may do anything; a durable agent may read,
 * ask for `mission.agent` under its grant, and take the child actions on its
 * own children (#198), nothing more; nobody else anything.
 *
 * Reads the principal, the action and, for an agent's child actions, the
 * resource's kind, id and child owner. Never a device or connection id, which
 * is what keeps one from ever standing in for an identity.
 */
export const authorize: Authorizer = (ctx, action, resource) => {
  const p = ctx.principal;
  if (p.kind === 'owner') return p.id === LOCAL_OWNER.id ? 'allow' : 'deny';
  if (p.kind === 'agent') {
    if (typeof p.agentId !== 'string' || p.agentId === '' || p.id !== `agent:${p.agentId}` || !AGENT_ACTIONS.has(action)) return 'deny';
    if (CHILD_ACTIONS.has(action)) return childTargetAllowed(p.agentId, action, resource) ? 'allow' : 'deny';
    if (WORK_ACTIONS.has(action)) return workTargetAllowed(p.agentId, resource) ? 'allow' : 'deny';
    return 'allow';
  }
  if (p.kind === 'worker') {
    const own = typeof p.workerId === 'string' && p.workerId !== '' && p.id === `worker:${p.workerId}`;
    return own && action === 'work.report' && resource?.kind === 'work' && resource.id === p.workerId ? 'allow' : 'deny';
  }
  return 'deny';
};

/** One audit line for an access decision. Ids only. */
export interface AccessAuditRecord {
  /**
   * `login-failed`: a login that named nobody (a bad, used or expired link, or
   * a wrong pairing code, #137). It has no principal.
   */
  event: 'authorized' | 'refused-unauthorised' | 'login-failed';
  /** Absent only on `login-failed`: nobody was identified. */
  principal?: PrincipalId;
  via: Via;
  action: ActionName;
  resource?: ResourceRef;
  deviceId?: string;
  connectionId?: string;
  /** `login-failed` only: why, in a word. */
  outcome?: string;
}

/** Where access lines go. `FileAuditLog` is one; tests use an array. */
export interface AccessAudit {
  write(record: AccessAuditRecord): void;
}

/**
 * `authorize` plus the audit, as dispatchers use it: one call per request,
 * `true` to go ahead.
 *
 * Mutating actions are audited whether they pass or not; reads and UI actions
 * only when refused, because a line per row click would bury the lines that
 * matter.
 */
export interface AccessGate {
  admit(ctx: RequestContext, action: ActionName, resource?: ResourceRef): boolean;
  /**
   * A credential that identified nobody (#127): a login link that is unknown,
   * used or expired. There is no principal to authorise, so it is only
   * audited, always. `outcome` is a word ("invalid", "expired", "locked-out"),
   * never the credential. `action`: what was being attempted (`web.login`,
   * or `web.pair.redeem` for a pairing code, #137).
   */
  loginFailed(via: Via, outcome: string, action?: ActionName): void;
}

export function createAccessGate(opts: { authorize?: Authorizer; audit?: AccessAudit; log?: (message: string) => void } = {}): AccessGate {
  const decide = opts.authorize ?? authorize;
  return {
    admit(ctx, action, resource) {
      const decision = decide(ctx, action, resource);
      if (decision === 'allow' && actionKind(action) !== 'mutate') return true;
      opts.audit?.write({
        event: decision === 'allow' ? 'authorized' : 'refused-unauthorised',
        principal: ctx.principal.id,
        via: ctx.via,
        action,
        ...(resource
          ? { resource: { kind: resource.kind, id: resource.id, ...(resource.size !== undefined ? { size: resource.size } : {}), ...(resource.agentId !== undefined ? { agentId: resource.agentId } : {}) } }
          : {}),
        ...(ctx.deviceId !== undefined ? { deviceId: ctx.deviceId } : {}),
        ...(ctx.connectionId !== undefined ? { connectionId: ctx.connectionId } : {}),
      });
      if (decision === 'deny') opts.log?.(`access: refused ${action} via ${ctx.via} for ${ctx.principal.id}`);
      return decision === 'allow';
    },
    loginFailed(via, outcome, action = 'web.login') {
      opts.audit?.write({ event: 'login-failed', via, action, outcome });
    },
  };
}

/**
 * A dispatcher's standing access: the context its requests are made in and the
 * gate they pass. Supplied by whoever creates the dispatcher, so a per-connection
 * context can replace the window's one without the dispatcher changing.
 */
export interface BoundAccess {
  readonly context: RequestContext;
  readonly gate: AccessGate;
}

/** What one request asks to do, as a dispatcher classifies it before acting. */
export interface AccessRequest {
  action: ActionName;
  resource?: ResourceRef;
}

/** A session, as a resource. Absent key, absent resource. */
export function sessionRef(key: string | undefined): ResourceRef | undefined {
  return key ? { kind: 'session', id: key } : undefined;
}
