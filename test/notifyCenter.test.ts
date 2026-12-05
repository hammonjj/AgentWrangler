/**
 * The daemon's notification policy (#211) end to end, on a fake clock: the acceptance criteria
 * of the story (W2, W6, one delivery per ask, mute, the escape hatch, the old switches).
 */
import { describe, expect, it } from 'vitest';
import type { HostNotice, HostStorage } from '../src/host/hostServices';
import { NotifyCenter, type NotifyChannels } from '../src/app/notifyCenter';
import type { AgentSession } from '../src/shared/model';
import type { PresenceState } from '../src/shared/attention';
import type { RemoteNotice } from '../src/shared/remote';
import { DEFAULT_NOTIFY_POLICY, type NotifyPolicySettings, type NotifySwitches } from '../src/shared/notifyPolicy';
import { READ_STATE_STORAGE_KEY, ReadStateService } from '../src/core/readStateService';
import { unreadSinceOf } from '../src/shared/readState';

const MIN = 60_000;

function memoryStorage(): HostStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: <T,>(key: string, d: T) => (data.has(key) ? (data.get(key) as T) : d),
    update: (key: string, value: unknown) => {
      if (value === undefined) data.delete(key);
      else data.set(key, value);
    },
  };
}

function session(id: string, status: AgentSession['status'], extra: Partial<AgentSession> = {}): AgentSession {
  return { provider: 'claude', sessionId: id, key: `claude:${id}`, title: id, status, lastActivityAt: 1, ...extra } as AgentSession;
}

interface Rig {
  center: NotifyCenter;
  advance(ms: number): void;
  now(): number;
  sessions: AgentSession[];
  unread: Map<string, number>;
  sent: { channel: string; notice: HostNotice }[];
  discord: RemoteNotice[];
  records: { kind: string; key?: string; reason?: string; channel?: string; notify?: string; count?: number; ms?: number }[];
  settings: NotifyPolicySettings;
  switches: NotifySwitches;
  facts: { tab: boolean; push: boolean; discord: boolean; presence?: PresenceState };
  storage: ReturnType<typeof memoryStorage>;
}

function rig(over: { settings?: Partial<NotifyPolicySettings>; storage?: ReturnType<typeof memoryStorage>; startAt?: number } = {}): Rig {
  let clock = over.startAt ?? 1_000_000;
  const r = {
    sessions: [] as AgentSession[],
    unread: new Map<string, number>(),
    sent: [] as Rig['sent'],
    discord: [] as RemoteNotice[],
    records: [] as Rig['records'],
    settings: { ...DEFAULT_NOTIFY_POLICY, ...over.settings },
    switches: { notifyOnWaiting: true, notifyWhenWindowClosed: true, discord: true, discordOnDone: true },
    facts: { tab: true, push: true, discord: true } as Rig['facts'],
    storage: over.storage ?? memoryStorage(),
  };
  const center = new NotifyCenter({
    now: () => clock,
    settings: () => r.settings,
    switches: () => r.switches,
    presence: () => r.facts.presence,
    discord: { available: () => r.facts.discord, send: (n) => void r.discord.push(n) },
    record: {
      sent: (key, notify, channel) => void r.records.push({ kind: 'sent', key, notify, channel }),
      digest: (count, channel) => void r.records.push({ kind: 'digest', count, channel }),
      suppressed: (key, reason) => void r.records.push({ kind: 'suppressed', ...(key ? { key } : {}), reason }),
      muted: (ms) => void r.records.push({ kind: 'muted', ms }),
    },
    storage: r.storage,
    sessions: () => r.sessions,
    unreadSince: (key) => r.unread.get(key),
    sessionNotice: (s) => ({ title: s.status === 'blocked' ? 'Needs your permission' : 'Done', body: s.title }),
    setInterval: () => 0,
    clearInterval: () => undefined,
  });
  const channels: NotifyChannels = {
    tab: { available: () => r.facts.tab, send: (n) => (r.sent.push({ channel: 'tab', notice: n }), true) },
    push: { available: () => r.facts.push, send: (n) => (r.sent.push({ channel: 'push', notice: n }), true) },
  };
  center.attachChannels(channels);
  // The same object the closures above read, so a test reassigning `sessions` is seen.
  return Object.assign(r, { center, advance: (ms: number) => void (clock += ms), now: () => clock });
}

/** A session that just finished: in the list, unread since now. */
function finish(t: Rig, id: string): AgentSession {
  const s = session(id, 'done', { read: 'unread' });
  t.sessions = [...t.sessions.filter((x) => x.key !== s.key), s];
  t.unread.set(s.key, t.now());
  t.center.finished(s);
  t.center.check();
  return s;
}

const deliveries = (t: Rig) => t.sent.length + t.discord.length;

