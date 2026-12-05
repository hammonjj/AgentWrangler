/**
 * Settings snapshot. The host-backed reader is `readConfig` below; core and
 * provider code only ever see this plain object via a getter function.
 */

import type { HostSettings } from '../host/hostServices';
import { DEFAULT_INBOX_SETTINGS, inboxSettingsOf, type InboxSettings } from '../shared/inbox';

export interface WranglerConfig {
  claudeBinaryPath: string;
  codexBinaryPath: string;
  stuckThresholdSeconds: number;
  endedWindowHours: number;
  maxEndedSessions: number;
  notifyOnWaiting: boolean;
  /** Notify for waiting, blocked and done while the window is closed, whatever `notifyOnWaiting` says. */
  notifyWhenWindowClosed: boolean;
  pollIntervalSeconds: number;
  /** Plan-usage cards above the table (session / weekly limits, as in Claude Code's /usage). */
  showUsage: boolean;
  usagePollIntervalSeconds: number;
  /** Pause every running agent by itself once a plan limit reaches `autoPausePercent`. */
  autoPauseEnabled: boolean;
  autoPausePercent: number;
  /** Experimental: mirror permission prompts to a remote surface. */
  remoteEnabled: boolean;
  /**
   * The toolbar's Discord button: whether announcements are posted at all.
   * Separate from `remoteEnabled` because it is a thing you flip several times
   * a day — turning the integration off instead would drop the socket and take
   * the permission cards with it.
   */
  remoteNotificationsEnabled: boolean;
  remoteGuildId: string;
  remoteChannelId: string;
  /** Comma-separated in the setting; split and trimmed here. */
  remoteAuthorizedUserIds: string[];
  /** Also post a buttonless message when an agent finishes. */
  remoteNotifyOnDone: boolean;
  /** `inbox.enabled` (#205): the Inbox is the default route. Off, `#/` opens the session table as before. */
  inboxEnabled: boolean;
  /** `inbox.parkAfterMinutes` (#205): reviewed and idle this long parks a session. `0` never auto-parks. */
  inboxParkAfterMinutes: number;
  /** The notification policy (#211, `src/shared/notifyPolicy.ts`): finished work notifies after this long unread. */
  notifyStaleAfterMinutes: number;
  /** At most one stale-work notice per this many minutes. */
  notifyDigestIntervalMinutes: number;
  /** Channel preference order, comma-separated: each event goes to the first available. */
  notifyChannels: string;
  /** The old behaviour for finished work: a notice per finish, right away. */
  notifyFinishedImmediately: boolean;
}

export const DEFAULT_CONFIG: WranglerConfig = {
  claudeBinaryPath: 'claude',
  codexBinaryPath: 'codex',
  // Ten minutes, not one. Neither the transcript nor the hooks say anything
  // while the model is generating, and a long think or a big `Write` is
  // routinely silent for 2–6 minutes (measured: gaps of 121s, 388s, 79s and
  // 104s inside one ordinary turn). A one-minute threshold called all of those
  // "stuck"; the ETA column is the tool for "running long", this is for "dead".
  stuckThresholdSeconds: 600,
  endedWindowHours: 48,
  maxEndedSessions: 50,
  notifyOnWaiting: true,
  notifyWhenWindowClosed: true,
  pollIntervalSeconds: 5,
  showUsage: true,
  // One minute. Five was chosen when the cards only answered "am I near the
  // weekly limit", which does not change by the minute. They are now also what
  // auto-pause reads, and near a limit the question becomes "how many minutes
  // are left" — at five-minute granularity a burst of agents can cross 98% and
  // reach 100% inside a single interval. The read costs no tokens (it is an
  // account-metadata endpoint, not an inference call) and the cross-window
  // cache keeps it to one request per interval for the whole machine, so the
  // only budget being spent is the endpoint's own rate limit. Near a limit the
  // service tightens this further by itself; see `usageIntervalSeconds`.
  usagePollIntervalSeconds: 60,
  // Off by default: freezing every agent on the machine is not something that
  // should start happening to someone who never asked for it.
  autoPauseEnabled: false,
  // 98%, not 100: the reading can be a poll old, and a turn that starts at 99%
  // still has to finish. Two points is the margin for both.
  autoPausePercent: 98,
  // Off, and empty. Nothing about this runs until someone goes looking for it.
  remoteEnabled: false,
  // On, so switching the integration on does not also need a second switch.
  remoteNotificationsEnabled: true,
  remoteGuildId: '',
  remoteChannelId: '',
  remoteAuthorizedUserIds: [],
  // On, but only reachable once `remoteEnabled` is: someone who has connected a
  // channel to hear about their agents wants to hear the one thing that is not
  // a question.
  remoteNotifyOnDone: true,
  // The triage inbox (docs/plans/triage-inbox.md §7). Settings UI comes with parking (S8).
  inboxEnabled: DEFAULT_INBOX_SETTINGS.enabled,
  inboxParkAfterMinutes: DEFAULT_INBOX_SETTINGS.parkAfterMinutes,
  // D5 (#211): asks right away, finished work only once it has waited half an hour unread.
  notifyStaleAfterMinutes: 30,
  notifyDigestIntervalMinutes: 30,
  notifyChannels: 'tab,push,discord,mac',
  notifyFinishedImmediately: false,
};

