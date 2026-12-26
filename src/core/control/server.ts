/**
 * The control socket's server, in the app (playbook §9.10, Stage 8, #21).
 *
 * It holds no policy of its own. It authenticates a client by the per-launch
 * token, checks the protocol version, and hands each method to a
 * `ControlBackend`, which `createControlBackend` builds over the app's own
 * services. Transport-level concerns only: framing, one subscription per
 * connection, and a bound on how far a slow reader may fall behind.
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import type { Disposable } from '../events';
import { NdjsonPeer, type IncomingRequest } from '../rpc/ndjsonPeer';
import type { SessionViewEvent } from '../session/sessionHandle';
import { isReadState, validSnoozeUntil, type ReadState } from '../../shared/readState';
import { offerSpecsOf, type OfferSpec } from '../../shared/replyShortcuts';
import {
  CONTROL_PROTOCOL_VERSION,
  DEFAULT_SUBSCRIBE_BLOCKS,
  MAX_CONTROL_LINE_BYTES,
  MAX_SUBSCRIBE_BLOCKS,
  RPC_UNSUPPORTED,
  MUTATING_CONTROL_METHODS,
  RPC_INTERNAL,
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  RPC_PROTOCOL_MISMATCH,
  RPC_UNAUTHORIZED,
  type ControlHelloParams,
  type ControlHelloResult,
  type ControlMethod,
  type ControlProject,
  type ControlRenameResult,
  type ControlOfferResult,
  type ControlReadResult,
  type ControlParkResult,
  type ControlSendResult,
  type ControlSession,
  type ControlSessionClosed,
  type ControlSessionResult,
  type ControlStatusResult,
  type ControlSubscribeResult,
  type ControlDelegateParams,
  type ControlDelegateResult,
  type ControlTaskProposeParams,
  type ControlTaskProposeResult,
  type ControlAgentProposeParams,
  type ControlAgentProposeResult,
  type ControlTaskView,
  type ControlWebLinkResult,
  type ControlWebDevice,
  type ControlWebDevicesResult,
  type ControlWebPairResult,
  type ControlWebRevokeResult,
  type ControlMissionsParams,
  type ControlMissionsResult,
  type ControlMissionParams,
  type ControlMissionResult,
  type ControlMissionActParams,
  type ControlMissionActResult,
  type ControlMissionCancelParams,
  type ControlMissionCancelResult,
  type ControlMissionRemoveParams,
  type ControlMissionRemoveResult,
  type StopOutcome,
  type ControlChildSpawnParams,
  type ControlChildSpawnResult,
  type ControlChildListResult,
  type ControlChildOriginParams,
  type ControlChildSendParams,
  type ControlChildReadParams,
  type ControlChildReadResult,
  type ControlChildStopParams,
  type ControlChildDoneParams,
  type ControlChildDoneResult,
  type ControlWorkCreateParams,
  type ControlWorkDetail,
  type ControlWorkListParams,
  type ControlWorkListResult,
  type ControlWorkRefParams,
  type ControlWorkUpdateParams,
  type ControlWorkUpdateResult,
  type ControlWorkLinkParams,
  type ControlWorkLinkResult,
  type ControlWorkReportParams,
  type ControlWorkReportResult,
  type ControlWorkReviewResult,
  type ControlWorkActParams,
  type ControlWorkActResult,
  type ControlJobCreateParams,
  type ControlJobCreateResult,
  MAX_TASK_OBJECTIVE_CHARS,
  MAX_CHILD_TEXT_CHARS,
} from './protocol';
import { MAX_WORK_CRITERIA, MAX_WORK_CRITERION, MAX_WORK_TITLE, VERIFICATIONS } from '../../shared/workItems';
import { parseWorkerAction } from '../../shared/workSteering';

/** A method failed in a way the client should be told about by code. */
export class ControlError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export interface ControlSubscription extends Disposable {
  result: ControlSubscribeResult;
}

