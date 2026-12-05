/**
 * Shared data model. This file is imported by BOTH the extension host and the
 * webview bundles — it must stay free of `vscode`, Node, and DOM imports.
 */
import type { SessionUsage } from './sessionUsage';
import type { SessionProvider } from './harness';
import type { TaskBadge } from './orchestration/taskView';
import type { RateLimitStoppage } from './rateLimitClassification';
import type { LinkedWork, WaitInfo } from './orchestration/delegatedState';

/**
 * `waiting` and `done` both mean the agent has finished its turn and is idle at
 * its prompt. The difference is what its last message did: `waiting` asked you
 * something (a question, a choice, "let me know"), `done` reported and stopped.
 * Both are read off the reply text, so the split is a heuristic — see
 * `needsReply` in core.
 */
export type SessionStatus = 'blocked' | 'waiting' | 'done' | 'busy' | 'stuck' | 'ended';

export type SessionKind = 'interactive' | 'bg' | 'daemon' | 'daemon-worker';

export interface PrLink {
  prNumber: number;
  prUrl: string;
  prRepository?: string;
}

/**
 * The agent's own checklist, when it keeps one (the `TodoWrite` tool). This is
 * the only true denominator available anywhere in the pipeline: everything else
 * we observe says what has happened, never how much is left.
 */
export interface TodoProgress {
  completed: number;
  total: number;
  /** `activeForm` of the in-progress item, e.g. "Running the backend tests". */
  active?: string;
}

/**
 * Where a turn's elapsed time sits against how long this user's turns actually
 * take. Deliberately a band and not a percentage: measured over 507 real turns,
 * p90 is ~10x p50, so `elapsed / median` would read 100% while ten more minutes
 * of genuine work remained.
 */
export type PaceBand = 'typical' | 'long' | 'very-long';

export interface TurnPace {
  band: PaceBand;
  /** Baseline percentiles (ms) this was judged against — the row tooltip quotes them. */
  p50Ms: number;
  p75Ms: number;
  p90Ms: number;
  /** Completed turns behind the baseline; below `MIN_TURN_SAMPLES` it is the seeded fallback. */
  samples: number;
  /** True while the fallback baseline is in use, so the UI can hedge the wording. */
  provisional: boolean;
}

/** Live progress of the turn a `busy` session is working on. Hook-fed; absent otherwise. */
export interface TurnProgress {
  /** ms epoch of the `UserPromptSubmit` that began this turn. */
  startedAtMs: number;
  /**
   * Time this turn has spent blocked on a human (permission prompts, elicitation).
   * Subtracted from elapsed so a prompt left sitting overnight doesn't read as work.
   */
  blockedMs: number;
  /** Tool calls since the turn began — a rising count is live proof of work. */
  toolCalls: number;
  todo?: TodoProgress;
  pace?: TurnPace;
}

/** A row always opens the local conversation pane. */
export type OpenTarget = 'conversation';

export interface SubagentSummary {
  working: number;
  attention: number;
  done: number;
}

/** Per-subagent data: id, label, status, and optional agent type and last activity. */
export interface SubagentInfo {
  id: string;
  label: string;
  agentType?: string;
  status: 'working' | 'attention' | 'done';
  lastActivityAt?: number;
  /**
   * Claude Code's id for the subagent's own transcript
   * (`<session>/subagents/agent-<agentId>.jsonl`). Known once its tool result
   * arrives, which for a background subagent is right after launch. Without it
   * the row cannot show progress.
   */
  agentId?: string;
  /** Model the subagent's own transcript shows it running on; often a lower tier than the parent's. */
  model?: string;
  /** Launched with `run_in_background`: it outlives the turn that started it. */
  background?: boolean;
  /** When the transcript recorded the launch; lets a provider retire one that died without notice. */
  launchedAtMs?: number;
}

