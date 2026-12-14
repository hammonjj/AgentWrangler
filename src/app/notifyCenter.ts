/**
 * The daemon's one notification policy (#211; `docs/plans/triage-inbox.md` D5): every notice
 * goes through here, whatever sends it and whatever carries it.
 *
 * - `ask(session)`: a session started waiting on a permission, a question or a plan. Sent
 *   right away, to one channel.
 * - `finished(session)`: a turn ended (`waiting`/`done`). Held (`stale-wait`) unless
 *   `notify.finishedImmediately` is on; `check()` later batches finished work that is still
 *   unread after `notify.staleAfterMinutes` into one digest, at most one per
 *   `notify.digestIntervalMinutes`.
 * - `other(notice)`: the app's own notices (missions, jobs, proposals, PR sweeps), which
 *   reach it as `host.notify`. Right away, to one channel.
 *
 * Channels are attached by whoever owns them: browser tabs and Web Push by the daemon's
 * clients (`attachChannels`).
 *
 * The rules are pure (`src/shared/notifyPolicy.ts`); this keeps the state they need (what
 * the digest has counted, recent tags) and the attention records (`notify.sent`,
 * `notify.suppressed`).
 */
import type { HostNotice, HostStorage } from '../host/hostServices';
import type { Disposable } from '../core/events';
import type { NotifyKind, PresenceState } from '../shared/attention';
import type { AgentSession } from '../shared/model';
import {
  NOTICE_REPEAT_MS,
  channelAvailability,
  decideDelivery,
  decideNotice,
  digestNotice,
  digestTag,
  planDigest,
  type ChannelFacts,
  type NoticeEventKind,
  type NotifyChannel,
  type NotifyPolicySettings,
  type NotifySwitches,
  type StaleCandidate,
  type SuppressReason,
} from '../shared/notifyPolicy';

/** One local channel: can it take a notice now, and send one (true when it reached somebody). */
export interface LocalNoticeChannel {
  available(): boolean;
  send(notice: HostNotice): boolean;
}

export interface NotifyChannels {
  /** Browser tabs with notifications allowed. Each tab still hides its copy while it is being looked at. */
  tab?: LocalNoticeChannel;
  /** Web Push to paired devices, through the relay. */
  push?: LocalNoticeChannel;
  /** The Mac's own banner. None in the daemon today (#161). */
  mac?: LocalNoticeChannel;
}

export interface NotifyRecorder {
  sent(key: string, notify: NotifyKind, channel: NotifyChannel, tag?: string): void;
  digest(count: number, channel: NotifyChannel, tag?: string): void;
  suppressed(key: string | undefined, reason: SuppressReason): void;
}

