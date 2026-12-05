import { describe, expect, it } from 'vitest';
import {
  clientReadBy,
  finishedWhileAway,
  migratedRead,
  parseReadEntry,
  parseSnoozeChoice,
  readViewOf,
  snoozeExpired,
  snoozeUntilFor,
  turnEnded,
  validSnoozeUntil,
  withRead,
} from '../src/shared/readState';
import { readMenuItems } from '../src/shared/rowMenu';
import type { SessionDTO, SessionStatus } from '../src/shared/model';

const MIN = 60_000;
const HOUR = 60 * MIN;

describe('turnEnded', () => {
  it('is working or asking → waiting/done, and nothing else', () => {
    const all: SessionStatus[] = ['blocked', 'waiting', 'done', 'busy', 'stuck', 'ended'];
    const ends: string[] = [];
    for (const a of all) for (const b of all) if (turnEnded(a, b)) ends.push(`${a}>${b}`);
    expect(ends.sort()).toEqual(['blocked>done', 'blocked>waiting', 'busy>done', 'busy>waiting', 'stuck>done', 'stuck>waiting']);
  });
});

describe('snooze times', () => {
  it('1h and 3h are offsets; tomorrow is 9:00 local on the next day', () => {
    const now = new Date(2026, 11, 5, 22, 30).getTime();
    expect(snoozeUntilFor('1h', now)).toBe(now + HOUR);
    expect(snoozeUntilFor('3h', now)).toBe(now + 3 * HOUR);
    const t = new Date(snoozeUntilFor('tomorrow', now));
    expect([t.getFullYear(), t.getMonth(), t.getDate(), t.getHours(), t.getMinutes()]).toEqual([2026, 11, 6, 9, 0]);
    // Just after midnight, tomorrow is still the next calendar day.
    const early = new Date(2026, 11, 6, 0, 10).getTime();
    expect(new Date(snoozeUntilFor('tomorrow', early)).getDate()).toBe(7);
  });

  it('parses the choices, defaulting to an hour', () => {
    expect(parseSnoozeChoice(undefined)).toBe('1h');
    expect(parseSnoozeChoice('3H')).toBe('3h');
    expect(parseSnoozeChoice('tomorrow')).toBe('tomorrow');
    expect(parseSnoozeChoice('5m')).toBeUndefined();
  });

  it('accepts a client time only in the future and within 30 days', () => {
    const now = 1_000_000;
    expect(validSnoozeUntil(now + HOUR, now)).toBe(true);
    expect(validSnoozeUntil(now, now)).toBe(false);
    expect(validSnoozeUntil(now + 31 * 24 * HOUR, now)).toBe(false);
    expect(validSnoozeUntil('soon', now)).toBe(false);
    expect(validSnoozeUntil(Number.NaN, now)).toBe(false);
  });

  it('a snooze has expired at its time, and only a snooze does', () => {
    expect(snoozeExpired({ read: 'snoozed', at: 0, snoozeUntil: 100 }, 100)).toBe(true);
    expect(snoozeExpired({ read: 'snoozed', at: 0, snoozeUntil: 100 }, 99)).toBe(false);
    expect(snoozeExpired({ read: 'unread', at: 0 }, 100)).toBe(false);
  });
});

describe('migration and restart', () => {
  const now = 10 * HOUR;
  it('first start: waiting/done unread unless idle past parkAfter; the rest reviewed', () => {
    expect(migratedRead({ status: 'done', lastActivityAt: now - 5 * MIN }, now, 120 * MIN)).toBe('unread');
    expect(migratedRead({ status: 'waiting', lastActivityAt: now - 3 * HOUR }, now, 120 * MIN)).toBe('reviewed');
    expect(migratedRead({ status: 'waiting', lastActivityAt: now - 3 * HOUR }, now, 0)).toBe('unread');
    expect(migratedRead({ status: 'busy', lastActivityAt: now }, now, 120 * MIN)).toBe('reviewed');
    expect(migratedRead({ status: 'blocked', lastActivityAt: now }, now, 120 * MIN)).toBe('reviewed');
  });

  it('a turn that ended while the daemon was away is unread', () => {
    const reviewed = { read: 'reviewed' as const, at: now };
    expect(finishedWhileAway(reviewed, { status: 'done', lastActivityAt: now + 5 * MIN })).toBe(true);
    expect(finishedWhileAway(reviewed, { status: 'done', lastActivityAt: now - MIN })).toBe(false);
    expect(finishedWhileAway(reviewed, { status: 'busy', lastActivityAt: now + 5 * MIN })).toBe(false);
    expect(finishedWhileAway({ read: 'unread', at: now }, { status: 'done', lastActivityAt: now + 5 * MIN })).toBe(false);
  });
});

describe('entries', () => {
  it('a change of read keeps the park flag (S8) and drops a stale snooze', () => {
    const e = withRead({ read: 'snoozed', at: 1, snoozeUntil: 50, parked: true }, 'unread', 2);
    expect(e).toEqual({ read: 'unread', at: 2, parked: true });
    expect(readViewOf(withRead(undefined, 'snoozed', 3, 99))).toEqual({ read: 'snoozed', snoozeUntil: 99 });
  });

  it('parses what is on disk and drops what is malformed', () => {
    expect(parseReadEntry({ read: 'unread', at: 5 })).toEqual({ read: 'unread', at: 5 });
    expect(parseReadEntry({ read: 'snoozed', at: 5, snoozeUntil: 9, parked: true })).toEqual({ read: 'snoozed', at: 5, snoozeUntil: 9, parked: true });
    expect(parseReadEntry({ read: 'reviewed', at: 5, snoozeUntil: 9 })).toEqual({ read: 'reviewed', at: 5 });
    expect(parseReadEntry({ read: 'seen', at: 5 })).toBeUndefined();
    expect(parseReadEntry({ read: 'unread' })).toBeUndefined();
    expect(parseReadEntry(null)).toBeUndefined();
  });

  it('a client may only claim button, key or swipe', () => {
    expect(clientReadBy('key')).toBe('key');
    expect(clientReadBy('swipe')).toBe('swipe');
    expect(clientReadBy('outside')).toBe('button');
    expect(clientReadBy(undefined)).toBe('button');
  });
});

describe('readMenuItems', () => {
  const s = (over: Partial<SessionDTO>): SessionDTO => ({
    provider: 'claude', sessionId: 's1', key: 'claude:s1', title: 'proj', status: 'done', lastActivityAt: 1, ...over,
  });
  const actions = (over: Partial<SessionDTO>) => readMenuItems(s(over)).map((i) => `${i.action}:${i.label}`);

  it('offers what fits the read state', () => {
    expect(actions({ read: 'unread' })).toEqual(['markReviewed:Mark reviewed', 'snooze:Snooze 1 hour']);
    expect(actions({ read: 'reviewed' })).toEqual(['markUnread:Mark unread', 'snooze:Snooze 1 hour']);
    expect(actions({ read: 'snoozed', snoozeUntil: 5 })).toEqual(['markUnread:Unsnooze']);
    expect(actions({ read: 'reviewed', status: 'busy' })).toEqual([]);
    expect(actions({ read: 'unread', status: 'busy' })).toEqual(['markReviewed:Mark reviewed']);
    expect(actions({ status: 'done' })).toEqual([]);
    expect(actions({ read: 'unread', status: 'ended' })).toEqual([]);
  });
});
