/**
 * Typed message protocol between the extension host and the webviews.
 * Imported by both bundles — keep free of `vscode`/Node/DOM imports.
 */
import type { DelegationOffer, DelegationOfferOutcome } from './delegationIntent';
import type { ColumnPrefs } from './columns';
import type { UploadAck, UploadChunk } from './files';
import type {
  ComposerState,
  ConversationCapabilities,
  ConvBlock,
  ImageAttachment,
  ModelChoice,
  PermissionModeName,
} from './conversation';
import type { HookHealth, ProjectDTO, SessionDTO } from './model';
import type { DelegationAction, DelegationView, ProposalDecision, TaskProposalView, TaskView, TaskViewAction } from './orchestration/taskView';
import type { WakeOp } from './agentWake';
import type { LinkedWork, WaitInfo } from './orchestration/delegatedState';
import type { MissionOp, MissionsSnapshot } from './orchestration/missionView';
import type { UsageState } from './usage';
import type { AgentMemoryPaneView, DurableAgentInput, DurableAgentView } from './durableAgents';
import type { MemoryOp } from './agentMemory';
import type { AgentHeaderView } from './agentHeader';
import type { WorkCardsData } from './workCards';
import type { ProjectView } from './projectViews';
import type { WorkerActionResult, WorkerActionSpec, WorkReview } from './workSteering';
import type { WorkerDetail, WorkerDetailPart, WorkPanelData } from './workPanel';
import type { JobInput, JobView } from './scheduledJobs';
import type { SweepItem } from './prSweep';
import type { SkillView } from './skills';
import type { InboxSettings } from './inbox';
import type { OfferView, QuickReplyView } from './replyShortcuts';

// ---- Dashboard ----

/** One line of a subagent's progress: what it said or which tool it called, newest last. */
export interface SubagentStep {
  kind: 'say' | 'tool';
  text: string;
  /** Tools only: still running, finished, or failed. */
  state?: 'running' | 'done' | 'error';
}

/**
 * `hooks` is absent until the host has checked settings.json once. `usage` is
 * absent when the usage cards are turned off; present-but-empty until the
 * first read lands.
 */
