import type { ArchiveService } from '../core/archive';
import type { ColumnPrefsService } from '../core/columnPrefs';
import { readInboxSettings } from '../core/config';
import type { Disposable } from '../core/events';
import type { PauseService } from '../core/pauseService';
import type { SessionStore } from '../core/sessionStore';
import { withHostedPermission, type HostedPermission } from '../core/sessionView';
import type { CapabilityCatalog } from '../core/capabilityCatalog';
import type { HostDialogs, HostSettings } from '../host/hostServices';
import type { DashboardAction, DashboardToHost, HostToDashboard, SubagentStep } from '../shared/messages';
import { archivePage, subagentPath } from '../claude/conversationArchive';
import { subagentSteps } from '../claude/subagentSteps';
import { transcriptPathFor } from '../claude/transcriptHistory';
import { sessionRef, type AccessRequest, type ActionName, type BoundAccess, type ResourceRef } from '../core/access';
import { currentRequest, runInRequest } from '../core/requestScope';
import type { TaskBadge } from '../shared/orchestration/taskView';
import type { MissionOp, MissionsSnapshot } from '../shared/orchestration/missionView';
import { parseDecision, type RoutingProposalDecision } from '../shared/orchestration/proposalsView';
import { parseRef, parseSelection, type AnalyticsRef, type AnalyticsSelection, type AnalyticsView } from '../shared/orchestration/analyticsView';
import { displayTitle, GLOBAL_PROJECT_DIR, type AgentSession, type HookHealth, type ProjectDTO } from '../shared/model';
import { checkoutRootFor } from '../core/checkout';
import { occupantsOf, occupiesCheckout, sharedCheckouts, type CheckoutEntry } from '../core/sharedCheckout';
import type { QuestionView } from '../shared/conversation';
import { clientReadBy, snoozeUntilFor } from '../shared/readState';
import type { UsageState } from '../shared/usage';
import type { AttentionClient } from '../shared/attention';
import { validMuteMs } from '../shared/notifyPolicy';
import { clientOf } from '../core/telemetry/attentionRecorder';
import type { SessionActions } from './actions';
import type { AgentDirectory } from './agentDirectory';
import type { JobDirectory } from './jobDirectory';
import type { PaneChannel } from './paneChannel';
import { openTargetFor } from './openTarget';

/**
 * Where the banner's facts come from — the Claude provider, in practice. Kept
 * as an interface so the dashboard never imports provider internals.
 */
function muteView(until: number | undefined): { until?: number } {
  return until !== undefined ? { until } : {};
}

/** The notification policy's mute (#211), as the toolbar needs it. */
export interface NotifyMuteSource {
  mutedUntil(): number | undefined;
  /** `ms` 0 unmutes. `client` is who did it, for the `notify.muted` record. */
  mute(ms: number, client?: AttentionClient): void;
  onDidChange(listener: () => void): Disposable;
}

export interface HookHealthSource {
  readonly hookHealth: HookHealth | undefined;
  onDidChangeHookHealth(listener: () => void): Disposable;
}

/** Where the usage cards' numbers come from — `UsageService`, behind an interface for the same reason. */
export interface UsageSource {
  readonly usage: UsageState;
  readonly enabled: boolean;
  onDidChange(listener: () => void): Disposable;
  /** Plain: a cached read within the interval will do. `force`: the user asked, go to Claude. */
  refresh(opts?: { force?: boolean }): Promise<void>;
}

/**
 * The dashboard's behavior, independent of the window holding it. The HTML,
 * snapshot pushes and message handling live here; the shell owns only a
 * lifetime.
 */
/** Just enough of `RunnerService` for the dashboard: "are we running this one?" */
export interface RunnerOwnership {
  owns(sessionId: string | undefined): boolean;
  wasRunning?(sessionId: string): boolean;
  pendingQuestion?(sessionId: string | undefined): { requestId: string; questions: QuestionView[] } | undefined;
  answer?(sessionId: string | undefined, requestId: string, answers: Record<string, string>): Promise<boolean>;
  /**
   * The plan a runner-owned session is parked on, and how to settle it. Not
   * consumed by the dashboard yet — the conversation pane is still the only
   * place a plan is read and approved — but declared here because this is the
   * interface `createApp` builds its one runner facade against, and the remote
   * layer answers plans through the same object.
   */
  pendingPlan?(sessionId: string | undefined): { requestId: string; plan: string; more?: number } | undefined;
  decidePlan?(sessionId: string | undefined, requestId: string, approve: boolean, feedback?: string): Promise<boolean>;
  /** The permission a session host holds for this session: the row's Allow/Deny answer it. */
  pendingPermission?(sessionId: string | undefined): HostedPermission | undefined;
  /** A classified rate-limit stoppage this runner-owned session currently reports, if any (#75). */
  rateLimit?(sessionId: string | undefined): AgentSession['rateLimit'];
  onDidChange(listener: () => void): Disposable;
}

