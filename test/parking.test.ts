import { describe, expect, it } from 'vitest';
import { READ_STATE_STORAGE_KEY, ReadStateService } from '../src/core/readStateService';
import { AttentionRecorder } from '../src/core/telemetry/attentionRecorder';
import type { AttentionRecord } from '../src/shared/attention';
import { inboxGroupOfSession } from '../src/shared/inbox';
import type { AgentSession, SessionDTO, SessionStatus } from '../src/shared/model';
import { autoParkAt, canPark, idleMsOf, sweepable, unparkedBy, wakesPark } from '../src/shared/parking';
import { parkMenuItems, rowMenuItems } from '../src/shared/rowMenu';
import { sweepableCount } from '../src/webview/dashboard/inbox';
import { agentShellRefusal, parseArgs } from '../src/cli/args';
import { SETTINGS } from '../src/shared/settings';

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = Date.UTC(2026, 11, 5, 9);

function s(status: SessionStatus, over: Partial<AgentSession> = {}): AgentSession {
  const id = over.sessionId ?? 'aaaa1111';
  return { provider: 'claude', sessionId: id, key: `claude:${id}`, title: 'proj', status, lastActivityAt: NOW, cwd: '/Users/test/proj', projectName: 'proj', ...over };
}

describe('parking rules (shared/parking.ts)', () => {
  it('canPark: a live finished turn, not paused, archived or asking', () => {
    expect(canPark(s('done'))).toBe(true);
    expect(canPark(s('waiting', { read: 'unread' }))).toBe(true);
    for (const status of ['busy', 'stuck', 'blocked', 'ended'] as const) expect(canPark(s(status))).toBe(false);
    expect(canPark(s('done', { paused: true }))).toBe(false);
    expect(canPark(s('done', { archived: true }))).toBe(false);
    expect(canPark(s('waiting', { pendingQuestion: { requestId: 'q' } as never }))).toBe(false);
  });

  it('sweepable: reviewed rows still in Your turn only (W7)', () => {
    const fresh = s('done', { lastActivityAt: NOW - 5 * MIN });
    expect(sweepable(fresh, { read: 'reviewed' }, NOW, 120)).toBe(true);
    expect(sweepable(fresh, { read: 'unread' }, NOW, 120)).toBe(false);
    expect(sweepable(fresh, { read: 'reviewed', parked: true }, NOW, 120)).toBe(false);
    expect(sweepable(s('busy'), { read: 'reviewed' }, NOW, 120)).toBe(false);
    expect(sweepable(s('blocked'), { read: 'reviewed' }, NOW, 120)).toBe(false);
    // Already parked by the idle rule: nothing to sweep.
    expect(sweepable(s('done', { lastActivityAt: NOW - 3 * HOUR }), { read: 'reviewed' }, NOW, 120)).toBe(false);
  });

  it('wakesPark: working or asking', () => {
    expect(wakesPark(s('busy'))).toBe(true);
    expect(wakesPark(s('stuck'))).toBe(true);
    expect(wakesPark(s('blocked'))).toBe(true);
    expect(wakesPark(s('waiting', { pendingPlan: { requestId: 'p' } as never }))).toBe(true);
    expect(wakesPark(s('done'))).toBe(false);
  });

  it('autoParkAt: turn end + parkAfter for a reviewed finished turn; never with 0', () => {
    const x = s('done', { lastActivityAt: NOW - 10 * MIN });
    expect(autoParkAt(x, { read: 'reviewed' }, 120)).toBe(NOW - 10 * MIN + 120 * MIN);
    expect(autoParkAt({ ...x, turnDigest: { endedAt: NOW - 20 * MIN } as never }, { read: 'reviewed' }, 120)).toBe(NOW + 100 * MIN);
    expect(autoParkAt(x, { read: 'reviewed' }, 0)).toBeUndefined();
    expect(autoParkAt(x, { read: 'unread' }, 120)).toBeUndefined();
    expect(autoParkAt(x, { read: 'reviewed', parked: true }, 120)).toBeUndefined();
    expect(autoParkAt(s('busy'), { read: 'reviewed' }, 120)).toBeUndefined();
  });

  it('unparkedBy: the session woke, the person acted, or the idle rule let go', () => {
    expect(unparkedBy('running', { read: 'reviewed' }, 'woke')).toBe('woke');
    expect(unparkedBy('decision', { read: 'reviewed' }, 'woke')).toBe('woke');
    expect(unparkedBy('turn', { read: 'unread' }, 'woke')).toBe('woke');
    expect(unparkedBy('turn', { read: 'reviewed' }, 'woke')).toBe('auto');
    expect(unparkedBy('turn', { read: 'unread' }, 'manual')).toBe('manual');
    expect(unparkedBy('snoozed', { read: 'snoozed' }, 'manual')).toBe('manual');
    expect(unparkedBy('ended', { read: 'reviewed' }, 'woke')).toBeUndefined();
    expect(unparkedBy(undefined, { read: 'reviewed' }, 'woke')).toBeUndefined();
  });

  it('idleMsOf: since the turn ended, never negative', () => {
    expect(idleMsOf(s('done', { lastActivityAt: NOW - 7 * MIN }), NOW)).toBe(7 * MIN);
    expect(idleMsOf(s('done', { lastActivityAt: NOW + 5 }), NOW)).toBe(0);
  });
});