export type HostToDashboard =
  | { type: 'subagentProgress'; key: string; agentId: string; steps: SubagentStep[]; error?: string }
  | {
      type: 'snapshot';
      sessions: SessionDTO[];
      nowMs: number;
      hooks?: HookHealth;
      usage?: UsageState;
      codexUsage?: UsageState;
      /** Saved column layout. Absent only before the host has read storage once. */
      columns?: ColumnPrefs;
      /**
       * What the launcher's model and effort dropdowns show: the models the
       * last conversation reported, and the defaults a new one will start on.
       * `model`/`effort` are empty when the setting is unset, which means
       * "whatever Claude Code picks".
       */
      launcher?: {
        /** Orchestration is on: show the Tasks button (#33). */
        tasks?: boolean;
        models: ModelChoice[];
        provider: 'anthropic' | 'openai';
        anthropic: { model: string; effort: string };
        openai: { model: string; effort: string };
      };
      /**
       * Folders the launcher's dropdown offers, newest-used first. Absent until
       * the first scan resolves; an empty array means the scan genuinely found
       * nothing, which is a different thing and leaves only "Browse…".
       */
      projects?: ProjectDTO[];
      /**
       * The Missions view (#43): every mission, as flat records. Absent while
       * orchestration is off, and then the table has no Missions tab at all.
       */
      missions?: MissionsSnapshot;
      /** The Agents view (#179): every durable agent, most recently used first. */
      agents?: DurableAgentView[];
      /** The project rail (#240): projects, their agents and the daemon's counts. */
      workspaces?: ProjectView[];
      /** The work panel (#248): work items, their workers and unfiled children. */
      work?: WorkPanelData;
      /** The Jobs view (#166): every scheduled job, with its run history. */
      jobs?: JobView[];
      /** The `inbox.*` settings (#205): whether the Inbox is the default route, and when sessions park. */
      inbox?: InboxSettings;
      /** Built before the daemon's first scan finished: rows may be missing, so it is not current (#244). */
      scanning?: true;
      /**
       * Only the priority part is up to date (#246, `shared/snapshotDelta.ts`): the rest follows.
       * On the first load it is also missing (ended rows, agents, jobs, folders, usage).
       */
      partial?: true;
    }
  /** `workAction` (#252) was carried out, refused, or found stale. */
  | ({ type: 'workActionResult'; requestId: string } & WorkerActionResult)
  /** Answers `workReview` (#252). */
  | { type: 'workReviewResult'; requestId: string; review?: WorkReview; error?: string }
  /** One worker's conversation and log, or changes, answering `workerDetail` (#248). */
  | ({ type: 'workerDetail'; requestId: string } & WorkerDetail)
  /** A Jobs view request was carried out, or refused (`error`, shown in the view). `id` is the saved job. */
  | { type: 'jobResult'; requestId: string; id?: string; error?: string }
  /** The Skills view's list: every installed skill, answering `listSkills`. `error` when the scan failed. */
  | { type: 'skills'; skills: SkillView[]; error?: string }
  /** A skill's SKILL.md, answering `readSkill`; `error` when it could not be read. */
  | { type: 'skillText'; requestId: string; id: string; text?: string; error?: string }
  /** A `saveSkill` was carried out, or refused (`error`, shown in the editor). */
  | { type: 'skillSaved'; requestId: string; error?: string }
  /** A PR sweep's preview (#168): what it would review now, or why it could not look. */
  | { type: 'jobPreview'; requestId: string; id: string; repo?: string; items?: SweepItem[]; error?: string }
  /** A `saveAgent` was carried out (`id`), or refused (`error`, shown in the form). */
  | { type: 'agentSaved'; requestId: string; id?: string; error?: string; cancelled?: boolean }
  /** An agent memory change, assignment or "make current" was carried out, or refused (`error`, shown in the Agents view). */
  | { type: 'agentResult'; requestId: string; error?: string }
  /** Bring the Missions view up, scrolled to this mission: one was just created, or its notice was clicked. */
  | { type: 'showMissions'; missionId?: string }
  /** A Missions view action was refused or failed; shown beside the mission, not as a modal. */
  | { type: 'missionError'; missionId: string; text: string; requestId?: string }
  /**
   * A Missions view request (`mission` with a `requestId`) has been answered,
   * however it ended: the pane's pending state for it ends here. Sent after
   * the snapshot that shows its outcome, so the button never flickers back
   * on before the host's own state takes over.
   */
  | { type: 'missionAck'; missionId: string; requestId: string }
  /**
   * A row × (`dismiss`) has been carried out, or has not: the
   * table moved the row on the click (`shared/pendingDismissals.ts`), and
   * `ok: false` puts it back. The error itself is shown by the host's dialog.
   */
  | { type: 'dismissResult'; key: string; ok: boolean }
  /**
   * The folder dialog closed on a choice. Sent before the snapshot that will
   * contain it, because the webview has to know which entry to select and the
   * list alone cannot say — a browsed folder is not necessarily the newest.
   */
  | { type: 'projectPicked'; dir: string };

/**
 * `allow` / `deny` / `always` answer the permission prompt a blocked row is
 * sitting on; `always` also adds the rule Claude Code's "don't ask again" would.
 * `copyId` and `close` come from the row's right-click menu (see
 * `shared/rowMenu.ts`). `close` ends the process running the session and is the
 * only one of these the user can lose work to, so the host confirms it first.
 */
/**
 * Which half of the workbench a message belongs to. The dashboard and the
 * conversation share one webview, and their message unions overlap (`ready`,
 * `openExternal`), so every message is addressed rather than sniffed.
 */
export type PaneName = 'dashboard' | 'conversation' | 'preferences';

export type DashboardAction =
  /** Open the conversation in a tab of its own that row clicks never swap away. */
  | 'openInTab'
  /** Ask for the user's own name for this conversation. */
  | 'rename'
  /** Resume an *ended* session in a terminal. Not the opposite of `pause` — see `unpause`. */
  | 'resume'
  /** Resume an interrupted session here, in this app, the way it was started. */
  | 'resumeHere'
  | 'copyId'
  | 'close'
  /**
   * The row's × button: `close`, but the modal is only raised when a turn is in
   * flight. Nothing else about it differs — the process ends and the transcript
   * is kept either way.
   */
  | 'dismiss'
  /** Stop this session's process (SIGSTOP) so it spends nothing. */
  | 'pause'
  /** Let a paused session run again (SIGCONT). */
  | 'unpause'
  | 'allow'
  | 'deny'
  | 'always'
  /** Triage read state (#203): the daemon's value, shared by every client. */
  | 'markReviewed'
  | 'markUnread'
  /** Snooze until the message's `until` (ms epoch), or for an hour when it has none. */
  | 'snooze'
  /** Parking (#210): put a finished session away, or bring it back unread. No process stops. */
  | 'park'
  | 'unpark';

