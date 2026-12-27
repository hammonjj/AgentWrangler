/**
 * A Codex thread Agent Wrangler drives, and its `SessionHandle`.
 *
 * Codex already has the split Claude is being given: `CodexAppServer` is
 * execution and transport, and this class is translation, turning the server's
 * notifications and requests for one thread into blocks and a composer.
 */
import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { projectNameFor } from '../core/checkout';
import { Emitter, type Disposable } from '../core/events';
import { finishedTurn } from '../core/needsReply';
import type { IdleReason } from '../shared/attention';
import type {
  CommandOutcome,
  LaunchRequest,
  SendOptions,
  SessionExecutor,
  SessionHandle,
  SessionLifecycle,
} from '../core/session/sessionHandle';
import { SessionViewBase } from '../core/session/sessionView';
import { codexRequestTokens, foldRequest, REQUEST_CONTEXT_KEY, type RequestContext } from '../core/telemetry/requestContext';
import { resumePolicy, type ExecutorRegistry } from '../core/session/sessionRegistry';
import type { ConversationHistory } from '../claude/transcriptHistory';
import { capText, type ComposerState, type ConvBlock, type ImageAttachment, type PermissionModeName } from '../shared/conversation';
import { parseLaunchPolicy, type LaunchPolicy } from '../shared/launchPolicy';
import type { AgentSession } from '../shared/model';
import { CodexAppServer, type ReconnectEvent, type RpcNotification, type RpcServerRequest } from './appServer';
import { readRolloutBlocks } from './rollout';

function threadIdOf(params: any): string | undefined {
  return params?.threadId ?? params?.thread?.id ?? params?.turn?.threadId;
}

/**
 * The `thread/start` / `thread/resume` / `thread/fork` params a launch policy
 * sets (app-server 0.155.0-alpha.16.3: `sandbox`, `approvalPolicy`,
 * `developerInstructions`). Empty for no policy, so the thread runs on the
 * user's `~/.codex/config.toml` defaults exactly as before. Sent on every
 * `thread/resume`, rejoin and reattach included: whether a resumed thread
 * keeps what it was started with is the server's business, and not a thing a
 * deny rule should depend on.
 */
export function codexPolicyParams(policy: LaunchPolicy | undefined): Record<string, string> {
  // Through the parser, so a policy built in code obeys the same rules as one read from disk.
  const codex = parseLaunchPolicy(policy)?.codex;
  if (!codex) return {};
  return {
    ...(codex.sandbox ? { sandbox: codex.sandbox } : {}),
    ...(codex.approvalPolicy ? { approvalPolicy: codex.approvalPolicy } : {}),
    ...(codex.developerInstructions ? { developerInstructions: codex.developerInstructions } : {}),
  };
}

/**
 * The `thread/start` / `thread/resume` params for a thread on a local
 * endpoint (#51, plan §19.6 slice B): `modelProvider` plus the provider's
 * table in the free-form `config`, on the Responses wire (Codex 0.155 rejects
 * `chat`). The context window goes in as `model_context_window`, so Codex
 * does not fall back to a hosted default. `key` is read at launch and sent
 * only to the app-server, never recorded.
 */
export function codexProviderParams(
  policy: LaunchPolicy | undefined,
  key?: string,
): { modelProvider?: string; config: Record<string, unknown> } {
  const p = parseLaunchPolicy(policy)?.codex?.modelProvider;
  if (!p) return { config: {} };
  return {
    modelProvider: p.id,
    config: {
      model_providers: {
        [p.id]: {
          name: p.name,
          base_url: p.baseUrl,
          wire_api: 'responses',
          ...(key ? { experimental_bearer_token: key } : {}),
        },
      },
      ...(p.contextWindow ? { model_context_window: p.contextWindow } : {}),
      ...(p.maxOutputTokens ? { model_max_output_tokens: p.maxOutputTokens } : {}),
      // No `model_catalog_json`: measured (plan §19.7 (c)), Codex 0.155 ignores
      // it in a thread's config, and at server level it replaces the built-in
      // catalog, which would hide every hosted model on AW's shared server.
    },
  };
}

/**
 * Everything a policy and an effort put on `thread/start` / `thread/resume` /
 * `thread/fork`, with one merged `config`.
 *
 * `model` is sent only for a thread on a local provider, and there on every
 * call, resume included. Measured (plan §19.7): a `thread/resume` without
 * `model` on a new app-server process runs the thread on Codex's default
 * hosted model, against the local provider, and the server refuses the
 * request that model's tool shape produces. A hosted thread keeps its model
 * from the rollout, as before.
 */
export function codexThreadParams(
  policy: LaunchPolicy | undefined,
  effort: string | undefined,
  key?: string,
  model?: string,
): Record<string, unknown> {
  const provider = codexProviderParams(policy, key);
  const config = { ...provider.config, ...(effort ? { model_reasoning_effort: effort } : {}) };
  return {
    ...(Object.keys(config).length > 0 ? { config } : {}),
    ...(provider.modelProvider ? { modelProvider: provider.modelProvider } : {}),
    ...(provider.modelProvider && model ? { model } : {}),
    ...codexPolicyParams(policy),
  };
}

/** How a thread was launched, beyond its model: kept by its runner, recorded, and re-sent on every rejoin. */
export interface CodexLaunch {
  effort?: string;
  /** Recorded and shown; Codex itself takes its permissions from `policy.codex`, not from a mode. */
  permissionMode?: PermissionModeName;
  origin?: unknown;
  policy?: LaunchPolicy;
}

/**
 * Why a `thread/resume` failed, in the terms the app acts on (spike S4):
 *
 * - `open-elsewhere`: another app-server (usually the VS Code extension's)
 *   holds the thread's writer lock. Show it read-only and do not retry; the
 *   lock frees about 60 s after that side goes idle with no subscribers.
 * - `no-rollout`: a thread with no turns yet cannot be resumed from another
 *   connection, and after a restart it never will be. Disposable.
 */
export function classifyResumeError(error: unknown): 'open-elsewhere' | 'no-rollout' | 'other' {
  const message = error instanceof Error ? error.message : String(error);
  if (/already has (?:an active|a live local) writer/i.test(message)) return 'open-elsewhere';
  if (/no rollout found/i.test(message)) return 'no-rollout';
  return 'other';
}

/** The subset of `CodexAppServer` the runners use; tests pass a fake. */
type Server = Pick<CodexAppServer, 'request' | 'respond' | 'onNotification' | 'onRequest'> &
  Partial<Pick<CodexAppServer, 'onReconnect' | 'instance' | 'dispose'>>;