/**
 * The launcher's folder list, behind an interface for the same reason as the
 * others: the dashboard must not know that it comes from `~/.claude.json`.
 */
export interface ProjectSource {
  readonly value: ProjectDTO[];
  refresh(opts?: { force?: boolean }): Promise<ProjectDTO[]>;
  /** Keep offering a folder the config has never heard of (one just browsed to). */
  add(dir: string): void;
  /** Stop offering a folder. Persisted, since the next scan would otherwise find it again. */
  remove(dir: string): void;
  /** Star or un-star a folder, which pins it to the top. Persisted. */
  setFavourite(dir: string, favourite: boolean): void;
  onDidChange(listener: () => void): Disposable;
}

/**
 * The task chips on a row (#34), behind an interface for the same reason as
 * everything else here: the dashboard must not know that orchestration exists
 * as a subsystem, only that some sessions have chips.
 *
 * Absent entirely while orchestration is off — which is the default — and then
 * no row carries a task and nothing about the snapshot changes.
 */
export interface TaskBadgeSource {
  /** Every session key that is running (or ran) a task attempt, with its chips. */
  badges(): Map<string, TaskBadge>;
  onDidChange(listener: () => void): Disposable;
}

/**
 * The Missions view (#43), behind an interface for the same reason as the
 * others: the dashboard draws what it is given and forwards clicks. Absent
 * while orchestration is off, and then there is no Missions tab.
 */
export interface MissionSource {
  snapshot(): MissionsSnapshot;
  /** Run a Missions view action. Rejects with a message the user should read. */
  run(missionId: string, op: MissionOp, provider: 'claude' | 'codex'): Promise<void>;
  /** Write a new mission for `cwd`'s repository; resolves with its id once it is in review, or undefined if the user backed out. */
  create(cwd: string): Promise<string | undefined>;
  onDidChange(listener: () => void): Disposable;
  /** Something outside the view (a notice, the Tasks menu) wants a mission shown. */
  onDidRequestShow?(listener: (missionId?: string) => void): Disposable;
}

/**
 * The Analytics view (#49), behind an interface for the same reason as the
 * others: the dashboard forwards the pane's selection and clicks, and posts
 * back what `analyticsView.ts` made of the telemetry. It reads; nothing here
 * writes a record.
 */
export interface AnalyticsSource {
  view(selection: AnalyticsSelection): AnalyticsView;
  /** Open this item's breakdown and evidence in the conversation pane. */
  showDetail(selection: AnalyticsSelection, ref: AnalyticsRef): void;
  /**
   * A person's decision on a routing proposal or an accepted rule (#52). The
   * only write the view makes, and only ever from a click. Accepting a
   * proposal the corpus veto refuses does nothing.
   */
  decideProposal(id: string, decision: RoutingProposalDecision): void;
  /** The telemetry grew: a view on screen is stale. */
  onDidChange(listener: () => void): Disposable;
}

/** Starting a conversation is the extension's job, not the dashboard's; it only asks. */
export interface ConversationLauncher {
  newConversation(cwd: string, provider?: 'claude' | 'codex'): Promise<unknown>;
  /** Run the folder dialog. `undefined` = cancelled, and the dropdown keeps what it had. */
  browseForProject(): Promise<string | undefined>;
  /** "Run as task" and the running tasks (#33). Absent while orchestration is off, and then there is no Tasks button. */
  taskMenu?(cwd: string, provider: 'claude' | 'codex'): Promise<void>;
}

export class DashboardHost {
  private subs: { dispose(): void }[] = [];