export type DashboardToHost =
  | { type: 'ready' }
  /** The work panel (#248) opened a worker: its conversation and log, or its changes. Answered with `workerDetail`. */
  | { type: 'workerDetail'; requestId: string; workId: string; workerId: string; part: WorkerDetailPart }
  /** A nested subagent row was opened: send the latest of its own transcript. Answered with `subagentProgress`. */
  | { type: 'subagentProgress'; key: string; agentId: string }
  | { type: 'rowClick'; key: string }
  /**
   * `requestId` is carried by the three permission actions only: it is the
   * `permissionRequestId` the card was drawn from, so the host can refuse an
   * answer meant for a prompt the session has since moved on from. Absent on
   * every other action, and on a card drawn before this field existed.
   */
  | {
      type: 'action';
      key: string;
      action: DashboardAction;
      requestId?: string;
      /** `snooze` only: when it ends (ms epoch). Default an hour from now. */
      until?: number;
      /** The read-state actions only: how the person did it (`button`, `key`, `swipe`). Default `button`. */
      by?: string;
    }
  | { type: 'answerQuestion'; key: string; requestId: string; answers: Record<string, string> }
  | { type: 'openExternal'; url: string }
  | { type: 'refresh' }
  /** Banner button: runs the same confirm-then-install flow as the palette command. */
  | { type: 'installHooks' }
  /** A column was dragged, hidden or shown — persist this layout for every dashboard. */
  | { type: 'setColumns'; prefs: ColumnPrefs }
  /** Start a Claude Code conversation in `cwd`, this window running it, and show the pane. */
  | { type: 'newConversation'; cwd: string; provider?: 'claude' | 'codex' }
  /** The Tasks button: run a task in `cwd` on the launcher's route, or act on a running one (#33). */
  | { type: 'taskMenu'; cwd: string; provider?: 'claude' | 'codex' }
  /** The Missions view's "New mission": write a plan for `cwd`'s repository, which opens in review (#43). */
  | { type: 'newMission'; cwd: string }
  /**
   * Anything done in the Missions view (#43): a plan edit, Approve and start,
   * a task's action, a finish button. `provider` is the launcher's, which is
   * the route Approve and start gives tasks without a pin of their own.
   */
  | { type: 'mission'; missionId: string; op: MissionOp; provider?: 'claude' | 'codex'; requestId?: string }
  /** The launcher's dropdowns: the default a *new* conversation starts on. */
  | { type: 'setRunnerModel'; provider: 'anthropic' | 'openai'; model: string }
  | { type: 'setRunnerEffort'; provider: 'anthropic' | 'openai'; effort: string }
  /** The Skills view was opened: scan for installed skills. Answered with `skills`. */
  | { type: 'listSkills' }
  /** The Skills view's Edit: send this skill's SKILL.md. Answered with `skillText`. */
  | { type: 'readSkill'; id: string; requestId: string }
  /** The skill editor's Save: replace this skill's SKILL.md with `text`. Answered with `skillSaved`, then a fresh `skills`. */
  | { type: 'saveSkill'; id: string; text: string; requestId: string }
  /** "Browse…" was chosen: open the folder dialog. A choice comes back as `projectPicked`. */
  | { type: 'browseProject' }
  /** The X on a dropdown row: stop offering this folder. Browsing back to it undoes this. */
  | { type: 'removeProject'; dir: string }
  /** The star on a dropdown row: pin this folder to the top of the list, or unpin it. */
  | { type: 'setProjectFavourite'; dir: string; favourite: boolean }
  /** The dropdown was opened — re-scan, since a folder may have been used elsewhere since the last snapshot. */
  | { type: 'refreshProjects' }
  /**
   * The bar's pause button: freeze every running agent on the machine, or thaw
   * everything currently frozen. Machine-wide on purpose — the budget being
   * protected is the account's, not this window's.
   */
  | { type: 'pauseAll'; pause: boolean }
  /** An agent row (#179): show its continuing conversation. Starts nothing; the first message does. */
  | { type: 'openAgent'; id: string }
  /**
   * Steer, stop, cancel, retry, finish or close out (#252, `shared/workSteering.ts`), as the user.
   * `requestId` makes a resend one request; answered with `workActionResult`.
   */
  | { type: 'workAction'; requestId: string; workId: string; spec: WorkerActionSpec; expectedVersion?: number }
  /** What was checked, what was not, and what git shows (#252). Answered with `workReviewResult`. */
  | { type: 'workReview'; requestId: string; workId: string }
  /** The project rail (#240): which agent this project opens from now on. */
  | { type: 'projectDefaultAgent'; projectId: string; id: string }
  /** The agent form: create (`id` absent) or edit. Answered with `agentSaved`. */
  | { type: 'saveAgent'; id?: string; agent: DurableAgentInput; requestId: string }
  /** Forget an agent. Its sessions stay, unassigned. The host confirms first. */
  | { type: 'deleteAgent'; id: string }
  /** Keep the agent's current conversation in history; its next message starts a new one. */
  | { type: 'agentNewConversation'; id: string }
  /** Pin or archive an agent (#182). */
  | { type: 'agentFlag'; id: string; flag: 'pinned' | 'archived'; on: boolean }
  /** Remember, edit, forget, or decide a proposal (#180). Answered with `agentResult`. */
  | { type: 'agentMemory'; id: string; op: MemoryOp; requestId: string }
  /** Make an earlier conversation the agent's current one again (#181). Answered with `agentResult`. */
  | { type: 'agentMakeCurrent'; id: string; key: string; requestId: string }
  /** The Sessions row menu: give this session to an agent, or (`agentId` absent) take it off its agent (#181). */
  | { type: 'assignSession'; key: string; agentId?: string; requestId: string }
  /** The job form (#166): create (`id` absent) or edit. Answered with `jobResult`. */
  | { type: 'saveJob'; id?: string; job: JobInput; requestId: string }
  /** Turn a job on or off. Answered with `jobResult`. */
  | { type: 'jobEnable'; id: string; on: boolean; requestId: string }
  /** Delete a job. The host confirms first. */
  | { type: 'deleteJob'; id: string }
  /** Run a job now. Answered with `jobResult`. */
  | { type: 'runJob'; id: string; requestId: string }
  /** What a PR sweep would review now (#168). Reviews nothing. Answered with `jobPreview`. */
  | { type: 'previewJob'; id: string; requestId: string };