export const OPEN_ELSEWHERE_REASON =
  'This Codex conversation is open in another app (usually VS Code), so Agent Wrangler can only show it. ' +
  'Take it over once that app has let go of it.';

export class CodexRunner extends SessionViewBase implements SessionHandle {
  readonly provider = 'codex' as const;
  readonly startedAt = Date.now();
  readonly composer: ComposerState = { permissionMode: 'default', slashCommands: [], busy: false, queued: 0 };
  readonly blocks: ConvBlock[] = [];
  readonly pendingPlan = undefined;
  private ended = false;
  /** Set when the thread turned out to be held by another app-server: shown, not driven. */
  private elsewhere = false;
  /** Set by the service: how this thread is released when it is ended. */
  endHook?: () => void;
  private subs: Disposable[] = [];
  private activeTurnId?: string;
  private completedTurnId?: string;
  private sending?: Promise<void>;
  /** Client message ids whose user block is already on screen. */
  private shownMessages = new Set<string>();
  private queueReads = 0;
  private queueApplied = 0;
  private pendingApprovals = new Map<string, string | number>();
  private pendingQuestions = new Map<string, string | number>();
  private itemBlocks = new Map<string, string>();
  private streamingId?: string;
  private streamingText = '';
  private streamingKind: 'assistant' | 'thinking' = 'assistant';
  private turnAssistantText = '';
  private turnOutcome: 'completed' | 'failed' | 'interrupted' = 'completed';
  /** When the latest turn began (`turn/start` sent or `turn/started` seen): status contract K2, #101. */
  private turnStartedAt?: number;
  /** The last `thread/tokenUsage/updated`: `total` is cumulative per thread, `last` one turn's worth. */
  private tokenUsage?: { turnId?: string; tokenUsage: unknown };
  /** The context of the running turn's first and last request, from its usage updates (#54). */
  private turnRequests: RequestContext = {};
  private idleStatus: { status: 'waiting' | 'done'; reason: IdleReason };
  private lastActivityAt = Date.now();
  private seq = 0;

  private currentModel?: string;
  /**
   * Effort sent on the next `turn/start`. Codex takes effort per turn, and it
   * sticks for the turns after (orchestration plan §6.4). Undefined sends
   * nothing, which leaves the thread on whatever it last had.
   */
  private currentEffort?: string;

  /** The question currently waiting on this runner, if any. */
  get pendingQuestion(): Extract<ConvBlock, { kind: 'question' }> | undefined {
    return [...this.blocks].reverse().find(
      (block): block is Extract<ConvBlock, { kind: 'question' }> =>
        block.kind === 'question' && this.pendingQuestions.has(block.requestId),
    );
  }

  constructor(
    readonly server: Server,
    readonly threadId: string,
    readonly cwd: string,
    model?: string,
    initialBlocks: ConvBlock[] = [],
    private stateChanged: () => void = () => undefined,
    readonly origin?: unknown,
    /** The launch policy, re-sent on every `thread/resume` of this thread. */
    readonly policy?: LaunchPolicy,
  ) {
    super();
    this.blocks.push(...initialBlocks);
    const lastAssistant = [...initialBlocks].reverse().find((block) => block.kind === 'assistant');
    this.idleStatus = lastAssistant?.kind === 'assistant' ? finishedTurn(lastAssistant.text) : { status: 'waiting', reason: 'unknown' };
    this.currentModel = model;
    this.composer.model = model;
    this.subs.push(server.onNotification((event) => this.onNotification(event)), server.onRequest((event) => this.handleRequest(event)));
  }

  get session(): AgentSession {
    const blockedReason = this.pendingQuestions.size > 0 ? 'Question' : this.pendingApprovals.size > 0 ? 'Approval' : undefined;
    return {
      provider: 'codex', sessionId: this.threadId, key: `codex:${this.threadId.toLowerCase()}`,
      title: path.basename(this.cwd) || 'New Codex conversation', cwd: this.cwd, projectName: projectNameFor(this.cwd),
      model: this.currentModel,
      status: blockedReason ? 'blocked' : this.composer.busy ? 'busy' : this.idleStatus.status,
      ...(blockedReason || this.composer.busy ? {} : { idleReason: this.idleStatus.reason }),
      blockedReason,
      lastActivityAt: this.lastActivityAt,
      startedAt: this.startedAt,
      runnerOwned: true,
      ...(this.turnStartedAt !== undefined ? { turnStartedAt: this.turnStartedAt } : {}),
    };
  }

  // ---- SessionHandle: the cached view ----

  get sessionId(): string {
    return this.threadId;
  }

  get lifecycle(): SessionLifecycle {
    if (this.ended) return 'ended';
    return this.composer.busy ? 'running' : 'idle';
  }

  get canSend(): boolean {
    return !this.ended && !this.elsewhere;
  }

  /** Why the composer is read-only, when this thread can be shown but not driven. */
  get readOnlyReason(): string | undefined {
    return this.elsewhere ? OPEN_ELSEWHERE_REASON : undefined;
  }

  get openElsewhere(): boolean {
    return this.elsewhere;
  }

  /** The row this thread shows as until the store has one of its own. */
  get liveSession(): AgentSession {
    return this.session;
  }

  protected get truncatedView(): boolean {
    return false;
  }

  /** Codex history arrives as the initial blocks, so there is nothing separate to load. */
  async history(): Promise<ConversationHistory> {
    return { blocks: [], truncated: false };
  }

  fullBlockText(): string | undefined {
    return undefined;
  }

  // ---- commands ----

  /**
   * Send, or have Codex hold it (#258). Measured on app-server
   * 0.169.0-alpha.11.1:
   *
   * - `turn/start` while a turn runs *steers*: the input joins the running
   *   turn and its id comes back. During a compact (or review) turn it is
   *   rejected (`ActiveTurnNotSteerable`). So it is only sent to an idle thread.
   * - `thread/queue/add` holds input on disk until the turn completes (an
   *   idle thread with an empty queue runs it at once), and drains after a
   *   server restart and `thread/resume`. After an interrupt it stays held
   *   until `thread/queue/start` or another turn completes.
   * - `clientUserMessageId` is not deduplicated. Once the message is in a
   *   turn it is on disk as the rollout's `event_msg` `item_completed`,
   *   `payload.item.client_id` (and `clientId` in `thread/read`); the
   *   `response_item` message line does not have it. While still held it is
   *   only in `thread/queue/list`. Reconciliation has to look in both.
   *
   * `applied` means a turn started or Codex is holding the message. A refusal
   * throws, and nothing is shown as sent.
   */
  async send(text: string, images: ImageAttachment[] = [], opts: SendOptions = {}): Promise<CommandOutcome> {
    // One at a time: two sends that both saw an idle thread would steer.
    const previous = this.sending;
    let done!: () => void;
    const mine = new Promise<void>((resolve) => { done = resolve; });
    this.sending = mine;
    try {
      if (previous) await previous;
      return await this.deliver(text, images, opts);
    } finally {
      if (this.sending === mine) this.sending = undefined;
      done();
    }
  }

