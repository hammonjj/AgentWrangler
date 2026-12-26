/**
 * The core control socket: what the `aw` command-line client says to a running
 * Agent Wrangler (`run/core.sock`, playbook §9.10, Stage 8, #21).
 *
 * The CLI is a client of the app and never a supervisor: it never connects to
 * session hosts, and everything it does goes through the same paths as the
 * menu and the pane (`send` through the session's handle, `stop` through the
 * same close as the menu's Stop…).
 *
 * Wire: the host protocol's codec (`NdjsonPeer`, NDJSON JSON-RPC 2.0), on a
 * 0600 socket in the 0700 `run/` directory, with a per-launch token in
 * `run/core.token` (0600) that `hello` must present.
 *
 * What is frozen within protocol v1: method names, their params, the result
 * fields listed here, the error codes, and the `session.event` /
 * `session.closed` envelopes. Changes within v1 are additive only, as in §9.6:
 * new fields, new methods (older apps answer `-32601`), new `capabilities`.
 * **Enumerations may grow too**, as in §9.5: a reader must tolerate a
 * status, lifecycle, outcome, `runBy`, `pending.kind` or close reason it does
 * not know. The wire's unions are declared here, not borrowed from the UI
 * model, so that renaming a UI status cannot silently change the wire.
 *
 * **Not frozen:** the `ConvBlock` / `SessionViewEvent` payloads inside
 * `subscribe` and `session.event`. Those are AW's UI shape and change with it.
 * Only the CLI that ships in the same bundle may parse them; a third-party
 * client must not. `hello` reports the app's build so a CLI from another
 * build can say so.
 *
 * Pure types, constants and one pure function. No Node, no DOM: the CLI and
 * the core both bundle it.
 */
import type { SessionViewEvent } from '../session/sessionHandle';
import type { ConvBlock } from '../../shared/conversation';
import type { MissionInspection } from '../../shared/orchestration/missionGrant';
import type { MissionFinish } from '../../shared/orchestration/types';
import type { ReadOutcome, ReadState } from '../../shared/readState';
import type { ParkOutcome } from '../../shared/parking';
import type { OfferSpec } from '../../shared/replyShortcuts';
import type { WorkItemView } from '../../shared/projectViews';
import type { Evidence } from '../../shared/workItems';
import type { WorkerActionResult, WorkerActionSpec, WorkReview } from '../../shared/workSteering';

export const CONTROL_PROTOCOL_VERSION = 1;
/** Beside the host sockets, or in the fallback run directory when that path is too long. */
export const CONTROL_SOCKET_NAME = 'core.sock';
export const CONTROL_TOKEN_NAME = 'core.token';
/** Longest request line the core accepts from a client. Text to send, not images. */
export const MAX_CONTROL_LINE_BYTES = 1024 * 1024;
/** `subscribe` returns at most this many of the newest blocks, whatever `maxBlocks` asks. */
export const MAX_SUBSCRIBE_BLOCKS = 200;
export const DEFAULT_SUBSCRIBE_BLOCKS = 50;

// Shared with the host protocol, same meanings.
export { RPC_UNAUTHORIZED, RPC_PROTOCOL_MISMATCH, RPC_METHOD_NOT_FOUND, RPC_INVALID_PARAMS, RPC_INTERNAL } from '../../shared/sessionProtocol';
/** No session matches the reference. */
export const RPC_NOT_FOUND = -32004;
/** More than one session matches. `data: {matches: ControlSessionRef[]}`. */
export const RPC_AMBIGUOUS = -32005;
/** The session exists, but not in a way that allows this (e.g. `send` to one AW does not run). */
export const RPC_UNSUPPORTED = -32006;