class MemStorage {
  doc: Record<string, unknown> = {};
  get<T>(key: string, defaultValue: T): T {
    return (key in this.doc ? structuredClone(this.doc[key]) : defaultValue) as T;
  }
  update(key: string, value: unknown): void {
    this.doc[key] = structuredClone(value);
  }
}

/** A service past its first start, with a hand-turned clock, captured timers and the real recorder. */
function rig(storage = new MemStorage(), opts: { start?: number; parkAfterMinutes?: number } = {}) {
  if (!(READ_STATE_STORAGE_KEY in storage.doc)) storage.doc[READ_STATE_STORAGE_KEY] = { v: 1, entries: {} };
  let now = opts.start ?? NOW;
  let parkAfter = opts.parkAfterMinutes ?? 120;
  const records: AttentionRecord[] = [];
  const recorder = new AttentionRecorder({ log: { isEnabled: true, append: (r) => (records.push(r), true) }, now: () => now, random: () => 0.5 });
  const timers: { run: () => void; ms: number; cleared: boolean }[] = [];
  const svc = new ReadStateService({
    storage,
    now: () => now,
    parkAfterMs: () => parkAfter * MIN,
    record: (key, read, by, extra) => recorder.readChanged(key, read, by, extra),
    recordPark: (key, kind, by, extra) => recorder.parkChanged(key, kind, by, extra),
    setTimer: (run, ms) => {
      const t = { run, ms, cleared: false };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => ((h as { cleared: boolean }).cleared = true),
  });
  const log = () =>
    records.map((r) =>
      r.kind === 'session.read' ? `read ${r.read}:${r.by}` : r.kind === 'session.parked' || r.kind === 'session.unparked' ? `${r.kind} ${r.by} ${Math.round(r.idleMs / MIN)}m` : r.kind,
    );
  /** What every client sees: the session decorated with the daemon's read state. */
  const group = (x: AgentSession) => inboxGroupOfSession({ ...x, ...svc.view(x.key) }, now, { parkAfterMinutes: parkAfter });
  const live = () => timers.filter((t) => !t.cleared);
  return {
    svc,
    storage,
    records,
    log,
    group,
    now: () => now,
    advance: (ms: number) => (now += ms),
    setParkAfter: (m: number) => (parkAfter = m),
    /** Fire the one armed timer, as setTimeout would at its time. */
    fire: () => {
      const t = live().at(-1)!;
      now += t.ms;
      t.cleared = true;
      t.run();
    },
    live,
  };
}

describe('ReadStateService parking (#210)', () => {
  it('a reviewed idle session parks after parkAfterMinutes, logged once by a timer, never twice', () => {
    const t = rig();
    const a = s('done', { lastActivityAt: NOW - 30 * MIN });
    t.svc.observe([a]);
    expect(t.group(a)).toBe('turn');
    expect(t.log()).toEqual([]);
    // A timer for the moment it crosses the line: 90 minutes from now.
    expect(t.live().at(-1)!.ms).toBe(90 * MIN);
    t.fire();
    expect(t.group(a)).toBe('parked');
    expect(t.log()).toEqual(['session.parked auto 120m']);
    // Lists after that change nothing.
    t.advance(MIN);
    t.svc.observe([a]);
    expect(t.log()).toHaveLength(1);
    // Parking stops nothing: no stop, no change to the session itself, and the entry is still live.
    expect(t.svc.view(a.key)).toEqual({ read: 'reviewed' });
  });

  it('0 never auto-parks and arms no park timer', () => {
    const t = rig(undefined, { parkAfterMinutes: 0 });
    const a = s('done', { lastActivityAt: NOW - 30 * HOUR });
    t.svc.observe([a]);
    expect(t.group(a)).toBe('turn');
    expect(t.live()).toHaveLength(0);
    expect(t.log()).toEqual([]);
  });

  it('a session found already idle past the line is logged at the first list', () => {
    const t = rig();
    const a = s('waiting', { lastActivityAt: NOW - 5 * HOUR });
    t.svc.observe([a]);
    expect(t.group(a)).toBe('parked');
    expect(t.log()).toEqual(['session.parked auto 300m']);
  });

  it('W9: a parked session that starts work is Running in the next list, and unread when it finishes', () => {
    const t = rig();
    const a = s('done', { lastActivityAt: NOW - 3 * HOUR });
    t.svc.observe([a]);
    expect(t.group(a)).toBe('parked');
    t.advance(MIN);
    const busy = { ...a, status: 'busy' as const, lastActivityAt: t.now() };
    t.svc.observe([busy]);
    expect(t.group(busy)).toBe('running');
    // Idle is measured to the wake: it had sat 3 h 1 min since its turn ended.
    expect(t.log()).toEqual(['session.parked auto 180m', 'session.unparked woke 181m']);
    t.advance(MIN);
    const done = { ...a, status: 'done' as const, lastActivityAt: t.now() };
    t.svc.observe([done]);
    expect(t.group(done)).toBe('turn');
    expect(t.svc.view(a.key).read).toBe('unread');
    expect(t.log().slice(2)).toEqual(['read unread:auto']);
  });

  it('Park by hand: an unread turn is marked reviewed too, logged manual, and persisted', () => {
    const t = rig();
    const a = s('done', { lastActivityAt: NOW - 2 * MIN });
    t.svc.observe([{ ...a, status: 'busy' }]);
    t.svc.observe([a]);
    expect(t.svc.view(a.key).read).toBe('unread');
    expect(t.svc.park(a.key, 'button', { client: 'loopback' })).toBe('applied');
    expect(t.svc.view(a.key)).toEqual({ read: 'reviewed', parked: true });
    expect(t.group(a)).toBe('parked');
    expect(t.log()).toEqual(['read unread:auto', 'read reviewed:button', 'session.parked manual 2m']);
    expect(t.records.at(-1)).toMatchObject({ kind: 'session.parked', by: 'manual', client: 'loopback', session: a.key });
    expect(t.svc.park(a.key, 'button')).toBe('unchanged');
    // Survives a restart, with no second record.
    const again = rig(t.storage, { start: t.now() + MIN });
    again.svc.observe([a]);
    expect(again.svc.view(a.key)).toEqual({ read: 'reviewed', parked: true });
    expect(again.log()).toEqual([]);
  });

  it('Park is refused while working, asking or paused, and gone for an unknown or ended session', () => {
    const t = rig();
    const busy = s('busy', { sessionId: 'b1' });
    const asking = s('blocked', { sessionId: 'b2' });
    const paused = s('done', { sessionId: 'b3', paused: true });
    const ended = s('ended', { sessionId: 'b4' });
    t.svc.observe([busy, asking, paused, ended]);
    expect(t.svc.park(busy.key, 'button')).toBe('refused');
    expect(t.svc.park(asking.key, 'button')).toBe('refused');
    expect(t.svc.park(paused.key, 'button')).toBe('refused');
    expect(t.svc.park(ended.key, 'button')).toBe('gone');
    expect(t.svc.park('claude:nope', 'button')).toBe('gone');
    expect(t.log()).toEqual([]);
  });

  it('wake rules clear a park by hand: busy, an ask, or a new turn', () => {
    for (const next of ['busy', 'blocked', 'stuck'] as const) {
      const t = rig();
      const a = s('done', { lastActivityAt: NOW - 5 * MIN });
      t.svc.observe([a]);
      t.svc.park(a.key, 'button');
      t.advance(MIN);
      const woke = { ...a, status: next, lastActivityAt: t.now() };
      t.svc.observe([woke]);
      expect(t.svc.view(a.key).parked).toBeUndefined();
      expect(t.group(woke)).toBe(next === 'blocked' ? 'decision' : 'running');
      expect(t.log()).toEqual(['session.parked manual 5m', 'session.unparked woke 6m']);
    }
  });

  it('a question a runner holds wakes a park too', () => {
    const t = rig();
    const a = s('waiting', { lastActivityAt: NOW - 5 * MIN });
    t.svc.observe([a]);
    t.svc.park(a.key, 'key');
    const asking = { ...a, pendingQuestion: { requestId: 'q1' } as never };
    t.svc.observe([asking]);
    expect(t.group(asking)).toBe('decision');
    expect(t.log()).toEqual(['session.parked manual 5m', 'session.unparked woke 5m']);
  });

  it('W7: Park everything reviewed parks only reviewed, non-busy, non-asking sessions', () => {
    const t = rig();
    const reviewed1 = s('done', { sessionId: 'r1', lastActivityAt: NOW - 5 * MIN });
    const reviewed2 = s('waiting', { sessionId: 'r2', lastActivityAt: NOW - 50 * MIN });
    const unread = s('done', { sessionId: 'u1', lastActivityAt: NOW - 5 * MIN });
    const busy = s('busy', { sessionId: 'w1' });
    const asking = s('blocked', { sessionId: 'a1' });
    const autoParked = s('done', { sessionId: 'p1', lastActivityAt: NOW - 4 * HOUR });
    t.svc.observe([reviewed1, reviewed2, { ...unread, status: 'busy' }, busy, asking, autoParked]);
    t.svc.observe([reviewed1, reviewed2, unread, busy, asking, autoParked]);
    expect(t.svc.view(unread.key).read).toBe('unread');
    t.records.length = 0;
    expect(t.svc.parkReviewed({ client: 'lan' })).toBe(2);
    expect([reviewed1, reviewed2, unread, busy, asking, autoParked].map((x) => t.group(x))).toEqual(['parked', 'parked', 'turn', 'running', 'decision', 'parked']);
    expect(t.log()).toEqual(['session.parked sweep 5m', 'session.parked sweep 50m']);
    expect(t.records.every((r) => r.client === 'lan')).toBe(true);
    expect(t.svc.parkReviewed()).toBe(0);
  });

  it('Unpark brings it back to Your turn unread, so the idle rule does not take it straight back', () => {
    const t = rig();
    const hand = s('done', { sessionId: 'h1', lastActivityAt: NOW - 5 * MIN });
    const auto = s('done', { sessionId: 'h2', lastActivityAt: NOW - 3 * HOUR });
    t.svc.observe([hand, auto]);
    t.svc.park(hand.key, 'button');
    t.records.length = 0;
    expect(t.svc.unpark(hand.key, 'button')).toBe('applied');
    expect(t.svc.unpark(auto.key, 'button')).toBe('applied');
    expect([t.group(hand), t.group(auto)]).toEqual(['turn', 'turn']);
    expect(t.svc.view(hand.key)).toEqual({ read: 'unread' });
    expect(t.log()).toEqual(['read unread:button', 'session.unparked manual 5m', 'read unread:button', 'session.unparked manual 180m']);
    expect(t.svc.unpark(hand.key, 'button')).toBe('unchanged');
    t.svc.observe([hand, auto]);
    expect(t.log()).toHaveLength(4);
  });

  it('Mark unread or snooze on a parked session is the person taking it out: unparked manual', () => {
    const t = rig();
    const a = s('done', { sessionId: 'm1', lastActivityAt: NOW - 3 * HOUR });
    const b = s('done', { sessionId: 'm2', lastActivityAt: NOW - 3 * HOUR });
    t.svc.observe([a, b]);
    t.records.length = 0;
    t.svc.set(a.key, 'unread', 'button');
    t.svc.set(b.key, 'snoozed', 'button', { until: t.now() + HOUR });
    expect(t.log()).toEqual(['read unread:button', 'session.unparked manual 180m', 'read snoozed:button', 'session.unparked manual 180m']);
  });

  it('raising the line lets go of an auto-park with no activity: unparked auto', () => {
    const t = rig();
    const a = s('done', { lastActivityAt: NOW - 3 * HOUR });
    t.svc.observe([a]);
    t.setParkAfter(240);
    t.svc.recheck();
    expect(t.group(a)).toBe('turn');
    expect(t.log()).toEqual(['session.parked auto 180m', 'session.unparked auto 180m']);
    // Back to the old line: parked again, logged again.
    t.setParkAfter(120);
    t.svc.recheck();
    expect(t.log().at(-1)).toBe('session.parked auto 180m');
  });

  it('archiving or ending a parked session writes no unpark', () => {
    const t = rig();
    const a = s('done', { sessionId: 'x1', lastActivityAt: NOW - 3 * HOUR });
    const b = s('done', { sessionId: 'x2', lastActivityAt: NOW - 3 * HOUR });
    t.svc.observe([a, b]);
    t.svc.observe([{ ...a, archived: true }, { ...b, status: 'ended' }]);
    expect(t.log()).toEqual(['session.parked auto 180m', 'session.parked auto 180m', 'read reviewed:archive']);
  });

  it('records carry exactly the §8.2 fields', () => {
    const t = rig();
    const a = s('done', { lastActivityAt: NOW - 3 * HOUR });
    t.svc.observe([a]);
    const r = t.records.find((x) => x.kind === 'session.parked')!;
    // `project` too, once the recorder has seen the session's list (it is not driven here).
    expect(Object.keys(r).sort()).toEqual(['at', 'by', 'id', 'idleMs', 'kind', 'provider', 'session', 'v']);
  });

  it('isParked: what aw status reports, for live sessions only', () => {
    const t = rig();
    const a = s('done', { sessionId: 'i1', lastActivityAt: NOW - 3 * HOUR });
    const b = s('done', { sessionId: 'i2', lastActivityAt: NOW - 3 * MIN });
    t.svc.observe([a, b]);
    expect(t.svc.isParked(a)).toBe(true);
    expect(t.svc.isParked(b)).toBe(false);
    expect(t.svc.isParked({ ...a, status: 'ended' })).toBe(false);
  });
});

describe('park controls', () => {
  const dto = (over: Partial<SessionDTO>): SessionDTO => ({ ...s('done'), read: 'reviewed', ...over }) as SessionDTO;
  const ctx = { now: NOW, parkAfterMinutes: 120 };

  it('the row menu offers Park for a finished turn and Unpark for a parked one (in place of Mark unread)', () => {
    expect(parkMenuItems(dto({}), ctx).map((i) => i.action)).toEqual(['park']);
    expect(parkMenuItems(dto({ status: 'busy' }), ctx)).toEqual([]);
    expect(parkMenuItems(dto({ status: 'blocked' }), ctx)).toEqual([]);
    expect(parkMenuItems(dto({ status: 'ended' }), ctx)).toEqual([]);
    expect(parkMenuItems(dto({ parked: true }), ctx).map((i) => i.action)).toEqual(['unpark']);
    const idle = dto({ lastActivityAt: NOW - 3 * HOUR });
    expect(parkMenuItems(idle, ctx).map((i) => i.action)).toEqual(['unpark']);
    const actions = rowMenuItems(idle, ctx).map((i) => i.action);
    expect(actions).toContain('unpark');
    expect(actions).not.toContain('markUnread');
    expect(rowMenuItems(dto({}), ctx).map((i) => i.action)).toEqual(expect.arrayContaining(['markUnread', 'park']));
  });

  it('the Inbox footer counts what Park everything reviewed would take, across projects', () => {
    const list = [
      dto({ sessionId: 'a', key: 'claude:a', lastActivityAt: NOW - 5 * MIN }),
      dto({ sessionId: 'b', key: 'claude:b', projectName: 'other', lastActivityAt: NOW - 5 * MIN }),
      dto({ sessionId: 'c', key: 'claude:c', read: 'unread' }),
      dto({ sessionId: 'd', key: 'claude:d', status: 'busy' }),
      dto({ sessionId: 'e', key: 'claude:e', lastActivityAt: NOW - 3 * HOUR }),
    ];
    expect(sweepableCount(list, { parkAfterMinutes: 120 }, NOW)).toBe(2);
  });

  it('aw park / aw unpark parse, and are refused in an agent shell', () => {
    expect(parseArgs(['park', 'abcd'])).toEqual({ kind: 'park', ref: 'abcd', park: true, json: false });
    expect(parseArgs(['unpark', 'abcd', '--json'])).toEqual({ kind: 'park', ref: 'abcd', park: false, json: true });
    expect(parseArgs(['park'])).toEqual({ error: 'aw park: which session? Give its id.' });
    expect(parseArgs(['park', 'abcd', 'extra'])).toEqual({ error: 'aw park: unexpected "extra"' });
    expect(parseArgs(['unpark', 'abcd', '--force'])).toEqual({ error: 'aw unpark: unknown option --force' });
    const cmd = parseArgs(['park', 'abcd']);
    expect('kind' in cmd && agentShellRefusal(cmd, 'a Claude Code session')).toMatch(/^aw park: refused/);
  });

  it('Preferences lists both Inbox settings with their defaults', () => {
    const inbox = SETTINGS.filter((x) => x.group === 'Inbox');
    expect(inbox.map((x) => [x.key, x.type, x.default])).toEqual([
      ['inbox.enabled', 'boolean', true],
      ['inbox.parkAfterMinutes', 'number', 120],
    ]);
    expect(inbox[1].minimum).toBe(0);
  });
});