  private async deliver(text: string, images: ImageAttachment[], opts: SendOptions): Promise<CommandOutcome> {
    if (this.ended) return 'gone';
    if (this.elsewhere) return 'unsupported';
    if (!text.trim() && images.length === 0) return 'applied';
    const content: any[] = [];
    if (text.trim()) content.push({ type: 'text', text: text.trim(), text_elements: [] });
    for (const image of images) content.push({ type: 'image', url: `data:${image.mediaType};base64,${image.data}` });
    const running = this.composer.busy || this.activeTurnId !== undefined;
    // Behind anything already held, so messages keep their order.
    if (running || this.composer.queued > 0) return this.hold(content, text.trim(), opts.clientMessageId, !running);

    const before = { text: this.turnAssistantText, outcome: this.turnOutcome, startedAt: this.turnStartedAt };
    this.turnAssistantText = '';
    this.turnOutcome = 'completed';
    this.turnStartedAt = Date.now();
    this.completedTurnId = undefined;
    // Shown from here, not from its `userMessage` item.
    if (opts.clientMessageId) this.shownMessages.add(opts.clientMessageId);
    let result: any;
    try {
      result = await this.server.request<any>('turn/start', {
        threadId: this.threadId,
        input: content,
        ...(opts.clientMessageId ? { clientUserMessageId: opts.clientMessageId } : {}),
        ...(this.currentModel ? { model: this.currentModel } : {}),
        ...(this.currentEffort ? { effort: this.currentEffort } : {}),
      });
    } catch (error) {
      this.turnAssistantText = before.text;
      this.turnOutcome = before.outcome;
      this.turnStartedAt = before.startedAt;
      const why = error instanceof Error ? error.message : String(error);
      if (/ActiveTurnNotSteerable/.test(why)) return this.hold(content, text.trim(), opts.clientMessageId, false);
      // A lost connection lands here too, where the server may have had it: hence "confirm".
      throw new Error(`Codex did not confirm the message (${why}). Your draft is preserved.`);
    }
    this.add({ kind: 'user', id: this.id(), text: text.trim(), imageCount: images.length || undefined });
    const turnId = result?.turn?.id;
    // It can have finished before this line runs.
    if (turnId === undefined || turnId !== this.completedTurnId) {
      this.activeTurnId = turnId;
      this.setBusy(true);
    }
    return 'applied';
  }