export const CONTROL_METHODS = ['hello', 'status', 'sessions', 'session', 'subscribe', 'send', 'stop', 'projects', 'task.propose', 'delegate', 'tasks', 'agent.propose', 'rename', 'web.link', 'web.pair', 'web.devices', 'web.devices.revoke', 'missions', 'mission', 'mission.act', 'mission.cancel', 'mission.remove', 'child.spawn', 'child.list', 'child.send', 'child.read', 'child.stop', 'child.done', 'work.create', 'work.list', 'work.read', 'work.update', 'work.link', 'work.report', 'work.review', 'work.act', 'job.create', 'read', 'park', 'offer'] as const;
export type ControlMethod = (typeof CONTROL_METHODS)[number];
/** Methods that change something. Logged by the core (method and session, never content). */
export const MUTATING_CONTROL_METHODS: readonly ControlMethod[] = ['send', 'stop', 'task.propose', 'delegate', 'agent.propose', 'rename', 'mission.act', 'mission.cancel', 'mission.remove', 'child.spawn', 'child.send', 'child.stop', 'child.done', 'work.create', 'work.update', 'work.link', 'work.report', 'work.act', 'job.create', 'read', 'park', 'offer'];
/** The longest prompt `child.spawn` and text `child.send` accept. */
export const MAX_CHILD_TEXT_CHARS = 50_000;
/** The longest objective `task.propose` and `delegate` accept. An outcome, not a document. */
export const MAX_TASK_OBJECTIVE_CHARS = 20_000;

// ---- the wire's own enumerations (they may grow; see the header) ----

export type ControlStatus = 'blocked' | 'waiting' | 'done' | 'busy' | 'stuck' | 'ended';
export type ControlLifecycle = 'starting' | 'idle' | 'running' | 'ending' | 'ended' | 'error' | 'connecting' | 'unreachable';
export type ControlCommandOutcome = 'applied' | 'stale' | 'gone' | 'unsupported';

export interface ControlHelloParams {
  client: { name: string; build: string; pid: number };
  protocol: { min: number; max: number };
  token: string;
}

export interface ControlHelloResult {
  protocol: number;
  /** The app's build id; a CLI from another build should say so. */
  build: string;
  appPid: number;
  startedAt: number;
  /** Features beyond v1's base, for additions within v1. None yet. */
  capabilities: string[];
}

/**
 * Who runs a session:
 * - `hosted`: AW, somewhere that outlives the app (a session host, or Codex's
 *   background server);
 * - `app`: AW, in its own process (ends with the app);
 * - `external`: a terminal, an editor, another app.
 */
export type RunBy = 'hosted' | 'app' | 'external';

export interface ControlSessionRef {
  key: string;
  sessionId: string;
  title: string;
}

/** One row, as the table shows it. A deliberate subset of `AgentSession`, kept stable. */
export interface ControlSession extends ControlSessionRef {
  provider: string;
  status: ControlStatus;
  projectName?: string;
  cwd?: string;
  gitBranch?: string;
  worktree?: string;
  model?: string;
  pid?: number;
  lastActivityAt: number;
  runBy: RunBy;
  /** What a blocked session is waiting on: usually a tool name. */
  blockedOn?: string;
  /** Triage read state (#203): `unread`, `reviewed` or `snoozed`. Absent for an ended session. */
  read?: ReadState;
  /** ms epoch a snooze ends. */
  snoozeUntil?: number;
  /**
   * In the Inbox's Parked group (#210), by hand or by the idle rule. Still live: parking stops
   * no process.
   */
  parked?: true;
}

export interface ControlStatusResult {
  build: string;
  appPid: number;
  startedAt: number;
  /** Sessions shown in the table, by status. */
  byStatus: Partial<Record<ControlStatus, number>>;
  /**
   * What needs you (#204, triage inbox D1): the number the browser tab's title and favicon show.
   * Asks, unread finished turns and mission attention; `total` is their sum. Absent from an older daemon.
   */
  attention?: { total: number; asks: number; turns: number; missions: number };
  /** Sessions AW runs: in hosts (survive a quit; every Claude one) and as children of the app (do not; Codex `--stdio`). */
  running: { hosted: number; app: number };
  /** Session hosts with no row that hold resources (#236). Absent from an older daemon. */
  strayHosts?: { foreign: number; neverStarted: number };
  /** Remote control over the relay (#173), as Preferences says it. Absent: no web workbench here. */
  remote?: { ok: boolean; lines: string[] };
}