// ---- Conversation pane ----

/**
 * The pane is fed by either a transcript being tailed or (from phase 2) a
 * Claude Code process this extension drives. `composer` is present only in the
 * second case; its absence is what makes the pane read-only.
 */
export type HostToConversation =
  /** The conversation this pane was showing no longer exists, as far as a finished scan can tell (#244). */
  | { type: 'missing'; key: string }
  | {
      type: 'init';
      session: SessionDTO;
      blocks: ConvBlock[];
      /** Earlier conversation exists above the first block. */
      truncated: boolean;
      caps: ConversationCapabilities;
      composer?: ComposerState;
      /**
       * This session is an orchestrated task's attempt: draw the task strip
       * above the conversation (#34). Absent for an ordinary conversation, and
       * the pane then has no strip at all.
       */
      task?: TaskView;
      /** Task proposals this conversation handed off with `aw task`, drawn as cards at its end (#81). */
      proposals?: TaskProposalView[];
      /** Work this conversation delegated that is being planned or is a plan to review (#82). */
      delegations?: DelegationView[];
      /**
       * The live delegated-work summary (#101, status contract L3): one entry
       * per mission this conversation delegated, from the same derivation the
       * table and Missions use. A separate payload, never a transcript block:
       * historical replies are shown as written (H1).
       */
      linked?: LinkedWork[];
      /** What the conversation's own row is waiting for, with source and certainty (§3). */
      wait?: WaitInfo;
      /** The durable agent this conversation belongs to: its memory and pending proposals (#180). */
      agentMemory?: AgentMemoryPaneView;
      /** The durable agent's header: availability, background work and earlier conversations (#245). */
      agentHeader?: AgentHeaderView;
    }
  /** The header changed, or the conversation stopped being an agent's (`header` absent). */
  | { type: 'agentHeader'; header?: AgentHeaderView }
  /** The agent's work cards and activity (#253); `data` absent: not an agent's conversation. */
  | { type: 'workCards'; data?: WorkCardsData }
  /** The agent's memory or proposals changed, or the conversation stopped belonging to one (`memory` absent). */
  | { type: 'agentMemory'; memory?: AgentMemoryPaneView }
  /** A memory change from this pane was carried out, or refused (`error`). */
  | { type: 'agentMemoryResult'; requestId: string; error?: string }
  | { type: 'append'; blocks: ConvBlock[] }
  /** In-place update of one block: a tool's result, a streaming reply, an ask being settled. */
  | { type: 'patch'; id: string; block: Partial<ConvBlock> }
  | { type: 'session'; session: SessionDTO; caps: ConversationCapabilities }
  /**
   * The task strip's contents changed — a new attempt, a diff stat, an action
   * that is no longer offered. Sent on its own so the strip can move without
   * the conversation being re-initialised under it. `task` absent means the
   * strip goes away (the task was cancelled, or this session stopped being an
   * attempt's).
   */
  | { type: 'task'; task?: TaskView }
  /** The proposal or delegation cards changed: one arrived, was decided, started or cancelled (#81, #82). */
  | { type: 'proposals'; proposals: TaskProposalView[]; delegations?: DelegationView[] }
  /**
   * The delegated-work summary moved (#101): a mission was approved, launched,
   * finished or merged. Sent on its own, beside the transcript, so nothing
   * already written is re-rendered or amended (H1).
   */
  | { type: 'linked'; linked: LinkedWork[]; wait?: WaitInfo }
  | { type: 'composer'; composer: ComposerState }
  /**
   * The whole of a block the pane only got the start of — the answer to
   * `requestBlockText`. Absent entirely when the host no longer holds it
   * (evicted, or a reload since), which the pane says on the button rather
   * than leaving it spinning.
   */
  | { type: 'blockText'; id: string; text?: string }
  | { type: 'archive'; requestId: string; blocks: ConvBlock[]; more: boolean; query: string; error?: string }
  | { type: 'subagent'; id: string; blocks: ConvBlock[]; more: boolean; error?: string }
  /**
   * Where dictation has got to. `text` arrives once, with `state: 'idle'`, and
   * is what the composer inserts; an empty string means nothing was said.
   * `message` is a problem shown beside the composer rather than as an error
   * block — a missing tool, a refused microphone, a failed transcription.
   * `notice` is information that is not a failure (the recording limit).
   */
  | {
      type: 'dictation';
      state: 'idle' | 'recording' | 'transcribing';
      text?: string;
      message?: string;
      notice?: string;
      /** With `recording`: whether previews will follow (`dictation.livePreview`). */
      livePreview?: boolean;
    }
  /**
   * Provisional text while recording, replacing the previous preview whole.
   * Never inserted into the composer: the final `dictation` text is a fresh
   * transcription of the entire recording. `recordedMs - coveredMs` is how far
   * behind the preview is.
   */
  | { type: 'dictationPreview'; text: string; recordedMs: number; coveredMs: number; previewError?: string }
  /**
   * Answer to `fileSuggest`. `query` comes back so a slow answer to an earlier
   * keystroke cannot replace the list for what is on screen now.
   */
  | { type: 'fileSuggestions'; query: string; files: string[] }
  /**
   * Answer to `dropPaths`: `mentions` go in the box as text, `images` join the
   * pasted ones as attachments, and `notes` are the ones that could not be
   * taken (unreadable, or an image past the size limit).
   */
  | { type: 'dropped'; mentions: string[]; images: ImageAttachment[]; notes: string[] }
  /** Answer to one `uploadChunk` (#200). */
  | ({ type: 'uploadAck' } & UploadAck)
  | { type: 'delegationOffer'; offer?: DelegationOffer }
  | { type: 'sendResult'; requestId: string; error?: string; adopted?: boolean }
  /**
   * The one-click replies for this conversation (#231): the pinned chips that fit its folder,
   * and the buttons its agent offered with `aw offer` for the turn it just ended.
   */
  | { type: 'shortcuts'; quickReplies: QuickReplyView[]; offers: OfferView[] }
  /** Answer to `runOffer`: what became of the command. */
  | { type: 'offerResult'; offerId: string; ok: boolean; message: string }
  | { type: 'error'; text: string };

