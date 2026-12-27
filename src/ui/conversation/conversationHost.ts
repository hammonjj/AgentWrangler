/**
 * The conversation pane's behaviour, independent of which webview shell holds
 * it. Owns one session's source, keeps the webview in step with the store, and
 * turns the webview's messages into source calls or extension actions.
 *
 * The shell (a reusable panel, or a pinned one) owns only a lifetime — the same
 * split the dashboard uses between `DashboardHost` and its two shells.
 */
import { DelegationSuggestion, type ConversationDelegation } from './delegationSuggestion';
import * as fs from 'node:fs/promises';
import { archivePage, archivedTool, subagentPath } from '../../claude/conversationArchive';
import { transcriptPathFor } from '../../claude/transcriptHistory';
import { RELAY_INIT_BLOCKS, recentWindow } from './initWindow';
import * as path from 'node:path';
import { projectNameFor } from '../../core/checkout';
import type { HostDialogs } from '../../host/hostServices';
import type { RunnerService } from '../../claude/runner/runnerService';
import { DictationSetupError, type DictationService } from '../../core/dictation';
import type { SessionHandle } from '../../core/session/sessionHandle';
import type { SessionExecutors } from '../../core/session/sessionExecutors';
import type { FileSuggestService } from '../../core/fileSuggest';
import type { AgentProvider } from '../../core/provider';
import type { SessionStore } from '../../core/sessionStore';
import { imageMediaType, mentionForPath } from '../../shared/attachments';
import type { ConversationCapabilities, ImageAttachment } from '../../shared/conversation';
import { MAX_IMAGE_BYTES, rememberFullText } from '../../shared/conversation';
import type { UploadAck, UploadChunk } from '../../shared/files';
import type { ConversationToHost, HostToConversation } from '../../shared/messages';
import { audioExtension, dictationUploadProblem } from '../../shared/webCapabilities';
import type { Disposable } from '../../core/events';
import type { DelegationAction, DelegationView, ProposalDecision, TaskProposalView, TaskView, TaskViewAction } from '../../shared/orchestration/taskView';
import { displayTitle, type AgentSession, type SessionStatus } from '../../shared/model';
import type { PermissionDecisionOutcome, SessionActions } from '../actions';
import { sessionRef, type AccessRequest, type BoundAccess } from '../../core/access';
import { runInRequest } from '../../core/requestScope';
import type { PaneChannel } from '../paneChannel';
import { adoptActionFor } from '../openTarget';
import { LiveSessionSource } from './runnerSource';
import { CodexTranscriptSource } from './codexTranscriptSource';
import type { ConversationSource } from './source';
import { AgentDraftSource } from './agentDraftSource';
import type { AgentConversations } from '../agentDirectory';
import type { AgentMemoryPaneView } from '../../shared/durableAgents';
import type { AgentHeaderView } from '../../shared/agentHeader';
import { WAKE_OPS } from '../../shared/agentWake';
import { agentIdOfDraftKey, refOfKey } from '../../shared/durableAgents';
import { TranscriptSource } from './transcriptSource';
import type { OfferRunResult, OfferStore } from '../../core/offers';
import { applicableQuickReplies, quickReplyProbes, type QuickReply } from '../../shared/replyShortcuts';

/**
 * Ceiling on one drop. A dragged selection is a handful of files; a number
 * beyond this is a folder's worth landing in the box by accident.
 */
const MAX_DROPPED_PATHS = 20;

/**
 * The two things the pane needs from the host and cannot get from a service:
 * somewhere to put a message, and what to do when dictation turns out not to be
 * installed. Neither belongs in a session service.
 */
export interface ConversationHostUi {
  dialogs: HostDialogs;
  /**
   * Dictation asked for a tool that is missing. The app offers the Homebrew
   * command and the model download; a host with nowhere to run a command can
   * simply report it.
   */
  offerDictationSetup(err: DictationSetupError): Promise<void>;
  /**
   * Whether a path named by a *remote* browser (a paired device) may be read
   * as a host path: only a staged upload (#139).
   * Absent: none may. A remote client's paths are its own filesystem's, not
   * the host's, so they are refused before anything is `stat`ed or read.
   */
  allowRemotePath?(file: string): boolean;
  /**
   * Stage one chunk of a file a remote-control tab sent as a pane message (#200). The access
   * gate has already admitted it. Absent: uploads over a pane socket are refused.
   */
  stageUploadChunk?(deviceId: string | undefined, sessionKey: string, chunk: UploadChunk): Promise<UploadAck>;
  /**
   * The daemon log, for what goes wrong between a pane and its host that the
   * pane cannot see (#196). Session keys only, never what was typed.
   */
  log?(line: string): void;
}

/**
 * The one-click replies (#231): the pinned chips as stored, and the buttons
 * agents offered. One per process, shared by every pane.
 */
export interface ConversationShortcuts {
  /** The pinned chips as stored (checked; the defaults when nothing is). */
  quickReplies(): QuickReply[];
  onQuickRepliesChanged(listener: () => void): Disposable;
  offers: OfferStore;
  /** Run a `run` offer's command in the session's folder. */
  run(command: string, cwd: string): Promise<OfferRunResult>;
}

/** How long a key asked for may wait on the store before the wait is logged (#196). */
const PENDING_KEY_LOG_MS = 30_000;
/** A pane bound to nothing, waiting this long after the first scan, is told its conversation is gone (#244). */
export const MISSING_KEY_MS = 10_000;
/** Work record changes this close together reach the pane as one message (#253). */
export const WORK_CARDS_BATCH_MS = 300;

/**
 * The task strip above the conversation (#34), behind an interface so the pane
 * host never imports the orchestrator. Absent while orchestration is off, and
 * then no conversation has a strip.
 *
 * `viewFor` is keyed by session key because that is all the pane knows about
 * what it is showing; working out which mission and attempt that is belongs on
 * the other side of this interface.
 */
export interface TaskPaneSource {
  conversationDelegation?: ConversationDelegation;
  viewFor(sessionKey: string): TaskView | undefined;
  /** Run one of the strip's buttons. Rejects with a message the user should read. */
  /** `taskId`: the task the strip is about, in a mission of several (#43). */
  run(missionId: string, action: TaskViewAction, taskId?: string): Promise<void>;
  /** Proposals this conversation handed off with `aw task` and nobody has started or dropped (#81). */
  proposalsFor?(sessionKey: string): TaskProposalView[];
  /** The proposal card's Run or Cancel. Rejects with a message the user should read. */
  decideProposal?(missionId: string, decision: ProposalDecision): Promise<void>;
  /** Work this conversation delegated (#82) that is being planned, failed to plan, or is a plan to review. */
  delegationsFor?(sessionKey: string): DelegationView[];
  /** A delegation card's button. Rejects with a message the user should read. */
  delegationAction?(missionId: string, action: DelegationAction): Promise<void>;
  onDidChange(listener: () => void): Disposable;
}

/** Provider surface the pane needs: transcript growth, and answering a permission prompt. */
export interface ConversationProvider extends AgentProvider {
  decidePermission(sessionId: string, behavior: 'allow' | 'deny' | 'always'): Promise<boolean>;
}