/** `123, 456` → `['123','456']`, dropping blanks so a trailing comma is harmless. */
export function parseIdList(raw: string): string[] {
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export type ConfigGetter = () => WranglerConfig;

/**
 * Read the snapshot out of whatever the host keeps settings in.
 *
 * Every field is listed, rather than iterated over `DEFAULT_CONFIG`, because
 * two of the keys are nested (`autoPause.enabled`, `autoPause.percent`) and the
 * property names do not match the setting names. Read fresh on every call: the
 * poll interval and the stuck threshold are meant to take effect without a
 * reload, so nothing may cache this.
 */
export function readConfig(settings: HostSettings): WranglerConfig {
  const d = DEFAULT_CONFIG;
  return {
    claudeBinaryPath: settings.get('claudeBinaryPath', d.claudeBinaryPath),
    codexBinaryPath: settings.get('codexBinaryPath', d.codexBinaryPath),
    stuckThresholdSeconds: settings.get('stuckThresholdSeconds', d.stuckThresholdSeconds),
    endedWindowHours: settings.get('endedWindowHours', d.endedWindowHours),
    maxEndedSessions: settings.get('maxEndedSessions', d.maxEndedSessions),
    notifyOnWaiting: settings.get('notifyOnWaiting', d.notifyOnWaiting),
    notifyWhenWindowClosed: settings.get('notifyWhenWindowClosed', d.notifyWhenWindowClosed),
    pollIntervalSeconds: settings.get('pollIntervalSeconds', d.pollIntervalSeconds),
    showUsage: settings.get('showUsage', d.showUsage),
    usagePollIntervalSeconds: settings.get('usagePollIntervalSeconds', d.usagePollIntervalSeconds),
    autoPauseEnabled: settings.get('autoPause.enabled', d.autoPauseEnabled),
    autoPausePercent: settings.get('autoPause.percent', d.autoPausePercent),
    remoteEnabled: settings.get('remote.enabled', d.remoteEnabled),
    remoteNotificationsEnabled: settings.get('remote.notificationsEnabled', d.remoteNotificationsEnabled),
    remoteGuildId: settings.get('remote.discord.guildId', d.remoteGuildId),
    remoteChannelId: settings.get('remote.discord.channelId', d.remoteChannelId),
    remoteAuthorizedUserIds: parseIdList(settings.get('remote.discord.authorizedUserIds', '')),
    remoteNotifyOnDone: settings.get('remote.notifyOnDone', d.remoteNotifyOnDone),
    ...inboxConfig(settings),
    notifyStaleAfterMinutes: settings.get('notify.staleAfterMinutes', d.notifyStaleAfterMinutes),
    notifyDigestIntervalMinutes: settings.get('notify.digestIntervalMinutes', d.notifyDigestIntervalMinutes),
    notifyChannels: settings.get('notify.channels', d.notifyChannels),
    notifyFinishedImmediately: settings.get('notify.finishedImmediately', d.notifyFinishedImmediately),
  };
}

/** The `inbox.*` settings, checked (a bad value falls back to its default). */
export function readInboxSettings(settings: HostSettings): InboxSettings {
  return inboxSettingsOf({
    enabled: settings.get<unknown>('inbox.enabled', DEFAULT_INBOX_SETTINGS.enabled),
    parkAfterMinutes: settings.get<unknown>('inbox.parkAfterMinutes', DEFAULT_INBOX_SETTINGS.parkAfterMinutes),
  });
}

function inboxConfig(settings: HostSettings): Pick<WranglerConfig, 'inboxEnabled' | 'inboxParkAfterMinutes'> {
  const inbox = readInboxSettings(settings);
  return { inboxEnabled: inbox.enabled, inboxParkAfterMinutes: inbox.parkAfterMinutes };
}