export interface ControlSessionsResult {
  sessions: ControlSession[];
}

export interface ControlSessionParams {
  /** A session key (`claude:<id>`), a session id, or a unique prefix of one (4+ characters). */
  ref: string;
}

/** What AW's registry remembers about a session it ran. */
export interface ControlRecordView {
  state: string;
  endedReason?: string;
  createdAt: number;
  launch: { model?: string; effort?: string; permissionMode?: string };
}

export interface ControlPendingView {
  kind: 'permission' | 'question' | 'plan';
  /** One line: the tool and what it will do, the first question, or the plan's first line. */
  summary: string;
}

export interface ControlSessionResult {
  session: ControlSession;
  record?: ControlRecordView;
  /** Only for sessions AW runs: what the handle says it is doing. */
  lifecycle?: ControlLifecycle;
  pending?: ControlPendingView;
}

export interface ControlSubscribeParams extends ControlSessionParams {
  /** How many of the newest blocks to return. Default 50, at most 200. */
  maxBlocks?: number;
}

/**
 * `subscribe`: only for sessions AW runs. One subscription per connection
 * today (a new one replaces the last); close the connection to stop. The
 * notifications carry `key`, so a later version can allow several.
 */
export interface ControlSubscribeResult {
  key: string;
  sessionId?: string;
  lifecycle: ControlLifecycle;
  /** The newest blocks. Not frozen: AW's own block shape (see the header). */
  blocks: ConvBlock[];
  /** Older blocks exist than the ones returned. */
  truncated: boolean;
}

/** Notification after `subscribe`. Not frozen inside `event`. */
export interface ControlSessionEvent {
  key: string;
  event: SessionViewEvent;
}

/** Notification: the subscription is over. The connection stays usable. */
export interface ControlSessionClosed {
  key: string;
  /** `ended` the session stopped; `gone` AW no longer runs it; `overflow` the client read too slowly. */
  reason: 'ended' | 'gone' | 'overflow';
}

export interface ControlSendParams extends ControlSessionParams {
  text: string;
}

export interface ControlSendResult {
  outcome: ControlCommandOutcome;
  /** Why it was not applied, when there is something to say (e.g. open read-only elsewhere). */
  reason?: string;
}

/**
 * `read` (#203): mark a session reviewed or unread, or snooze it until `until` (ms epoch, in
 * the future, at most 30 days away), as the row menu does (`aw review`, `aw unread`,
 * `aw snooze`).
 */
export interface ControlReadParams extends ControlSessionParams {
  read: ReadState;
  until?: number;
}

export interface ControlReadResult {
  /** `gone`: the session is not live; `unchanged`: it already was. */
  outcome: ReadOutcome;
  read: ReadState;
  snoozeUntil?: number;
}

/** `park` (#210): park a session (`park: true`, `aw park`) or unpark it (`aw unpark`), as the row menu does. */
export interface ControlParkParams extends ControlSessionParams {
  park: boolean;
}

export interface ControlParkResult {
  /** `gone`: not live; `unchanged`: it already was; `refused`: working, asking or paused. */
  outcome: ParkOutcome;
}

/**
 * `rename`: set the session's nickname, as the row menu's Rename… does. An
 * empty `name` clears it, bringing back the session's own title.
 */
export interface ControlRenameParams extends ControlSessionParams {
  name: string;
}

export interface ControlRenameResult {
  /** What the table shows now: the nickname, or the session's own title once cleared. */
  title: string;
}