/**
 * What the pane is showing: a session the store knows about, or a live
 * session we just started (Claude or Codex), whose id or store entry may not
 * exist yet.
 */
type Binding =
  | { kind: 'store'; key: string }
  | { kind: 'live'; handle: SessionHandle }
  /** A durable agent with nothing to continue (#179): an empty conversation until its first message. */
  | { kind: 'agent'; agentId: string; notice?: string };

export class ConversationHost {
  private subs: { dispose(): void }[] = [];
  private source?: ConversationSource;
  private sourceSubs: { dispose(): void }[] = [];
  private binding?: Binding;
  /** A key asked for before the store knew it; bound on the next update. */
  private pendingKey?: string;
  /** When `pendingKey` was asked for, and the timer that logs a long wait for it. */
  private pendingSince = 0;
  private pendingTimer?: ReturnType<typeof setTimeout>;
  private missingTimer?: ReturnType<typeof setTimeout>;
  private session?: AgentSession;
  /**
   * Every key the current binding has been known by. One conversation can have
   * several: a runner is `claude:pending` until it reports an id, and the CLI
   * issues a new id on resume and after a compaction. A send carrying any of
   * them is a send for this conversation.
   */
  private boundKeys = new Set<string>();
  private ready = false;
  private pendingSend?: AbortController;
  private readonly suggestion = new DelegationSuggestion((offer) => this.post({ type: 'delegationOffer', offer }));
  private archiveText = new Map<string, string>();
  private subagentFiles = new Map<string, string>();
  /** Capability computation is async and can overlap; only the newest may land. */
  private capsSeq = 0;
  /** This pane started the recording the shared `DictationService` is making. */
  private ownsDictation = false;
  /** A `dictateAudio` upload from this pane is being transcribed. */
  private uploadBusy = false;

  constructor(
    private webview: PaneChannel,
    private store: SessionStore,
    private provider: ConversationProvider,
    private codexProvider: AgentProvider,
    private sessions: SessionExecutors,
    /** Claude only: told which session the pane is showing, for restart-time resume. */
    private runners: Pick<RunnerService, 'touch'>,
    private actions: SessionActions,
    private dictation: DictationService,
    private files: FileSuggestService,
    private onTitle: (title: string) => void,
    private ui: ConversationHostUi,
    /** Who this pane's messages act as, and the gate they pass (#123). */
    private access: BoundAccess,
    private tasks?: TaskPaneSource,
    /** Durable agents' empty conversations (#179). */
    private agents?: AgentConversations,
    /** A person's message reached this session from the pane: replying is reviewing (#203). */
    private onSent?: (key: string) => void,
    /** Pinned chips and agent offers (#231). Absent: the pane shows neither. */
    private shortcuts?: ConversationShortcuts,
  ) {
    if (shortcuts) {
      this.subs.push(
        shortcuts.onQuickRepliesChanged(() => void this.pushShortcuts(true)),
        shortcuts.offers.onDidChange((key) => {
          if (this.cardKeys().includes(key)) void this.pushShortcuts();
        }),
      );
    }
    this.subs.push(
      webview.onDidReceiveMessage((m: ConversationToHost) => void this.onMessage(m)),
      this.store.onDidUpdate(() => this.onStoreUpdate()),
      // A live session's id arriving, or its lifecycle changing, changes what
      // the pane can offer even when the store has not moved.
      this.sessions.onDidChange(() => this.onStoreUpdate()),
    );
    // The strip moves on its own clock — a new attempt, a diff stat, an action
    // that stopped being offered — none of which the store or the executors
    // notice. Pushed on its own so the conversation is not re-initialised under
    // the user every time a task ticks.
    if (this.tasks) this.subs.push(this.tasks.onDidChange(() => this.pushTask()));
    // An agent's memory changing, or this conversation being assigned to one, moves the strip (#180).
    if (this.agents) {
      this.subs.push(
        this.agents.onDidChange(() => {
          this.pushMemory();
          this.scheduleWorkCards();
        }),
      );
      const work = this.agents.onDidChangeWork?.(() => this.scheduleWorkCards());
      if (work) this.subs.push(work);
    }
  }

  private lastWorkCards?: string;
  private workTimer?: ReturnType<typeof setTimeout>;
  /** A burst of record changes is one message (#253). */
  private scheduleWorkCards(): void {
    if (!this.agents?.workCardsFor || this.workTimer) return;
    this.workTimer = setTimeout(() => {
      this.workTimer = undefined;
      this.pushWorkCards();
    }, WORK_CARDS_BATCH_MS);
    this.workTimer.unref?.();
  }

  private pushWorkCards(): void {
    if (!this.ready) return;
    const key = this.session?.key;
    const data = key ? this.agents?.workCardsFor?.(key) : undefined;
    const sig = data ? JSON.stringify(data) : undefined;
    if (sig === this.lastWorkCards) return;
    this.lastWorkCards = sig;
    this.post({ type: 'workCards', ...(data ? { data } : {}) });
  }

  /** The memory of the agent this conversation belongs to, if any. */
  private agentMemory(): AgentMemoryPaneView | undefined {
    const key = this.session?.key;
    return key ? this.agents?.memoryFor(key) : undefined;
  }

  /** The agent header of what the pane shows (#245), if it is an agent's conversation. */
  private agentHeader(): AgentHeaderView | undefined {
    const key = this.session?.key;
    return key ? this.agents?.headerFor?.(key) : undefined;
  }

  private lastHeader?: string;
  /** Sent only when it changed; the store ticks every couple of seconds. */
  private pushHeader(): void {
    if (!this.ready) return;
    const header = this.agentHeader();
    const sig = JSON.stringify(header ?? null);
    if (sig === this.lastHeader) return;
    this.lastHeader = sig;
    this.post({ type: 'agentHeader', ...(header ? { header } : {}) });
  }

  private lastMemory?: string;
  private pushMemory(): void {
    if (!this.ready) return;
    this.pushHeader();
    const memory = this.agentMemory();
    const sig = JSON.stringify(memory ?? null);
    if (sig !== this.lastMemory) {
      this.lastMemory = sig;
      this.post({ type: 'agentMemory', ...(memory ? { memory } : {}) });
    }
    // Whether typing resumes a stopped Codex thread follows whether it is an
    // agent's current one (#181), which *Make current* or *New conversation*
    // changes without touching the memory.
    const s = this.session;
    if (s?.provider === 'codex') {
      const resumes = this.agents?.resumesOnType('codex', s.sessionId) === true;
      if (resumes !== this.lastResumes) {
        this.lastResumes = resumes;
        void this.pushSession(s);
      }
    }
  }
  private lastResumes?: boolean;

  /** The strip for whatever the pane is showing now, or nothing. */
  private taskView(): TaskView | undefined {
    const key = this.session?.key;
    return key ? this.tasks?.viewFor(key) : undefined;
  }

  private pushTask(): void {
    if (!this.ready) return;
    this.post({ type: 'task', task: this.taskView() });
    this.post({ type: 'proposals', proposals: this.proposals(), delegations: this.delegations() });
    this.pushLinked();
  }