export interface NotifyCenterOptions {
  now?: () => number;
  settings: () => NotifyPolicySettings;
  switches: () => NotifySwitches;
  presence: () => PresenceState | undefined;
  record: NotifyRecorder;
  /** Where the digest's memory is kept across restarts (`state.json`). */
  storage: HostStorage;
  /** The live, decorated list: read state applied. */
  sessions: () => readonly AgentSession[];
  /** When a session's finished work became unread: its latest unread turn's end (`unreadSinceOf`). */
  unreadSince: (key: string) => number | undefined;
  /** Sessions whose notices someone else sends (an orchestrated attempt: its mission says it). */
  quiet?: (s: AgentSession) => boolean;
  /** A session's notice, for tabs and push. */
  sessionNotice: (s: AgentSession) => { title: string; body: string } | undefined;
  /** Clicked on a host banner: bring the session forward. */
  onClick?: (key: string | undefined) => void;
  log?: (line: string) => void;
  setInterval?: (run: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

export const MUTE_KEY = 'agentWrangler.notify.mutedUntil';
export const DIGEST_KEY = 'agentWrangler.notify.digest';
/** How often the digest is looked at, besides on every store update. */
export const DIGEST_CHECK_MS = 30_000;

interface DigestMemory {
  lastAt?: number;
  /** key → the `unreadSince` it was counted under. */
  counted: Record<string, number>;
}

export class NotifyCenter implements Disposable {
  private readonly now: () => number;
  private channels: NotifyChannels = {};
  private readonly recent = new Map<string, number>();
  /** Stale sessions already logged as held by the digest window, by `unreadSince`. */
  private readonly held = new Map<string, number>();
  private memory: DigestMemory;
  private timer: unknown;


  constructor(private readonly opts: NotifyCenterOptions) {
    this.now = opts.now ?? (() => Date.now());
    // *Mute 1h* was removed (#223): a mute stored by an older build is ignored and cleared.
    if (opts.storage.get<number | undefined>(MUTE_KEY, undefined) !== undefined) void opts.storage.update(MUTE_KEY, undefined);
    const raw = opts.storage.get<DigestMemory | undefined>(DIGEST_KEY, undefined);
    this.memory = {
      ...(raw && typeof raw.lastAt === 'number' ? { lastAt: raw.lastAt } : {}),
      counted: raw && raw.counted && typeof raw.counted === 'object' ? { ...raw.counted } : {},
    };
  }

  start(): this {
    const set = this.opts.setInterval ?? ((run, ms) => setInterval(run, ms).unref());
    this.timer ??= set(() => this.check(), DIGEST_CHECK_MS);
    return this;
  }

  dispose(): void {
    if (this.timer !== undefined) (this.opts.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
  }

  /** The daemon's clients hand over browser tabs and Web Push (and a Mac banner, were there one). */
  attachChannels(channels: NotifyChannels): Disposable {
    this.channels = channels;
    return { dispose: () => (this.channels === channels ? (this.channels = {}) : undefined) };
  }

  // ---- events ----

  /** A session started asking. One delivery, or one suppression, per ask. */
  ask(s: AgentSession): void {
    if (this.opts.quiet?.(s)) return;
    const tag = sessionNoticeTag(s);
    if (this.repeated(tag)) return this.opts.record.suppressed(s.key, 'channel-dedupe');
    const decision = decideNotice('ask', this.context('ask'));
    if ('suppress' in decision) return this.opts.record.suppressed(s.key, decision.suppress);
    this.deliverLocal(decision.deliver, s, 'ask', tag);
  }

  /** A turn ended in `waiting` or `done`. */
  finished(s: AgentSession): void {
    if (this.opts.quiet?.(s)) return;
    const notify: NotifyKind = s.status === 'done' ? 'done' : 'waiting';
    const tag = sessionNoticeTag(s);
    if (this.repeated(tag)) return this.opts.record.suppressed(s.key, 'channel-dedupe');
    const decision = decideNotice('finished', this.context('finished'));
    if ('suppress' in decision) return this.opts.record.suppressed(s.key, decision.suppress);
    this.deliverLocal(decision.deliver, s, notify, tag);
  }

  /** One of the app's own notices (`host.notify`). */
  other(notice: HostNotice): void {
    if (notice.tag !== undefined && this.repeated(notice.tag)) return;
    const decision = decideDelivery('other', this.context('other'));
    if ('suppress' in decision) return;
    this.channels[decision.deliver]?.send(notice);
  }

  /**
   * The digest: finished work still unread after `staleAfterMinutes`, at most one notice per
   * `digestIntervalMinutes`. Run on every store update and every `DIGEST_CHECK_MS`.
   */
  check(): void {
    const now = this.now();
    const settings = this.opts.settings();
    const candidates = this.candidates(now);
    const live = new Set(candidates.map((c) => c.key));
    // Forget what is no longer waiting: reviewed, snoozed, busy again, gone.
    let pruned = false;
    for (const key of Object.keys(this.memory.counted)) {
      if (!live.has(key)) {
        delete this.memory.counted[key];
        pruned = true;
      }
    }
    for (const key of this.held.keys()) if (!live.has(key)) this.held.delete(key);
    if (settings.finishedImmediately) {
      if (pruned) this.save();
      return;
    }
    const plan = planDigest({
      now,
      settings,
      lastDigestAt: this.memory.lastAt,
      candidates,
      sent: new Map(Object.entries(this.memory.counted)),
    });
    const since = new Map(candidates.map((c) => [c.key, c.unreadSince]));
    switch (plan.action) {
      case 'none':
        if (pruned) this.save();
        return;
      case 'window':
        for (const key of plan.fresh) {
          if (this.held.get(key) === since.get(key)) continue;
          this.held.set(key, since.get(key)!);
          this.opts.record.suppressed(key, 'digest-window');
        }
        if (pruned) this.save();
        return;
      case 'send': {
        const decision = decideDelivery('digest', this.context('digest'));
        for (const key of plan.fresh) this.memory.counted[key] = since.get(key)!;
        if ('suppress' in decision) {
          for (const key of plan.fresh) this.opts.record.suppressed(key, decision.suppress);
          this.save();
          return;
        }
        this.memory.lastAt = now;
        this.held.clear();
        this.save();
        this.sendDigest(decision.deliver, plan.count, settings, now);
        return;
      }
    }
  }

  // ---- internals ----

  private candidates(now: number): StaleCandidate[] {
    const out: StaleCandidate[] = [];
    for (const s of this.opts.sessions()) {
      if (s.status !== 'waiting' && s.status !== 'done') continue;
      if (s.read !== 'unread' || s.archived) continue;
      // Paused is in Running (plan §3), not waiting on the person: no digest for it.
      if (s.paused) continue;
      if (this.opts.quiet?.(s)) continue;
      out.push({ key: s.key, unreadSince: this.opts.unreadSince(s.key) ?? now });
    }
    return out;
  }

  private sendDigest(channel: NotifyChannel, count: number, settings: NotifyPolicySettings, now: number): void {
    const words = digestNotice(count, settings);
    const tag = digestTag(now);
    const ok = this.channels[channel]?.send({ ...words, tag, onClick: () => this.opts.onClick?.(undefined) }) ?? false;
    if (ok) this.opts.record.digest(count, channel, tag);
  }

  private deliverLocal(channel: NotifyChannel, s: AgentSession, notify: NotifyKind, tag: string): void {
    const words = this.opts.sessionNotice(s);
    if (!words) return;
    const ok = this.channels[channel]?.send({ ...words, tag, sessionKey: s.key, onClick: () => this.opts.onClick?.(s.key) }) ?? false;
    if (ok) this.opts.record.sent(s.key, notify, channel, tag);
  }

  private context(kind: NoticeEventKind) {
    return {
      now: this.now(),
      settings: this.opts.settings(),
      available: channelAvailability(kind, this.opts.switches(), this.facts(kind)),
    };
  }

  private facts(kind: NoticeEventKind): ChannelFacts {
    const presence = this.opts.presence();
    return {
      tabNotifiable: this.channels.tab?.available() ?? false,
      ...(presence !== undefined ? { present: presence !== 'away' && presence !== 'asleep' } : {}),
      push: this.channels.push?.available() ?? false,
      mac: this.channels.mac?.available() ?? false,
    };
  }

  /** The same tag moments ago: one event, already handled. */
  private repeated(tag: string): boolean {
    const now = this.now();
    for (const [t, at] of this.recent) if (now - at >= NOTICE_REPEAT_MS) this.recent.delete(t);
    if (this.recent.has(tag)) return true;
    this.recent.set(tag, now);
    return false;
  }

  private save(): void {
    void this.opts.storage.update(DIGEST_KEY, { ...this.memory, counted: { ...this.memory.counted } });
  }
}

/** The finish notice's tag, kept in one place for the attention join (`noticeKindOfTag`). */
export function sessionNoticeTag(s: Pick<AgentSession, 'key' | 'status'>): string {
  return `attention:${s.key}:${s.status}`;
}

/** Every notice kind a session event can be, for callers that switch on status. */
export function noticeKindOf(s: Pick<AgentSession, 'status'>): 'ask' | 'finished' | undefined {
  if (s.status === 'blocked') return 'ask';
  if (s.status === 'waiting' || s.status === 'done') return 'finished';
  return undefined;
}