/**
 * `offer` (#231): the buttons a session's agent offers under its turn (`aw offer`). Replaces
 * the session's previous offers; an empty list clears them. Checked by `offerSpecsOf`.
 */
export interface ControlOfferParams extends ControlSessionParams {
  offers: OfferSpec[];
}

export interface ControlOfferResult {
  /** How many buttons the session now offers. */
  count: number;
}

export interface ControlStopParams extends ControlSessionParams {
  /** Stop even when it is working, which throws the turn away. */
  force?: boolean;
}

/**
 * - `stopped`: the process running it was ended (or the Codex thread released).
 * - `working`: it is mid-turn and `force` was not given; nothing was done.
 * - `nothing`: no process is known for it.
 * - `refused`: the process could not be stopped (it ignored both signals, or could not be verified).
 * - `hostRefused`: the session host holding it did not stop.
 */
export type StopOutcome = 'stopped' | 'working' | 'nothing' | 'refused' | 'hostRefused';

export interface ControlStopResult {
  outcome: StopOutcome;
}

export interface ControlProject {
  dir: string;
  name: string;
  lastUsedAt?: number;
  favourite?: boolean;
  /** Titles of live sessions working in its checkout. */
  occupiedBy?: string[];
}

export interface ControlProjectsResult {
  projects: ControlProject[];
}

/**
 * `task.propose` (#80): hand a piece of work to a task. It only ever makes a
 * **proposal**: AW assesses the task, routes it, and waits for the user to
 * accept or change the route in the app. Nothing runs until they do, which is
 * why an agent may call it where it may not call `send` or `stop`.
 */
export interface ControlTaskProposeParams {
  /** Any folder inside the repository. The task's branch is cut from the primary checkout's HEAD. */
  folder: string;
  objective: string;
  acceptanceCriteria?: string[];
  /** Which agent the router should prefer within the tier it picks. A preference, not a pin. */
  harness?: 'claude' | 'codex';
  /**
   * The conversation asking, from its agent's environment (#81). Its pane
   * shows the proposal as a card. Self-reported, so it only decides where a
   * proposal is *shown*; it grants nothing.
   */
  origin?: { provider: 'claude' | 'codex'; sessionId: string };
}

/** One task, as `aw tasks` lists it. */
export interface ControlTaskView {
  missionId: string;
  title: string;
  /** One line: "route proposed — waiting for you", "running", "verified", … Not an enumeration. */
  state: string;
  repoRoot: string;
  branch?: string;
  createdAt: number;
}

export interface ControlTaskProposeResult {
  task: ControlTaskView;
  /** `route`: a route is proposed; anything else: the user has to pick one. May grow. */
  verdict: string;
  /** The proposed model and effort, when there is one ("Sonnet · medium"). */
  route?: string;
  /** Why the router decided as it did, in one line. */
  summary?: string;
  note?: string;
}

export interface ControlTasksResult {
  tasks: ControlTaskView[];
}

/**
 * `delegate` (#82): hand an outcome to Agent Wrangler without choosing a task
 * or a mission. The planner decides; the proposal (one task) or the plan
 * (several) waits on a card in the origin conversation. Like `task.propose`
 * it only ever proposes, and the origin is only where the card is shown.
 */
export type ControlDelegateParams = ControlTaskProposeParams;

export interface ControlDelegateResult {
  task: ControlTaskView;
  /**
   * `single`: one task, proposed. `multiple`: a plan, waiting for review.
   * `planning`: the planner had not decided when the call returned; the card
   * will show what it decides. `failed`: it could not be planned (`note` says
   * why). May grow.
   */
  decision: string;
  /** For `single`: as `task.propose` has them. */
  verdict?: string;
  route?: string;
  summary?: string;
  /** For `multiple`: the plan's tasks, in the order they would run. */
  tasks?: { key: string; title: string }[];
  note?: string;
}

