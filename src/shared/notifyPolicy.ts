/**
 * The notification policy (#211; `docs/plans/triage-inbox.md` §2 D5, §7): every notice the
 * daemon sends goes through these rules, whatever the channel.
 *
 * - **Asks** (a permission, question or plan) notify right away.
 * - **Finished work** (`waiting`, `done`) notifies only once it has stayed unread for
 *   `notify.staleAfterMinutes`, batched into one "N finished, unread for 30+ min" notice, at
 *   most one per `notify.digestIntervalMinutes`. `notify.finishedImmediately` brings back the
 *   old behaviour: a notice per finish.
 * - **Each event goes to one channel**: the first available one in `notify.channels` order
 *   (default open tab → Web Push → Discord → Mac banner), never to all of them.
 * - **Mute** silences every notice, asks included, until it ends. The in-app count is not a
 *   notice and keeps updating.
 *
 * The existing switches still turn their own channel off (`channelAvailability`).
 *
 * Pure: no Node and no DOM, and the clock is passed in. The daemon's `NotifyCenter`
 * (`src/app/notifyCenter.ts`) gathers what is available and delivers.
 */
import type { NotifyChannel } from './attention';

export type { NotifyChannel };

const MIN = 60_000;

/** Every channel, in the default preference order. */
export const NOTIFY_CHANNELS: readonly NotifyChannel[] = ['tab', 'push', 'discord', 'mac'];
export const DEFAULT_NOTIFY_CHANNELS_SETTING = NOTIFY_CHANNELS.join(',');
/** How long *Mute* lasts from every place that offers it. */
export const MUTE_MS = 60 * MIN;
/** The longest mute accepted from a client. */
export const MAX_MUTE_MS = 24 * 60 * MIN;
/** The same notice tag inside this window is one event, delivered once (`channel-dedupe`). */
export const NOTICE_REPEAT_MS = 30_000;

/**
 * What an event is, for the rules:
 * - `ask`: a session is waiting on a permission, a question or a plan.
 * - `finished`: one session's turn ended (`waiting`/`done`); only with `finishedImmediately`.
 * - `digest`: the batched notice for finished work left unread.
 * - `other`: the app's own notices (missions, jobs, proposals, PR sweeps). Never to Discord.
 */
export type NoticeEventKind = 'ask' | 'finished' | 'digest' | 'other';

/**
 * Why a notice was not sent, as `notify.suppressed` records it (§8.2).
 * - `stale-wait`: finished work, held until it has been unread for `staleAfterMinutes`.
 * - `digest-window`: stale work, held because a digest went out less than an interval ago.
 * - `muted`: *Mute* is on.
 * - `channel-dedupe`: the same event was delivered moments ago.
 * - `finished-off`: no channel may carry finished work (every switch for it is off).
 * - `no-channel`: no channel may carry it right now (asks and the app's own notices).
 */
export type SuppressReason = 'stale-wait' | 'digest-window' | 'muted' | 'channel-dedupe' | 'finished-off' | 'no-channel';

export interface NotifyPolicySettings {
  staleAfterMs: number;
  digestIntervalMs: number;
  channels: NotifyChannel[];
  finishedImmediately: boolean;
}

export const DEFAULT_NOTIFY_POLICY: NotifyPolicySettings = {
  staleAfterMs: 30 * MIN,
  digestIntervalMs: 30 * MIN,
  channels: [...NOTIFY_CHANNELS],
  finishedImmediately: false,
};

/**
 * `notify.channels` as written (`"push, tab"`, or a JSON array): known names only, each once,
 * in the order given. Nothing usable means the default order, so a typo cannot silence
 * everything; a channel left out is never used.
 */
export function parseNotifyChannels(raw: unknown): NotifyChannel[] {
  const parts = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[\s,]+/) : [];
  const out: NotifyChannel[] = [];
  for (const p of parts) {
    const name = typeof p === 'string' ? p.trim().toLowerCase() : '';
    if ((NOTIFY_CHANNELS as readonly string[]).includes(name) && !out.includes(name as NotifyChannel)) out.push(name as NotifyChannel);
  }
  return out.length > 0 ? out : [...NOTIFY_CHANNELS];
}

/** Minutes from a setting: a finite number ≥ 1, else the default. */
function minutes(raw: unknown, fallbackMs: number): number {
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.round(n * MIN) : fallbackMs;
}

