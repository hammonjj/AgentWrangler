/**
 * The daemon's half of attention records (#201; `docs/plans/attention-metrics.md`).
 *
 * `observe` is handed the decorated session list (archive, pause and runner state applied) on
 * every change and turns the differences into `status.changed`, `ask.opened`, `ask.answered`
 * (for an ask settled where we cannot see) and `session.lifecycle` records. The approvals,
 * the close action, the notifier and the browser connections call in with what only they know.
 * A timer writes `load.sample`s.
 *
 * Ids, enums, times and counts only: a session is its key, a project its repo name.
 */
import type { RequestContext } from '../access';
import type { Disposable } from '../events';
import {
  ATTENTION_VERSION,
  type AskAnswer,
  type AskKind,
  type AttentionClient,
  type AttentionRecord,
  type AttentionReport,
  type LifecycleAction,
  type NotifyChannel,
  type NotifyKind,
  type PresenceState,
  type PromptWhere,
  type StartedWhere,
  routeFeature,
} from '../../shared/attention';
import type { AgentSession } from '../../shared/model';
import type { ReadBy, ReadState } from '../../shared/readState';
import type { ParkBy } from '../../shared/parking';
import type { SuppressReason } from '../../shared/notifyPolicy';
import { attentionTotal, attentionV1 } from '../../shared/tabAttention';
import type { AttentionLog } from './attentionLog';

export const LOAD_SAMPLE_MS = 60_000;
export const LOAD_HEARTBEAT_MS = 10 * 60_000;
const MAX_NOTICES = 200;
/**
 * Deliveries for one session this close together are one event (#202): the tab, push and
 * Discord copies of one finish share a `group`. The same window the report uses to count
 * notices (`NOTICE_SAME_MS`).
 */
export const NOTICE_GROUP_MS = 60_000;
/** After the first list, new sessions are taken as already running for this long. */
export const SETTLE_MS = 60_000;

/** Distributes `Omit` over the union, so each kind keeps its own fields. */
type Body<R> = R extends unknown ? Omit<R, 'v' | 'id' | 'at'> : never;
type RecordBody = Body<AttentionRecord>;

interface Seen {
  status: AgentSession['status'];
  archived: boolean;
  paused: boolean;
  runnerOwned: boolean;
  project?: string;
  provider: string;
  ask?: { kind: AskKind; id: string; synthetic?: true; openedAt?: number; answered: boolean };
}

export interface AttentionRecorderOptions {
  log: Pick<AttentionLog, 'append' | 'isEnabled'>;
  now?: () => number;
  /** For ids a test can repeat. Default `Math.random`. */
  random?: () => number;
  setInterval?: (run: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  /**
   * The repo name for a session the list has not shown yet (#202): a conversation started here
   * is opened, and written to, before the store registers it. Without this its first records
   * have no project and the report files them under `unknown`.
   */
  projectOf?: (key: string) => string | undefined;
}

/** Who a request came from, as an attention record names it. */
export function clientOf(ctx: RequestContext | undefined): AttentionClient {
  if (!ctx) return 'daemon';
  if (ctx.via === 'browser') return ctx.deviceScope ?? 'lan';
  return ctx.via;
}

/** Where a session was started, from what the row says about its process. */
export function startedWhere(s: Pick<AgentSession, 'runnerOwned' | 'entrypoint' | 'client'>): StartedWhere {
  if (s.runnerOwned) return 'aw';
  const e = `${s.entrypoint ?? ''} ${s.client ?? ''}`.toLowerCase();
  if (/vscode|cursor|jetbrains|ide|editor|zed/.test(e)) return 'editor';
  if (/\bcli\b|terminal|tty/.test(e)) return 'terminal';
  return 'other';
}

/** What a blocked session is asking for, and the id of that ask. */
export function askOf(s: AgentSession, at: number): { kind: AskKind; id: string; synthetic?: true } | undefined {
  if (s.status !== 'blocked') return undefined;
  if (s.pendingPlan) return { kind: 'plan', id: s.pendingPlan.requestId };
  if (s.pendingQuestion) return { kind: 'question', id: s.pendingQuestion.requestId };
  // No request id to tell one ask from the next: the ask lasts as long as the block does.
  if (s.blockedReason === 'Question') return { kind: 'question', id: `t${at.toString(36)}`, synthetic: true };
  if (s.permissionRequestId) return { kind: 'permission', id: s.permissionRequestId };
  return { kind: 'permission', id: `t${at.toString(36)}`, synthetic: true };
}

export class AttentionRecorder implements Disposable {
  private readonly now: () => number;
  private readonly prefix: string;
  private seq = 0;
  private seen = new Map<string, Seen>();
  private baselined = false;
  private settlesAt = 0;
  private lastSessions: readonly AgentSession[] = [];
  private lastSample?: { sig: string; at: number; live: number };
  private notices = new Map<string, string>();
  private groups = new Map<string, { id: string; at: number }>();
  private lastPresence?: PresenceState;
  private timer: unknown;