/**
 * `agent.propose` (#180): a durable agent suggests a change to its memory —
 * add an item, or forget one by id. Like `task.propose` it only proposes: the
 * user approves it in the app, and nothing is stored until they do. The
 * origin is self-reported and says only which agent's card it is; an agent
 * cannot write to memory, its own or another's.
 */
export interface ControlAgentProposeParams {
  origin: { provider: 'claude' | 'codex'; sessionId: string };
  op: 'add' | 'forget';
  /** For `add`: decision, preference, question or work. */
  kind?: string;
  text?: string;
  /** For `forget`: the item's id, as the agent was shown it. */
  itemId?: string;
}

export interface ControlAgentProposeResult {
  /** The agent's name. */
  agent: string;
  /** Absent when the same proposal was already waiting, or the memory already says it. */
  proposalId?: string;
}

/**
 * `web.link` (#127): a single-use sign-in link for the browser workbench,
 * good for `expiresAt - now` (two minutes). `aw web open` opens it; `aw web
 * url` prints it. Refused with `RPC_UNSUPPORTED` when the workbench is off or
 * not listening.
 */
export interface ControlWebLinkResult {
  url: string;
  expiresAt: number;
}

/**
 * `web.pair` (#137): start pairing a device on the home network. `url` is
 * the LAN listener's `/pair?code=…` link (what the QR code says); `code` is
 * the same code for typing, eight characters. Single use, until `expiresAt`
 * (five minutes); a new one replaces it. Refused with `RPC_UNSUPPORTED` while
 * LAN access is not listening.
 */
export interface ControlWebPairResult {
  url: string;
  /** What the QR code carries when there is a setup page: see `PairingOfferView`. */
  setupUrl?: string;
  code: string;
  expiresAt: number;
}

/** One browser device (#137). Ids and a name, never a credential. */
export interface ControlWebDevice {
  id: string;
  name: string;
  /** `loopback`: a browser on this Mac (`aw web open`). `lan`: paired over the home network. May grow. */
  scope: string;
  createdAt: number;
  lastSeen: number;
}

/** `web.devices` (#137). */
export interface ControlWebDevicesResult {
  devices: ControlWebDevice[];
}

/** `web.devices.revoke {id}` (#137): `id` or a unique prefix of 4+ characters. Its connections close at once. */
export interface ControlWebRevokeResult {
  device: ControlWebDevice;
}

// ---- agent mission control (docs/plans/agent-mission-control.md) ----

/**
 * One mission as `missions` and `mission` return it: state, each task's state
 * and verification checks, branch, diff stat against the base, and what it is
 * waiting on. Enumerations in it (`state`, `waitingOn.kind`, `phase`, a check's
 * `outcome`) may grow: a reader shows a value it does not know as itself.
 */
export type ControlMissionView = MissionInspection;

/** `missions`: read-only, from any shell. `origin` (self-reported) only decides which missions are `yours`. */
export interface ControlMissionsParams {
  /** Finished, failed and cancelled missions too. */
  all?: boolean;
  /** Only the missions this conversation's durable agent delegated. */
  mine?: boolean;
  origin?: { provider: 'claude' | 'codex'; sessionId: string };
}

/** Who is asking, when the conversation is a durable agent's: its name and whether its grant is on. */
export interface ControlMissionCaller {
  agent: string;
  granted: boolean;
}

export interface ControlMissionsResult {
  missions: ControlMissionView[];
  caller?: ControlMissionCaller;
}

/** `mission {ref}`: one mission by id, unique prefix or unique suffix (4+ characters). */
export interface ControlMissionParams {
  ref: string;
  origin?: { provider: 'claude' | 'codex'; sessionId: string };
}

export interface ControlMissionResult {
  mission: ControlMissionView;
  caller?: ControlMissionCaller;
}

/**
 * `mission.act`: a durable agent acts on a mission it delegated, under its
 * grant. Only from inside the agent's conversation (`origin` is required).
 * Refused unless the agent's grant is on (Preferences, off by default), the
 * mission is the agent's own, and its checks passed. `merge-local` is never
 * done here: it becomes a request the user confirms in the app.
 */