  /** Give the message to Codex's own queue. Its user block appears when its turn takes it up. */
  private async hold(content: unknown[], text: string, clientMessageId: string | undefined, release: boolean): Promise<CommandOutcome> {
    const id = clientMessageId ?? `aw-q-${randomUUID()}`;
    this.shownMessages.delete(id);
    try {
      await this.server.request('thread/queue/add', { threadId: this.threadId, input: content, clientUserMessageId: id });
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error);
      throw new Error(`Codex is busy and did not confirm holding the message (${why}). Your draft is preserved.`);
    }
    if (!this.shownMessages.has(id)) {
      this.add({ kind: 'note', id: this.id(), tone: 'info', text: capText(`Queued in Codex, not sent yet: ${text || 'an image'}`) });
    }
    // Nothing is running to drain the queue (it was interrupted). Refused when it has already started.
    if (release) await this.server.request('thread/queue/start', { threadId: this.threadId }).catch(() => undefined);
    await this.refreshQueue();
    return 'applied';
  }

  private async refreshQueue(): Promise<void> {
    const read = ++this.queueReads;
    const result = await this.server.request<any>('thread/queue/list', { threadId: this.threadId }).catch(() => undefined);
    // Only an answer older than one already applied is stale: a newer read still in flight is not a reason to drop this one.
    if (!result || read < this.queueApplied || this.ended) return;
    this.queueApplied = read;
    const queued = Array.isArray(result.data) ? result.data.length : 0;
    if (queued === this.composer.queued) return;
    this.composer.queued = queued;
    this.emitComposer(this.composer);
  }

  /** What Codex is holding for this thread, asked now: the composer's count can lag (#247). */
  async heldMessages(): Promise<string[] | undefined> {
    const result = await this.server.request<any>('thread/queue/list', { threadId: this.threadId }).catch(() => undefined);
    return Array.isArray(result?.data) ? result.data.map((m: unknown) => JSON.stringify(m)) : undefined;
  }

  async interrupt(): Promise<CommandOutcome> {
    if (!this.activeTurnId) return 'stale';
    await this.server.request('turn/interrupt', { threadId: this.threadId, turnId: this.activeTurnId });
    return 'applied';
  }

  async setModel(model?: string): Promise<CommandOutcome> {
    this.currentModel = model;
    this.composer.model = model;
    if (this.activeTurnId) {
      await this.server.request('turn/settings/update', { threadId: this.threadId, turnId: this.activeTurnId, model: model ?? null });
    }
    this.emitComposer(this.composer);
    return 'applied';
  }

  /** Codex takes its permission policy per thread at start; there is no live switch here. */
  async setPermissionMode(): Promise<CommandOutcome> {
    return 'unsupported';
  }

  /**
   * Change how hard the thread thinks from the next turn on: Codex takes
   * `effort` on `turn/start` (plan §6.4). A turn already running keeps its
   * effort. Empty means "no override", so the next turn sends none and the
   * thread keeps the level it last ran at.
   */
  async setEffort(effort: string): Promise<CommandOutcome> {
    if (this.ended) return 'gone';
    const level = effort.trim() || undefined;
    this.currentEffort = level;
    this.composer.effort = level;
    this.emitComposer(this.composer);
    return 'applied';
  }

  /** The effort the thread was started with, so the composer shows it. Not re-sent: the thread already has it. */
  startedWithEffort(effort: string | undefined): void {
    if (effort) this.composer.effort = effort;
  }
  setModels(models: ComposerState['models']): void {
    this.composer.models = models;
    this.emitComposer(this.composer);
  }

  async decide(requestId: string, decision: 'allow' | 'always' | 'deny'): Promise<CommandOutcome> {
    const rpcId = this.pendingApprovals.get(requestId);
    if (rpcId === undefined) return 'stale';
    this.pendingApprovals.delete(requestId);
    this.server.respond(rpcId, { decision: decision === 'deny' ? 'decline' : 'accept' });
    this.emitPatchAndStore({ id: requestId, block: { state: decision === 'deny' ? 'denied' : 'allowed' } });
    this.touch();
    return 'applied';
  }

  async answer(requestId: string, answers: Record<string, string>): Promise<CommandOutcome> {
    const rpcId = this.pendingQuestions.get(requestId);
    if (rpcId === undefined) return 'stale';
    this.pendingQuestions.delete(requestId);
    this.server.respond(rpcId, {
      answers: Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, { answers: [answer] }])),
    });
    this.emitPatchAndStore({ id: requestId, block: { state: 'allowed', answers } });
    this.touch();
    return 'applied';
  }

  /** Codex has no plan mode, so there is never a plan to decide. */
  async decidePlan(): Promise<CommandOutcome> {
    return 'unsupported';
  }

  /** Release the thread: this client stops driving it. The thread itself lives on in Codex. */
  async end(): Promise<void> {
    if (this.ended) return;
    if (this.endHook) this.endHook();
    else this.shutdown();
  }

  private onNotification(event: RpcNotification): void {
    if (threadIdOf(event.params) !== this.threadId) return;
    const params = event.params ?? {};
    if (event.method === 'serverRequest/resolved') {
      // Another subscriber (a second window, `aw`, the core before a
      // restart) answered first. The card stops offering buttons that would
      // now do nothing.
      this.settleElsewhere(params.requestId);
      return;
    }
    if (event.method === 'thread/tokenUsage/updated') {
      // `turn/completed` carries no usage; this is where Codex reports it.
      if (params.tokenUsage && typeof params.tokenUsage === 'object') {
        this.tokenUsage = { turnId: typeof params.turnId === 'string' ? params.turnId : undefined, tokenUsage: params.tokenUsage };
        // Only the running turn's own requests: a fork or a resume reports the usage it inherited first.
        const forTurn = typeof params.turnId === 'string' ? params.turnId === this.activeTurnId : this.activeTurnId !== undefined;
        if (forTurn) this.turnRequests = foldRequest(this.turnRequests, codexRequestTokens(params.tokenUsage));
      }
      return;
    }
    if (event.method === 'turn/started') {
      // A turn this window did not send (another client, a queued input) starts here.
      if (this.activeTurnId !== params.turn?.id || this.turnStartedAt === undefined) this.turnStartedAt = Date.now();
      this.activeTurnId = params.turn?.id;
      this.turnRequests = {};
      this.setBusy(true);
      this.turnAssistantText = '';
      this.turnOutcome = 'completed';
      return;
    }
    if (event.method === 'thread/queue/changed') {
      void this.refreshQueue();
      return;
    }
    if (event.method === 'turn/completed') {
      this.completedTurnId = params.turn?.id;
      const outcome = params.turn?.error || params.turn?.status === 'failed'
        ? 'failed'
        : params.turn?.status === 'interrupted' || params.turn?.status === 'cancelled'
          ? 'interrupted'
          : 'completed';
      this.turnOutcome = outcome;
      this.idleStatus = finishedTurn(this.turnAssistantText || undefined, outcome);
      this.activeTurnId = undefined;
      this.streamingId = undefined;
      this.streamingText = '';
      this.pendingApprovals.clear();
      this.pendingQuestions.clear();
      this.setBusy(false);
      if (params.turn?.error?.message) this.add({ kind: 'note', id: this.id(), tone: 'error', text: capText(params.turn.error.message) });
      if (outcome === 'interrupted' && this.composer.queued > 0) {
        this.add({ kind: 'note', id: this.id(), tone: 'warn', text: `Codex is holding ${this.composer.queued} queued message(s). Send another message to run them.` });
      }
      // Codex's own turn-completion payload, untranslated (`{threadId, turn}`:
      // status, error, timings). It has no usage of its own, so the latest
      // `thread/tokenUsage/updated` rides along as `usageUpdate` (its params
      // minus the thread id: {turnId, tokenUsage: {total, last,
      // modelContextWindow}}), the thread's model as `model`, and the context
      // of the turn's first and last request (#54): the only things added.
      const requests = this.turnRequests;
      this.turnRequests = {};
      this.emitTurnEnd({
        ...params,
        ...(this.tokenUsage ? { usageUpdate: this.tokenUsage } : {}),
        model: this.currentModel,
        ...(requests.first !== undefined ? { [REQUEST_CONTEXT_KEY]: requests } : {}),
      });
      return;
    }
    if (event.method === 'item/agentMessage/delta') {
      const delta = String(params.delta ?? '');
      if (!this.streamingId) {
        this.streamingId = this.id();
        this.streamingText = '';
        this.streamingKind = params.phase === 'commentary' ? 'thinking' : 'assistant';
        this.add(this.streamingKind === 'thinking'
          ? { kind: 'thinking', id: this.streamingId, text: '', streaming: true }
          : { kind: 'assistant', id: this.streamingId, text: '', streaming: true, model: this.currentModel });
      }
      this.streamingText += delta;
      if (this.streamingKind === 'assistant') this.turnAssistantText += delta;
      this.emitPatchAndStore({ id: this.streamingId, block: { text: capText(this.streamingText), streaming: true } });
      return;
    }
    if (event.method === 'item/started') {
      const item = params.item;
      if (!item?.id || item.type === 'agentMessage') return;
      // A held message starting (or one another client sent). One without a client id is our own `turn/start`.
      if (item.type === 'userMessage') {
        if (!item.clientId || this.shownMessages.has(item.clientId)) return;
        this.shownMessages.add(item.clientId);
        const parts: any[] = Array.isArray(item.content) ? item.content : [];
        const text = parts.filter((p) => p?.type === 'text').map((p) => String(p.text ?? '')).join('\n');
        const images = parts.filter((p) => p?.type === 'image' || p?.type === 'localImage').length;
        this.add({ kind: 'user', id: this.id(), text: capText(text), imageCount: images || undefined });
        return;
      }
      const blockId = this.id();
      const tool = this.toolBlock(item, blockId);
      if (!tool) return;
      this.itemBlocks.set(item.id, blockId);
      this.add(tool);
      return;
    }
    if (event.method === 'item/completed' && params.item?.type === 'agentMessage') {
      const text = String(params.item.text ?? this.streamingText);
      const commentary = params.item.phase === 'commentary' || (this.streamingId !== undefined && this.streamingKind === 'thinking');
      if (!commentary) this.turnAssistantText = text;
      if (this.streamingId) this.emitPatchAndStore({ id: this.streamingId, block: { text: capText(text), streaming: false } });
      // Streamed while nobody was connected: no deltas, only the whole item.
      else if (text) {
        this.add(commentary
          ? { kind: 'thinking', id: this.id(), text: capText(text) }
          : { kind: 'assistant', id: this.id(), text: capText(text), model: this.currentModel });
      }
      this.streamingId = undefined;
      this.streamingText = '';
      this.streamingKind = 'assistant';
      if (!this.composer.busy) {
        this.idleStatus = finishedTurn(text || undefined, this.turnOutcome);
        this.touch();
      }
      return;
    }
    if (event.method === 'item/completed') {
      const item = params.item;
      if (!item?.id) return;
      let blockId = this.itemBlocks.get(item.id);
      if (!blockId) {
        // Started while nobody was connected, so there was no `item/started`:
        // make the block from the finished item.
        const id = this.id();
        const tool = this.toolBlock(item, id);
        if (!tool) return;
        this.itemBlocks.set(item.id, id);
        this.add(tool);
        blockId = id;
      }
      const failed = item.status === 'failed' || item.status === 'declined' || !!item.error;
      const output = item.aggregatedOutput ?? item.result ?? item.error?.message;
      this.emitPatchAndStore({
        id: blockId,
        block: {
          state: failed ? 'error' : 'done',
          ...(output === undefined ? {} : { result: { text: capText(typeof output === 'string' ? output : JSON.stringify(output), 4000), isError: failed, truncated: false } }),
        },
      });
    }
  }

  /**
   * The card's id for a server request. Request ids are per server process and
   * start again at 0 when it restarts, so the server instance is part of it:
   * `(instance, id)` is what is unique.
   */
  private requestKey(kind: 'approval' | 'question', id: string | number): string {
    const instance = this.server.instance;
    return `codex-${kind}:${instance ? `${instance}:` : ''}${String(id)}`;
  }

  /**
   * A request the server sent, or re-sent: after `thread/resume` on a new
   * connection it sends every pending ask again with its original id. A card
   * already on screen for it stays as it is.
   */
  handleRequest(event: RpcServerRequest): void {
    if (threadIdOf(event.params) !== this.threadId || this.ended) return;
    if (event.method === 'item/tool/requestUserInput') {
      const requestId = this.requestKey('question', event.id);
      if (this.reopen(requestId, event.id, this.pendingQuestions)) return;
      this.pendingQuestions.set(requestId, event.id);
      this.add({
        kind: 'question', id: requestId, requestId, state: 'pending',
        questions: (event.params?.questions ?? []).map((question: any) => ({
          question: String(question.question ?? ''), header: String(question.header ?? ''),
          options: (question.options ?? []).map((option: any) => ({ label: String(option.label ?? ''), description: String(option.description ?? '') })),
        })),
      });
      this.touch();
      return;
    }
    if (!/requestApproval$/.test(event.method)) return;
    const requestId = this.requestKey('approval', event.id);
    if (this.reopen(requestId, event.id, this.pendingApprovals)) return;
    this.pendingApprovals.set(requestId, event.id);
    const command = event.params?.command ?? event.params?.item?.command;
    this.add({
      kind: 'permission', id: requestId, requestId,
      toolName: event.params?.toolName ?? (command ? 'Shell' : 'tool'),
      summary: event.params?.reason,
      body: Array.isArray(command) ? command.join(' ') : typeof command === 'string' ? command : undefined,
      isCommand: !!command, state: 'pending',
    });
    this.touch();
  }

  /**
   * A re-sent request whose card exists: keep the card. If this side had
   * answered it but the answer never arrived (the connection dropped first),
   * the server is still asking, so the card is pending again.
   */
  private reopen(requestId: string, rpcId: string | number, pending: Map<string, string | number>): boolean {
    if (pending.has(requestId)) return true;
    const block = this.blocks.find((b) => b.id === requestId);
    if (!block) return false;
    pending.set(requestId, rpcId);
    if ('state' in block && block.state !== 'pending') this.emitPatchAndStore({ id: requestId, block: { state: 'pending' } });
    this.touch();
    return true;
  }

  /** `serverRequest/resolved`: someone else answered this request. */
  private settleElsewhere(rpcId: unknown): void {
    for (const pending of [this.pendingApprovals, this.pendingQuestions]) {
      for (const [requestId, id] of pending) {
        if (String(id) !== String(rpcId)) continue;
        pending.delete(requestId);
        this.emitPatchAndStore({ id: requestId, block: { state: 'expired' } });
        this.touch();
        return;
      }
    }
  }

  // ---- reconnects and restarts (Stage 5) ----

  /**
   * The server this thread was on is gone and a new one has started. What was
   * in flight did not survive: the turn is recorded as interrupted, and the
   * asks it was waiting on are never sent again.
   */
  serverRestarted(): void {
    if (this.ended) return;
    const hadWork = this.composer.busy || this.pendingApprovals.size > 0 || this.pendingQuestions.size > 0;
    for (const requestId of [...this.pendingApprovals.keys(), ...this.pendingQuestions.keys()]) {
      this.emitPatchAndStore({ id: requestId, block: { state: 'expired' } });
    }
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    if (this.streamingId) this.emitPatchAndStore({ id: this.streamingId, block: { streaming: false } });
    this.streamingId = undefined;
    this.streamingText = '';
    this.activeTurnId = undefined;
    this.itemBlocks.clear();
    if (hadWork) {
      this.add({
        kind: 'note', id: this.id(), tone: 'warn',
        text: 'The Codex server restarted, so the turn in progress was interrupted and its pending requests were dropped. Send again to continue.',
      });
      this.idleStatus = { status: 'waiting', reason: 'failed' };
    }
    this.setBusy(false);
  }

  /** Rejoined with `thread/resume`: take the thread's state from the server's answer. */
  resumed(result: any): void {
    if (this.ended) return;
    this.elsewhere = false;
    // Held messages outlive this process and a server restart.
    void this.refreshQueue();
    const thread = result?.thread;
    const model = thread?.model ?? result?.model;
    if (typeof model === 'string' && model !== this.currentModel) {
      this.currentModel = model;
      this.composer.model = model;
    }
    const turns: any[] = [
      ...(Array.isArray(thread?.turns) ? thread.turns : []),
      ...(Array.isArray(result?.initialTurnsPage?.data) ? result.initialTurnsPage.data : []),
    ];
    const running = turns.find((turn) => turn?.status === 'inProgress');
    const active = thread?.status?.type === 'active';
    if (active) {
      if (running?.id) this.activeTurnId = running.id;
      this.setBusy(true);
    } else {
      // Finished while nobody was connected: its `turn/completed` went to no one.
      this.activeTurnId = undefined;
      if (this.streamingId) this.emitPatchAndStore({ id: this.streamingId, block: { streaming: false } });
      this.streamingId = undefined;
      this.streamingText = '';
      this.setBusy(false);
    }
  }

  /**
   * Replace the conversation with `history` (the rollout, read after a
   * resume), keeping what arrived since the resume: pending cards the server
   * has just re-sent, and anything that streamed in while the file was read.
   * The pane re-reads the snapshot on `reset`.
   */
  rebuild(history: ConvBlock[], keepFrom: number): void {
    if (this.ended) return;
    const pendingIds = new Set([...this.pendingApprovals.keys(), ...this.pendingQuestions.keys()]);
    const before = this.blocks.slice(0, keepFrom).filter((b) => pendingIds.has(b.id));
    const after = this.blocks.slice(keepFrom);
    const keep = [...before, ...after];
    const historyIds = new Set(history.map((b) => b.id));
    this.blocks.splice(0, this.blocks.length, ...history, ...keep.filter((b) => !historyIds.has(b.id)));
    const lastAssistant = [...history].reverse().find((block) => block.kind === 'assistant');
    if (!this.composer.busy && lastAssistant?.kind === 'assistant') this.idleStatus = finishedTurn(lastAssistant.text);
    this.emitReset();
    this.touch();
  }

  /** How many blocks there are now: the mark `rebuild` keeps from. */
  get blockCount(): number {
    return this.blocks.length;
  }

  /**
   * Another app-server holds this thread's writer lock. Keep showing it, stop
   * offering to drive it, and do not retry: that is the user's call.
   */
  markElsewhere(): void {
    if (this.ended || this.elsewhere) return;
    this.elsewhere = true;
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    this.activeTurnId = undefined;
    this.add({ kind: 'note', id: this.id(), tone: 'warn', text: OPEN_ELSEWHERE_REASON });
    this.composer.busy = false;
    this.emitComposer(this.composer);
    this.stateChanged();
  }

  private id(): string { return `cr:${this.seq++}`; }
  private toolBlock(item: any, id: string): ConvBlock | undefined {
    if (item.type === 'commandExecution') {
      return { kind: 'tool', id, toolUseId: item.id, name: 'Shell', inputPreview: String(item.command ?? ''), input: { command: item.command, cwd: item.cwd }, state: 'running' };
    }
    if (item.type === 'fileChange') {
      return { kind: 'tool', id, toolUseId: item.id, name: 'File change', inputPreview: `${item.changes?.length ?? 0} change(s)`, input: item.changes, state: 'running' };
    }
    if (item.type === 'mcpToolCall' || item.type === 'dynamicToolCall') {
      const name = item.tool ?? 'tool';
      return { kind: 'tool', id, toolUseId: item.id, name, inputPreview: JSON.stringify(item.arguments ?? {}).slice(0, 300), input: item.arguments, state: 'running' };
    }
    return undefined;
  }
  private add(block: ConvBlock): void {
    // Says when it was, as a rollout's blocks do: a work card sits after the turn it was filed in (#253).
    const timed = { ts: new Date().toISOString(), ...block } as ConvBlock;
    this.blocks.push(timed);
    this.lastActivityAt = Date.now();
    this.emitAppend([timed]);
  }
  /** Patch the stored block too, so `snapshot()` and `blocks` show what the pane shows. */
  private emitPatchAndStore(patch: { id: string; block: Partial<ConvBlock> }): void {
    const at = this.blocks.findIndex((b) => b.id === patch.id);
    if (at >= 0) this.blocks[at] = { ...this.blocks[at], ...patch.block } as ConvBlock;
    this.emitPatch(patch);
  }
  private touch(): void {
    this.lastActivityAt = Date.now();
    this.stateChanged();
  }
  private setBusy(busy: boolean): void {
    const was = this.lifecycle;
    this.composer.busy = busy;
    this.lastActivityAt = Date.now();
    this.emitComposer(this.composer);
    if (this.lifecycle !== was) this.emitLifecycle(this.lifecycle);
    this.stateChanged();
  }
  shutdown(): void {
    if (this.ended) return;
    this.ended = true;
    for (const sub of this.subs) sub.dispose();
    this.subs = [];
    this.emitLifecycle('ended');
    this.disposeView();
  }
}