  /**
   * The delegated-work summary (#101), as the store derived it for this
   * conversation's row: the pane never computes a status of its own. Sent only
   * when it changed, and always beside the transcript, never into it (H1).
   */
  private lastLinked?: string;
  private pushLinked(): void {
    if (!this.ready) return;
    const linked = this.session?.linked ?? [];
    const wait = this.session?.wait;
    const sig = JSON.stringify([linked, wait ?? null]);
    if (sig === this.lastLinked) return;
    this.lastLinked = sig;
    this.post({ type: 'linked', linked, ...(wait ? { wait } : {}) });
  }

  /**
   * The chips that fit this session's folder and its agent's offers (#231). The folder is
   * probed once per folder and list; `refresh` probes again (the list changed). Sent only
   * when what the pane would show changed.
   */
  private chipCache?: { sig: string; chips: { label: string; text: string }[] };
  private lastShortcuts?: string;
  private async pushShortcuts(refresh = false): Promise<void> {
    const sc = this.shortcuts;
    if (!this.ready || !sc) return;
    const cwd = this.session?.cwd;
    const list = sc.quickReplies();
    const sig = JSON.stringify([cwd ?? null, list]);
    if (refresh || this.chipCache?.sig !== sig) {
      const present = new Set<string>();
      if (cwd) {
        await Promise.all(
          quickReplyProbes(list).map(async (p) => {
            try {
              await fs.stat(path.join(cwd, p));
              present.add(p);
            } catch {
              // absent
            }
          }),
        );
      }
      this.chipCache = { sig, chips: applicableQuickReplies(list, cwd, (p) => present.has(p)) };
    }
    // The pane may have moved on while the folder was probed.
    if (this.session?.cwd !== cwd) return;
    const quickReplies = this.chipCache!.chips;
    const offers = sc.offers.get(this.cardKeys());
    const shown = JSON.stringify([quickReplies, offers]);
    if (shown === this.lastShortcuts) return;
    this.lastShortcuts = shown;
    this.post({ type: 'shortcuts', quickReplies, offers });
  }

  /** A `run` offer pressed in the pane: its stored command, in this session's folder. */
  private async runOffer(offerId: string): Promise<void> {
    const sc = this.shortcuts;
    const offer = sc?.offers.find(this.cardKeys(), offerId);
    const cwd = this.session?.cwd;
    if (!sc || !offer || offer.kind !== 'run') {
      this.post({ type: 'offerResult', offerId, ok: false, message: 'That button is no longer offered.' });
      return;
    }
    if (!cwd) {
      this.post({ type: 'offerResult', offerId, ok: false, message: 'This session has no folder to run in.' });
      return;
    }
    // The label and the session only: a command can hold anything.
    this.log(`running offer "${offer.label}" for ${this.session?.key ?? '?'}`);
    const result = await sc.run(offer.value, cwd);
    this.log(`offer "${offer.label}" for ${this.session?.key ?? '?'}: ${result.ok ? 'ok' : 'failed'}`);
    this.post({ type: 'offerResult', offerId, ok: result.ok, message: result.message });
  }

  /** Every key the pane's conversation has been known by. */
  private cardKeys(): string[] {
    return [...new Set([...this.boundKeys, ...(this.session?.key ? [this.session.key] : [])])];
  }

  /** Proposal cards for whatever the pane is showing, under any key it has been known by. */
  private proposals(): TaskProposalView[] {
    if (!this.tasks?.proposalsFor) return [];
    const seen = new Set<string>();
    return this.cardKeys().flatMap((k) => this.tasks!.proposalsFor!(k)).filter((p) => !seen.has(p.missionId) && !!seen.add(p.missionId));
  }

  /** Delegation cards (#82), the same way. */
  private delegations(): DelegationView[] {
    if (!this.tasks?.delegationsFor) return [];
    const seen = new Set<string>();
    return this.cardKeys().flatMap((k) => this.tasks!.delegationsFor!(k)).filter((d) => !seen.has(d.missionId) && !!seen.add(d.missionId));
  }

  private async delegationAction(missionId: string, action: DelegationAction): Promise<void> {
    if (!this.tasks?.delegationAction) return;
    try {
      await this.tasks.delegationAction(missionId, action);
    } catch (error) {
      this.ui.dialogs.error(`Agent Wrangler: ${(error as Error).message ?? String(error)}`);
    }
    this.pushTask();
  }

  private async decideProposal(missionId: string, decision: ProposalDecision): Promise<void> {
    if (!this.tasks?.decideProposal) return;
    try {
      await this.tasks.decideProposal(missionId, decision);
    } catch (error) {
      this.ui.dialogs.error(`Agent Wrangler: ${(error as Error).message ?? String(error)}`);
    }
    this.pushTask();
  }

  get sessionKey(): string | undefined {
    return this.session?.key;
  }

  /**
   * Point the pane at a session.
   *
   * The session may not be in the store yet: a window is restored before the
   * provider's first scan has run. So an unknown key is remembered and bound as
   * soon as it appears, rather than dropped — which is what made a restored
   * pane come back blank.
   */
  show(key: string): void {
    if (this.binding?.kind === 'store' && this.binding.key === key) {
      return;
    }
    const agentId = agentIdOfDraftKey(key);
    if (agentId !== undefined) {
      const draft = this.agents?.draft(agentId);
      if (!draft) return; // an agent deleted since the link was made
      this.clearPending();
      this.bind({ kind: 'agent', agentId, ...(draft.notice ? { notice: draft.notice } : {}) }, draft.session);
      return;
    }
    const session = this.store.get(key);
    if (!session) {
      // A conversation we are running but that has no transcript yet (one started from
      // "+ New" and not sent to) is not in the store. The host that started it was bound to
      // the handle; a fresh host — a phone back from sleep — only has the key.
      const live = this.liveHandleFor(key);
      if (live) {
        this.clearPending();
        this.showSession(live);
        return;
      }
      this.waitFor(key);
      return;
    }
    this.clearPending();
    this.bind({ kind: 'store', key }, session);
  }

  /** The running session a key names, if we run it. */
  private liveHandleFor(key: string): SessionHandle | undefined {
    const ref = refOfKey(key);
    if (!ref) return undefined;
    const handle = this.sessions.get(ref.sessionId);
    return handle?.provider === ref.provider ? handle : undefined;
  }

  /**
   * Remember a key the store does not know yet. Logged, with a second line if it is still
   * unknown after `PENDING_KEY_LOG_MS`: a pane left waiting on a key that never comes shows
   * its old conversation and has every send refused (#196).
   */
  private waitFor(key: string): void {
    if (this.pendingKey === key) return;
    this.clearPending();
    this.pendingKey = key;
    this.pendingSince = Date.now();
    this.log(`asked for ${key}, which the store does not have; waiting for it`);
    this.pendingTimer = setTimeout(() => {
      this.pendingTimer = undefined;
      if (this.pendingKey === key) this.log(`still waiting for ${key} after ${Math.round(PENDING_KEY_LOG_MS / 1000)} s; it has not appeared`);
    }, PENDING_KEY_LOG_MS);
    this.pendingTimer.unref?.();
    this.reportMissing(key);
  }