export interface AgentSession {
  /** Estimated descendant worker status within the discovery window; excludes guardians. */
  subagents?: SubagentSummary;
  /** List of subagents with per-agent details: id, label, status, and optional agent type. */
  subagentList?: SubagentInfo[];
  /** What this session has used, from its telemetry records (#28). Absent when it has none. */
  usage?: SessionUsage;
  /**
   * This session is running an orchestrated task's attempt, and these are the
   * chips its row shows (host decorates, #34). Absent — and it is absent for
   * almost every session — the row is drawn exactly as it always was.
   */
  task?: TaskBadge;
  /**
   * The harness this session runs in (`shared/harness.ts`): not the model
   * source, which is `ModelChoice.provider`.
   */
  provider: SessionProvider;
  /** Client that originated the session, e.g. vscode, cli, or desktop. */
  client?: string;
  sessionId: string;
  /** Globally unique key: `${provider}:${sessionId}`. */
  key: string;
  /** Friendly handle from the live registry (e.g. "my-app-backend-cf"). Live sessions only. */
  name?: string;
  /** Best-effort human title (ai-title → registry name → slug → first prompt → id prefix). */
  title: string;
  /** Last prompt preview (~200 chars). */
  subtitle?: string;
  cwd?: string;
  projectName?: string;
  gitBranch?: string;
  /**
   * Name of the linked git worktree this session is working in, when it is in
   * one — the directory `git worktree add` created. Absent in a main checkout,
   * which is the point: the column is only ever filled in for the trees that
   * are easy to lose track of.
   */
  worktree?: string;
  /** Absolute path of that worktree's root, for the cell's tooltip. */
  worktreePath?: string;
  /**
   * Other live sessions are working in this session's checkout — the same
   * main checkout or the same linked worktree — so they share one index and
   * one working tree, and a commit by one can pick up the other's edits.
   * `others` are their display titles (host decorates; warning only).
   */
  sharedCheckout?: { root: string; others: string[] };
  /** Wire id of the model behind the latest reply, e.g. `claude-opus-5`; the Model column shortens it. */
  model?: string;
  status: SessionStatus;
  /** ms epoch of last observed activity (transcript mtime, else registry startedAt). */
  lastActivityAt: number;
  /**
   * ms epoch the *process* started, from the pid registry. Not the age of the
   * conversation: a `--resume` starts a new process on an old conversation, so
   * this is when the session was last picked up, and it is absent entirely for
   * ended sessions. `conversationStartedAt` is the one to show a human.
   */
  startedAt?: number;
  /**
   * ms epoch the conversation itself began — its first prompt, however many
   * processes and resumes ago that was. Taken from the transcript file's
   * creation time, which is exact for the purpose: Claude Code writes no
   * transcript until the first prompt lands, and a resume appends to the same
   * file rather than starting a new one.
   */
  conversationStartedAt?: number;
  kind?: SessionKind;
  entrypoint?: string;
  transcriptPath?: string;
  pid?: number;
  prLink?: PrLink;
  /** User shoved this session out of the way (host decorates from ArchiveService). */
  archived?: boolean;
  /**
   * A name the user gave this conversation, shown instead of `title` (host
   * decorates from NicknameService). The original title is never overwritten,
   * so clearing the nickname brings it back — see `displayTitle`.
   */
  nickname?: string;
  /**
   * The durable agent this conversation belongs to (#179, #181; host
   * decorates): `current` when it is the one the agent continues, otherwise
   * one of its earlier conversations. Absent for an unassigned session,
   * which is most of them.
   */
  durableAgent?: { id: string; name: string; current: boolean };
  /**
   * The child conversation this is (#198; host decorates): the durable agent
   * that started it, and `parentKey`, the row it nests under (the agent's
   * current conversation). Never the agent's own conversation.
   */
  childOf?: { agentId: string; agentName: string; childId: string; parentKey?: string };
  /**
   * Triage read state (#203, `shared/readState.ts`; the store decorates from the daemon's
   * `ReadStateService`, so every client sees the same value). `unread`: a turn ended in
   * `waiting`/`done` and nobody reviewed it; `reviewed`; `snoozed` until `snoozeUntil`. Absent
   * for `ended` sessions. Opening the conversation does not change it.
   */
  read?: import('./readState').ReadState;
  /** ms epoch a snooze ends, when `read` is `snoozed`. */
  snoozeUntil?: number;
  /** With `snoozed`: the requestId of the question or plan snoozed from its row (W8). Only that ask is hidden. */
  snoozedAsk?: string;
  /**
   * Parked by hand (#210: *Park*, *Park everything reviewed*; persisted with the read state).
   * Cleared when it works, asks or finishes a new turn. Parked by the idle rule is not flagged:
   * `inboxGroupOf` works that out from `inbox.parkAfterMinutes`. Either way no process stops.
   */
  parked?: boolean;
  /**
   * Its process is stopped (SIGSTOP) and spending nothing until resumed (host
   * decorates from PauseService). A paused session keeps whatever `status` it
   * had when it was frozen — that status is simply no longer moving, which is
   * the point — so the row is grouped by `sectionOf` instead.
   */
  paused?: boolean;
  /** What clicking the row does, decided by the host from where the process lives (host decorates). */
  openTarget?: OpenTarget;
  /**
   * This window is running the session itself, so the conversation pane can be
   * typed into rather than only read (host decorates).
   */
  runnerOwned?: boolean;
  /**
   * Agent Wrangler was running this session when it last stopped, so its
   * process was cut off; its conversation is intact. The row says so and
   * offers Resume here (host decorates).
   */
  interrupted?: boolean;
  /**
   * True when `status` was inferred from the transcript rather than pushed by a
   * hook — i.e. a session started before hooks were installed. Rendered dimmed
   * with a `~` so a guess is never mistaken for ground truth.
   */
  statusIsEstimated?: boolean;
  /**
   * For `waiting` and `done`: which rule of the reply heuristic filed the turn there
   * (`needsReplyReason`), for the attention records (#201). An enum, never the text.
   */
  idleReason?: import('./attention').IdleReason;
  /**
   * For `waiting`, `done` and `ended`: what the last finished turn did — lead,
   * ask, follow-up, files, tests (#206, `shared/turnDigest.ts`). Computed once
   * per turn in the daemon. Holds reply text and paths, so it is never logged.
   */
  turnDigest?: import('./turnDigest').TurnDigest;
  /** For `blocked`: what Claude is asking for (tool name, or an elicitation label). */
  blockedReason?: string;
  /**
   * For `blocked`: what the permission is actually for — the command, the file
   * an Edit touches, the question being asked. Read off the hook payload's
   * `tool_input`, so absent without hooks.
   */
  blockedAsk?: PermissionAsk;
  /** Full choice data for a runner-owned question, so the dashboard can answer it in place. */
  pendingQuestion?: {
    requestId: string;
    questions: import('./conversation').QuestionView[];
  };
  /**
   * The plan a runner-owned session is waiting for approval on.
   *
   * The sibling of `pendingQuestion`, and present for the same reason: an
   * `ExitPlanMode` never reaches the `PermissionRequest` hook, so the only
   * place it exists is the heap of the process running the session. A surface
   * that is not the conversation pane can only know about it from here.
   *
   * `plan` is the markdown as the pane renders it and `more` is how many
   * characters were held back by the block cap — a truncated plan must be
   * visibly truncated wherever it is shown, because approving a plan you have
   * only half read is the mistake this field makes possible.
   */
  pendingPlan?: {
    requestId: string;
    plan: string;
    more?: number;
  };
  /**
   * For `blocked`: set while our PermissionRequest hook is still waiting for a
   * decision file, i.e. while Allow/Deny from the dashboard can still land.
   * Absent once the user has answered in Claude Code itself.
   */
  permissionRequestId?: string;
  /**
   * For `blocked`: the rule an *Always allow* would add, as Claude Code itself
   * would phrase it (`Bash(npm test:*)`), and where it would be saved. Present
   * only when the payload offered a suggestion — the same one Claude Code's own
   * "don't ask again" would apply.
   */
  alwaysAllow?: { rules: string[]; destination: string };
  /** For `busy`: the tool currently in flight, so a long build reads as work, not a stall. */
  activeTool?: { name: string; sinceMs: number };
  /** For `busy`: how far into the current turn we are. Requires hooks. */
  progress?: TurnProgress;
  /**
   * A classified rate-limit stoppage this session is currently under, when one
   * is known — which provider, which window (Claude five-hour/weekly, Codex
   * primary/secondary), the reported reset time if any, and raw evidence.
   * Absent means no stoppage is known, not that none exists: sources that
   * cannot say which window was hit report `category: 'unknown'` rather than
   * leaving this unset (`shared/rateLimitClassification.ts`).
   */
  rateLimit?: RateLimitStoppage;
  /**
   * For `busy`: the turn is over, but it left work running in the background
   * (subagents, shells, monitors), and Claude Code will hand the results back
   * and carry on (#60). This is what keeps such a row out of Done; absent
   * whenever the session is not being held for it.
   */
  backgroundTasks?: BackgroundTaskCounts;
  /**
   * When this conversation's current (or, between turns, most recent) turn
   * began: a hook `UserPromptSubmit`, a Codex `turn/started` or the rollout's
   * `task_started`. Absent when no signal says, e.g. a transcript-only session
   * or a turn start replayed from a hook backlog. Used to tie a finished turn
   * to the missions it delegated (status contract K2).
   */
  turnStartedAt?: number;
  /**
   * The status cannot be known now, and why (e.g. `reconnecting` to a session
   * host). The row keeps its last status and shows `?` rather than a guess
   * (status contract §7, U1).
   */
  statusUncertain?: string;
  /**
   * What this row is waiting for, with where that came from and how sure it
   * is (status contract §3). Derived in the store by
   * `shared/orchestration/delegatedState.ts`; never persisted.
   */
  wait?: WaitInfo;
  /**
   * The work this conversation delegated, one entry per mission id, oldest
   * first (status contract §4). Derived, never persisted, and never part of
   * the transcript: historical replies are left as written (H1).
   */
  linked?: LinkedWork[];
}