/** What the socket can ask the app. Every method may throw `ControlError`. */
export interface ControlBackend {
  describe(): Omit<ControlHelloResult, 'protocol' | 'capabilities'>;
  status(): ControlStatusResult;
  sessions(): ControlSession[];
  session(ref: string): ControlSessionResult;
  subscribe(
    ref: string,
    maxBlocks: number,
    onEvent: (event: SessionViewEvent) => void,
    onClosed: (reason: ControlSessionClosed['reason']) => void,
  ): ControlSubscription;
  send(ref: string, text: string): Promise<ControlSendResult>;
  stop(ref: string, force: boolean): Promise<StopOutcome>;
  /** Set (or, with a blank name, clear) the session's nickname. */
  rename(ref: string, name: string): ControlRenameResult;
  /** Replace the buttons a session's agent offers (#231); already checked for shape. */
  offer(ref: string, offers: OfferSpec[]): ControlOfferResult;
  /** Triage read state (#203): reviewed, unread, or snoozed until `until`. */
  setRead(ref: string, read: ReadState, until?: number): ControlReadResult;
  /** Parking (#210): park (`true`) or unpark (`false`), as the row menu does. */
  setParked(ref: string, park: boolean): ControlParkResult;
  projects(): ControlProject[];
  /** A task proposal the user accepts in the app (#80). Throws `ControlError` when orchestration is off. */
  proposeTask(params: ControlTaskProposeParams): Promise<ControlTaskProposeResult>;
  /** Delegate an outcome (#82): the planner decides one task or several. Throws `ControlError` when orchestration is off. */
  delegate(params: ControlDelegateParams): Promise<ControlDelegateResult>;
  tasks(): ControlTaskView[];
  /** A durable agent's memory proposal (#180). Throws `ControlError` when the conversation is not an agent's. */
  proposeAgentMemory(params: ControlAgentProposeParams): ControlAgentProposeResult;
  /** A single-use browser sign-in link (#127). Throws `ControlError` when the browser workbench is off. */
  webLink(): ControlWebLinkResult;
  /** Start pairing a device (#137). Throws `ControlError` while LAN access is not listening. */
  webPair(): ControlWebPairResult;
  /** Browser devices, loopback and paired (#137). */
  webDevices(): ControlWebDevice[];
  /** Revoke one by id or unique prefix (#137); its connections close at once. */
  webRevoke(id: string): ControlWebRevokeResult;
  /** Missions, read-only (agent mission control). */
  missions(params: ControlMissionsParams): ControlMissionsResult;
  /** One mission, read-only. Throws `ControlError` when no mission matches. */
  mission(params: ControlMissionParams): ControlMissionResult;
  /** A durable agent acts on a mission it delegated, under its grant. Refusals are results, not errors. */
  missionAct(params: ControlMissionActParams): Promise<ControlMissionActResult>;
  /** The owner cancels a mission from their own terminal: no grant, no dialog. */
  missionCancel(params: ControlMissionCancelParams): Promise<ControlMissionCancelResult>;
  /** The owner deletes a finished mission's record. Irreversible. */
  missionRemove(params: ControlMissionRemoveParams): Promise<ControlMissionRemoveResult>;
  /** Child conversations (#198): each runs as the calling durable agent, on its own children only. */
  childSpawn(params: ControlChildSpawnParams): Promise<ControlChildSpawnResult>;
  childList(params: ControlChildOriginParams): ControlChildListResult;
  childSend(params: ControlChildSendParams): Promise<ControlSendResult>;
  /** A promise for a child with no live session: its blocks are read from disk. */
  childRead(params: ControlChildReadParams): ControlChildReadResult | Promise<ControlChildReadResult>;
  childStop(params: ControlChildStopParams): Promise<StopOutcome>;
  childDone(params: ControlChildDoneParams): Promise<ControlChildDoneResult>;
  /** Work items (#242): the owner, or a durable agent on its own work. */
  workCreate(params: ControlWorkCreateParams): ControlWorkDetail;
  workList(params: ControlWorkListParams): ControlWorkListResult;
  workRead(params: ControlWorkRefParams): Promise<ControlWorkDetail>;
  workUpdate(params: ControlWorkUpdateParams): Promise<ControlWorkUpdateResult>;
  workLink(params: ControlWorkLinkParams): Promise<ControlWorkLinkResult>;
  /** A child conversation's own completion report (#243). */
  workReport(params: ControlWorkReportParams): ControlWorkReportResult;
  /** Review evidence, and the scoped actions (#252): the owner, or a durable agent on its own work. */
  workReview(params: ControlWorkRefParams): Promise<ControlWorkReviewResult>;
  workAct(params: ControlWorkActParams): Promise<ControlWorkActResult>;
  /** Create a scheduled job, OFF. Throws `ControlError` when the job is not valid. */
  jobCreate(params: ControlJobCreateParams): ControlJobCreateResult;
}

export interface ControlServerOptions {
  backend: ControlBackend;
  token: string;
  log: (message: string) => void;
  /** Bytes a subscriber may leave unread before its subscription is dropped. Default 8 MiB. */
  maxBufferedBytes?: number;
}

interface Conn {
  socket: net.Socket;
  peer: NdjsonPeer;
  authed: boolean;
  /** Who it said it was at `hello`, for the audit log. Self-reported. */
  client?: string;
  subscription?: ControlSubscription;
}

const DEFAULT_MAX_BUFFERED = 8 * 1024 * 1024;

export class ControlServer implements Disposable {
  private server?: net.Server;
  private socketPath?: string;
  private readonly conns = new Set<Conn>();
  private readonly token: Buffer;
  /** Set once the app starts quitting: reads still work, changes do not. */
  private mutationsStopped = false;

  constructor(private readonly opts: ControlServerOptions) {
    this.token = Buffer.from(opts.token, 'utf8');
  }