  constructor(
    private webview: PaneChannel,
    private store: SessionStore,
    private archive: ArchiveService,
    private actions: SessionActions,
    private health: HookHealthSource,
    private usage: UsageSource,
    private codexUsage: UsageSource,
    private columns: ColumnPrefsService,
    private runners: RunnerOwnership,
    private projects: ProjectSource,
    private launcher: ConversationLauncher,
    private pause: PauseService,
    private settings: HostSettings,
    private dialogs: HostDialogs,
    private models: Pick<CapabilityCatalog, 'value' | 'onDidChange'>,
    /** Who this pane's messages act as, and the gate they pass (#123). */
    private access: BoundAccess,
    private tasks?: TaskBadgeSource,
    private missions?: MissionSource,
    private analytics?: AnalyticsSource,
    /** Durable agents (#179). */
    private agents?: AgentDirectory,
    /** Scheduled jobs (#166). */
    private jobs?: JobDirectory,
    /** The notification policy's mute (#211): the toolbar's bell. */
    private notices?: NotifyMuteSource,
  ) {
    if (notices) this.subs.push(notices.onDidChange(() => void this.pushSnapshot()));
    this.subs.push(
      webview.onDidReceiveMessage((m: DashboardToHost) => this.onMessage(m)),
      this.store.onDidUpdate(() => this.pushSnapshot()),
      // The launcher's two dropdowns are settings, so a change from anywhere —
      // the Preferences window, the menu, the other dashboard —
      // has to reach them or they show a default that is no longer the default.
      this.models.onDidChange(() => void this.pushSnapshot()),
      this.settings.onDidChange((affects) => {
        if (
          affects('runner.model') || affects('runner.effort') || affects('runner.provider') ||
          affects('codexRunner.model') || affects('codexRunner.effort')
        ) void this.pushSnapshot();
        // The Discord button is a view onto two settings, either of which can be
        // changed from the Preferences window or the other dashboard.
        if (affects('remote.enabled') || affects('remote.notificationsEnabled')) void this.pushSnapshot();
        // The Inbox's grouping and the default route read these (#205).
        if (affects('inbox.enabled') || affects('inbox.parkAfterMinutes')) void this.pushSnapshot();
      }),
      this.archive.onDidChange(() => this.pushSnapshot()),
      // The store only fires on material session changes, so an install that
      // changes nothing about any session still has to reach the banner.
      this.health.onDidChangeHookHealth(() => this.pushSnapshot()),
      this.usage.onDidChange(() => this.pushSnapshot()),
      this.codexUsage.onDidChange(() => this.pushSnapshot()),
      // Columns are shared across dashboards: a drag in the editor tab reaches
      // the docked one, and neither is the owner of the layout.
      this.columns.onDidChange(() => this.pushSnapshot()),
      // Taking a session over (or handing it back) changes what its row says
      // without changing anything the store tracks.
      this.runners.onDidChange(() => this.pushSnapshot()),
      // A folder removed from one dashboard's dropdown is removed from both.
      this.projects.onDidChange(() => this.pushSnapshot()),
      // Pausing is machine-wide and its record is global state, so a pause from
      // any window has to reach every dashboard's rows and its bar button.
      this.pause.onDidChange(() => this.pushSnapshot()),
    );
    // A task starting, finishing or being retried changes what its session's
    // row says without the store moving at all.
    if (this.tasks) this.subs.push(this.tasks.onDidChange(() => this.pushSnapshot()));
    if (this.missions) {
      // Overlapping snapshots are cheap: only the newest one is posted (`snapshotSeq`).
      this.subs.push(this.missions.onDidChange(() => this.pushSnapshot()));
      const show = this.missions.onDidRequestShow?.((missionId) => void this.webview.postMessage({ type: 'showMissions', missionId } satisfies HostToDashboard));
      if (show) this.subs.push(show);
    }
    // An agent created, edited or linked to a new conversation changes its card and its session's row.
    if (this.agents) this.subs.push(this.agents.onDidChange(() => this.pushSnapshot()));
    // A job saved, turned on or off, or a run recorded.
    if (this.jobs) this.subs.push(this.jobs.onDidChange(() => this.pushSnapshot()));
    // Only a pane showing Analytics has asked; the others are not sent a view they would discard.
    if (this.analytics) this.subs.push(this.analytics.onDidChange(() => this.pushAnalyticsSoon()));
  }

  /** The Analytics selection the pane last sent; absent until it shows the view. */
  private analyticsSelection?: AnalyticsSelection;
  private analyticsTimer?: ReturnType<typeof setTimeout>;

  private pushAnalytics(): void {
    if (!this.analytics || !this.analyticsSelection) return;
    void this.webview.postMessage({ type: 'analytics', view: this.analytics.view(this.analyticsSelection) } satisfies HostToDashboard);
  }

  /** Records arrive in bursts (an attempt's end writes several): one recompute per burst. */
  private pushAnalyticsSoon(): void {
    if (!this.analyticsSelection || this.analyticsTimer) return;
    this.analyticsTimer = setTimeout(() => {
      this.analyticsTimer = undefined;
      this.pushAnalytics();
    }, 500);
  }

  dispose(): void {
    if (this.analyticsTimer) clearTimeout(this.analyticsTimer);
    for (const s of this.subs) s.dispose();
    this.subs = [];
  }

  /**
   * Write one setting and say so if it fails. The snapshot is re-pushed on the
   * way out either way: on success the settings change event brings the new
   * value, and on failure the dropdown has to be put back to what is actually
   * stored rather than left showing a choice that did not take.
   */
  private async writeSetting(key: string, value: string): Promise<void> {
    try {
      await this.settings.update(key, value);
    } catch (error) {
      this.dialogs.error(`Could not change ${key}: ${String(error)}`);
      void this.pushSnapshot();
    }
  }

  /** Snapshots are built asynchronously and can overlap; only the newest lands. */
  private snapshotSeq = 0;

  private pushSnapshot(): void {
    void this.pushSnapshotAsync();
  }