  /**
   * A pane with nothing bound (a tab back after a daemon restart) is told when the key it
   * named is not there, or it would wait at Checking for good. It is still waited for.
   */
  private reportMissing(key: string): void {
    this.missingTimer = setTimeout(() => {
      this.missingTimer = undefined;
      if (this.pendingKey !== key || this.binding) return;
      if (this.store.scanned === false) return this.reportMissing(key);
      this.post({ type: 'missing', key });
    }, MISSING_KEY_MS);
    this.missingTimer.unref?.();
  }

  private clearPending(): void {
    if (this.missingTimer) clearTimeout(this.missingTimer);
    this.missingTimer = undefined;
    if (this.pendingTimer) clearTimeout(this.pendingTimer);
    this.pendingTimer = undefined;
    this.pendingKey = undefined;
  }

  private log(text: string): void {
    this.ui.log?.(`conversation: ${this.access.context.connectionId ?? 'pane'} ${text}`);
  }

  /** Point the pane at a session we are running, possibly before it has an id or a store entry. */
  showSession(handle: SessionHandle): void {
    if (this.binding?.kind === 'live' && this.binding.handle === handle) {
      return;
    }
    this.bind({ kind: 'live', handle }, liveSessionRow(handle, this.store));
  }

  dispose(): void {
    this.pendingSend?.abort();
    this.clearPending();
    // A pane closed mid-recording must not leave the microphone open, or a
    // transcription running for a composer that no longer exists.
    this.cancelDictation();
    clearTimeout(this.workTimer);
    this.disposeSource();
    for (const s of this.subs) s.dispose();
    this.subs = [];
  }

  // ---- internals ----

  private bind(binding: Binding, session: AgentSession): void {
    this.clearPending();
    if (this.session?.sessionId !== session.sessionId || this.session?.provider !== session.provider) this.pendingSend?.abort();
    this.archiveText.clear();
    this.subagentFiles.clear();
    this.binding = binding;
    this.session = session;
    this.boundKeys = new Set([session.key]);
    this.onTitle(displayTitle(session));
    this.swapSource(session);
    const live = this.source instanceof LiveSessionSource ? this.source.handle : undefined;
    if (live?.provider === 'claude') this.runners.touch(live);
    if (this.ready) void this.sendInit();
  }

  private post(msg: HostToConversation): void {
    void this.webview.postMessage(msg);
  }

  private disposeSource(): void {
    for (const s of this.sourceSubs) s.dispose();
    this.sourceSubs = [];
    // Disposing a runner source unsubscribes; the session keeps running.
    this.source?.dispose();
    this.source = undefined;
  }

  private swapSource(session: AgentSession): void {
    this.disposeSource();
    const binding = this.binding;
    if (binding?.kind === 'agent') {
      const agents = this.agents;
      this.source = new AgentDraftSource(session, binding.notice, (text, images) =>
        agents ? agents.start(binding.agentId, text, images) : Promise.reject(new Error('Agents are not available.')),
      );
      return;
    }
    const live = binding?.kind === 'live' ? binding.handle : this.sessions.get(session.sessionId);
    const source: ConversationSource = live
      ? new LiveSessionSource(live)
      : session.provider === 'codex'
      ? new CodexTranscriptSource(session, this.codexProvider)
      : // Through the application action, not straight at the provider: the
        // dashboard row, this card and the palette are three renderings of one
        // interaction, and they should all answer it the same way and get the
        // same stale-prompt guard.
        new TranscriptSource(session, this.provider, (requestId, behavior) =>
          this.actions
            .decidePermission(session.key, behavior, { expectedRequestId: requestId })
            .then((outcome) => outcome === 'applied'),
        );
    this.source = source;
    // `/clear` replaces the conversation in the same process: a new id, no blocks.
    if (live) this.sourceSubs.push(live.onReset(() => {
      this.pendingSend?.abort();
      this.binding = { kind: 'live', handle: live };
      this.session = liveSessionRow(live, this.store);
      this.boundKeys.add(this.session.key);
      if (this.ready) void this.sendInit();
    }));
    this.sourceSubs.push(
      source.onAppend((blocks) => this.post({ type: 'append', blocks })),
      source.onPatch((patch) => this.post({ type: 'patch', id: patch.id, block: patch.block })),
    );
    if (source.onComposer) {
      this.sourceSubs.push(source.onComposer((composer) => this.post({ type: 'composer', composer })));
    }
  }

  private async sendInit(): Promise<void> {
    const session = this.session;
    const source = this.source;
    if (!session || !source) return;
    const init = await source.init();
    if (this.source !== source) return; // swapped while we read
    const memory = this.agentMemory();
    const header = this.agentHeader();
    // A remote tab opens on a small recent window, the rest paged in on demand (#192). Only
    // Claude sessions can page (`archive`); a Codex thread is sent whole.
    const window =
      session.provider === 'claude' && this.access.context.deviceScope === 'relay'
        ? recentWindow(init.blocks, RELAY_INIT_BLOCKS)
        : { blocks: init.blocks, trimmed: false };
    this.post({
      type: 'init',
      session,
      blocks: window.blocks,
      truncated: init.truncated || window.trimmed,
      caps: await this.caps(session),
      composer: source.composer,
      task: this.taskView(),
      proposals: this.proposals(),
      delegations: this.delegations(),
      ...(session.linked ? { linked: session.linked } : {}),
      ...(session.wait ? { wait: session.wait } : {}),
      ...(memory ? { agentMemory: memory } : {}),
      ...(header ? { agentHeader: header } : {}),
    });
    this.lastHeader = JSON.stringify(header ?? null);
    this.lastLinked = JSON.stringify([session.linked ?? [], session.wait ?? null]);
    this.lastMemory = JSON.stringify(memory ?? null);
    this.lastResumes = session.provider === 'codex' ? this.agents?.resumesOnType('codex', session.sessionId) === true : undefined;
    this.post({ type: 'delegationOffer', offer: this.suggestion.offer });
    // `init` cleared the pane's cards, whatever they were.
    this.lastWorkCards = undefined;
    this.pushWorkCards();
    // A fresh pane (or a switch) has drawn no chips yet: send them whatever they were.
    this.lastShortcuts = undefined;
    void this.pushShortcuts();
  }