export interface ControlMissionActParams {
  origin: { provider: 'claude' | 'codex'; sessionId: string };
  ref: string;
  act: 'accept' | 'finish' | 'cancel';
  /** For `finish` (required) and `accept` (optional: finish in the same step). */
  how?: MissionFinish;
  /** For `accept`: the task, by id or key (`t1`), when more than one is ready. */
  task?: string;
}

/**
 * `aw mission cancel <id>` from the person's own terminal: the owner's `mission.act`, with no
 * grant and no origin. The id is the confirmation (there is no dialog); the session is ended and
 * the worktrees and branches are kept, as the Missions page's Cancel does.
 */
export interface ControlMissionCancelParams {
  ref: string;
}

export interface ControlMissionCancelResult {
  /** `done`, or `refused` when the mission is already finished. */
  outcome: string;
  missionId: string;
  title: string;
  message: string;
}

/**
 * `aw mission remove <id…>`: delete a finished (cancelled, completed or failed) mission's record,
 * diffs and verification logs. Irreversible. Worktrees and branches stay. The owner's
 * `mission.act`, from any shell, like `mission.cancel`.
 */
export interface ControlMissionRemoveParams {
  ref: string;
}

export interface ControlMissionRemoveResult {
  /** `done`, or `refused` when the mission is not finished yet. */
  outcome: string;
  missionId: string;
  title: string;
  message: string;
}

export interface ControlMissionActResult {
  /** `done`, `requested` (a merge waits for the user), `refused`, `failed`. May grow. */
  outcome: string;
  /** For `refused`: `not-an-agent`, `grant-off`, `wrong-origin`, `unverified`, `not-available`. May grow. */
  code?: string;
  message: string;
  mission?: ControlMissionView;
}

// ---- child conversations (#198, docs/plans/child-conversations.md) ----

/**
 * Every `child.*` method is asked from inside a durable agent's conversation
 * (`origin`, required) and runs as that agent's principal: `authorize`
 * allows it only on the agent's own children. A child, or any conversation
 * that is not an agent's, is refused.
 */
export interface ControlChildOriginParams {
  origin: { provider: 'claude' | 'codex'; sessionId: string };
}

/** `child.spawn`: a new conversation in a new worktree and branch, sent `prompt` first. */
export interface ControlChildSpawnParams extends ControlChildOriginParams {
  prompt: string;
  /** Default: the agent's own harness. */
  provider?: 'claude' | 'codex';
  /** Any folder in the repository to cut from. Default: the calling conversation's folder. */
  folder?: string;
  /** A short name for the worktree and branch. Default: from the prompt. */
  name?: string;
  /** The work item it is for (id or unique prefix). Default: an implicit one of its own. */
  workId?: string;
  /** The request's idempotency key, reused on retry. The core mints one when absent. */
  spawnKey?: string;
  /** With `workId`: the worker (`workerId`) this is another attempt at. */
  retryOf?: string;
}

/** One child, as `child.list` and the other methods return it. `status` may grow. */
export interface ControlChildView {
  childId: string;
  key: string;
  provider: string;
  branch: string;
  worktree: string;
  title?: string;
  status?: string;
  needsYou?: boolean;
  lastActivityAt?: number;
  workId?: string;
  workerId?: string;
  execution?: string;
  /** Its worktree is gone: history, kept in the work record. */
  finished?: boolean;
}

export interface ControlChildSpawnResult {
  child: ControlChildView;
  repo: string;
  workId?: string;
  workerId?: string;
  note?: string;
}

// ---- work items (#242, docs/plans/project-workspaces.md) ----

/**
 * Every `work.*` method runs as the owner when there is no `origin` (the user's
 * own terminal), and as the durable agent whose conversation `origin` is
 * otherwise, which may act on its own work only. A child, or a conversation
 * that is no agent's, is refused.
 */