/** Background work a session is waiting on, by kind. */
export interface BackgroundTaskCounts {
  subagents: number;
  shells: number;
  /** Monitors and any kind a newer Claude Code reports that we don't name. */
  other: number;
}

export function backgroundTaskTotal(c: BackgroundTaskCounts): number {
  return c.subagents + c.shells + c.other;
}

/**
 * The row chip for held background work: short enough for a 300 px pane
 * ("2 in background"), with the breakdown in the tooltip.
 */
export function backgroundTasksChip(c: BackgroundTaskCounts): { text: string; title: string } {
  const parts: string[] = [];
  const add = (n: number, one: string, many: string): void => {
    if (n > 0) parts.push(`${n} ${n === 1 ? one : many}`);
  };
  add(c.subagents, 'subagent', 'subagents');
  add(c.shells, 'shell', 'shells');
  add(c.other, 'other task', 'other tasks');
  const list = parts.length <= 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return {
    text: `${backgroundTaskTotal(c)} in background`,
    title: `Turn over, waiting on ${list} running in the background. It carries on when they report back.`,
  };
}

/**
 * A permission prompt, broken into the two things a decision actually needs:
 * what Claude says it is doing, and the literal thing that will happen. Kept
 * apart rather than pre-joined into one line because the dashboard shows the
 * command on its own, monospaced and over as many lines as it takes.
 */