  private onStoreUpdate(): void {
    if (this.pendingKey !== undefined) {
      const key = this.pendingKey;
      const waiting = this.store.get(key);
      // A session host that reattaches after a daemon restart brings its runner back
      // before the conversation has a transcript.
      const live = waiting ? undefined : this.liveHandleFor(key);
      if (!waiting && !live) return; // still not scanned, or gone for good
      const waited = Date.now() - this.pendingSince;
      this.clearPending();
      this.log(`bound ${key} after waiting ${(waited / 1000).toFixed(1)} s for it`);
      if (waiting) this.bind({ kind: 'store', key }, waiting);
      else this.showSession(live!);
      return;
    }
    const binding = this.binding;
    // An agent's empty conversation has no session to follow; its first message rebinds the pane.
    // Its header still follows what its workers are doing.
    if (binding?.kind === 'agent') this.pushHeader();
    if (!binding || binding.kind === 'agent') return;

    let next: AgentSession | undefined;
    if (binding.kind === 'store') {
      next = this.store.get(binding.key);
    } else {
      // A live session's real store entry appears once it has an id and a
      // transcript; until then the row built from the handle carries the pane.
      const row = liveSessionRow(binding.handle, this.store);
      next = this.store.get(row.key) ?? row;
    }
    if (!next) return; // aged out of the store; keep showing what we have

    // Compare what is actually shown: a rename changes the nickname, not the
    // title, so comparing titles would leave the tab on the old name.
    const titleChanged = this.session === undefined || displayTitle(next) !== displayTitle(this.session);
    this.session = next;
    this.boundKeys.add(next.key);

    // Adopting a session the pane is already showing swaps what feeds it: the
    // transcript it was reading becomes a live process we drive. Re-init so the
    // composer appears without the user having to reopen anything. (And the
    // reverse, when a session is released back to a terminal.)
    const shouldBeRunner = this.sessions.get(next.sessionId)?.provider === next.provider;
    const isRunner = this.source?.kind === 'runner';
    if (shouldBeRunner !== isRunner) {
      this.swapSource(next);
      if (titleChanged) this.onTitle(displayTitle(next));
      if (this.ready) void this.sendInit();
      return;
    }

    this.source?.setSession(next);
    if (titleChanged) this.onTitle(displayTitle(next));
    void this.pushSession(next);
    this.pushLinked();
    this.pushMemory();
    // Cheap when nothing moved: a folder is probed again only when it changed.
    void this.pushShortcuts();
  }

  private async pushSession(session: AgentSession): Promise<void> {
    const seq = ++this.capsSeq;
    const caps = await this.caps(session);
    if (seq !== this.capsSeq) return;
    this.post({ type: 'session', session, caps });
  }

  private async caps(session: AgentSession): Promise<ConversationCapabilities> {
    const source = this.source;
    if (source?.kind === 'draft') {
      // `adoptOnSend`: the pickers stay off, since the agent's own settings decide the launch.
      return { canSend: true, adoptOnSend: true, sendHint: 'Sending starts a new conversation with this agent.', canInterrupt: false, canAdopt: false, canResumeHere: false, canRelease: false, estimated: false };
    }
    const live = source instanceof LiveSessionSource ? source.handle : undefined;
    const runner = live?.provider === 'claude' ? live : undefined;
    const codexRunner = live?.provider === 'codex' ? live : undefined;
    const controlled = live !== undefined;
    const adopt = session.provider === 'claude' ? adoptActionFor(session, runner !== undefined) : undefined;
    const canAdoptCodex =
      session.provider === 'codex' &&
      // A thread shown read-only because another app holds it can be taken over again.
      (!codexRunner || !!codexRunner.readOnlyReason) &&
      !!session.cwd &&
      (session.status === 'waiting' || session.status === 'done');
    // A durable agent's current Codex thread resumes when you type, as a Claude session does (#181).
    const codexOnSend = canAdoptCodex && !codexRunner && this.agents?.resumesOnType('codex', session.sessionId) === true;
    const adoptOnSend = (!runner && session.provider === 'claude' && !!session.cwd) || codexOnSend;
    const canSend = (live ? live.canSend : false) || adoptOnSend;
    return {
      canSend,
      adoptOnSend,
      sendHint: codexOnSend ? 'Send resumes this Codex conversation here.' : adoptOnSend ? (session.statusIsEstimated ? 'Send asks you to confirm taking over this session.' : ['busy', 'stuck', 'blocked'].includes(session.status) ? 'Send queues this message until the session is idle, then takes over here.' : 'Send resumes this session here and ends its previous process.') : undefined,
      canInterrupt: canSend && (source?.composer?.busy ?? false),
      canAdopt: adopt === 'adopt' || canAdoptCodex,
      canResumeHere: adopt === 'resume-here',
      canRelease: controlled,
      estimated: !controlled && session.statusIsEstimated === true,
      readOnlyReason: canSend ? undefined : (live?.readOnlyReason ?? readOnlyReason(session, runner, canAdoptCodex)),
    };
  }

  private transcriptFile(): string | undefined {
    const s = this.session;
    if (s?.provider !== 'claude') return undefined;
    return s?.transcriptPath ?? (s?.cwd && s.sessionId ? transcriptPathFor(s.sessionId, s.cwd) : undefined);
  }

  /**
   * Every message is one request: classified, authorised (and audited when it
   * mutates) here, before anything it asks for runs (#123). A refused send is
   * still answered, so the composer does not wait on it for good.
   */
  private async onMessage(m: ConversationToHost): Promise<void> {
    const req = conversationRequest(m, this.session?.key);
    if (!this.access.gate.admit(this.access.context, req.action, req.resource)) {
      if (m.type === 'send') this.post({ type: 'sendResult', requestId: m.requestId ?? '', error: 'Not permitted.' });
      // So the strip's buttons do not wait on it for good.
      if (m.type === 'agentMemory' && typeof m.requestId === 'string') this.post({ type: 'agentMemoryResult', requestId: m.requestId, error: 'Not permitted.' });
      return;
    }
    // As this pane's client: what it causes goes back to it (#126, `requestScope.ts`).
    await runInRequest(this.access.context, () => this.dispatch(m));
  }