  private async pushSnapshotAsync(): Promise<void> {
    const seq = ++this.snapshotSeq;
    const raw = this.store.sessions;
    const livePids = raw
      .filter((s) => s.provider === 'claude' && s.status !== 'ended' && s.pid !== undefined)
      .map((s) => s.pid as number);
    // Both ask the OS about the same pids and neither depends on the other:
    // where each process lives, and which of them are stopped.
    await this.pause.refresh(livePids);
    if (seq !== this.snapshotSeq) return; // superseded while we waited

    const decorated = raw.map((row) => {
      const s = withHostedPermission(row, this.runners.pendingPermission?.(row.sessionId));
      // Ask the runner first: its child processes are descendants of this
      // extension host, so the process table would call them panel sessions.
      const runnerOwned = this.runners.owns(s.sessionId);
      const pendingQuestion = this.runners.pendingQuestion?.(s.sessionId);
      const rateLimit = this.runners.rateLimit?.(s.sessionId) ?? s.rateLimit;
      return {
        ...s,
        archived: this.archive.isArchived(s.key),
        paused: this.pause.isPaused(s.pid) || undefined,
        runnerOwned: runnerOwned || undefined,
        pendingQuestion,
        rateLimit,
        // Only while nothing else runs it: a session a terminal picked back up
        // is not interrupted. A Codex row reads its status from the rollout, so
        // a cut-off thread shows as idle (waiting/done), not ended.
        interrupted:
          ((s.status === 'ended' || (s.provider === 'codex' && (s.status === 'waiting' || s.status === 'done'))) &&
            this.runners.wasRunning?.(s.sessionId)) ||
          undefined,
        openTarget: openTargetFor(),
      };
    });
    // Two live agents in one checkout share an index and a working tree. Worked
    // out here, after `runnerOwned`, because that is what makes a Codex thread live.
    const occupants: CheckoutEntry[] = decorated.filter(occupiesCheckout).map((s) => ({
      key: s.key,
      root: s.worktreePath ?? checkoutRootFor(s.cwd),
      label: displayTitle(s),
    }));
    const shared = sharedCheckouts(occupants);
    // Orchestration's chips, joined on the session key. Built once per snapshot
    // rather than per row: the map is over every attempt of every active
    // mission, and a table of forty rows must not walk it forty times.
    const badges = this.tasks?.badges();
    const sessions = decorated.map((s) => {
      const hit = shared.get(s.key);
      const task = badges?.get(s.key);
      const durableAgent = this.agents?.ownerOf(s.provider, s.sessionId);
      // A child conversation (#198) nests under its agent's current conversation, found by the agent's stable id.
      const childOf = durableAgent ? undefined : this.agents?.childOf?.(s.provider, s.sessionId);
      if (!hit && !task && !durableAgent && !childOf) return s;
      return { ...s, sharedCheckout: hit ?? s.sharedCheckout, task, ...(durableAgent ? { durableAgent } : {}), ...(childOf ? { childOf } : {}) };
    });
    const projects = this.projects.value.map((p) => {
      if (p.dir === GLOBAL_PROJECT_DIR) return p;
      const occupiedBy = occupantsOf(checkoutRootFor(p.dir), occupants);
      return occupiedBy.length > 0 ? { ...p, occupiedBy } : p;
    });
    const msg: HostToDashboard = {
      type: 'snapshot',
      sessions,
      nowMs: Date.now(),
      hooks: this.health.hookHealth,
      usage: this.usage.enabled ? this.usage.usage : undefined,
      codexUsage: this.codexUsage.enabled ? this.codexUsage.usage : undefined,
      columns: this.columns.value,
      discord: {
        configured: this.settings.get('remote.enabled', false),
        on: this.settings.get('remote.notificationsEnabled', true),
      },
      ...(this.notices ? { notifyMute: muteView(this.notices.mutedUntil()) } : {}),
      launcher: {
        tasks: this.launcher.taskMenu !== undefined,
        models: this.models.value,
        provider: this.settings.get<'anthropic' | 'openai'>('runner.provider', 'anthropic'),
        anthropic: {
          model: this.settings.get<string>('runner.model', ''),
          effort: this.settings.get<string>('runner.effort', ''),
        },
        openai: {
          model: this.settings.get<string>('codexRunner.model', ''),
          effort: this.settings.get<string>('codexRunner.effort', ''),
        },
      },
      projects: projects.length > 0 ? projects : undefined,
      missions: this.missions?.snapshot(),
      agents: this.agents?.views(),
      jobs: this.jobs?.views(),
      inbox: readInboxSettings(this.settings),
    };
    void this.webview.postMessage(msg);
  }

  /** A Missions view click. A refusal comes back beside the mission it was about. */
  private async runMission(missionId: string, op: MissionOp, provider: 'claude' | 'codex', requestId?: string): Promise<void> {
    if (!this.missions) return;
    try {
      await this.missions.run(missionId, op, provider);
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      void this.webview.postMessage({ type: 'missionError', missionId, text, ...(requestId ? { requestId } : {}) } satisfies HostToDashboard);
    }
    await this.pushSnapshotAsync().catch(() => undefined);
    // After the snapshot: the pane drops its own pending state once the host's state shows the outcome.
    if (requestId) void this.webview.postMessage({ type: 'missionAck', missionId, requestId } satisfies HostToDashboard);
  }