export interface ControlWorkParams {
  origin?: { provider: 'claude' | 'codex'; sessionId: string };
}

export interface ControlWorkCreateParams extends ControlWorkParams {
  objective: string;
  title?: string;
  criteria?: string[];
  /** The project's folder. Default: the calling conversation's, else the agent's own. */
  folder?: string;
  /** The owning agent's id. The user's only: an agent creates its own. */
  agent?: string;
  /** Idempotency key: the same one twice makes one item. */
  createKey?: string;
}

export interface ControlWorkListParams extends ControlWorkParams {
  /** Closed items too. */
  all?: boolean;
}

/** `ref`: a work id, or a unique prefix of four characters or more. */
export interface ControlWorkRefParams extends ControlWorkParams {
  ref: string;
}

/** Everything given applies, or none of it. */
export interface ControlWorkUpdateParams extends ControlWorkRefParams {
  criteria?: string[];
  evidence?: { summary: string; result: 'passed' | 'failed' | 'none'; commit?: string; workerId?: string };
  /** A worker whose unmerged work is given up (`workerId`). Nothing on disk is removed. */
  discard?: string;
  /** A worker whose merge git cannot see by itself, and a commit in the default branch that holds it. */
  merged?: { workerId: string; commit: string };
  state?: 'active' | 'completed' | 'failed' | 'cancelled';
  verification?: 'unverified' | 'verified' | 'rejected';
  close?: 'accepted' | 'abandoned';
  /** Refused as `stale` unless the item is still at this version. */
  expectedVersion?: number;
  requestId?: string;
}

/** `child`: a child id, session id or prefix, or key, of a child that has no work record yet. */
export interface ControlWorkLinkParams extends ControlWorkRefParams {
  child: string;
}

/** `work.report` (#243): a child conversation's own completion report. `origin` is required. */
export interface ControlWorkReportParams {
  origin: { provider: 'claude' | 'codex'; sessionId: string };
  summary: string;
  /** The command's own id: sent twice, recorded once. */
  requestId?: string;
}

export interface ControlWorkReportResult {
  outcome: 'applied' | 'unchanged' | 'refused';
  message: string;
  workId: string;
  workerId: string;
}

/** `work.review` (#252): what the records and git show, and what has not been shown. */
export type ControlWorkReviewResult = WorkReview;

/** `work.act` (#252): steer, stop, cancel, retry or finish. Run as `work.update` is: the owner or the owning agent. */
export interface ControlWorkActParams extends ControlWorkRefParams {
  spec: WorkerActionSpec;
  /** The request's id: the same one again runs nothing and answers as before. */
  requestId?: string;
  /** Refused as `stale` unless the item is still at this version. */
  expectedVersion?: number;
}

export type ControlWorkActResult = WorkerActionResult;

export interface ControlWorkDetail {
  work: WorkItemView;
  evidence: Evidence[];
  disposition?: 'accepted' | 'abandoned';
  implicit?: boolean;
}

export interface ControlWorkListResult {
  work: WorkItemView[];
}

export interface ControlWorkUpdateResult {
  /** `applied`, `unchanged`, `stale` or `refused`. May grow. */
  outcome: string;
  message: string;
  work: ControlWorkDetail;
}

export interface ControlWorkLinkResult {
  /** `linked` or `refused`. May grow. */
  outcome: string;
  message: string;
}

export interface ControlChildListResult {
  agent: string;
  children: ControlChildView[];
  /** The agent's limits in force (#249), one line each. */
  policy?: string[];
}

/** `child.send|read|stop|done`: `ref` is a child id (its slug), a session id or prefix, or a key. */
export interface ControlChildRefParams extends ControlChildOriginParams {
  ref: string;
}

export interface ControlChildSendParams extends ControlChildRefParams {
  text: string;
}