  /**
   * The app is quitting: refuse `send` and `stop` from now on, so a command
   * cannot race the quit's own ending of sessions.
   */
  stopMutations(): void {
    this.mutationsStopped = true;
  }

  /**
   * Listen on `socketPath` (0600). A socket file already there is a previous
   * run's: the app holds a single-instance lock, so no live server owns it.
   */
  listen(socketPath: string): Promise<void> {
    try {
      fs.rmSync(socketPath, { force: true });
    } catch {
      // nothing there
    }
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.accept(socket));
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        // Accept failures (EMFILE, …) arrive here; unheard, they would be an
        // uncaught exception in the app's main process.
        server.on('error', (err) => this.opts.log(`control socket: ${String(err)}`));
        try {
          fs.chmodSync(socketPath, 0o600);
        } catch (err) {
          this.opts.log(`control socket: could not restrict ${socketPath}: ${String(err)}`);
        }
        this.server = server;
        this.socketPath = socketPath;
        resolve();
      });
    });
  }

  dispose(): void {
    for (const conn of this.conns) {
      conn.subscription?.dispose();
      conn.peer.dispose();
      conn.socket.destroy();
    }
    this.conns.clear();
    this.server?.close();
    this.server = undefined;
    if (this.socketPath) {
      try {
        fs.rmSync(this.socketPath, { force: true });
      } catch {
        // gone
      }
    }
  }

  private accept(socket: net.Socket): void {
    const conn: Conn = {
      socket,
      authed: false,
      peer: new NdjsonPeer({
        write: (line) => {
          if (!socket.destroyed) socket.write(line);
        },
        jsonrpc: true,
        maxLineBytes: MAX_CONTROL_LINE_BYTES,
        onOversize: () => socket.destroy(),
      }),
    };
    this.conns.add(conn);
    socket.on('data', (chunk: Buffer) => conn.peer.feed(chunk));
    socket.on('error', () => undefined);
    socket.on('close', () => {
      conn.subscription?.dispose();
      conn.peer.dispose();
      this.conns.delete(conn);
    });
    conn.peer.onRequest((req) => void this.dispatch(conn, req));
  }

  private async dispatch(conn: Conn, req: IncomingRequest): Promise<void> {
    try {
      conn.peer.respond(req.id, await this.handle(conn, req));
    } catch (err) {
      const failure = err instanceof ControlError ? err : new ControlError(RPC_INTERNAL, err instanceof Error ? err.message : String(err));
      conn.peer.respondError(req.id, {
        code: failure.code,
        message: failure.message,
        ...(failure.data === undefined ? {} : { data: failure.data }),
      });
    }
  }

  private async handle(conn: Conn, req: IncomingRequest): Promise<unknown> {
    const p = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>;
    const method = req.method as ControlMethod;
    if (method === 'hello') return this.hello(conn, p as unknown as ControlHelloParams);
    if (!conn.authed) throw new ControlError(RPC_UNAUTHORIZED, 'hello first, with the token');
    const backend = this.opts.backend;
    const mutating = MUTATING_CONTROL_METHODS.includes(method);
    if (mutating || method === 'subscribe') {
      // The session, or the repository a task is for; never the text.
      const target =
        method === 'job.create'
          ? 'job'
          : method === 'task.propose' || method === 'delegate'
          ? path.basename(String(p.folder ?? ''))
          : method === 'agent.propose'
            ? `memory ${p.op === 'forget' ? 'forget' : 'add'}`
            : method === 'mission.act'
              ? `${String(p.act)} ${String(p.ref)}`
              : method === 'mission.cancel' || method === 'mission.remove'
                ? `${method.slice('mission.'.length)} ${String(p.ref)}`
              : method === 'child.spawn'
                ? `${p.provider === 'codex' ? 'codex' : 'claude'} ${typeof p.name === 'string' ? p.name : ''}`
                : method === 'work.create' || method === 'work.report'
                  ? 'work'
                  : String(p.ref);
      this.opts.log(`control socket: ${method} ${target.slice(0, 80)} by ${conn.client ?? '?'}`);
    }
    if (mutating && this.mutationsStopped) throw new ControlError(RPC_UNSUPPORTED, 'Agent Wrangler is quitting');
    switch (method) {
      case 'status':
        return backend.status();
      case 'sessions':
        return { sessions: backend.sessions() };
      case 'session':
        return backend.session(ref(p));
      case 'subscribe': {
        const wanted = typeof p.maxBlocks === 'number' && Number.isFinite(p.maxBlocks) ? Math.floor(p.maxBlocks) : DEFAULT_SUBSCRIBE_BLOCKS;
        return this.subscribe(conn, ref(p), Math.max(0, Math.min(MAX_SUBSCRIBE_BLOCKS, wanted)));
      }
      case 'send': {
        if (typeof p.text !== 'string' || p.text.trim().length === 0) throw new ControlError(RPC_INVALID_PARAMS, 'text is required');
        return (await backend.send(ref(p), p.text)) satisfies ControlSendResult;
      }
      case 'stop':
        return { outcome: await backend.stop(ref(p), p.force === true) };
      case 'rename': {
        if (typeof p.name !== 'string' || p.name.length > 200) throw new ControlError(RPC_INVALID_PARAMS, 'name must be a string of at most 200 characters');
        return backend.rename(ref(p), p.name) satisfies ControlRenameResult;
      }
      case 'offer': {
        const checked = offerSpecsOf(p.offers);
        if (!checked.ok) throw new ControlError(RPC_INVALID_PARAMS, checked.error);
        return backend.offer(ref(p), checked.offers) satisfies ControlOfferResult;
      }
      case 'read': {
        if (!isReadState(p.read)) throw new ControlError(RPC_INVALID_PARAMS, 'read must be unread, reviewed or snoozed');
        if (p.read === 'snoozed' && !validSnoozeUntil(p.until, Date.now())) {
          throw new ControlError(RPC_INVALID_PARAMS, 'until must be a time in the next 30 days');
        }
        return backend.setRead(ref(p), p.read, p.read === 'snoozed' ? (p.until as number) : undefined) satisfies ControlReadResult;
      }
      case 'park': {
        if (typeof p.park !== 'boolean') throw new ControlError(RPC_INVALID_PARAMS, 'park must be true or false');
        return backend.setParked(ref(p), p.park) satisfies ControlParkResult;
      }
      case 'projects':
        return { projects: backend.projects() };
      case 'task.propose':
        return (await backend.proposeTask(taskParams(p))) satisfies ControlTaskProposeResult;
      case 'delegate':
        return (await backend.delegate(taskParams(p))) satisfies ControlDelegateResult;
      case 'tasks':
        return { tasks: backend.tasks() };
      case 'agent.propose':
        return backend.proposeAgentMemory(agentProposeParams(p)) satisfies ControlAgentProposeResult;
      case 'web.link':
        // Never the link itself: it is a credential for two minutes.
        this.opts.log(`control socket: web.link by ${conn.client ?? '?'}`);
        return backend.webLink() satisfies ControlWebLinkResult;
      case 'web.pair':
        // Never the code: it is a credential for five minutes.
        if (this.mutationsStopped) throw new ControlError(RPC_UNSUPPORTED, 'Agent Wrangler is quitting');
        this.opts.log(`control socket: web.pair by ${conn.client ?? '?'}`);
        return backend.webPair() satisfies ControlWebPairResult;
      case 'web.devices':
        return { devices: backend.webDevices() } satisfies ControlWebDevicesResult;
      case 'web.devices.revoke': {
        if (typeof p.id !== 'string' || p.id.trim().length === 0) throw new ControlError(RPC_INVALID_PARAMS, 'id is required');
        if (this.mutationsStopped) throw new ControlError(RPC_UNSUPPORTED, 'Agent Wrangler is quitting');
        this.opts.log(`control socket: web.devices.revoke ${p.id.slice(0, 40)} by ${conn.client ?? '?'}`);
        return backend.webRevoke(p.id.trim()) satisfies ControlWebRevokeResult;
      }
      case 'missions':
        return backend.missions({ all: p.all === true, mine: p.mine === true, ...originParam(p, false) }) satisfies ControlMissionsResult;
      case 'mission':
        return backend.mission({ ref: ref(p), ...originParam(p, false) }) satisfies ControlMissionResult;
      case 'mission.act':
        return (await backend.missionAct(missionActParams(p))) satisfies ControlMissionActResult;
      case 'mission.cancel':
        return (await backend.missionCancel({ ref: ref(p) })) satisfies ControlMissionCancelResult;
      case 'mission.remove':
        return (await backend.missionRemove({ ref: ref(p) })) satisfies ControlMissionRemoveResult;
      case 'child.spawn':
        return (await backend.childSpawn(childSpawnParams(p))) satisfies ControlChildSpawnResult;
      case 'child.list':
        return backend.childList({ origin: childOrigin(p) }) satisfies ControlChildListResult;
      case 'child.send':
        return (await backend.childSend({ origin: childOrigin(p), ref: ref(p), text: childText(p.text, 'text') })) satisfies ControlSendResult;
      case 'child.read': {
        const last = typeof p.last === 'number' && Number.isFinite(p.last) ? Math.max(1, Math.min(MAX_SUBSCRIBE_BLOCKS, Math.floor(p.last))) : undefined;
        return (await backend.childRead({ origin: childOrigin(p), ref: ref(p), ...(last !== undefined ? { last } : {}) })) satisfies ControlChildReadResult;
      }
      case 'child.stop':
        return { outcome: await backend.childStop({ origin: childOrigin(p), ref: ref(p), force: p.force === true }) };
      case 'child.done':
        return (await backend.childDone({ origin: childOrigin(p), ref: ref(p), discard: p.discard === true })) satisfies ControlChildDoneResult;
      case 'work.create':
        return backend.workCreate(workCreateParams(p)) satisfies ControlWorkDetail;
      case 'work.list':
        return backend.workList({ ...workParams(p), all: p.all === true }) satisfies ControlWorkListResult;
      case 'work.read':
        return (await backend.workRead({ ...workParams(p), ref: ref(p) })) satisfies ControlWorkDetail;
      case 'work.update':
        return (await backend.workUpdate(workUpdateParams(p))) satisfies ControlWorkUpdateResult;
      case 'work.link':
        return (await backend.workLink({ ...workParams(p), ref: ref(p), child: childText(p.child, 'child') })) satisfies ControlWorkLinkResult;
      case 'work.report': {
        const requestId = optionalId(p.requestId, 'requestId');
        return backend.workReport({ origin: childOrigin(p), summary: childText(p.summary, 'summary'), ...(requestId ? { requestId } : {}) }) satisfies ControlWorkReportResult;
      }
      case 'work.review':
        return (await backend.workReview({ ...workParams(p), ref: ref(p) })) satisfies ControlWorkReviewResult;
      case 'work.act':
        return (await backend.workAct(workActParams(p))) satisfies ControlWorkActResult;
      case 'job.create': {
        if (!p.job || typeof p.job !== 'object' || Array.isArray(p.job)) throw new ControlError(RPC_INVALID_PARAMS, 'job is required');
        return backend.jobCreate({ job: p.job as Record<string, unknown> }) satisfies ControlJobCreateResult;
      }
      default:
        throw new ControlError(RPC_METHOD_NOT_FOUND, `no method ${req.method}`);
    }
  }

  private hello(conn: Conn, p: ControlHelloParams): ControlHelloResult {
    // A later hello replaces the first: it has to pass on its own.
    conn.authed = false;
    const offered = typeof p?.token === 'string' ? Buffer.from(p.token, 'utf8') : Buffer.alloc(0);
    if (offered.length !== this.token.length || !timingSafeEqual(offered, this.token)) {
      this.opts.log('control socket: refused a client with the wrong token');
      throw new ControlError(RPC_UNAUTHORIZED, 'bad token');
    }
    const min = typeof p.protocol?.min === 'number' ? p.protocol.min : 1;
    const max = typeof p.protocol?.max === 'number' ? p.protocol.max : 1;
    if (CONTROL_PROTOCOL_VERSION < min || CONTROL_PROTOCOL_VERSION > max) {
      throw new ControlError(RPC_PROTOCOL_MISMATCH, `this app speaks control protocol ${CONTROL_PROTOCOL_VERSION}`, {
        min: CONTROL_PROTOCOL_VERSION,
        max: CONTROL_PROTOCOL_VERSION,
      });
    }
    conn.authed = true;
    const name = typeof p.client?.name === 'string' ? p.client.name.slice(0, 40) : '?';
    conn.client = `${name} pid ${typeof p.client?.pid === 'number' ? p.client.pid : '?'}`;
    return { ...this.opts.backend.describe(), protocol: CONTROL_PROTOCOL_VERSION, capabilities: [] };
  }

  /**
   * Replace any subscription this connection had. Events are written as they
   * come; a client that stops reading is cut off once `maxBufferedBytes` sit
   * unread, with `session.closed {reason: 'overflow'}`, rather than letting
   * the app's heap grow for it.
   */
  private subscribe(conn: Conn, sessionRef: string, maxBlocks: number): ControlSubscribeResult {
    conn.subscription?.dispose();
    conn.subscription = undefined;
    const limit = this.opts.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED;
    let closed = false;
    // The ref until the backend has resolved it to a key.
    let key = sessionRef;
    const close = (reason: ControlSessionClosed['reason']) => {
      if (closed) return;
      closed = true;
      sub?.dispose();
      if (conn.subscription === sub) conn.subscription = undefined;
      conn.peer.notify('session.closed', { key, reason } satisfies ControlSessionClosed);
    };
    let sub: ControlSubscription | undefined;
    sub = this.opts.backend.subscribe(
      sessionRef,
      maxBlocks,
      (event) => {
        if (closed) return;
        if (conn.socket.writableLength > limit) {
          close('overflow');
          return;
        }
        conn.peer.notify('session.event', { key, event });
      },
      (reason) => close(reason),
    );
    key = sub.result.key;
    if (closed) {
      sub.dispose();
    } else {
      conn.subscription = sub;
    }
    return sub.result;
  }
}