  private async dispatch(m: ConversationToHost): Promise<void> {
    const key = this.session?.key;
    const source = this.source;
    switch (m.type) {
      case 'ready':
        // A webview that says ready again has reloaded and forgotten it was
        // recording; nothing on screen could stop the microphone now.
        this.cancelDictation();
        this.ready = true;
        // A pane that remembers a conversation gets it back, but only on a host
        // that has not been pointed anywhere yet (a fresh browser connection):
        // where the host was told what to show, that wins.
        if (typeof m.key === 'string' && m.key && !this.binding && this.pendingKey === undefined) {
          // `bind` sends the init; one not in the store yet is bound when it appears.
          this.show(m.key);
          return;
        }
        await this.sendInit();
        return;
      case 'delegationOfferDecision':
        this.suggestion.decide(m.offerId, m.outcome);
        return;
      case 'cancelSend':
        this.pendingSend?.abort();
        return;
      case 'send': {
        // The guard exists so a draft typed for one conversation is never
        // delivered to another. It must not fire when the *same* conversation
        // has merely changed key underneath the pane — a runner's id goes from
        // `pending` to real, and Claude Code issues a new one on resume and
        // after a compaction — so every key this binding has worn counts as
        // this conversation. `bind` (a real switch) is what forgets them.
        if (m.sessionKey && m.sessionKey !== key && !this.boundKeys.has(m.sessionKey)) {
          // A host bound to nothing (a fresh connection whose `ready` named a key the store did
          // not have yet) has no other conversation the draft could reach, so it binds the one
          // the pane names, if it can, rather than refuse every send until the PWA restarts (#196).
          if (!this.binding) this.show(m.sessionKey);
          if (this.session?.key !== m.sessionKey) {
            const bound = key ?? (this.pendingKey !== undefined ? `nothing (waiting for ${this.pendingKey})` : 'nothing');
            this.log(`refused a send for ${m.sessionKey}: this pane's host is bound to ${bound}`);
            this.post({ type: 'sendResult', requestId: m.requestId ?? '', error: 'Conversation changed; your draft was not sent.' });
            return;
          }
          this.log(`was bound to nothing; bound ${m.sessionKey} for a send from its pane`);
        }
        if (this.pendingSend) { this.post({ type: 'sendResult', requestId: m.requestId ?? '', error: 'Another send is pending.' }); return; }
        const controller = new AbortController();
        this.pendingSend = controller;
        // Read again: the guard above may just have bound the conversation.
        const sendKey = this.session?.key;
        const sendSource = this.source;
        try {
          const session = this.session;
          // Not for an agent's first message: there is no session yet to tie an offer to. And never
          // in a durable agent's conversation (#245): the message is for the agent, which manages
          // its own work, and must not become a mission.
          const delegated = session && sendSource?.kind !== 'draft' && !m.images?.length && !this.agentMemory() && await this.suggestion.intercept(m.text, session, this.tasks?.conversationDelegation, controller.signal);
          if (!delegated && controller.signal.aborted) throw new Error('Send cancelled; your draft was kept.');
          if (!delegated) {
            if (sendSource?.send) await sendSource.send(m.text, m.images);
            else if (sendKey) await this.actions.adoptAndSend(sendKey, m.text, m.images, controller.signal);
            else throw new Error('No conversation selected.');
            if (sendKey) this.onSent?.(sendKey);
            // The offers were for the turn this message answers (#231).
            for (const k of this.cardKeys()) this.shortcuts?.offers.clear(k);
          }
          this.post({ type: 'sendResult', requestId: m.requestId ?? '', adopted: !delegated && sendSource?.kind === 'transcript' });
        } catch (error) {
          this.post({ type: 'sendResult', requestId: m.requestId ?? '', error: error instanceof Error ? error.message : String(error) });
        } finally { this.pendingSend = undefined; }
        return;
      }
      case 'interrupt':
        await source?.interrupt?.();
        return;
      // A live session's asks are answered through `SessionActions`, never
      // straight at its handle: the table row and every other client's
      // card answer the same ask, and the action is where "already answered" is
      // decided and told to the client that pressed (#132). A transcript's card
      // goes through it too, inside `TranscriptSource`.
      case 'decide': {
        if (source?.kind === 'runner') {
          if (key) this.cannotAnswer(await this.actions.decidePermission(key, m.decision, { expectedRequestId: m.requestId }));
          return;
        }
        const sent = await source?.decide?.(m.requestId, m.decision, m.message);
        if (sent === false) this.tooLate();
        return;
      }
      case 'answer':
        if (key) this.cannotAnswer(await this.actions.answerQuestion(key, m.requestId, m.answers));
        return;
      case 'plan':
        if (key) this.cannotAnswer(await this.actions.decidePlan(key, m.requestId, m.decision === 'approve', m.feedback));
        return;
      case 'setPermissionMode':
        await source?.setPermissionMode?.(m.mode);
        return;
      case 'setModel':
        await source?.setModel?.(m.model);
        return;
      case 'setEffort':
        await source?.setEffort?.(m.effort);
        return;
      case 'release':
        if (key) this.actions.release(key);
        return;
      case 'openInTab':
        if (key) this.actions.openInTab(key);
        return;
      case 'installHooks':
        this.actions.installHooks();
        return;
      case 'adopt':
      case 'resumeHere':
        // One action: adopting an idle session ends its process first, and an
        // ended one has nothing to end. `adopt` decides which it is.
        if (key) this.actions.adopt(key);
        return;
      case 'requestBlockText': {
        // Always answered, even with nothing: the pane has a button waiting on
        // this, and a silence would leave it saying "Loading…" for good.
        let text = source?.fullBlockText?.(m.id) ?? this.archiveText.get(m.id);
        const file = this.subagentFiles.get(m.id) ?? this.transcriptFile();
        try { if (text === undefined && m.toolUseId && file) text = (await archivedTool(file, m.toolUseId)).text; } catch { /* unavailable */ }
        if (this.source === source) this.post({ type: 'blockText', id: m.id, text });
        return;
      }
      case 'archive': {
        try {
          const file = this.transcriptFile();
          if (!file) throw new Error('No transcript is available yet.');
          const page = await archivePage(file, m.before, m.query?.slice(0, 300), false, m.beforeTime);
          if (this.source !== source) return;
          for (const [id, text] of page.overflow) rememberFullText(this.archiveText, id, text);
          this.post({ type: 'archive', requestId: m.requestId, blocks: page.blocks, more: page.more, query: m.query ?? '' });
        } catch (e) {
          if (this.source === source) this.post({ type: 'archive', requestId: m.requestId, blocks: [], more: false, query: m.query ?? '', error: String(e) });
        }
        return;
      }
      case 'subagent': {
        try {
          const file = this.transcriptFile();
          if (!file) throw new Error('No transcript is available yet.');
          const tool = await archivedTool(file, m.toolUseId);
          if (!tool.agentId) throw new Error('Subagent transcript is not linked yet. Try again after its result arrives.');
          const childFile = subagentPath(file, tool.agentId);
          const page = await archivePage(childFile, m.before, '', true);
          if (this.source !== source) return;
          for (const block of page.blocks) this.subagentFiles.set(block.id, childFile);
          for (const [id, text] of page.overflow) rememberFullText(this.archiveText, id, text);
          this.post({ type: 'subagent', id: m.id, blocks: page.blocks, more: page.more });
        } catch (e) {
          if (this.source === source) this.post({ type: 'subagent', id: m.id, blocks: [], more: false, error: String(e) });
        }
        return;
      }
      case 'dictate':
        await this.dictate(m.action);
        return;
      case 'dictateAudio':
        await this.transcribeUpload(m);
        return;
      case 'uploadChunk': {
        // A remote-control tab has no `POST /upload` (#200): its files come as chunks, staged as that route stages them.
        const { type: _type, ...chunk } = m;
        const ack: UploadAck = this.ui.stageUploadChunk
          ? await this.ui.stageUploadChunk(this.access.context.deviceId, this.session?.key ?? 'none', chunk)
          : { id: chunk.id, index: chunk.index, error: 'Uploads are not available here.' };
        this.post({ type: 'uploadAck', ...ack });
        return;
      }
      case 'openDiff':
        // No diff editor here means the card's own +/- block is all there is.
        // Saying so is better than a button that swallows the click.
        // No separate diff view yet. The card already renders the whole patch,
        // so this is a missing convenience rather than missing information.
        this.ui.dialogs.flash('Agent Wrangler: the card below shows the whole patch; a side-by-side view is not built yet.', 4000);
        return;
      case 'fileSuggest': {
        const cwd = this.session?.cwd;
        if (!cwd) return;
        const files = await this.files.suggest(cwd, m.query);
        // Discard if the pane moved on to another session while we listed.
        if (this.session?.cwd === cwd) this.post({ type: 'fileSuggestions', query: m.query, files });
        return;
      }
      case 'dropPaths':
        await this.dropPaths(m.paths);
        return;
      case 'openExternal':
        this.actions.openExternal(m.url);
        return;
      case 'openFile':
        this.actions.openFile(m.path);
        return;
      case 'runOffer':
        if (typeof m.offerId === 'string') await this.runOffer(m.offerId.slice(0, 32));
        return;
      case 'taskAction':
        await this.runTaskAction(m.missionId, m.action, typeof m.taskId === 'string' ? m.taskId : undefined);
        return;
      case 'proposalDecision':
        await this.decideProposal(m.missionId, m.decision);
        return;
      case 'delegationAction':
        await this.delegationAction(m.missionId, m.action);
        return;
      case 'agentMemory': {
        if (typeof m.requestId !== 'string') return;
        const result = typeof m.agentId === 'string' && this.agents ? this.agents.memory(m.agentId, m.op) : { error: 'Agents are not available.' };
        this.post({ type: 'agentMemoryResult', requestId: m.requestId, ...(result.error ? { error: result.error } : {}) });
        return;
      }
      case 'agentWake':
        // The header is re-sent when what it says changes.
        if (typeof m.agentId === 'string' && (WAKE_OPS as readonly string[]).includes(m.op)) this.agents?.wake?.(m.agentId, m.op);
        return;
      case 'openAttempt':
        // The same path a row click takes, so an attempt opens here rather
        // than anywhere else — a task's history must never cost a window.
        this.show(m.sessionKey);
        return;
    }
  }