export interface ControlChildReadParams extends ControlChildRefParams {
  /** How many of the newest blocks. Default 20, at most `MAX_SUBSCRIBE_BLOCKS`. */
  last?: number;
}

export interface ControlChildReadResult {
  child: ControlChildView;
  /** Absent when Agent Wrangler does not run it right now. */
  lifecycle?: ControlLifecycle;
  /** Not frozen: AW's own block shape, as `subscribe` returns it. */
  blocks: ConvBlock[];
  truncated: boolean;
  pending?: ControlPendingView;
}

export interface ControlChildStopParams extends ControlChildRefParams {
  force?: boolean;
}

export interface ControlChildDoneParams extends ControlChildRefParams {
  /** Remove it even with uncommitted or unmerged work, which is lost (an unmerged branch is kept). */
  discard?: boolean;
}

/**
 * `job.create` (`aw job add`): add a scheduled job. The job is always created
 * OFF: a client cannot turn one on (the user does, in Jobs), so a prompt
 * injected into an agent cannot start unattended work by itself. `job` is the
 * job form's shape and is checked by the core (`sanitizeJobInput`); the folder
 * must be absolute (or the Global folder), as the app has no cwd of the caller's.
 */
export interface ControlJobCreateParams {
  job: Record<string, unknown>;
}

export interface ControlJobCreateResult {
  id: string;
  name: string;
  /** Always false. */
  enabled: boolean;
  scheduleText: string;
}

export interface ControlChildDoneResult {
  /** `done` or `refused`. May grow. */
  outcome: string;
  message: string;
  child: ControlChildView;
}

/**
 * A mission by what was typed: its id (any case), or a unique prefix or
 * suffix of four characters or more. Mission ids are ULIDs, so missions made
 * the same day share a prefix and a suffix is usually what tells them apart.
 */
export function resolveMissionRef<T extends { id: string }>(missions: readonly T[], ref: string): { match: T } | { error: 'notFound' } | { error: 'ambiguous'; matches: T[] } {
  const wanted = ref.trim().toLowerCase();
  if (wanted.length === 0) return { error: 'notFound' };
  const exact = missions.find((m) => m.id.toLowerCase() === wanted);
  if (exact) return { match: exact };
  if (wanted.length < 4) return { error: 'notFound' };
  const hits = missions.filter((m) => m.id.toLowerCase().startsWith(wanted) || m.id.toLowerCase().endsWith(wanted));
  if (hits.length === 1) return { match: hits[0] };
  if (hits.length > 1) return { error: 'ambiguous', matches: hits };
  return { error: 'notFound' };
}

/**
 * Resolve what a user typed to one session: a key, an id (any case), or a
 * unique id prefix of four characters or more. Exact matches win over prefixes.
 */
export function resolveSessionRef<T extends ControlSessionRef>(
  sessions: readonly T[],
  ref: string,
): { match: T } | { error: 'notFound' } | { error: 'ambiguous'; matches: T[] } {
  const wanted = ref.trim().toLowerCase();
  if (wanted.length === 0) return { error: 'notFound' };
  const exact = sessions.filter((s) => s.key.toLowerCase() === wanted || s.sessionId.toLowerCase() === wanted);
  if (exact.length === 1) return { match: exact[0] };
  if (exact.length > 1) return { error: 'ambiguous', matches: exact };
  // `claude:1a2b` is a key prefix; `1a2b` an id prefix.
  const withKey = wanted.includes(':');
  const bare = withKey ? wanted.slice(wanted.indexOf(':') + 1) : wanted;
  if (bare.length < 4) return { error: 'notFound' };
  const prefixed = sessions.filter((s) => (withKey ? s.key : s.sessionId).toLowerCase().startsWith(wanted));
  if (prefixed.length === 1) return { match: prefixed[0] };
  if (prefixed.length > 1) return { error: 'ambiguous', matches: prefixed };
  return { error: 'notFound' };
}