export type ConversationToHost =
  /**
   * `key` is the conversation the pane last showed (its saved state). A host
   * that is not showing anything yet shows that one, so a browser that
   * reconnects, or reloads, gets its conversation back (#128).
   */
  | { type: 'ready'; key?: string }
  | { type: 'delegationOfferDecision'; offerId: string; outcome: DelegationOfferOutcome }
  | { type: 'send'; text: string; images?: ImageAttachment[]; requestId?: string; sessionKey?: string }
  | { type: 'cancelSend' }
  | { type: 'interrupt' }
  | { type: 'decide'; requestId: string; decision: 'allow' | 'always' | 'deny'; message?: string }
  | { type: 'answer'; requestId: string; answers: Record<string, string> }
  | { type: 'plan'; requestId: string; decision: 'approve' | 'deny'; feedback?: string }
  | { type: 'setPermissionMode'; mode: PermissionModeName }
  | { type: 'setModel'; model?: string }
  /** How hard to think. Empty string puts the CLI's own default back. */
  | { type: 'setEffort'; effort: string }
  | { type: 'adopt' }
  | { type: 'release' }
  /** The pane's own button for "give this conversation a tab of its own". */
  | { type: 'openInTab' }
  | { type: 'resumeHere' }
  /** Install Claude status hooks from the transcript warning. */
  | { type: 'installHooks' }
  /** "Show the rest" on a block whose text was capped for the wire. */
  | { type: 'requestBlockText'; id: string; toolUseId?: string }
  | { type: 'archive'; requestId: string; before?: string; beforeTime?: string; query?: string }
  | { type: 'subagent'; id: string; toolUseId: string; before?: string }
  /**
   * Open an edit's patch in VSCode's diff editor. The patch travels with the
   * message because the webview is what holds the rendered blocks — the host
   * hands them over at `init` and does not keep a copy.
   */
  | { type: 'openDiff'; file: string; patch: string }
  | { type: 'openExternal'; url: string }
  | { type: 'openFile'; path: string }
  /**
   * Press a `run` button the agent offered (#231). Only the id: the command is the one the
   * daemon stored from `aw offer`, never anything this page names.
   */
  | { type: 'runOffer'; offerId: string }
  /**
   * A button on the task strip (#34). The host runs it through the same task
   * runner the launcher's menu uses, and answers by pushing a fresh `task`.
   * `missionId` rides along so an action cannot land on a task the strip has
   * since been replaced by.
   */
  | { type: 'taskAction'; missionId: string; action: TaskViewAction; taskId?: string }
  /** A proposal card's Run (on the route shown) or Cancel (#81). Only ever sent by a click. */
  | { type: 'proposalDecision'; missionId: string; decision: ProposalDecision }
  /** A delegation card's button: approve the plan, plan again, run as one task, open it in Missions, cancel (#82). Only ever sent by a click. */
  | { type: 'delegationAction'; missionId: string; action: DelegationAction }
  /** The memory strip or a memory proposal card (#180): remember, edit, forget, approve, reject. Only ever sent by a click. */
  | { type: 'agentMemory'; agentId: string; op: MemoryOp; requestId: string }
  /** The header's controls over worker updates (#247): follow-up on or off, send again, dismiss, resume. */
  | { type: 'agentWake'; agentId: string; op: WakeOp }
  /**
   * A line in the strip's attempts list: show that attempt's conversation in
   * this pane. It is a session key, so it goes through the same path a row
   * click does and never opens a window.
   */
  | { type: 'openAttempt'; sessionKey: string }
  /**
   * The microphone button. `stop` transcribes what was recorded and answers
   * with a `dictation` message — it never sends anything to the agent;
   * `cancel` throws the audio away without transcribing.
   */
  | { type: 'dictate'; action: 'start' | 'stop' | 'cancel' }
  /**
   * A recording made with the page's own microphone, sent over the pane socket because a
   * remote-control tab has no `POST /dictation` (#185). `data` is the audio, base64; the host
   * answers with a `dictation` message, as for `dictate`.
   */
  | { type: 'dictateAudio'; mime: string; durationMs: number; data: string }
  /**
   * One chunk of a file uploaded over the pane socket, because a remote-control tab has no
   * `POST /upload` (#200). The host stages it and answers each chunk with an `uploadAck`.
   */
  | ({ type: 'uploadChunk' } & UploadChunk)
  /** An `@` is being typed: what files in the session's folder match so far. */
  | { type: 'fileSuggest'; query: string }
  /**
   * Files were dropped on the pane. Only the host can tell an image from a
   * folder or read either, so the webview hands over the paths and is told what
   * to put in the composer.
   */
  | { type: 'dropPaths'; paths: string[] };
