/**
 * The notification policy's pure rules (#211; `docs/plans/triage-inbox.md` D5, §7): channel
 * order, the old switches, mute, and the stale-work digest, on a fake clock.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NOTIFY_POLICY,
  channelAvailability,
  decideDelivery,
  decideNotice,
  digestNotice,
  isMuted,
  muteLabel,
  notifyPolicyFrom,
  parseNotifyChannels,
  pickChannel,
  planDigest,
  validMuteMs,
  type ChannelFacts,
  type NotifySwitches,
} from '../src/shared/notifyPolicy';

const MIN = 60_000;
const ON: NotifySwitches = { notifyOnWaiting: true, notifyWhenWindowClosed: true, discord: true, discordOnDone: true };
const ALL: ChannelFacts = { tabNotifiable: true, push: true, discord: true, mac: true };
const all = { tab: true, push: true, discord: true, mac: true };
const none = { tab: false, push: false, discord: false, mac: false };

describe('notify.channels', () => {
  it('keeps known names once, in the order given', () => {
    expect(parseNotifyChannels('push, tab,push , DISCORD')).toEqual(['push', 'tab', 'discord']);
    expect(parseNotifyChannels(['mac', 'tab'])).toEqual(['mac', 'tab']);
  });

  it('falls back to the default order when nothing usable is there, so a typo cannot silence everything', () => {
    expect(parseNotifyChannels('')).toEqual(['tab', 'push', 'discord', 'mac']);
    expect(parseNotifyChannels('pager')).toEqual(['tab', 'push', 'discord', 'mac']);
    expect(parseNotifyChannels(undefined)).toEqual(['tab', 'push', 'discord', 'mac']);
  });
});

describe('notifyPolicyFrom', () => {
  it('reads minutes, the order and the escape hatch, with defaults for nonsense', () => {
    expect(notifyPolicyFrom({})).toEqual(DEFAULT_NOTIFY_POLICY);
    expect(notifyPolicyFrom({ staleAfterMinutes: 10, digestIntervalMinutes: 45, channels: 'push', finishedImmediately: true })).toEqual({
      staleAfterMs: 10 * MIN,
      digestIntervalMs: 45 * MIN,
      channels: ['push'],
      finishedImmediately: true,
    });
    expect(notifyPolicyFrom({ staleAfterMinutes: 0, digestIntervalMinutes: -3 })).toMatchObject({ staleAfterMs: 30 * MIN, digestIntervalMs: 30 * MIN });
  });
});

describe('channelAvailability: the old switches still turn their channel off', () => {
  it('everything on: every channel the facts allow', () => {
    expect(channelAvailability('ask', ON, ALL)).toEqual(all);
  });

  it('notifyOnWaiting off: no tab for session notices; the app’s own notices still use one', () => {
    const sw = { ...ON, notifyOnWaiting: false };
    expect(channelAvailability('ask', sw, ALL).tab).toBe(false);
    expect(channelAvailability('finished', sw, ALL).push).toBe(true);
    expect(channelAvailability('other', sw, ALL).tab).toBe(true);
  });

  it('both notify switches off: no session notice leaves the Mac', () => {
    const sw = { ...ON, notifyOnWaiting: false, notifyWhenWindowClosed: false };
    expect(channelAvailability('ask', sw, ALL)).toEqual({ tab: false, push: false, mac: false, discord: true });
  });

  it('Post to Discord off: no Discord; Say when an agent finishes off: asks only', () => {
    expect(channelAvailability('ask', { ...ON, discord: false }, ALL).discord).toBe(false);
    const noDone = { ...ON, discordOnDone: false };
    expect(channelAvailability('ask', noDone, ALL).discord).toBe(true);
    expect(channelAvailability('finished', noDone, ALL).discord).toBe(false);
    expect(channelAvailability('digest', noDone, ALL).discord).toBe(false);
  });

  it('never sends the app’s own notices to Discord', () => {
    expect(channelAvailability('other', ON, ALL).discord).toBe(false);
  });

  it('a tab nobody is near is not a delivery: the next channel gets it', () => {
    const away = channelAvailability('ask', ON, { ...ALL, present: false });
    expect(away.tab).toBe(false);
    expect(pickChannel(['tab', 'push'], away)).toBe('push');
    // Presence not measured: a tab still counts.
    expect(channelAvailability('ask', ON, { ...ALL, present: undefined }).tab).toBe(true);
  });
});

describe('decideNotice', () => {
  const ctx = (over: Partial<Parameters<typeof decideNotice>[1]> = {}) => ({ now: 1000, settings: DEFAULT_NOTIFY_POLICY, available: all, ...over });

  it('an ask goes right away, to the first available channel only', () => {
    expect(decideNotice('ask', ctx())).toEqual({ deliver: 'tab' });
    expect(decideNotice('ask', ctx({ available: { ...all, tab: false } }))).toEqual({ deliver: 'push' });
    expect(decideNotice('ask', ctx({ settings: { ...DEFAULT_NOTIFY_POLICY, channels: ['discord', 'tab'] } }))).toEqual({ deliver: 'discord' });
  });

  it('a finish waits to be batched, unless finishedImmediately brings the old behaviour back', () => {
    expect(decideNotice('finished', ctx())).toEqual({ suppress: 'stale-wait' });
    expect(decideNotice('finished', ctx({ settings: { ...DEFAULT_NOTIFY_POLICY, finishedImmediately: true } }))).toEqual({ deliver: 'tab' });
  });

  it('mute suppresses everything, asks included', () => {
    expect(decideNotice('ask', ctx({ mutedUntil: 2000 }))).toEqual({ suppress: 'muted' });
    expect(decideDelivery('digest', ctx({ mutedUntil: 2000 }))).toEqual({ suppress: 'muted' });
    expect(decideDelivery('other', ctx({ mutedUntil: 2000 }))).toEqual({ suppress: 'muted' });
    // Over: back to normal.
    expect(decideNotice('ask', ctx({ mutedUntil: 1000 }))).toEqual({ deliver: 'tab' });
  });

  it('nowhere to send it: says why', () => {
    expect(decideNotice('ask', ctx({ available: none }))).toEqual({ suppress: 'no-channel' });
    expect(decideDelivery('digest', ctx({ available: none }))).toEqual({ suppress: 'finished-off' });
  });

  it('a channel left out of the order is never used', () => {
    expect(decideNotice('ask', ctx({ settings: { ...DEFAULT_NOTIFY_POLICY, channels: ['mac'] }, available: { ...all, mac: false } }))).toEqual({
      suppress: 'no-channel',
    });
  });
});

describe('planDigest (W6)', () => {
  const s = DEFAULT_NOTIFY_POLICY;
  const three = [
    { key: 'claude:a', unreadSince: 0 },
    { key: 'claude:b', unreadSince: 1 * MIN },
    { key: 'claude:c', unreadSince: 2 * MIN },
  ];

  it('says nothing until the oldest is 30 min unread, and says when to look again', () => {
    expect(planDigest({ now: 10 * MIN, settings: s, candidates: three, sent: new Map() })).toEqual({ action: 'none', nextAt: 30 * MIN });
  });

  it('then one notice for every stale session', () => {
    const plan = planDigest({ now: 32 * MIN, settings: s, candidates: three, sent: new Map() });
    expect(plan).toEqual({ action: 'send', count: 3, fresh: ['claude:a', 'claude:b', 'claude:c'] });
  });

  it('nothing more for sessions already counted, however often it looks', () => {
    const sent = new Map(three.map((c) => [c.key, c.unreadSince]));
    expect(planDigest({ now: 40 * MIN, settings: s, lastDigestAt: 32 * MIN, candidates: three, sent })).toEqual({ action: 'none' });
  });

  it('a new stale session inside the interval waits for it to pass', () => {
    const sent = new Map(three.map((c) => [c.key, c.unreadSince]));
    const more = [...three, { key: 'claude:d', unreadSince: 5 * MIN }];
    expect(planDigest({ now: 40 * MIN, settings: s, lastDigestAt: 32 * MIN, candidates: more, sent })).toEqual({
      action: 'window',
      fresh: ['claude:d'],
      nextAt: 62 * MIN,
    });
    expect(planDigest({ now: 62 * MIN, settings: s, lastDigestAt: 32 * MIN, candidates: more, sent })).toEqual({
      action: 'send',
      count: 4,
      fresh: ['claude:d'],
    });
  });

  it('a session that finished another turn counts again (new unreadSince)', () => {
    const sent = new Map([['claude:a', 0]]);
    const again = [{ key: 'claude:a', unreadSince: 40 * MIN }];
    expect(planDigest({ now: 71 * MIN, settings: s, lastDigestAt: 32 * MIN, candidates: again, sent })).toMatchObject({ action: 'send', fresh: ['claude:a'] });
  });

  it('muted: held back, and the caller counts them as handled', () => {
    expect(planDigest({ now: 32 * MIN, settings: s, mutedUntil: 90 * MIN, candidates: three, sent: new Map() })).toMatchObject({ action: 'muted' });
  });
});

describe('words and small helpers', () => {
  it('the digest names a count, never a session', () => {
    expect(digestNotice(3, DEFAULT_NOTIFY_POLICY)).toEqual({ title: '3 finished, unread for 30+ min', body: '3 sessions are waiting for your review.' });
    expect(digestNotice(1, { staleAfterMs: 10 * MIN }).title).toBe('1 finished, unread for 10+ min');
  });

  it('mute lengths are bounded; a label only while muted', () => {
    expect(validMuteMs(3_600_000)).toBe(3_600_000);
    expect(validMuteMs(10 * 24 * 60 * MIN)).toBe(24 * 60 * MIN);
    expect(validMuteMs(-1)).toBeUndefined();
    expect(validMuteMs('1h')).toBeUndefined();
    expect(isMuted(undefined, 1)).toBe(false);
    expect(muteLabel(5000, 1000, () => '14:05')).toBe('Muted until 14:05');
    expect(muteLabel(500, 1000, () => '14:05')).toBeUndefined();
  });
});