describe('NotifyCenter (#211)', () => {
  it('W2: a finish while a tab is open produces no push, no Discord message and no pop-up', () => {
    const t = rig();
    finish(t, 'b');
    expect(deliveries(t)).toBe(0);
    expect(t.records).toEqual([{ kind: 'suppressed', key: 'claude:b', reason: 'stale-wait' }]);
  });

  it('W6: three unread finishes produce exactly one notice after 30 min, then nothing for 30 min', () => {
    const t = rig();
    finish(t, 'a');
    t.advance(1 * MIN);
    finish(t, 'b');
    t.advance(1 * MIN);
    finish(t, 'c');
    t.advance(27 * MIN);
    t.center.check();
    expect(deliveries(t)).toBe(0);
    t.advance(1 * MIN); // a is 30 min unread; b and c are not yet
    t.center.check();
    t.advance(2 * MIN); // all three now stale
    t.center.check();
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].channel).toBe('tab');
    expect(t.sent[0].notice.title).toBe('1 finished, unread for 30+ min');
    // b and c turned stale inside the window: held, and so is anything that finishes now.
    finish(t, 'd');
    for (let i = 0; i < 27; i++) {
      t.advance(MIN);
      t.center.check();
    }
    expect(t.sent).toHaveLength(1);
    expect(t.records.filter((r) => r.reason === 'digest-window').map((r) => r.key)).toEqual(['claude:b', 'claude:c']);
    // 30 min after the first: one more, counting everything still stale (d is not yet).
    t.advance(MIN);
    t.center.check();
    expect(t.sent).toHaveLength(2);
    expect(t.sent[1].notice.title).toBe('3 finished, unread for 30+ min');
  });

  it('W6 as written: three finishes at once, one notice at 30 min with all three, then quiet', () => {
    const t = rig();
    finish(t, 'a');
    finish(t, 'b');
    finish(t, 'c');
    t.advance(30 * MIN);
    t.center.check();
    t.center.check();
    expect(t.sent.map((s) => s.notice.title)).toEqual(['3 finished, unread for 30+ min']);
    expect(t.records.filter((r) => r.kind === 'digest')).toEqual([{ kind: 'digest', count: 3, channel: 'tab' }]);
    t.advance(29 * MIN);
    t.center.check();
    expect(t.sent).toHaveLength(1);
  });

  it('a paused session is in Running, not waiting on you: never in the digest (review #4)', () => {
    const t = rig();
    finish(t, 'a');
    t.sessions = [session('a', 'done', { read: 'unread', paused: true })];
    t.advance(31 * MIN);
    t.center.check();
    expect(deliveries(t)).toBe(0);
  });

  it('a second turn on a session still unread restarts its 30 min, read off the daemon (review #2)', () => {
    const t = rig();
    const storage = memoryStorage();
    storage.update(READ_STATE_STORAGE_KEY, { v: 1, entries: {} });
    const svc = new ReadStateService({ storage, now: () => t.now(), setTimer: () => 0, clearTimer: () => undefined });
    const key = 'claude:a';
    const step = (status: AgentSession['status']) => {
      svc.observe([session('a', status)]);
      t.sessions = [session('a', status, { read: svc.view(key).read })];
      const since = unreadSinceOf(svc.entry(key));
      if (since === undefined) t.unread.delete(key);
      else t.unread.set(key, since);
      t.center.check();
    };
    step('busy');
    step('done');
    t.advance(25 * MIN);
    step('busy');
    t.advance(10 * MIN);
    step('done'); // 35 min after the first turn ended, but this turn is new
    expect(deliveries(t)).toBe(0);
    t.advance(29 * MIN);
    t.center.check();
    expect(deliveries(t)).toBe(0);
    t.advance(1 * MIN);
    t.center.check();
    expect(t.sent.map((s) => s.notice.title)).toEqual(['1 finished, unread for 30+ min']);
  });

  it('a reviewed session drops out of the digest', () => {
    const t = rig();
    finish(t, 'a');
    t.sessions = [session('a', 'done', { read: 'reviewed' })];
    t.advance(31 * MIN);
    t.center.check();
    expect(deliveries(t)).toBe(0);
  });

  it('one ask produces exactly one delivery, to the first available channel', () => {
    const t = rig();
    t.center.ask(session('a', 'blocked'));
    expect(t.sent.map((s) => s.channel)).toEqual(['tab']);
    expect(t.discord).toEqual([]);
    expect(t.records).toEqual([{ kind: 'sent', key: 'claude:a', notify: 'ask', channel: 'tab' }]);
    expect(t.center.discordLoud('claude:a')).toBe(false);
  });

  it('the same ask again moments later is one event (channel-dedupe)', () => {
    const t = rig();
    t.center.ask(session('a', 'blocked'));
    t.center.ask(session('a', 'blocked'));
    expect(t.sent).toHaveLength(1);
    expect(t.records.at(-1)).toEqual({ kind: 'suppressed', key: 'claude:a', reason: 'channel-dedupe' });
  });

  it('with no tab, an ask goes to push; with Discord first, the card itself is the delivery and pings', () => {
    const t = rig();
    t.facts.tab = false;
    t.center.ask(session('a', 'blocked'));
    expect(t.sent.map((s) => s.channel)).toEqual(['push']);

    const d = rig({ settings: { channels: ['discord', 'push'] } });
    d.center.ask(session('b', 'blocked'));
    expect(deliveries(d)).toBe(0); // the remote service posts the card
    expect(d.center.discordLoud('claude:b')).toBe(true);
    expect(d.records).toEqual([{ kind: 'sent', key: 'claude:b', notify: 'ask', channel: 'discord' }]);
  });

  it('the person away: a tab is skipped for push', () => {
    const t = rig();
    t.facts.presence = 'away';
    t.center.ask(session('a', 'blocked'));
    expect(t.sent.map((s) => s.channel)).toEqual(['push']);
  });

  it('Mute 1h suppresses every notice, asks included, for an hour, each logged as muted', () => {
    const t = rig();
    t.center.mute(60 * MIN, 'loopback');
    expect(t.records).toEqual([{ kind: 'muted', ms: 60 * MIN }]);
    t.center.ask(session('a', 'blocked'));
    t.center.other({ title: 'Task proposal', body: 'x', tag: 'proposal:1' });
    finish(t, 'b');
    t.advance(31 * MIN);
    t.center.check();
    expect(deliveries(t)).toBe(0);
    expect(t.records.filter((r) => r.reason === 'muted')).toEqual([
      { kind: 'suppressed', key: 'claude:a', reason: 'muted' },
      { kind: 'suppressed', reason: 'muted' },
      { kind: 'suppressed', key: 'claude:b', reason: 'muted' },
    ]);
    // An hour on, it is over by itself.
    t.advance(30 * MIN);
    expect(t.center.mutedUntil()).toBeUndefined();
    t.center.ask(session('c', 'blocked'));
    expect(t.sent).toHaveLength(1);
  });

  it('mute survives a restart, and unmute ends it', () => {
    const storage = memoryStorage();
    const a = rig({ storage });
    a.center.mute(60 * MIN);
    const b = rig({ storage, startAt: a.now() + 10 * MIN });
    expect(b.center.mutedUntil()).toBe(a.now() + 60 * MIN);
    b.center.mute(0);
    expect(b.center.mutedUntil()).toBeUndefined();
    b.center.ask(session('a', 'blocked'));
    expect(b.sent).toHaveLength(1);
  });

  it('a restart does not repeat a digest already sent', () => {
    const storage = memoryStorage();
    const a = rig({ storage });
    finish(a, 'a');
    a.advance(31 * MIN);
    a.center.check();
    expect(a.sent).toHaveLength(1);
    const b = rig({ storage, startAt: a.now() + MIN });
    b.sessions = a.sessions;
    b.unread = a.unread;
    b.center.check();
    expect(b.sent).toHaveLength(0);
  });

  it('notify.finishedImmediately restores the old behaviour for finished work, still one channel', () => {
    const t = rig({ settings: { finishedImmediately: true } });
    finish(t, 'a');
    expect(t.sent.map((s) => s.channel)).toEqual(['tab']);
    expect(t.records).toEqual([{ kind: 'sent', key: 'claude:a', notify: 'done', channel: 'tab' }]);
    // And no digest on top of it later.
    t.advance(31 * MIN);
    t.center.check();
    expect(t.sent).toHaveLength(1);
  });

  it('finishedImmediately with Discord chosen posts one Discord notice with Mute 1h', () => {
    const t = rig({ settings: { finishedImmediately: true, channels: ['discord'] } });
    finish(t, 'a');
    expect(t.sent).toEqual([]);
    expect(t.discord).toHaveLength(1);
    expect(t.discord[0].mute).toBe(true);
  });

  it('the old switches still turn their channel off', () => {
    const t = rig({ settings: { finishedImmediately: true } });
    t.switches.notifyOnWaiting = false; // no tab
    t.center.ask(session('a', 'blocked'));
    expect(t.sent.map((s) => s.channel)).toEqual(['push']);
    t.switches.notifyWhenWindowClosed = false; // nothing local or push at all
    t.center.ask(session('b', 'blocked'));
    expect(t.discord).toHaveLength(0);
    expect(t.center.discordLoud('claude:b')).toBe(true); // Discord was next
    t.switches.discord = false; // Post to Discord off
    t.center.ask(session('c', 'blocked'));
    expect(t.records.at(-1)).toEqual({ kind: 'suppressed', key: 'claude:c', reason: 'no-channel' });
    // remote.notifyOnDone off: a finish never goes to Discord.
    t.switches = { notifyOnWaiting: false, notifyWhenWindowClosed: false, discord: true, discordOnDone: false };
    finish(t, 'd');
    expect(t.discord).toHaveLength(0);
    expect(t.records.at(-1)).toEqual({ kind: 'suppressed', key: 'claude:d', reason: 'finished-off' });
  });

  it('the app’s own notices go to one channel and never to Discord', () => {
    const t = rig({ settings: { channels: ['discord', 'push', 'tab'] } });
    t.center.other({ title: 'Job ready', body: 'x', tag: 'job:1:2:done' });
    expect(t.sent.map((s) => s.channel)).toEqual(['push']);
    expect(t.discord).toEqual([]);
  });
});