  /**
   * A button on the task strip.
   *
   * Failures are shown rather than swallowed: these are the actions that end a
   * session or throw a worktree away, and "nothing happened" is the one
   * response that leaves the user unable to tell whether it worked. The strip
   * is re-pushed either way, because a refused action still proves what the
   * task's state actually is.
   */
  private async runTaskAction(missionId: string, action: TaskViewAction, taskId?: string): Promise<void> {
    if (!this.tasks) return;
    try {
      await this.tasks.run(missionId, action, taskId);
    } catch (error) {
      this.ui.dialogs.error(`Agent Wrangler: ${(error as Error).message ?? String(error)}`);
    }
    this.pushTask();
  }

  /**
   * Files dropped on the composer, resolved into what the message will carry.
   *
   * An image is attached as an image — the same thing a paste does, and the
   * only way to send one the model can look at without a tool call. Everything
   * else is referred to by path, which is what dropping a file into the TUI
   * writes, and is the cheaper half of the bargain: Claude reads the ones it
   * actually needs rather than the whole of a dropped folder arriving in the
   * prompt.
   */
  private async dropPaths(paths: string[]): Promise<void> {
    const cwd = this.session?.cwd ?? '';
    const mentions: string[] = [];
    const images: ImageAttachment[] = [];
    const notes: string[] = [];

    const wanted = [...new Set(paths.filter((p) => p !== ''))];
    if (wanted.length > MAX_DROPPED_PATHS) {
      notes.push(`Only the first ${MAX_DROPPED_PATHS} of ${wanted.length} dropped files were taken.`);
      wanted.length = MAX_DROPPED_PATHS;
    }

    // A paired device is remote: what it names is on its machine, not here.
    const remote = this.access.context.deviceId !== undefined;
    for (const file of wanted) {
      const name = path.basename(file);
      if (remote && !(path.isAbsolute(file) && this.ui.allowRemotePath?.(file))) {
        notes.push(`Could not use ${name}: it is not on the host. Attach it with the paperclip to upload it.`);
        continue;
      }
      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(file);
      } catch {
        notes.push(`Could not read ${name}.`);
        continue;
      }
      const media = stat.isFile() ? imageMediaType(file) : undefined;
      if (media === undefined) {
        mentions.push(mentionForPath(cwd, file));
        continue;
      }
      // Too big to attach is not too big to talk about: the path still goes in,
      // and Claude's own Read opens it from disk if it needs to.
      if (stat.size > MAX_IMAGE_BYTES) {
        notes.push(`${name} is over ${Math.floor(MAX_IMAGE_BYTES / 1024 / 1024)} MB — sent as a path, not an image.`);
        mentions.push(mentionForPath(cwd, file));
        continue;
      }
      try {
        images.push({ mediaType: media, data: (await fs.readFile(file)).toString('base64') });
      } catch {
        notes.push(`Could not read ${name}.`);
      }
    }

    if (mentions.length === 0 && images.length === 0 && notes.length === 0) return;
    this.post({ type: 'dropped', mentions, images, notes });
  }

  private tooLate(): void {
    this.ui.dialogs.flash('Agent Wrangler: that prompt has already been answered.', 4000);
  }

  /** `SessionActions` has already said "already answered"; only a refusal it does not report is left to say. */
  private cannotAnswer(outcome: PermissionDecisionOutcome): void {
    if (outcome === 'unsupported') this.ui.dialogs.flash('Agent Wrangler: that prompt cannot be answered from here.', 4000);
  }

  /**
   * Drive the microphone. Every path ends by telling the webview what state it
   * is in, because the button cannot un-stick itself: it went red on a click
   * and only a message from here turns it back.
   *
   * The recorder is shared by every pane, so each host only stops or cancels a
   * recording it started itself — Escape in one pane must not throw away what
   * is being dictated into another.
   */
  private async dictate(action: 'start' | 'stop' | 'cancel'): Promise<void> {
    if (action === 'cancel') {
      this.cancelDictation();
      this.post({ type: 'dictation', state: 'idle' });
      return;
    }

    if (action === 'start') {
      try {
        const began = this.dictation.start({
          preview: (p) => {
            if (this.ownsDictation) this.post({ type: 'dictationPreview', ...p });
          },
          ended: (reason) => {
            if (!this.ownsDictation) return;
            if (reason.kind === 'limit') {
              void this.finishDictation('Recording reached its five-minute limit and stopped.');
              return;
            }
            this.ownsDictation = false;
            this.post({ type: 'dictation', state: 'idle', message: reason.message });
          },
        });
        this.ownsDictation = began;
        this.post(
          began
            ? { type: 'dictation', state: 'recording', livePreview: this.dictation.previewing }
            : { type: 'dictation', state: 'idle', message: 'Already recording in another conversation.' },
        );
      } catch (e) {
        this.post({ type: 'dictation', state: 'idle', message: 'Dictation is not set up.' });
        if (e instanceof DictationSetupError) await this.ui.offerDictationSetup(e);
        else this.ui.dialogs.error(`Agent Wrangler: dictation failed — ${(e as Error).message}`);
      }
      return;
    }

    if (!this.ownsDictation) {
      // A stop racing a start that failed, or a pane reloaded mid-recording.
      this.post({ type: 'dictation', state: 'idle' });
      return;
    }
    await this.finishDictation();
  }

  /** Close the microphone and hand the webview the final text. Never sends it. */
  private async finishDictation(notice?: string): Promise<void> {
    // The limit and a click can arrive together; only one of them finishes.
    if (this.dictation.current !== 'recording') return;
    this.post({ type: 'dictation', state: 'transcribing' });
    try {
      const text = await this.dictation.stop();
      this.post({ type: 'dictation', state: 'idle', text, notice });
    } catch (e) {
      this.post({ type: 'dictation', state: 'idle', message: `Could not transcribe: ${(e as Error).message}` });
    } finally {
      this.ownsDictation = false;
    }
  }

  /**
   * Transcribe a recording the page made itself and sent as a message (#185): the path a
   * remote-control tab takes, since it cannot reach `POST /dictation`. Answers with a
   * `dictation` message; never sends anything to the agent.
   */
  private async transcribeUpload(m: Extract<ConversationToHost, { type: 'dictateAudio' }>): Promise<void> {
    const problem = dictationUploadProblem(m);
    if (problem) {
      this.post({ type: 'dictation', state: 'idle', message: problem });
      return;
    }
    if (this.uploadBusy) {
      this.post({ type: 'dictation', state: 'idle', message: 'Another recording is being transcribed. Try again in a moment.' });
      return;
    }
    this.uploadBusy = true;
    try {
      const text = await this.dictation.transcribeAudio(Buffer.from(m.data, 'base64'), audioExtension(m.mime)!);
      this.post({ type: 'dictation', state: 'idle', text });
    } catch (e) {
      this.post({ type: 'dictation', state: 'idle', message: `Could not transcribe: ${(e as Error).message}` });
      if (e instanceof DictationSetupError) await this.ui.offerDictationSetup(e);
    } finally {
      this.uploadBusy = false;
    }
  }

  /** Throw away a recording this pane started, if there is one. Harmless otherwise. */
  private cancelDictation(): void {
    if (!this.ownsDictation) return;
    this.ownsDictation = false;
    this.dictation.cancel();
  }
}