export interface PermissionAsk {
  /** Claude's own one-line description, when it gave one ("Run the unit tests"). */
  summary?: string;
  /** The subject itself: the command, the file, the URL, the question. May be multi-line. */
  body?: string;
  /** `body` is a shell command — rendered monospace and labelled as one. */
  isCommand?: boolean;
}

/** The ask flattened to one line, for tooltips and the narrow layout. */
export function askLine(ask: PermissionAsk | undefined): string | undefined {
  if (!ask) return undefined;
  const body = ask.body?.replace(/\s+/g, ' ').trim();
  if (ask.summary && body) return `${ask.summary} — ${body}`;
  return ask.summary ?? (body || undefined);
}

/** Working time spent on this turn — wall clock minus time parked on a human. */
export function workingElapsedMs(p: TurnProgress, nowMs: number): number {
  return Math.max(0, nowMs - p.startedAtMs - p.blockedMs);
}

/** DTO sent over the webview wire — AgentSession is already JSON-safe. */
export type SessionDTO = AgentSession;

/**
 * A folder a conversation can be started in: somewhere Claude Code has already
 * been used, a workspace folder, or one the user browsed to. `dir` is the real
 * absolute path and the identity; `name` is only what the dropdown has room to
 * show at 300px, and is not unique (two checkouts of one repo share a basename,
 * which is why the full path rides along as the option's tooltip).
 */
export interface ProjectDTO {
  dir: string;
  name: string;
  /** Newest transcript activity in this folder, when anything is known. Absent = never used. */
  lastUsedAt?: number;
  /** Starred in the dropdown, which pins it to the top. Absent = not a favourite. */
  favourite?: boolean;
  /**
   * Titles of live sessions already working in this folder's checkout, so the
   * launcher can say so before a new one joins them (host decorates). Absent = none.
   */
  occupiedBy?: string[];
}

/**
 * The launcher's "Global" row: a conversation that belongs to no project.
 *
 * It travels as a sentinel rather than a path because the webview has no
 * business knowing where the home directory is (and `src/shared` may not ask
 * Node). The extension host resolves it to a real scratch folder — see
 * `globalConversationDir` — which is what Claude Code actually runs in.
 */
export const GLOBAL_PROJECT_DIR = '\u0000global';