/** 0700 and ours, or refuse: a directory anyone else can reach is not a private channel (§12). */
export function ensurePrivateDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.statSync(dir);
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
    throw new Error(`${dir} belongs to another user; not serving the control socket there`);
  }
  if ((st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
}

/** `task.propose`'s params, and `delegate`'s, checked. The folder must be absolute: the app has no cwd of the caller's. */
export function taskParams(p: Record<string, unknown>): ControlTaskProposeParams {
  if (typeof p.folder !== 'string' || !path.isAbsolute(p.folder)) throw new ControlError(RPC_INVALID_PARAMS, 'folder must be an absolute path');
  if (typeof p.objective !== 'string' || p.objective.trim().length === 0) throw new ControlError(RPC_INVALID_PARAMS, 'objective is required');
  if (p.objective.length > MAX_TASK_OBJECTIVE_CHARS) {
    throw new ControlError(RPC_INVALID_PARAMS, `objective is longer than ${MAX_TASK_OBJECTIVE_CHARS} characters`);
  }
  const criteria = p.acceptanceCriteria;
  if (criteria !== undefined && (!Array.isArray(criteria) || criteria.some((c) => typeof c !== 'string'))) {
    throw new ControlError(RPC_INVALID_PARAMS, 'acceptanceCriteria must be a list of strings');
  }
  if (p.harness !== undefined && p.harness !== 'claude' && p.harness !== 'codex') {
    throw new ControlError(RPC_INVALID_PARAMS, 'harness must be claude or codex');
  }
  // An origin that doesn't parse is dropped, not refused: it only decides where the card shows.
  const o = p.origin as { provider?: unknown; sessionId?: unknown } | undefined;
  const origin =
    o && (o.provider === 'claude' || o.provider === 'codex') && typeof o.sessionId === 'string' && /^[\w-]{4,128}$/.test(o.sessionId)
      ? { provider: o.provider as 'claude' | 'codex', sessionId: o.sessionId }
      : undefined;
  return {
    folder: p.folder,
    objective: p.objective,
    acceptanceCriteria: ((criteria as string[] | undefined) ?? []).map((c) => c.trim()).filter(Boolean),
    ...(p.harness ? { harness: p.harness } : {}),
    ...(origin ? { origin } : {}),
  };
}

/** `agent.propose`'s params, checked for shape; what they say is checked by the agent's memory rules. */
export function agentProposeParams(p: Record<string, unknown>): ControlAgentProposeParams {
  const o = p.origin as { provider?: unknown; sessionId?: unknown } | undefined;
  if (!o || (o.provider !== 'claude' && o.provider !== 'codex') || typeof o.sessionId !== 'string' || !/^[\w-]{4,128}$/.test(o.sessionId)) {
    throw new ControlError(RPC_INVALID_PARAMS, 'run this inside an agent conversation: it is the conversation that proposes');
  }
  if (p.op !== 'add' && p.op !== 'forget') throw new ControlError(RPC_INVALID_PARAMS, 'op must be add or forget');
  const str = (v: unknown, max: number, name: string) => {
    if (v === undefined) return undefined;
    if (typeof v !== 'string' || v.length > max) throw new ControlError(RPC_INVALID_PARAMS, `${name} must be a string of at most ${max} characters`);
    return v;
  };
  const kind = str(p.kind, 20, 'kind');
  const text = str(p.text, 2000, 'text');
  const itemId = str(p.itemId, 20, 'itemId');
  return {
    origin: { provider: o.provider, sessionId: o.sessionId },
    op: p.op,
    ...(kind !== undefined ? { kind } : {}),
    ...(text !== undefined ? { text } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
  };
}

/** A conversation reference as `aw` reads it from its agent's environment. `required`: refuse without one. */
export function originParam(p: Record<string, unknown>, required: boolean): { origin?: { provider: 'claude' | 'codex'; sessionId: string } } {
  const o = p.origin as { provider?: unknown; sessionId?: unknown } | undefined;
  if (o && (o.provider === 'claude' || o.provider === 'codex') && typeof o.sessionId === 'string' && /^[\w-]{4,128}$/.test(o.sessionId)) {
    return { origin: { provider: o.provider, sessionId: o.sessionId } };
  }
  if (required) throw new ControlError(RPC_INVALID_PARAMS, "run this inside the agent's own conversation: the grant is the agent's, and the conversation says which agent it is");
  return {};
}

/** `mission.act`'s params, checked for shape. Whether it may run is the grant decision's. */
export function missionActParams(p: Record<string, unknown>): ControlMissionActParams {
  const { origin } = originParam(p, true);
  if (p.act !== 'accept' && p.act !== 'finish' && p.act !== 'cancel') throw new ControlError(RPC_INVALID_PARAMS, 'act must be accept, finish or cancel');
  const finishes = ['merge-local', 'pull-request', 'keep', 'discard'];
  if (p.how !== undefined && (typeof p.how !== 'string' || !finishes.includes(p.how))) {
    throw new ControlError(RPC_INVALID_PARAMS, 'how must be merge-local, pull-request, keep or discard');
  }
  if (p.act === 'finish' && p.how === undefined) throw new ControlError(RPC_INVALID_PARAMS, 'finish needs how: merge-local, pull-request, keep or discard');
  if (p.act === 'cancel' && p.how !== undefined) throw new ControlError(RPC_INVALID_PARAMS, 'cancel takes no how');
  if (p.task !== undefined && (typeof p.task !== 'string' || p.task.length === 0 || p.task.length > 64)) throw new ControlError(RPC_INVALID_PARAMS, 'task must be a task id or key');
  return {
    origin: origin!,
    ref: ref(p),
    act: p.act,
    ...(p.how !== undefined ? { how: p.how as ControlMissionActParams['how'] } : {}),
    ...(typeof p.task === 'string' ? { task: p.task } : {}),
  };
}

/** A `child.*` method's origin: required, since the calling agent's conversation is who acts. */
function childOrigin(p: Record<string, unknown>): { provider: 'claude' | 'codex'; sessionId: string } {
  const o = p.origin as { provider?: unknown; sessionId?: unknown } | undefined;
  if (o && (o.provider === 'claude' || o.provider === 'codex') && typeof o.sessionId === 'string' && /^[\w-]{4,128}$/.test(o.sessionId)) {
    return { provider: o.provider, sessionId: o.sessionId };
  }
  throw new ControlError(RPC_INVALID_PARAMS, "run this inside a durable agent's own conversation: the conversation says which agent's children these are");
}

function childText(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.trim().length === 0) throw new ControlError(RPC_INVALID_PARAMS, `${name} is required`);
  if (v.length > MAX_CHILD_TEXT_CHARS) throw new ControlError(RPC_INVALID_PARAMS, `${name} is longer than ${MAX_CHILD_TEXT_CHARS} characters`);
  return v;
}

/** `child.spawn`'s params, checked for shape. Whether the caller may spawn is `authorize`'s. */
export function childSpawnParams(p: Record<string, unknown>): ControlChildSpawnParams {
  const origin = childOrigin(p);
  const prompt = childText(p.prompt, 'prompt');
  if (p.provider !== undefined && p.provider !== 'claude' && p.provider !== 'codex') throw new ControlError(RPC_INVALID_PARAMS, 'provider must be claude or codex');
  if (p.folder !== undefined && (typeof p.folder !== 'string' || !path.isAbsolute(p.folder))) throw new ControlError(RPC_INVALID_PARAMS, 'folder must be an absolute path');
  if (p.name !== undefined && (typeof p.name !== 'string' || p.name.trim().length === 0 || p.name.length > 80)) throw new ControlError(RPC_INVALID_PARAMS, 'name must be a short string');
  const workId = optionalId(p.workId, 'workId');
  const spawnKey = optionalId(p.spawnKey, 'spawnKey');
  const retryOf = optionalId(p.retryOf, 'retryOf');
  return {
    ...(workId ? { workId } : {}),
    ...(spawnKey ? { spawnKey } : {}),
    ...(retryOf ? { retryOf } : {}),
    origin,
    prompt,
    ...(p.provider ? { provider: p.provider } : {}),
    ...(typeof p.folder === 'string' ? { folder: p.folder } : {}),
    ...(typeof p.name === 'string' ? { name: p.name.trim() } : {}),
  };
}

function optionalId(v: unknown, name: string): string | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || !/^[\w-]{1,128}$/.test(v)) throw new ControlError(RPC_INVALID_PARAMS, `${name} must be an id`);
  return v;
}