/**
 * The row for a live session the store has not registered yet. A Claude
 * runner has no transcript until the first prompt, and the dashboard hides
 * sessions that have none. The nickname is looked up rather than read off a
 * store entry for the same reason: there is no entry to read it from, and a
 * renamed session being adopted here should not briefly go back to its old name.
 * A handle that can describe itself (Codex) does.
 */
function liveSessionRow(handle: SessionHandle, store: SessionStore): AgentSession {
  if (handle.liveSession) return handle.liveSession;
  const id = handle.sessionId ?? 'pending';
  const key = `${handle.provider}:${id.toLowerCase()}`;
  // A host link that is down says nothing about the conversation (status
  // contract §7): keep the last status the store had, marked unknown, and
  // never read it as Waiting or Possibly stuck.
  const linkDown = handle.lifecycle === 'connecting' || handle.lifecycle === 'unreachable';
  const status: SessionStatus =
    linkDown
      ? (store.get(key)?.status ?? 'busy')
      : handle.lifecycle === 'running'
        ? 'busy'
        : handle.lifecycle === 'ended' || handle.lifecycle === 'ending'
          ? 'ended'
          : handle.lifecycle === 'error'
            ? 'stuck'
            : 'waiting';
  return {
    provider: handle.provider,
    sessionId: id,
    key,
    title: path.basename(handle.cwd) || 'New conversation',
    nickname: store.nicknameOf(key),
    cwd: handle.cwd,
    projectName: projectNameFor(handle.cwd),
    status,
    ...(linkDown ? { statusUncertain: handle.lifecycle === 'connecting' ? 'reconnecting' : 'host not responding' } : {}),
    lastActivityAt: Date.now(),
    startedAt: handle.startedAt,
  };
}

/**
 * One sentence saying why the composer is disabled, or nothing when the reason
 * is already on screen.
 *
 * An ended session says so twice over — the header pill reads "Ended" and the
 * button next to this note reads "Resume here" — so spelling it out a third
 * time is just noise on the state the pane sits in most often. An error is
 * different: nothing else reports it, so it keeps its sentence.
 */
function readOnlyReason(
  session: AgentSession,
  runner: SessionHandle | undefined,
  canAdoptCodex = false,
): string | undefined {
  if (runner) {
    if (runner.lifecycle === 'error') return 'This session stopped with an error.';
    // A hosted session keeps running while the link is down; only typing waits.
    if (runner.lifecycle === 'connecting') return 'Reconnecting to the background process running this session…';
    if (runner.lifecycle === 'unreachable') {
      return 'The background process running this session is not responding. Close the session to stop it; the conversation is kept and can be resumed.';
    }
    return undefined;
  }
  if (canAdoptCodex) return 'Take over this Codex conversation to type here.';
  if (session.status === 'ended') return undefined;
  return 'This session is not currently available for typing here.';
}

/**
 * What a conversation message asks to do, for `authorize`. `key` is the
 * session the pane is showing: most messages act on it without naming it.
 * Exhaustive, like `dashboardRequest`: a new message type does not compile
 * until it is classified here.
 */
export function conversationRequest(m: ConversationToHost, key: string | undefined): AccessRequest {
  const mission = (id: unknown) => (typeof id === 'string' ? { kind: 'mission' as const, id } : undefined);
  switch (m.type) {
    case 'ready':
    case 'requestBlockText':
    case 'archive':
    case 'subagent':
    case 'fileSuggest':
    case 'dropPaths':
      return { action: 'view.read', resource: sessionRef(key) };
    case 'openInTab':
      return { action: 'session.open', resource: sessionRef(key) };
    case 'openAttempt':
      return { action: 'session.open', resource: sessionRef(m.sessionKey) };
    case 'openDiff':
    case 'openExternal':
    case 'openFile':
      return { action: 'host.open' };
    case 'dictate':
    case 'dictateAudio':
      return { action: 'dictation.use' };
    case 'uploadChunk':
      return { action: 'file.upload', resource: { kind: 'file', id: String(m.id).slice(0, 64), size: m.size } };
    case 'send': {
      // The first message to a durable agent starts its session (#179).
      const agentId = agentIdOfDraftKey(m.sessionKey ?? key ?? '');
      if (agentId !== undefined) return { action: 'session.start', resource: { kind: 'agent', id: agentId } };
      return { action: 'session.send', resource: sessionRef(m.sessionKey ?? key) };
    }
    case 'cancelSend':
      return { action: 'session.send', resource: sessionRef(key) };
    case 'interrupt':
      return { action: 'session.interrupt', resource: sessionRef(key) };
    case 'decide':
    case 'answer':
    case 'plan':
      return { action: 'session.decide', resource: sessionRef(key) };
    case 'setPermissionMode':
    case 'setModel':
    case 'setEffort':
      return { action: 'session.configure', resource: sessionRef(key) };
    case 'adopt':
    case 'resumeHere':
      return { action: 'session.adopt', resource: sessionRef(key) };
    case 'runOffer':
      return { action: 'session.offerRun', resource: sessionRef(key) };
    case 'release':
      return { action: 'session.release', resource: sessionRef(key) };
    case 'installHooks':
      return { action: 'hooks.install' };
    case 'delegationOfferDecision':
      return { action: 'task.delegate', resource: sessionRef(key) };
    case 'taskAction':
    case 'proposalDecision':
      return { action: 'task.act', resource: mission(m.missionId) };
    case 'delegationAction':
      return { action: 'task.delegate', resource: mission(m.missionId) };
    // Approving the agent's proposal is the user's write to the agent's record, like any other.
    case 'agentMemory':
    case 'agentWake':
      return { action: 'agent.write', resource: typeof m.agentId === 'string' && m.agentId ? { kind: 'agent', id: m.agentId } : undefined };
    default: {
      // See `dashboardRequest`: unreachable when typed, a mutation when made up.
      const unknown: never = m;
      void unknown;
      return { action: 'settings.write' };
    }
  }
}