export const STATUS_RANK: Record<SessionStatus, number> = {
  blocked: 0,
  waiting: 1,
  stuck: 2,
  busy: 3,
  done: 4,
  ended: 5,
};

export const STATUS_LABEL: Record<SessionStatus, string> = {
  blocked: 'Waiting',
  waiting: 'Waiting',
  stuck: 'Possibly stuck',
  done: 'Done',
  busy: 'Busy',
  ended: 'Ended',
};

/** Statuses in which a human has to act before the agent can go on. `done` is
 * deliberately not one: a finished report needs reading, not answering. */
export function needsUser(status: SessionStatus): boolean {
  return status === 'waiting' || status === 'blocked';
}

/** First letter upper-cased, the rest untouched: "needs Edit" → "Needs Edit", "bg" → "Bg". */
export function capitalize(s: string): string {
  return s.length === 0 ? s : s[0].toUpperCase() + s.slice(1);
}

/** Blocked first (an agent frozen mid-task), then waiting, stuck, busy, done
 * (finished, worth a look), ended; within a rank, most recent activity first. */
export function compareSessions(a: AgentSession, b: AgentSession): number {
  const rank = STATUS_RANK[a.status] - STATUS_RANK[b.status];
  if (rank !== 0) return rank;
  return b.lastActivityAt - a.lastActivityAt;
}

/** Dashboard status sections. The Project view groups by `projectGroupOf` instead. */
export type SectionId = SessionStatus | 'paused' | 'archived';

/**
 * Paused sits above Ended, not below it: a paused agent is still a live process
 * with a conversation you are coming back to, and the two things you might do
 * about it — resume it, or decide you are done with it — are both worth seeing
 * before a list of sessions that are already over.
 */
export const SECTION_ORDER: SectionId[] = [
  'waiting',
  'stuck',
  'busy',
  'done',
  'paused',
  'ended',
  'archived',
];

export const SECTION_LABEL: Record<SectionId, string> = {
  ...STATUS_LABEL,
  paused: 'Paused',
  archived: 'Archived',
};

/**
 * Which section a row belongs to, most explicit instruction first.
 *
 * Paused beats the underlying status because a frozen session's status stopped
 * moving with it — a paused `busy` row left in Busy would sit there looking
 * like work in progress, and would drift into *Possibly stuck* ten minutes
 * later, which is exactly the wrong thing to say about a process somebody
 * stopped on purpose.
 */
export function sectionOf(s: AgentSession): SectionId {
  if (s.archived) return 'archived';
  if (s.paused) return 'paused';
  // One Waiting section, not two. `blocked` and `waiting` are different facts
  // about the agent — one cannot get past a permission prompt, the other ended
  // its turn on a question — but they are the same instruction to the person
  // reading the table, and since both render as "Waiting" two sections under
  // one heading would only be a list that appears to repeat itself. The
  // distinction survives where it is actionable: a blocked row sorts to the top
  // of the section and opens a card with buttons, a waiting one does not.
  return s.status === 'blocked' ? 'waiting' : s.status;
}

/**
 * The always-present fallback bucket for the Project view: sessions with no
 * known project name land here rather than being dropped from the table.
 */
export const UNCATEGORIZED_PROJECT = 'Uncategorized';

/**
 * Which project-group a row belongs to for the Project view: its project
 * name, or the fallback bucket. Derived, unlike `sectionOf` — there is no
 * per-row assignment to make or persist, only `projectName` to read.
 */
export function projectGroupOf(s: Pick<AgentSession, 'projectName'>): string {
  return s.projectName ?? UNCATEGORIZED_PROJECT;
}

/**
 * What to call this session on screen: the user's nickname when they gave one,
 * otherwise the title it came with. Every surface that shows a session to a
 * human goes through here, so a rename is one edit rather than a list of places
 * that have to be kept in step.
 */
export function displayTitle(s: Pick<AgentSession, 'nickname' | 'title'>): string {
  return s.nickname ?? s.title;
}

/**
 * The same, for the surfaces that have room for one short string and have
 * always preferred the registry's handle to the derived title — the status bar,
 * the toasts, the confirms, the terminal tab. A nickname outranks both: the
 * point of giving something a name is that the name is what you see.
 */
export function displayLabel(s: Pick<AgentSession, 'nickname' | 'name' | 'title'>): string {
  return s.nickname ?? s.name ?? s.title;
}

export function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

export function formatAge(nowMs: number, thenMs: number): string {
  return formatDuration(nowMs - thenMs);
}