export class CodexRunnerService implements SessionExecutor, Disposable {
  readonly provider = 'codex' as const;
  private runners = new Map<string, CodexRunner>();
  private change = new Emitter<void>();
  /**
   * Requests for threads with no runner yet. The server re-sends pending asks
   * right after the `thread/resume` response, in the same breath, so they can
   * arrive before the runner that asked exists. Handed over in `track`.
   */
  private unclaimed: { threadId: string; instance?: string; event: RpcServerRequest }[] = [];
  private subs: Disposable[] = [];
  private readonly log: (message: string) => void;
  constructor(
    private server: Server,
    private rememberModels?: (models: ComposerState['models']) => void,
    private record: {
      /** Records every thread and what became of it, so a restart can offer them back. */
      registry?: ExecutorRegistry;
      locate?: (cwd: string) => { repoRoot?: string; worktree?: string; branch?: string };
      log?: (message: string) => void;
      /** Reads a rollout file into blocks; injectable for tests. */
      readHistory?: (path: string) => Promise<{ blocks: ConvBlock[] }>;
      /** A local endpoint's key by its `safeStorage` ref (#51). Read per request; never recorded. */
      endpointKey?: (ref: string) => Promise<string | undefined>;
    } = {},
  ) {
    this.log = record.log ?? (() => undefined);
    this.subs.push(server.onRequest((event) => {
      const threadId = threadIdOf(event.params);
      if (!threadId || this.runners.has(threadId.toLowerCase())) return;
      this.unclaimed.push({ threadId: threadId.toLowerCase(), instance: server.instance, event });
      if (this.unclaimed.length > 100) this.unclaimed.shift();
    }));
    if (server.onReconnect) this.subs.push(server.onReconnect((event) => void this.reconnected(event)));
  }
  onDidChange = (listener: () => void): Disposable => this.change.event(listener);