/** The policy's settings from the raw `notify.*` values. */
export function notifyPolicyFrom(raw: {
  staleAfterMinutes?: unknown;
  digestIntervalMinutes?: unknown;
  channels?: unknown;
  finishedImmediately?: unknown;
}): NotifyPolicySettings {
  return {
    staleAfterMs: minutes(raw.staleAfterMinutes, DEFAULT_NOTIFY_POLICY.staleAfterMs),
    digestIntervalMs: minutes(raw.digestIntervalMinutes, DEFAULT_NOTIFY_POLICY.digestIntervalMs),
    channels: parseNotifyChannels(raw.channels ?? DEFAULT_NOTIFY_CHANNELS_SETTING),
    finishedImmediately: raw.finishedImmediately === true,
  };
}

export function isMuted(mutedUntil: number | undefined, now: number): boolean {
  return mutedUntil !== undefined && mutedUntil > now;
}

/** A mute length a client asked for, bounded; undefined for anything that is not one. */
export function validMuteMs(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.min(Math.round(raw), MAX_MUTE_MS);
}

/** The switches that existed before this policy. Each still turns its own channel off. */
export interface NotifySwitches {
  /** `notifyOnWaiting`: notices in an open browser tab. */
  notifyOnWaiting: boolean;
  /** `notifyWhenWindowClosed`: notices when no tab would show one (the Mac banner, Web Push). */
  notifyWhenWindowClosed: boolean;
  /** `remote.enabled` and `remote.notificationsEnabled`: Discord says anything at all. */
  discord: boolean;
  /** `remote.notifyOnDone`: Discord says when an agent finishes. */
  discordOnDone: boolean;
}

/** What each channel can do right now, before the switches. */
export interface ChannelFacts {
  /** A connected browser tab has notifications allowed. */
  tabNotifiable: boolean;
  /**
   * Is the person around (`presence`)? `false` only when they are known to be idle, away or
   * asleep: then a notice in a tab on an empty desk is not a delivery, and the next channel
   * (a phone's Web Push) gets it. Undefined (presence not measured) counts as present.
   */
  present?: boolean;
  /** Web Push: the relay is on and a paired device has a push subscription. */
  push: boolean;
  /** Discord is connected. For asks, also that its cards can be published (allowlist set). */
  discord: boolean;
  /** The host has a native banner. The daemon has none today (#161). */
  mac: boolean;
}

/**
 * Which channels may carry an event of `kind` now: the facts, then the old switches.
 *
 * - `tab` ⇐ `notifyOnWaiting` (the app's own notices ignore it, as before), a notifiable tab,
 *   and the person not known to be away.
 * - `push`, `mac` ⇐ `notifyOnWaiting` or `notifyWhenWindowClosed` (both off: no session notice
 *   leaves the Mac, as before).
 * - `discord` ⇐ `remote.notificationsEnabled`, and for finished work `remote.notifyOnDone`.
 *   Never the app's own notices.
 */
export function channelAvailability(kind: NoticeEventKind, sw: NotifySwitches, facts: ChannelFacts): Record<NotifyChannel, boolean> {
  const other = kind === 'other';
  const offMac = other || sw.notifyOnWaiting || sw.notifyWhenWindowClosed;
  return {
    tab: facts.tabNotifiable && facts.present !== false && (other || sw.notifyOnWaiting),
    push: facts.push && offMac,
    mac: facts.mac && offMac,
    discord: !other && facts.discord && sw.discord && (kind === 'ask' || sw.discordOnDone),
  };
}

/** The first channel in `order` that is available, or undefined. */
export function pickChannel(order: readonly NotifyChannel[], available: Record<NotifyChannel, boolean>): NotifyChannel | undefined {
  return order.find((c) => available[c]);
}

export type NoticeDecision = { deliver: NotifyChannel } | { suppress: SuppressReason };

/**
 * What to do with an event that just happened: an ask, a finish, or one of the app's notices.
 * (The digest has its own planner, `planDigest`, and is delivered through `decideDelivery`.)
 */