  constructor(private readonly opts: AttentionRecorderOptions) {
    this.now = opts.now ?? (() => Date.now());
    const random = opts.random ?? Math.random;
    this.prefix = `${this.now().toString(36)}${Math.floor(random() * 36 ** 4).toString(36)}`;
  }

  /** Load samples every minute, until disposed. */
  start(): this {
    const set = this.opts.setInterval ?? ((run, ms) => setInterval(run, ms).unref());
    this.timer ??= set(() => this.sample(), LOAD_SAMPLE_MS);
    return this;
  }

  dispose(): void {
    if (this.timer !== undefined) (this.opts.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
  }

  /** The session list changed. The first call only takes a baseline: nothing before it was watched. */
  observe(sessions: readonly AgentSession[]): void {
    this.lastSessions = sessions;
    if (!this.opts.log.isEnabled) {
      // Off records nothing; the baseline is retaken when it comes back on, so nothing is invented.
      this.seen.clear();
      this.baselined = false;
      return;
    }
    const at = this.now();
    const first = !this.baselined;
    if (first) this.settlesAt = at + SETTLE_MS;
    this.baselined = true;
    // Sessions that turn up while the daemon is still finding them (Codex threads rejoining,
    // hosts reattaching) were already running: they are part of the baseline, not new.
    const settling = at < this.settlesAt;
    const next = new Map<string, Seen>();
    for (const s of sessions) {
      const prev = this.seen.get(s.key);
      const cur: Seen = {
        status: s.status,
        archived: s.archived === true,
        paused: s.paused === true,
        runnerOwned: s.runnerOwned === true,
        provider: s.provider,
        ...(s.projectName ? { project: s.projectName } : {}),
      };
      const who = { session: s.key, provider: s.provider, ...(s.projectName ? { project: s.projectName } : {}) };
      if (!prev) {
        if (!settling && s.status !== 'ended') this.write(at, { ...who, kind: 'session.lifecycle', action: 'started', where: startedWhere(s) });
      } else {
        if (prev.status !== s.status) {
          const idle = s.status === 'waiting' || s.status === 'done' ? { idle: s.idleReason ?? 'unknown' } : {};
          this.write(at, { ...who, kind: 'status.changed', from: prev.status, to: s.status, source: s.statusIsEstimated ? 'inference' : 'hooks', ...idle });
          if (s.status === 'ended') this.lifecycleNow(at, who, 'ended');
          // A Codex thread has no hooks: one that Agent Wrangler runs only starts a turn from a
          // prompt sent through it, so a turn starting is that prompt (#202).
          if (s.provider !== 'claude' && cur.runnerOwned && s.status === 'busy' && (prev.status === 'waiting' || prev.status === 'done')) {
            this.write(at, { ...who, kind: 'prompt.submitted', where: 'aw' });
          }
        }
        if (prev.archived !== cur.archived) this.lifecycleNow(at, who, cur.archived ? 'archived' : 'unarchived');
        if (prev.paused !== cur.paused) this.lifecycleNow(at, who, cur.paused ? 'paused' : 'resumed');
        if (prev.runnerOwned !== cur.runnerOwned && s.status !== 'ended') this.lifecycleNow(at, who, cur.runnerOwned ? 'taken-over' : 'released');
      }
      // The ask: one that closed without an answer through us was settled elsewhere.
      const ask = askOf(s, at);
      const prevAsk = prev?.ask;
      const same = prevAsk && ask && prevAsk.kind === ask.kind && (prevAsk.id === ask.id || (prevAsk.synthetic === true && ask.synthetic === true));
      if (prevAsk && !same) this.closeOutside(at, who, prevAsk);
      if (same && prevAsk) cur.ask = prevAsk;
      else if (ask) {
        cur.ask = { ...ask, answered: false, ...(first || !prev ? {} : { openedAt: at }) };
        if (!first && prev) this.write(at, { ...who, kind: 'ask.opened', ask: ask.kind, askId: ask.id });
      }
      next.set(s.key, cur);
    }
    for (const [key, prev] of this.seen) {
      if (next.has(key)) continue;
      const who = { session: key, provider: prev.provider, ...(prev.project ? { project: prev.project } : {}) };
      if (prev.ask) this.closeOutside(at, who, prev.ask);
      if (prev.status !== 'ended') this.lifecycleNow(at, who, 'ended');
    }
    this.seen = next;
  }

  /** An answer applied through `approvals.ts`, from whichever client gave it. */
  askAnswered(key: string, ask: AskKind, answer: AskAnswer, client: AttentionClient): void {
    const at = this.now();
    const s = this.seen.get(key);
    const open = s?.ask && s.ask.kind === ask && !s.ask.answered ? s.ask : undefined;
    if (open) open.answered = true;
    this.write(at, {
      ...this.who(key),
      client,
      kind: 'ask.answered',
      ask,
      answer,
      ...(open ? { askId: open.id } : {}),
      ...(open?.openedAt !== undefined ? { latencyMs: Math.max(0, at - open.openedAt) } : {}),
    });
  }

  /** A lifecycle action only its caller sees: a close, an assignment. */
  lifecycle(key: string, action: LifecycleAction, extra: { how?: 'x' | 'menu'; client?: AttentionClient } = {}): void {
    this.write(this.now(), {
      ...this.who(key),
      ...(extra.client ? { client: extra.client } : {}),
      kind: 'session.lifecycle',
      action,
      ...(extra.how ? { how: extra.how } : {}),
    });
  }

  /** A read-state transition (#203): exactly one record per change, from `ReadStateService`. */
  readChanged(key: string, read: ReadState, by: ReadBy, extra: { client?: AttentionClient; snoozeMs?: number } = {}): void {
    this.write(this.now(), {
      ...this.who(key),
      ...(extra.client ? { client: extra.client } : {}),
      kind: 'session.read',
      read,
      by,
      ...(extra.snoozeMs !== undefined ? { snoozeMs: Math.max(0, Math.round(extra.snoozeMs)) } : {}),
    });
  }

  /** A session went into or out of Parked (#210): one record each way, from `ReadStateService`. */
  parkChanged(key: string, kind: 'parked' | 'unparked', by: ParkBy, extra: { client?: AttentionClient; idleMs: number }): void {
    this.write(this.now(), {
      ...this.who(key),
      ...(extra.client ? { client: extra.client } : {}),
      kind: kind === 'parked' ? 'session.parked' : 'session.unparked',
      by,
      idleMs: Math.max(0, Math.round(extra.idleMs)),
    });
  }

  /** A "needs you" notice was delivered. Its record id, which a tapped notice is joined to by `tag`. */
  notifySent(key: string, notify: NotifyKind, channel: NotifyChannel, tag?: string): string | undefined {
    if (!this.opts.log.isEnabled) return undefined;
    const at = this.now();
    const rid = this.nextId();
    // Every channel's copy of one event shares the first copy's id as its group (#202).
    const open = this.groups.get(key);
    const group = open && at - open.at < NOTICE_GROUP_MS ? open.id : rid;
    const id = this.write(at, { ...this.who(key), client: 'daemon', kind: 'notify.sent', notify, channel, group }, rid);
    if (id && group === rid) {
      this.groups.delete(key);
      this.groups.set(key, { id: rid, at });
      if (this.groups.size > MAX_NOTICES) this.groups.delete(this.groups.keys().next().value as string);
    }
    if (id && tag && channel !== 'discord') {
      this.notices.delete(tag);
      this.notices.set(tag, id);
      if (this.notices.size > MAX_NOTICES) this.notices.delete(this.notices.keys().next().value as string);
    }
    return id;
  }

  /**
   * The batched notice for stale finished work was delivered (#211): `notify.sent` with
   * `digestOf`, no session, and a group of its own. Its id, joined to a tap by `tag`.
   */
  notifyDigest(count: number, channel: NotifyChannel, tag?: string): string | undefined {
    if (!this.opts.log.isEnabled) return undefined;
    const rid = this.nextId();
    const id = this.write(this.now(), { client: 'daemon', kind: 'notify.sent', notify: 'done', channel, group: rid, digestOf: Math.max(0, Math.round(count)) }, rid);
    if (id && tag && channel !== 'discord') {
      this.notices.delete(tag);
      this.notices.set(tag, id);
      if (this.notices.size > MAX_NOTICES) this.notices.delete(this.notices.keys().next().value as string);
    }
    return id;
  }

  /** A notice the policy held back (#211), and why. `key` when it was about one session. */
  notifySuppressed(key: string | undefined, reason: SuppressReason): void {
    this.write(this.now(), { ...(key ? this.who(key) : {}), client: 'daemon', kind: 'notify.suppressed', reason });
  }

  /** *Mute* was turned on for `ms` (#211), from `client`. */
  notifyMuted(ms: number, client?: AttentionClient): void {
    this.write(this.now(), { ...(client ? { client } : {}), kind: 'notify.muted', ms: Math.max(0, Math.round(ms)) });
  }

  /**
   * A prompt reached a session (#202): a `UserPromptSubmit` hook (`outside` unless Agent
   * Wrangler runs the process), or a send through Agent Wrangler. No text.
   */
  promptSubmitted(key: string, where: PromptWhere, client?: AttentionClient): void {
    this.write(this.now(), { ...this.who(key), ...(client ? { client } : {}), kind: 'prompt.submitted', where });
  }

  /**
   * The person's presence (#202), written only when it changes. `at` dates a record to the
   * past: the sleep watcher only learns of a sleep on waking, and the sleep began `gap` ago.
   */
  presence(state: PresenceState, at?: number): void {
    if (!this.opts.log.isEnabled) {
      this.lastPresence = undefined;
      return;
    }
    if (state === this.lastPresence) return;
    if (this.write(at ?? this.now(), { client: 'daemon', kind: 'presence', state })) this.lastPresence = state;
  }

  /** A browser's report, already parsed and admitted. Stamped with the daemon's clock and the client. */
  report(r: AttentionReport, client: AttentionClient): void {
    const at = this.now();
    const who = r.session ? this.who(r.session) : {};
    const rec: RecordBody | undefined = (() => {
      switch (r.kind) {
        case 'pane.opened':
          return { ...who, client, kind: r.kind, via: r.via };
        case 'pane.left':
          return { ...who, client, kind: r.kind, visibleMs: r.visibleMs, scrolledToEnd: r.scrolledToEnd, replied: r.replied };
        case 'compose.sent':
          return { ...who, client, kind: r.kind, queued: r.queued, hadAttachment: r.hadAttachment };
        case 'tab.visibility':
          return { client, kind: r.kind, state: r.state, route: r.route };
        case 'feature.used':
          return { client, kind: r.kind, feature: routeFeature(r.route), via: 'route' };
        case 'inbox.filter':
          return { client, kind: r.kind, filter: r.filter };
        case 'inbox.action':
          return { ...who, client, kind: r.kind, action: r.action, where: r.where };
        case 'row.peek':
          return { ...who, client, kind: r.kind, how: r.how, ms: r.ms };
        case 'handoff.shown':
          return { ...who, client, kind: r.kind, read: r.read, evidence: [...r.evidence] };
        case 'inbox.next':
          return { ...who, client, kind: r.kind, via: r.via, target: r.target };
        case 'notify.clicked': {
          const nid = r.tag ? this.notices.get(r.tag) : undefined;
          return { ...who, client, kind: r.kind, ...(nid ? { nid } : {}) };
        }
      }
    })();
    if (rec) this.write(at, rec, `b-${client}-${r.id}`);
  }

  /** One load sample, unless nothing moved since the last and it is not yet ten minutes on. */
  sample(): void {
    if (!this.opts.log.isEnabled) return;
    const at = this.now();
    const rows = this.lastSessions.filter((s) => !s.archived && s.status !== 'ended');
    const running = rows.filter((s) => !s.paused);
    const count = (pred: (s: AgentSession) => boolean) => running.filter(pred).length;
    const counts = {
      live: rows.length,
      busy: count((s) => s.status === 'busy'),
      permission: count((s) => askOf(s, at)?.kind === 'permission'),
      question: count((s) => askOf(s, at)?.kind === 'question'),
      plan: count((s) => askOf(s, at)?.kind === 'plan'),
      waiting: count((s) => s.status === 'waiting'),
      done: count((s) => s.status === 'done'),
      stuck: count((s) => s.status === 'stuck'),
      paused: rows.length - running.length,
      attention: attentionV1(this.lastSessions),
      // D1 (#204): asks + unread finished work. Sessions only, like `attention` (no missions here).
      attentionV2: attentionTotal(this.lastSessions, 0, at),
    };
    const last = this.lastSample;
    // Nothing live and nothing was: quiet. Nothing live now but something was: one zero sample closes the span.
    if (counts.live === 0 && (!last || last.live === 0)) return;
    const sig = JSON.stringify(counts);
    if (last && last.sig === sig && at - last.at < LOAD_HEARTBEAT_MS) return;
    if (this.write(at, { client: 'daemon', kind: 'load.sample', ...counts })) this.lastSample = { sig, at, live: counts.live };
  }

  private who(key: string): { session: string; project?: string; provider?: string } {
    const s = this.seen.get(key);
    const provider = s?.provider ?? (key.includes(':') ? key.slice(0, key.indexOf(':')) : undefined);
    // Not in the list yet (a conversation just started here): ask the app for its repo name (#202).
    const project = s?.project ?? (s ? undefined : this.lookUpProject(key));
    return { session: key, ...(project ? { project } : {}), ...(provider ? { provider } : {}) };
  }

  private lookUpProject(key: string): string | undefined {
    try {
      return this.opts.projectOf?.(key) || undefined;
    } catch {
      return undefined;
    }
  }

  private lifecycleNow(at: number, who: { session: string; project?: string; provider?: string }, action: LifecycleAction): void {
    this.write(at, { ...who, kind: 'session.lifecycle', action });
  }

  private closeOutside(at: number, who: { session: string; project?: string; provider?: string }, ask: NonNullable<Seen['ask']>): void {
    if (ask.answered) return;
    this.write(at, {
      ...who,
      kind: 'ask.answered',
      ask: ask.kind,
      askId: ask.id,
      outside: true,
      ...(ask.openedAt !== undefined ? { latencyMs: Math.max(0, at - ask.openedAt) } : {}),
    });
  }

  private nextId(): string {
    return `${this.prefix}-${(++this.seq).toString(36)}`;
  }

  private write(at: number, body: RecordBody, id?: string): string | undefined {
    const rid = id ?? this.nextId();
    const record = { v: ATTENTION_VERSION, id: rid, at, ...body } as AttentionRecord;
    return this.opts.log.append(record) ? rid : undefined;
  }
}