  private async newMission(cwd: string): Promise<void> {
    if (!this.missions) return;
    try {
      const id = await this.missions.create(cwd);
      if (id) void this.webview.postMessage({ type: 'showMissions', missionId: id } satisfies HostToDashboard);
    } catch (error) {
      this.dialogs.error(`Agent Wrangler: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.pushSnapshot();
  }

  /**
   * Every message is one request: classified, authorised (and audited when it
   * mutates) here, before anything it asks for runs. Nothing below this line
   * may act on a message that has not passed.
   */
  private onMessage(m: DashboardToHost): void {
    const req = dashboardRequest(m);
    if (!this.access.gate.admit(this.access.context, req.action, req.resource)) {
      // A refused agent change is still answered, so the view does not wait on it for good.
      if (m.type === 'saveAgent' && typeof m.requestId === 'string') void this.webview.postMessage({ type: 'agentSaved', requestId: m.requestId, error: 'Not permitted.' } satisfies HostToDashboard);
      if (m.type === 'agentMemory' || m.type === 'agentMakeCurrent' || m.type === 'assignSession') this.agentResult(m.requestId, { error: 'Not permitted.' });
      if (m.type === 'saveJob' || m.type === 'jobEnable' || m.type === 'runJob') this.jobResult(m.requestId, { error: 'Not permitted.' });
      if (m.type === 'previewJob' && typeof m.requestId === 'string' && typeof m.id === 'string') {
        void this.webview.postMessage({ type: 'jobPreview', requestId: m.requestId, id: m.id, error: 'Not permitted.' } satisfies HostToDashboard);
      }
      return;
    }
    // As this pane's client: the prompts, toasts and navigation it causes go
    // back to it, however many awaits later (#126, `requestScope.ts`).
    runInRequest(this.access.context, () => this.dispatch(m));
  }

  private dispatch(m: DashboardToHost): void {
    switch (m.type) {
      case 'ready':
        this.pushSnapshot();
        // A dashboard just opened wants today's numbers, not last minute's.
        void this.usage.refresh();
        void this.codexUsage.refresh();
        // And a launcher with no folders in it is not a launcher.
        void this.refreshProjects();
        break;
      case 'rowClick':
        this.actions.smartOpen(m.key);
        break;
      case 'subagentProgress':
        void this.sendSubagentProgress(m.key, m.agentId);
        break;
      case 'action':
        if (m.action === 'openInTab') this.actions.openInTab(m.key);
        else if (m.action === 'rename') this.actions.rename(m.key);
        else if (m.action === 'resume') this.actions.resume(m.key);
        // Adopting an ended session is resuming it here; `adopt` refuses a
        // session something else is running, so nothing ends up with two owners.
        else if (m.action === 'resumeHere') this.actions.adopt(m.key);
        else if (m.action === 'archive') {
          this.archive.toggle(m.key);
        }
        else if (m.action === 'copyId') this.actions.copyId(m.key);
        else if (m.action === 'close') this.actions.closeSession(m.key);
        // The row's × button. Same close, minus the modal on a session that is
        // not mid-turn: the gesture is meant to cost one click. `dismissHide`
        // is the Project tab's version — that tab has no Ended section to drop
        // the row into, so it archives too, but only once the close has really
        // happened: a declined confirm must not hide a running agent. The
        // table has already moved the row; `dismissResult` tells it whether
        // to put it back.
        else if (m.action === 'dismiss' || m.action === 'dismissHide') {
          const hide = m.action === 'dismissHide';
          const key = m.key;
          void this.actions
            .closeSession(key, { confirmOnlyIfWorking: true })
            .catch((error: unknown) => {
              this.dialogs.error(`Agent Wrangler: could not close the session: ${error instanceof Error ? error.message : String(error)}`);
              return false;
            })
            .then((closed) => {
              if (closed && hide) this.archive.set(key, true);
              void this.webview.postMessage({ type: 'dismissResult', key, ok: closed } satisfies HostToDashboard);
            });
        }
        else if (m.action === 'pause') this.actions.pauseSession(m.key, true);
        else if (m.action === 'unpause') this.actions.pauseSession(m.key, false);
        else if (m.action === 'allow' || m.action === 'deny' || m.action === 'always') {
          // The id the card was drawn from, so an answer cannot land on the
          // prompt that replaced the one the button was offered for.
          void this.actions.decidePermission(m.key, m.action, { expectedRequestId: m.requestId });
        }
        // Read state (#203). The store fires on the change, which pushes it to every client.
        else if (m.action === 'markReviewed') this.actions.markReviewed(m.key, clientReadBy(m.by));
        else if (m.action === 'markUnread') this.actions.markUnread(m.key, clientReadBy(m.by));
        else if (m.action === 'snooze') {
          const until = m.until === undefined ? snoozeUntilFor('1h', Date.now()) : m.until;
          this.actions.snooze(m.key, until, clientReadBy(m.by));
        }
        // Parking (#210): a view state in the daemon, so every client sees it.
        else if (m.action === 'park') this.actions.park(m.key, clientReadBy(m.by));
        else if (m.action === 'unpark') this.actions.unpark(m.key, clientReadBy(m.by));
        break;
      case 'answerQuestion':
        void this.answerQuestion(m.key, m.requestId, m.answers);
        break;
      case 'openExternal':
        this.actions.openExternal(m.url);
        break;
      case 'refresh':
        this.actions.refreshAll();
        void this.usage.refresh({ force: true });
        void this.codexUsage.refresh({ force: true });
        break;
      case 'installHooks':
        this.actions.installHooks();
        break;
      case 'setDiscordNotifications':
        if (typeof m.value === 'boolean') {
          void this.settings.update('remote.notificationsEnabled', m.value).catch((error: unknown) => {
            this.dialogs.error(`Could not change Discord notifications: ${String(error)}`);
            void this.pushSnapshot();
          });
        }
        break;
      case 'muteNotifications': {
        // The toolbar's bell, or a push notice's *Mute 1h* tapped on a phone (#211).
        const ms = validMuteMs(m.ms);
        if (ms !== undefined) this.notices?.mute(ms, clientOf(currentRequest()));
        break;
      }
      case 'setRunnerModel':
        if (typeof m.model === 'string') {
          void this.writeSetting('runner.provider', m.provider);
          void this.writeSetting(m.provider === 'openai' ? 'codexRunner.model' : 'runner.model', m.model);
        }
        return;
      case 'setRunnerEffort':
        if (typeof m.effort === 'string') {
          void this.writeSetting(m.provider === 'openai' ? 'codexRunner.effort' : 'runner.effort', m.effort);
        }
        return;
      case 'setColumns':
        this.columns.set(m.prefs);
        break;
      case 'newConversation':
        void this.launcher.newConversation(m.cwd, m.provider);
        break;
      case 'taskMenu':
        void this.launcher.taskMenu?.(m.cwd, m.provider === 'codex' ? 'codex' : 'claude');
        break;
      case 'newMission':
        if (typeof m.cwd === 'string') void this.newMission(m.cwd);
        break;
      case 'mission':
        if (typeof m.missionId === 'string' && m.op && typeof m.op === 'object') {
          void this.runMission(m.missionId, m.op, m.provider === 'codex' ? 'codex' : 'claude', typeof m.requestId === 'string' ? m.requestId : undefined);
        }
        break;
      case 'browseProject':
        void this.browseProject();
        break;
      case 'removeProject':
        // Drops it from the cache synchronously and fires, which is what pushes
        // the new list — here and to every other dashboard.
        this.projects.remove(m.dir);
        break;
      case 'setProjectFavourite':
        // Same path as a removal: re-orders the cache and fires.
        this.projects.setFavourite(m.dir, m.favourite);
        break;
      case 'refreshProjects':
        void this.refreshProjects();
        break;
      case 'pauseAll':
        this.actions.pauseAll(m.pause);
        break;
      case 'parkReviewed':
        this.actions.parkReviewed();
        break;
      case 'analyticsQuery':
        this.analyticsSelection = parseSelection(m.selection);
        this.pushAnalytics();
        break;
      case 'analyticsDetail': {
        const ref = parseRef(m.ref);
        if (ref) this.analytics?.showDetail(parseSelection(m.selection), ref);
        break;
      }
      case 'analyticsProposal': {
        const decision = parseDecision(m.decision);
        if (decision && typeof m.id === 'string') this.analytics?.decideProposal(m.id, decision);
        break;
      }
      case 'openAgent':
        if (typeof m.id === 'string') this.agents?.open(m.id);
        break;
      case 'saveAgent': {
        if (typeof m.requestId !== 'string') break;
        const requestId = m.requestId;
        const pending = this.agents
          ? this.agents.save(typeof m.id === 'string' ? m.id : undefined, m.agent)
          : Promise.resolve({ error: 'Agents are not available.' });
        void pending.then(
          (result) => this.webview.postMessage({ type: 'agentSaved', requestId, ...result } satisfies HostToDashboard),
          (error: unknown) => this.webview.postMessage({ type: 'agentSaved', requestId, error: error instanceof Error ? error.message : String(error) } satisfies HostToDashboard),
        );
        break;
      }
      case 'deleteAgent':
        if (typeof m.id === 'string') void this.agents?.remove(m.id);
        break;
      case 'agentNewConversation':
        if (typeof m.id === 'string') this.agents?.startFresh(m.id);
        break;
      case 'agentFlag':
        if (typeof m.id === 'string' && (m.flag === 'pinned' || m.flag === 'archived')) this.agents?.setFlag(m.id, m.flag, m.on === true);
        break;
      case 'agentMemory':
        if (typeof m.id === 'string') this.agentResult(m.requestId, this.agents?.memory(m.id, m.op));
        break;
      case 'agentMakeCurrent':
        if (typeof m.id === 'string' && typeof m.key === 'string') this.agentResult(m.requestId, this.agents?.makeCurrent(m.id, m.key));
        break;
      case 'assignSession': {
        if (typeof m.key !== 'string') break;
        // From the row menu, which has nowhere to show a refusal: say it here.
        const result = this.agents?.assign(m.key, typeof m.agentId === 'string' ? m.agentId : undefined) ?? { error: 'Agents are not available.' };
        if (result.error) this.dialogs.error(`Agent Wrangler: ${result.error}`);
        this.agentResult(m.requestId, result);
        break;
      }
      case 'saveJob':
        this.jobResult(m.requestId, this.jobs?.save(typeof m.id === 'string' ? m.id : undefined, m.job));
        break;
      case 'jobEnable':
        if (typeof m.id === 'string') this.jobResult(m.requestId, this.jobs?.setEnabled(m.id, m.on === true));
        break;
      case 'deleteJob':
        if (typeof m.id === 'string') void this.jobs?.remove(m.id);
        break;
      case 'previewJob': {
        if (typeof m.id !== 'string' || typeof m.requestId !== 'string') break;
        const { id, requestId } = m;
        const pending = this.jobs ? this.jobs.preview(id) : Promise.resolve({ error: 'Jobs are not available.' });
        void pending.then(
          (r) => this.webview.postMessage({ type: 'jobPreview', requestId, id, ...r } satisfies HostToDashboard),
          (error: unknown) => this.webview.postMessage({ type: 'jobPreview', requestId, id, error: error instanceof Error ? error.message : String(error) } satisfies HostToDashboard),
        );
        break;
      }
      case 'runJob': {
        if (typeof m.id !== 'string' || !this.jobs) {
          this.jobResult(m.requestId, undefined);
          break;
        }
        void this.jobs.runNow(m.id).then(
          (result) => this.jobResult(m.requestId, 'error' in result ? result : {}),
          (error: unknown) => this.jobResult(m.requestId, { error: error instanceof Error ? error.message : String(error) }),
        );
        break;
      }
    }
  }

  private jobResult(requestId: unknown, result: { id?: string; error?: string } | undefined): void {
    if (typeof requestId !== 'string') return;
    const out = result ?? { error: 'Jobs are not available.' };
    void this.webview.postMessage({ type: 'jobResult', requestId, ...out } satisfies HostToDashboard);
  }

  /** The newest steps of one subagent, read from its own transcript beside the parent's. */
  private async sendSubagentProgress(key: string, agentId: string): Promise<void> {
    const reply = (steps: SubagentStep[], error?: string): void => {
      void this.webview.postMessage({ type: 'subagentProgress', key, agentId, steps, ...(error ? { error } : {}) } satisfies HostToDashboard);
    };
    const s = this.store.get(key);
    const file = s?.provider === 'claude' ? (s.transcriptPath ?? (s.cwd && s.sessionId ? transcriptPathFor(s.sessionId, s.cwd) : undefined)) : undefined;
    if (!file) return reply([], 'No transcript is available for this session.');
    try {
      const page = await archivePage(subagentPath(file, agentId), undefined, '', true);
      reply(subagentSteps(page.blocks));
    } catch {
      reply([], 'Its transcript is not written yet.');
    }
  }

  private agentResult(requestId: unknown, result: { error?: string } | undefined): void {
    if (typeof requestId !== 'string') return;
    const error = result ? result.error : 'Agents are not available.';
    void this.webview.postMessage({ type: 'agentResult', requestId, ...(error ? { error } : {}) } satisfies HostToDashboard);
  }

  private async answerQuestion(key: string, requestId: string, answers: Record<string, string>): Promise<void> {
    // Through the shared action rather than straight to the runner. The remote
    // layer answers questions too, and a second write path is a second place
    // for "is this still the question the button was drawn from?" to be got
    // wrong — the same reason `decidePermission` is an action and not a call
    // into `HookLog` from here. The action tells this client when it was too
    // late (#132), so saying it here as well would say it twice.
    await this.actions.answerQuestion(key, requestId, answers);
    this.pushSnapshot();
  }

  /** Re-scan, then push only if the scan actually changed the list. */
  private async refreshProjects(opts: { force?: boolean } = {}): Promise<void> {
    const before = this.projects.value;
    const after = await this.projects.refresh(opts);
    if (after !== before) this.pushSnapshot();
  }

  /**
   * A browsed folder may be one Claude Code has never been used in, so it is
   * not in the config and a plain re-scan would not find it. Tell the dashboard
   * to select it first, then force the scan that puts it in the list.
   */
  private async browseProject(): Promise<void> {
    const dir = await this.launcher.browseForProject();
    if (!dir) return;
    this.projects.add(dir);
    void this.webview.postMessage({ type: 'projectPicked', dir } satisfies HostToDashboard);
    await this.refreshProjects({ force: true });
  }
}

/** A row button's action name. A `Record`, so a new `DashboardAction` cannot compile without one. */
const ROW_ACTIONS: Record<DashboardAction, ActionName> = {
  openInTab: 'session.open',
  rename: 'session.rename',
  resume: 'session.resume',
  resumeHere: 'session.adopt',
  archive: 'session.archive',
  copyId: 'host.open',
  close: 'session.close',
  dismiss: 'session.close',
  dismissHide: 'session.close',
  pause: 'session.pause',
  unpause: 'session.pause',
  allow: 'session.decide',
  deny: 'session.decide',
  always: 'session.decide',
  markReviewed: 'session.markReviewed',
  markUnread: 'session.markUnread',
  snooze: 'session.snooze',
  park: 'session.park',
  unpark: 'session.unpark',
};

const setting = (id: string): ResourceRef => ({ kind: 'setting', id });
/** An agent by its id: a UUID, never its name or instructions, since this is audited. */
const agentRef = (id: unknown): ResourceRef | undefined => (typeof id === 'string' && id ? { kind: 'agent', id } : undefined);
const jobRef = (id: unknown): ResourceRef | undefined => (typeof id === 'string' && id ? { kind: 'job', id } : undefined);

/**
 * What a table message asks to do, for `authorize`. Exhaustive: a message type
 * added to `DashboardToHost` without a line here is a compile error, so no
 * message can reach `dispatch` unclassified. Project folders are not passed as
 * resources: they are paths, and resources are written to the audit log.
 */
export function dashboardRequest(m: DashboardToHost): AccessRequest {
  switch (m.type) {
    case 'ready':
    case 'refresh':
    case 'refreshProjects':
    case 'analyticsQuery':
      return { action: 'view.read' };
    case 'rowClick':
      return { action: 'session.open', resource: sessionRef(m.key) };
    case 'subagentProgress':
      return { action: 'view.read', resource: sessionRef(m.key) };
    case 'action':
      // An action name the webview made up is classed as the heaviest row action.
      return { action: Object.hasOwn(ROW_ACTIONS, m.action) ? ROW_ACTIONS[m.action] : 'session.close', resource: sessionRef(m.key) };
    case 'answerQuestion':
      return { action: 'session.decide', resource: sessionRef(m.key) };
    case 'openExternal':
      return { action: 'host.open' };
    case 'analyticsDetail':
      return { action: 'session.open' };
    case 'installHooks':
      return { action: 'hooks.install' };
    case 'setDiscordNotifications':
      return { action: 'settings.write', resource: setting('remote.notificationsEnabled') };
    case 'muteNotifications':
      return { action: 'notify.mute', resource: setting('notify.mute') };
    case 'setRunnerModel':
      return { action: 'settings.write', resource: setting(m.provider === 'openai' ? 'codexRunner.model' : 'runner.model') };
    case 'setRunnerEffort':
      return { action: 'settings.write', resource: setting(m.provider === 'openai' ? 'codexRunner.effort' : 'runner.effort') };
    case 'setColumns':
    case 'browseProject':
    case 'removeProject':
    case 'setProjectFavourite':
      return { action: 'prefs.write' };
    case 'newConversation':
      return { action: 'session.start' };
    case 'taskMenu':
      return { action: 'task.act' };
    case 'newMission':
      return { action: 'mission.create' };
    case 'mission':
      return { action: 'mission.act', resource: typeof m.missionId === 'string' ? { kind: 'mission', id: m.missionId } : undefined };
    case 'pauseAll':
      return { action: 'sessions.pauseAll' };
    case 'parkReviewed':
      return { action: 'sessions.parkReviewed' };
    case 'analyticsProposal':
      return { action: 'routing.decide', resource: typeof m.id === 'string' ? { kind: 'proposal', id: m.id } : undefined };
    // Opening an agent shows a conversation and starts nothing: the first
    // message does, and that is a `session.start` of its own.
    case 'openAgent':
      return { action: 'session.open', resource: agentRef(m.id) };
    case 'saveAgent':
    case 'deleteAgent':
    case 'agentNewConversation':
    case 'agentFlag':
    case 'agentMemory':
    case 'agentMakeCurrent':
      return { action: 'agent.write', resource: agentRef(m.id) };
    // Assigning names the agent it goes to; unassigning names the session it comes off.
    case 'assignSession':
      return { action: 'agent.write', resource: agentRef(m.agentId) ?? (typeof m.key === 'string' ? { kind: 'session', id: m.key } : undefined) };
    case 'saveJob':
    case 'jobEnable':
    case 'deleteJob':
      return { action: 'job.write', resource: jobRef(m.id) };
    case 'runJob':
      return { action: 'job.run', resource: jobRef(m.id) };
    // Reads GitHub as the user and changes nothing.
    case 'previewJob':
      return { action: 'view.read', resource: jobRef(m.id) };
    default: {
      // Compile-time: every message type is handled above. Run time: a type
      // the webview made up is authorised as a mutation (so a refusal is
      // audited), and then matches nothing in `dispatch`.
      const unknown: never = m;
      void unknown;
      return { action: 'settings.write' };
    }
  }
}