export function decideNotice(
  kind: Exclude<NoticeEventKind, 'digest'>,
  ctx: { now: number; mutedUntil?: number; settings: NotifyPolicySettings; available: Record<NotifyChannel, boolean> },
): NoticeDecision {
  if (kind === 'finished' && !ctx.settings.finishedImmediately) return { suppress: 'stale-wait' };
  return decideDelivery(kind, ctx);
}

/** Mute, then the first available channel. */
export function decideDelivery(
  kind: NoticeEventKind,
  ctx: { now: number; mutedUntil?: number; settings: NotifyPolicySettings; available: Record<NotifyChannel, boolean> },
): NoticeDecision {
  if (isMuted(ctx.mutedUntil, ctx.now)) return { suppress: 'muted' };
  const channel = pickChannel(ctx.settings.channels, ctx.available);
  if (channel) return { deliver: channel };
  return { suppress: kind === 'finished' || kind === 'digest' ? 'finished-off' : 'no-channel' };
}

/** A session with finished work nobody has reviewed: `unreadSince` is when it became unread. */
export interface StaleCandidate {
  key: string;
  unreadSince: number;
}

export type DigestPlan =
  /** Nothing new to say. `nextAt`: when the next candidate turns stale, to look again then. */
  | { action: 'none'; nextAt?: number }
  /** One notice for `count` stale sessions; `fresh` were not in a digest before. */
  | { action: 'send'; count: number; fresh: string[] }
  /** Stale work that would be sent, but *Mute* is on. */
  | { action: 'muted'; fresh: string[]; nextAt?: number }
  /** Stale work held until the interval since the last digest has passed (`nextAt`). */
  | { action: 'window'; fresh: string[]; nextAt: number };

/**
 * Whether the batched notice for stale finished work is due.
 *
 * `notified` maps a session to the `unreadSince` it was last counted under (sent, muted or
 * held). A session is new to the digest when it is not there with the same value: a new turn
 * makes it unread again with a new `unreadSince`, and it counts again. The count in the notice
 * is every stale session, not just the new ones, so it says how much is waiting.
 */
export function planDigest(input: {
  now: number;
  settings: NotifyPolicySettings;
  mutedUntil?: number;
  lastDigestAt?: number;
  candidates: readonly StaleCandidate[];
  /** Sessions already counted (sent or suppressed), by the `unreadSince` they were counted at. */
  sent: ReadonlyMap<string, number>;
}): DigestPlan {
  const { now, settings } = input;
  const stale: StaleCandidate[] = [];
  let nextStaleAt: number | undefined;
  for (const c of input.candidates) {
    const due = c.unreadSince + settings.staleAfterMs;
    if (due <= now) stale.push(c);
    else nextStaleAt = nextStaleAt === undefined ? due : Math.min(nextStaleAt, due);
  }
  const fresh = stale.filter((c) => input.sent.get(c.key) !== c.unreadSince).map((c) => c.key);
  if (fresh.length === 0) return nextStaleAt !== undefined ? { action: 'none', nextAt: nextStaleAt } : { action: 'none' };
  if (isMuted(input.mutedUntil, now)) return { action: 'muted', fresh, ...(nextStaleAt !== undefined ? { nextAt: nextStaleAt } : {}) };
  if (input.lastDigestAt !== undefined && now - input.lastDigestAt < settings.digestIntervalMs) {
    return { action: 'window', fresh, nextAt: input.lastDigestAt + settings.digestIntervalMs };
  }
  return { action: 'send', count: stale.length, fresh };
}

/** The digest's words. Never a title or a project: it can show on a lock screen. */
export function digestNotice(count: number, settings: Pick<NotifyPolicySettings, 'staleAfterMs'>): { title: string; body: string } {
  const mins = Math.round(settings.staleAfterMs / MIN);
  return {
    title: `${count} finished, unread for ${mins}+ min`,
    body: count === 1 ? 'One session is waiting for your review.' : `${count} sessions are waiting for your review.`,
  };
}

/** The tag a digest is sent under: one per send, so a phone shows the newest one. */
export function digestTag(at: number): string {
  return `digest:${at.toString(36)}`;
}

/** "Muted until 14:05" for Preferences and the toolbar, or undefined when not muted. */
export function muteLabel(mutedUntil: number | undefined, now: number, fmt: (at: number) => string): string | undefined {
  return isMuted(mutedUntil, now) ? `Muted until ${fmt(mutedUntil!)}` : undefined;
}