  /** The key for a policy's local model provider, if it names one. */
  private async providerKey(policy: LaunchPolicy | undefined): Promise<string | undefined> {
    const ref = parseLaunchPolicy(policy)?.codex?.modelProvider?.keyRef;
    if (!ref || !this.record.endpointKey) return undefined;
    try {
      return await this.record.endpointKey(ref);
    } catch (error) {
      this.log(`codex: could not read an endpoint key: ${String(error)}`);
      return undefined;
    }
  }
  owns(id: string | undefined): boolean { return !!id && this.runners.has(id.toLowerCase()); }
  get(id: string | undefined): CodexRunner | undefined { return id ? this.runners.get(id.toLowerCase()) : undefined; }
  list(): CodexRunner[] { return [...this.runners.values()]; }

  /** Start a thread, or rejoin one with `resume`. The one-object form of `start` / `resume`. */
  async launch(request: LaunchRequest): Promise<CodexRunner> {
    if (request.provider !== 'codex') throw new Error(`CodexRunnerService cannot launch a ${request.provider} session`);
    const launch: CodexLaunch = {
      effort: request.effort,
      permissionMode: request.permissionMode,
      origin: request.origin,
      // A resume or a fork without a policy of its own keeps the original's.
      policy: resumePolicy(this.record.registry, request.resume ?? request.forkFrom, request.policy),
    };
    const runner = request.resume
      ? await this.resume(request.resume, request.cwd, request.initialBlocks ?? [], request.model, launch)
      : request.forkFrom
        ? await this.fork(request.forkFrom, request.cwd, request.initialBlocks ?? [], request.model, launch.policy, launch)
        : await this.start(request.cwd, request.model, launch);
    if (request.initialPrompt) await runner.send(request.initialPrompt);
    return runner;
  }