/**
 * A `work.*` caller. No origin is the user's own terminal; one that is given
 * must be well formed, so a bad one never falls back to the owner.
 */
function workParams(p: Record<string, unknown>): { origin?: { provider: 'claude' | 'codex'; sessionId: string } } {
  return p.origin === undefined ? {} : { origin: childOrigin(p) };
}

function textList(v: unknown, name: string): string[] | undefined {
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.length > MAX_WORK_CRITERIA || v.some((c) => typeof c !== 'string' || c.length > MAX_WORK_CRITERION)) {
    throw new ControlError(RPC_INVALID_PARAMS, `${name} must be at most ${MAX_WORK_CRITERIA} strings of ${MAX_WORK_CRITERION} characters`);
  }
  return v as string[];
}

function oneOfParam<T extends string>(v: unknown, list: readonly T[], name: string): T | undefined {
  if (v === undefined) return undefined;
  if (!list.includes(v as T)) throw new ControlError(RPC_INVALID_PARAMS, `${name} must be ${list.join(', ')}`);
  return v as T;
}

export function workCreateParams(p: Record<string, unknown>): ControlWorkCreateParams {
  const objective = childText(p.objective, 'objective');
  const criteria = textList(p.criteria, 'criteria');
  if (p.title !== undefined && (typeof p.title !== 'string' || p.title.length > MAX_WORK_TITLE)) throw new ControlError(RPC_INVALID_PARAMS, 'title must be a short string');
  if (p.folder !== undefined && (typeof p.folder !== 'string' || !path.isAbsolute(p.folder))) throw new ControlError(RPC_INVALID_PARAMS, 'folder must be an absolute path');
  const agent = optionalId(p.agent, 'agent');
  const createKey = optionalId(p.createKey, 'createKey');
  return {
    ...workParams(p),
    objective,
    ...(typeof p.title === 'string' ? { title: p.title } : {}),
    ...(criteria ? { criteria } : {}),
    ...(typeof p.folder === 'string' ? { folder: p.folder } : {}),
    ...(agent ? { agent } : {}),
    ...(createKey ? { createKey } : {}),
  };
}