/**
 * A conversation block's hover text: the local date and time it arrived, then
 * how long ago that was. Empty when `ts` is missing or not a date. The caller
 * passes `now` so the "ago" is fresh at hover time and the function stays pure.
 */
export function messageTimeTitle(nowMs: number, ts: string | undefined): string {
  if (!ts) return '';
  const then = new Date(ts);
  if (Number.isNaN(then.getTime())) return '';
  const when = then.toLocaleString([], {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
  });
  const ago = nowMs - then.getTime();
  return ago < 5_000 ? `${when} · just now` : `${when} · ${formatAge(nowMs, then.getTime())} ago`;
}

// ---- hook health (the dashboard banner) ----

/** Mirrors `InstallState.kind` in the extension host, minus the host-only payload. */
export type HookInstallKind = 'installed' | 'stale' | 'absent' | 'disabled' | 'unreadable';

export interface HookHealth {
  kind: HookInstallKind;
  /** True once any hook event has been read — proves the installed hooks are live. */
  reporting: boolean;
  /** Reason text for `disabled` / `unreadable`. */
  why?: string;
}

export interface HookBanner {
  tone: 'info' | 'warn';
  text: string;
  /** Present when a button should run the installer (`update` re-runs it over a stale block). */
  action?: 'install' | 'update';
  /** Hideable by the user. The self-resolving notes (old sessions) are not. */
  dismissible: boolean;
}

/**
 * What the dashboard should say about hook status, or undefined for nothing.
 *
 * The exact-status feature is opt-in and otherwise invisible: without hooks a
 * permission prompt reads as Busy and no progress exists to show, and the only
 * hint is a hollow dot. So `absent` gets a banner with the install button
 * rather than a silent log line. `estimatedLive` is the number of live sessions
 * still on transcript inference — after an install, that's the ones started
 * before it, which need a restart and nothing else.
 */
export function hookBanner(h: HookHealth | undefined, estimatedLive: number): HookBanner | undefined {
  if (!h) return undefined;
  switch (h.kind) {
    case 'absent':
      return {
        tone: 'warn',
        text:
          'Status is estimated from transcripts: a permission prompt shows as Busy, and there is no turn progress. ' +
          'Install the Claude Code status hooks for exact status.',
        action: 'install',
        dismissible: true,
      };
    case 'stale':
      return {
        tone: 'warn',
        text: 'The Agent Wrangler hooks in settings.json are out of date. Update them to keep exact status.',
        action: 'update',
        dismissible: false,
      };
    case 'disabled':
      return {
        tone: 'warn',
        text: `Status hooks cannot run (${h.why ?? 'hooks are disabled'}). All status is estimated.`,
        dismissible: false,
      };
    case 'unreadable':
      return {
        tone: 'warn',
        text: `Cannot check hook status: ${h.why ?? 'settings.json is unreadable'}.`,
        dismissible: true,
      };
    case 'installed':
      if (estimatedLive === 0) return undefined;
      return {
        tone: 'info',
        text:
          `${estimatedLive} live session${estimatedLive === 1 ? '' : 's'} started before the hooks were installed ` +
          `and still report${estimatedLive === 1 ? 's' : ''} estimated status. Restart ${estimatedLive === 1 ? 'it' : 'them'} for exact status.`,
        dismissible: false,
      };
    default:
      return undefined;
  }
}

/**
 * Text for the ETA column of a busy row.
 *
 * The estimate is a percentile of past turns, never a prediction of this one,
 * and the number shown tracks which percentile still has something to say:
 *
 * - below the median: time until half of your turns are done (`~2m`). A young
 *   turn most likely finishes soon, and p50 is the honest way to say so.
 * - median to p90: time until 9 in 10 are done (`~27m`). Once a turn has
 *   outlived half its peers the median is spent; p90 is the next real bound.
 * - past p90: `>30m` — the distribution has nothing left to say, so the cell
 *   stops counting down rather than inventing a deadline it cannot know.
 *
 * The jump at the median is deliberate: it is the moment the turn stopped being
 * typical, and a smooth countdown through it would hide exactly that.
 */
export function etaText(elapsedMs: number, p50Ms: number, p90Ms: number): string {
  if (elapsedMs >= p90Ms) return `>${formatDuration(p90Ms)}`;
  const bound = elapsedMs < p50Ms ? p50Ms : p90Ms;
  return `~${formatDuration(bound - elapsedMs)}`;
}