  async start(cwd: string, model?: string, launch: CodexLaunch = {}): Promise<CodexRunner> {
    const { effort } = launch;
    const result = await this.server.request<any>('thread/start', {
      cwd,
      ...(model ? { model } : {}),
      ...codexThreadParams(launch.policy, effort, await this.providerKey(launch.policy), model),
    });
    const threadId = result?.thread?.id;
    if (typeof threadId !== 'string') throw new Error('Codex App Server returned no thread id');
    const runner = new CodexRunner(
      this.server, threadId, cwd, result?.model ?? model, [], () => this.change.fire(), launch.origin, launch.policy,
    );
    runner.startedWithEffort(effort);
    return this.track(runner, launch);
  }

  /**
   * Rejoin a thread. `launch` is how it was started (from its registry record
   * on a Resume or a reattach): its policy is sent again, and its effort, if
   * given, becomes the thread's from here.
   */
  async resume(
    threadId: string,
    cwd: string,
    initialBlocks: ConvBlock[] = [],
    model?: string,
    options: CodexLaunch & { historyFromServer?: boolean } = {},
  ): Promise<CodexRunner> {
    const key = threadId.toLowerCase();
    const existing = this.runners.get(key);
    if (existing) return existing;
    options = { ...options, policy: resumePolicy(this.record.registry, threadId, options.policy) };
    const result = await this.server.request<any>('thread/resume', {
      threadId,
      ...codexThreadParams(options.policy, options.effort, await this.providerKey(options.policy), model),
    });
    const resumedId = result?.thread?.id ?? threadId;
    const runner = new CodexRunner(
      this.server, resumedId, cwd, result?.thread?.model ?? result?.model ?? model, initialBlocks, () => this.change.fire(),
      options.origin, options.policy,
    );
    runner.startedWithEffort(options.effort);
    const mark = runner.blockCount;
    this.track(runner, options);
    runner.resumed(result);
    if (options.historyFromServer) await this.reloadHistory(runner, result, mark);
    return runner;
  }

  /**
   * Rejoin the threads the last run of the app was driving (`records`: the
   * registry's Codex sessions that were live when it stopped). One still
   * loaded in the host server comes back exactly as it was, running or
   * waiting, and the server re-sends its pending asks after `thread/resume`.
   * One it has unloaded (idle for a minute with nobody attached, which is
   * every idle thread after a quit) is loaded again from disk; nothing of it
   * was in flight. A thread with no turns cannot be, and is dropped.
   */
  async reattach(records: {
    sessionId: string;
    cwd: string;
    launch?: { model?: string; effort?: string; permissionMode?: string; policy?: LaunchPolicy };
    origin?: unknown;
  }[]): Promise<{
    reattached: string[];
    elsewhere: string[];
    dropped: string[];
    failed: string[];
  }> {
    const out = { reattached: [] as string[], elsewhere: [] as string[], dropped: [] as string[], failed: [] as string[] };
    for (const record of records) {
      try {
        await this.resume(record.sessionId, record.cwd, [], record.launch?.model, {
          historyFromServer: true,
          origin: record.origin,
          // The thread already has its effort; only the policy is sent again, and recorded as it was.
          permissionMode: record.launch?.permissionMode as PermissionModeName | undefined,
          policy: record.launch?.policy,
        });
        out.reattached.push(record.sessionId);
      } catch (error) {
        const kind = classifyResumeError(error);
        if (kind === 'open-elsewhere') {
          this.record.registry?.setState(record.sessionId, 'stopped', 'open-elsewhere');
          out.elsewhere.push(record.sessionId);
        } else if (kind === 'no-rollout') {
          this.record.registry?.forget?.(record.sessionId);
          out.dropped.push(record.sessionId);
        } else {
          this.log(`codex: could not rejoin ${record.sessionId}: ${String(error)}`);
          out.failed.push(record.sessionId);
        }
      }
    }
    return out;
  }