export function workActParams(p: Record<string, unknown>): ControlWorkActParams {
  const spec = parseWorkerAction(p.spec);
  if ('error' in spec) throw new ControlError(RPC_INVALID_PARAMS, spec.error);
  const requestId = optionalId(p.requestId, 'requestId');
  if (p.expectedVersion !== undefined && !Number.isInteger(p.expectedVersion)) throw new ControlError(RPC_INVALID_PARAMS, 'expectedVersion must be a whole number');
  return { ...workParams(p), ref: ref(p), spec, ...(requestId ? { requestId } : {}), ...(p.expectedVersion !== undefined ? { expectedVersion: p.expectedVersion as number } : {}) };
}

export function workUpdateParams(p: Record<string, unknown>): ControlWorkUpdateParams {
  const criteria = textList(p.criteria, 'criteria');
  const state = oneOfParam(p.state, ['active', 'completed', 'failed', 'cancelled'] as const, 'state');
  const verification = oneOfParam(p.verification, VERIFICATIONS, 'verification');
  const close = oneOfParam(p.close, ['accepted', 'abandoned'] as const, 'close');
  const discard = optionalId(p.discard, 'discard');
  const requestId = optionalId(p.requestId, 'requestId');
  let evidence: ControlWorkUpdateParams['evidence'];
  if (p.evidence !== undefined) {
    const e = (p.evidence && typeof p.evidence === 'object' ? p.evidence : {}) as Record<string, unknown>;
    const summary = childText(e.summary, 'evidence.summary');
    const result = oneOfParam(e.result, ['passed', 'failed', 'none'] as const, 'evidence.result') ?? 'none';
    const commit = optionalId(e.commit, 'evidence.commit');
    const workerId = optionalId(e.workerId, 'evidence.workerId');
    evidence = { summary, result, ...(commit ? { commit } : {}), ...(workerId ? { workerId } : {}) };
  }
  let merged: ControlWorkUpdateParams['merged'];
  if (p.merged !== undefined) {
    const m = (p.merged && typeof p.merged === 'object' ? p.merged : {}) as Record<string, unknown>;
    const workerId = optionalId(m.workerId, 'merged.workerId');
    const commit = optionalId(m.commit, 'merged.commit');
    if (!workerId || !commit || commit.startsWith('-')) throw new ControlError(RPC_INVALID_PARAMS, 'merged needs a workerId and a commit');
    merged = { workerId, commit };
  }
  if (p.expectedVersion !== undefined && !Number.isInteger(p.expectedVersion)) throw new ControlError(RPC_INVALID_PARAMS, 'expectedVersion must be a whole number');
  if (!criteria && !state && !verification && !close && !discard && !evidence && !merged)throw new ControlError(RPC_INVALID_PARAMS, 'nothing to change');
  return {
    ...workParams(p),
    ref: ref(p),
    ...(criteria ? { criteria } : {}),
    ...(state ? { state } : {}),
    ...(verification ? { verification } : {}),
    ...(close ? { close } : {}),
    ...(discard ? { discard } : {}),
    ...(merged ? { merged } : {}),
    ...(evidence ? { evidence } : {}),
    ...(p.expectedVersion !== undefined ? { expectedVersion: p.expectedVersion as number } : {}),
    ...(requestId ? { requestId } : {}),
  };
}

function ref(p: Record<string, unknown>): string {
  if (typeof p.ref !== 'string' || p.ref.trim().length === 0) throw new ControlError(RPC_INVALID_PARAMS, 'ref is required');
  return p.ref;
}

/**
 * Create the run directory if needed (0700, ours), and write a fresh token
 * (0600). A new token every launch: a client that read the last one has to
 * read it again, and a token copied somewhere stops working at the next start.
 */
export function writeControlToken(tokenPath: string): string {
  ensurePrivateDir(path.dirname(tokenPath));
  const token = randomBytes(32).toString('base64url');
  const tmp = `${tokenPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, token, { mode: 0o600 });
  fs.renameSync(tmp, tokenPath);
  return token;
}