  /** Every thread the server has loaded, across pages. */
  async loadedThreads(): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < 20; page++) {
      const result = await this.server.request<any>('thread/loaded/list', cursor ? { cursor } : {});
      for (const id of result?.data ?? []) if (typeof id === 'string') ids.push(id);
      cursor = result?.nextCursor;
      if (!cursor) break;
    }
    return ids;
  }

  /** How many loaded threads have a turn running (or waiting on an ask): what a server stop would interrupt. */
  async activeThreads(): Promise<number> {
    let active = 0;
    for (const threadId of await this.loadedThreads()) {
      const owned = this.get(threadId);
      if (owned) {
        if (owned.lifecycle === 'running' || owned.session.status === 'blocked') active++;
        continue;
      }
      const read = await this.server.request<any>('thread/read', { threadId }).catch(() => undefined);
      if (read?.thread?.status?.type === 'active') active++;
    }
    return active;
  }

  /**
   * The connection came back. The same server still has every thread and
   * re-sends their pending asks on resume; a new server has lost everything
   * that was in flight, so the runners say so first.
   */
  private async reconnected(event: ReconnectEvent): Promise<void> {
    this.unclaimed = [];
    for (const runner of this.list()) {
      // Marked first, so the restart note is kept when the history is re-read.
      const mark = runner.blockCount;
      if (event.restarted) runner.serverRestarted();
      await this.rejoin(runner, mark);
    }
  }

  private async rejoin(runner: CodexRunner, mark: number): Promise<void> {
    let result: any;
    try {
      // A new connection (or a new server) must not get a looser thread than the one it lost.
      result = await this.server.request<any>('thread/resume', {
        threadId: runner.threadId,
        ...codexThreadParams(runner.policy, undefined, await this.providerKey(runner.policy), runner.composer.model),
      });
    } catch (error) {
      const kind = classifyResumeError(error);
      if (kind === 'open-elsewhere') {
        runner.markElsewhere();
        this.record.registry?.setState(runner.threadId, 'stopped', 'open-elsewhere');
        this.log(`codex: ${runner.threadId} is open in another app; showing it read-only`);
      } else if (kind === 'no-rollout') {
        // Never sent a message, and the server that knew it is gone.
        this.drop(runner.threadId);
        this.record.registry?.forget?.(runner.threadId);
      } else {
        this.log(`codex: could not rejoin ${runner.threadId}: ${String(error)}`);
      }
      return;
    }
    runner.resumed(result);
    await this.reloadHistory(runner, result, mark);
  }

  /** Read what happened while nobody was connected from the rollout, when the server says where it is. */
  private async reloadHistory(runner: CodexRunner, result: any, mark: number): Promise<void> {
    const file = result?.thread?.path;
    if (typeof file !== 'string' || !file) return;
    try {
      const history = await (this.record.readHistory ?? readRolloutBlocks)(file);
      runner.rebuild(history.blocks, mark);
    } catch (error) {
      this.log(`codex: could not read the history of ${runner.threadId}: ${String(error)}`);
    }
  }

  /** Forget a runner without touching the thread or its record: it was never ours to release. */
  drop(threadId: string): void {
    const key = threadId.toLowerCase();
    const runner = this.runners.get(key);
    if (!runner) return;
    this.runners.delete(key);
    runner.shutdown();
    this.change.fire();
  }
  /**
   * A new thread with this one's history, working in `cwd`. A policy the
   * original had comes with it. `cwd` goes on `thread/fork` itself: without
   * it the fork's tools run in the original's directory (measured, #54, app-server
   * 0.155.0-alpha.16.3). `launch`: how an orchestrated fork was asked for (its origin and effort).
   */
  async fork(threadId: string, cwd: string, initialBlocks: ConvBlock[] = [], model?: string, policy?: LaunchPolicy, launch: CodexLaunch = {}): Promise<CodexRunner> {
    const effort = launch.effort;
    const result = await this.server.request<any>('thread/fork', { threadId, cwd, ...codexThreadParams(policy, effort, await this.providerKey(policy), model) });
    const forkedId = result?.thread?.id;
    if (typeof forkedId !== 'string') throw new Error('Codex App Server returned no forked thread id');
    const runner = new CodexRunner(
      this.server, forkedId, cwd, result?.thread?.model ?? result?.model ?? model, initialBlocks, () => this.change.fire(), launch.origin, policy,
    );
    runner.startedWithEffort(effort);
    return this.track(runner, { ...launch, policy });
  }
  private track(runner: CodexRunner, launch: CodexLaunch = {}): CodexRunner {
    this.runners.set(runner.threadId.toLowerCase(), runner);
    runner.endHook = () => this.release(runner.threadId);
    const place = this.record.locate?.(runner.cwd) ?? {};
    this.record.registry?.live({
      sessionId: runner.threadId,
      provider: 'codex',
      cwd: runner.cwd,
      repoRoot: place.repoRoot,
      worktree: place.worktree,
      branchAtStart: place.branch,
      launch: { model: runner.composer.model, effort: launch.effort, permissionMode: launch.permissionMode, policy: runner.policy },
      origin: runner.origin,
    });
    this.change.fire();
    this.loadModels(runner);
    const key = runner.threadId.toLowerCase();
    const mine = this.unclaimed.filter((u) => u.threadId === key && u.instance === this.server.instance);
    this.unclaimed = this.unclaimed.filter((u) => u.threadId !== key);
    for (const u of mine) runner.handleRequest(u.event);
    return runner;
  }
  release(threadId: string): void {
    const key = threadId.toLowerCase();
    const runner = this.runners.get(key);
    if (!runner) return;
    this.runners.delete(key);
    runner.shutdown();
    // Released on purpose (Close, Release): stopped here, not interrupted.
    this.record.registry?.setState(runner.threadId, 'stopped');
    void this.server.request('thread/unsubscribe', { threadId }).catch(() => undefined);
    this.change.fire();
  }
  private loadModels(runner: CodexRunner): void {
    void this.server.request<any>('model/list', { includeHidden: false }).then((list) => {
      const models = (list?.data ?? []).map((entry: any) => ({
        value: String(entry.model ?? entry.id),
        label: String(entry.displayName ?? entry.model ?? entry.id),
        resolved: String(entry.model ?? entry.id),
        effortLevels: Array.isArray(entry.supportedReasoningEfforts)
          ? entry.supportedReasoningEfforts.map((level: any) => String(level.reasoningEffort ?? level.effort ?? level))
          : undefined,
        ...(typeof entry.description === 'string' && entry.description !== '' ? { description: entry.description } : {}),
        ...(Array.isArray(entry.inputModalities) ? { inputModalities: entry.inputModalities.map(String) } : {}),
      }));
      runner.setModels(models);
      this.rememberModels?.(models);
    }).catch(() => undefined);
  }
  /**
   * Stop driving every thread. With the host server they keep running there,
   * and their records stay `live`, so the next start rejoins them.
   */
  dispose(): void {
    for (const sub of this.subs) sub.dispose();
    for (const runner of this.runners.values()) runner.shutdown();
    this.runners.clear();
    this.server.dispose?.();
    this.change.dispose();
  }
}
