import { describe, expect, it } from 'vitest';
import {
  attentionLine,
  attentionParts,
  attentionTotal,
  attentionV1,
  badgeText,
  inboxBadgeText,
  isUnreadTurn,
  tabTitle,
  type AttentionRow,
} from '../src/shared/tabAttention';

const NOW = Date.UTC(2026, 11, 5, 12);

describe('attentionV1 (load.sample.attention, unchanged)', () => {
  it('counts blocked and waiting rows, not archived or other statuses, and ignores read state', () => {
    expect(
      attentionV1([
        { status: 'blocked' },
        { status: 'waiting' },
        { status: 'waiting', archived: true },
        { status: 'busy' },
        { status: 'done' },
        { status: 'ended' },
      ]),
    ).toBe(2);
  });

  it('adds the missions the host says need you', () => {
    expect(attentionV1([{ status: 'blocked' }], 3)).toBe(4);
  });
});

describe('attentionTotal (D1, #204)', () => {
  it('1 permission ask, 2 unread done and 1 reviewed done read (3), badge 3', () => {
    const rows: AttentionRow[] = [
      { status: 'blocked' },
      { status: 'done', read: 'unread' },
      { status: 'done', read: 'unread' },
      { status: 'done', read: 'reviewed' },
    ];
    const n = attentionTotal(rows, 0, NOW);
    expect(n).toBe(3);
    expect(tabTitle('Sessions', n)).toBe('(3) Sessions · Agent Wrangler');
    expect(badgeText(n)).toBe('3');
  });

  it('leaves out snoozed and archived sessions', () => {
    expect(
      attentionTotal(
        [
          { status: 'waiting', read: 'snoozed', snoozeUntil: NOW + 60_000 },
          { status: 'done', read: 'unread', archived: true },
          { status: 'blocked', archived: true },
          { status: 'waiting', read: 'unread' },
        ],
        0,
        NOW,
      ),
    ).toBe(1);
  });

  it('rises when a snooze expires', () => {
    const row: AttentionRow = { status: 'done', read: 'snoozed', snoozeUntil: NOW + 60_000 };
    expect(attentionTotal([row], 0, NOW)).toBe(0);
    expect(attentionTotal([row], 0, NOW + 60_000)).toBe(1);
    // And when the daemon turns it unread.
    expect(attentionTotal([{ status: 'done', read: 'unread' }], 0, NOW)).toBe(1);
  });

  it('counts an ask whatever its read state, and not working, ended or unread-less rows', () => {
    expect(
      attentionTotal(
        [
          { status: 'blocked', read: 'reviewed' },
          { status: 'blocked', read: 'snoozed', snoozeUntil: NOW + 1 },
          { status: 'busy', read: 'unread' },
          { status: 'stuck', read: 'unread' },
          { status: 'ended' },
          { status: 'waiting' },
        ],
        0,
        NOW,
      ),
    ).toBe(2);
  });

  it('adds mission attention, and splits into parts', () => {
    const p = attentionParts([{ status: 'blocked' }, { status: 'waiting', read: 'unread' }], 2, NOW);
    expect(p).toEqual({ asks: 1, turns: 1, missions: 2, total: 4 });
    expect(attentionTotal([{ status: 'blocked' }], 3, NOW)).toBe(4);
  });

  it('isUnreadTurn only for waiting or done', () => {
    expect(isUnreadTurn({ status: 'waiting', read: 'unread' }, NOW)).toBe(true);
    expect(isUnreadTurn({ status: 'done', read: 'reviewed' }, NOW)).toBe(false);
    expect(isUnreadTurn({ status: 'busy', read: 'unread' }, NOW)).toBe(false);
  });
});

describe('attentionLine (aw status)', () => {
  it('says the total and its parts', () => {
    expect(attentionLine({ asks: 1, turns: 2, missions: 0, total: 3 })).toBe('3 need you: 1 ask, 2 unread finished.');
    expect(attentionLine({ asks: 0, turns: 1, missions: 1, total: 2 })).toBe('2 need you: 1 unread finished, 1 mission.');
    expect(attentionLine({ asks: 1, turns: 0, missions: 0, total: 1 })).toBe('1 needs you: 1 ask.');
    expect(attentionLine({ asks: 0, turns: 0, missions: 0, total: 0 })).toBe('Nothing needs you.');
  });
});

describe('tabTitle', () => {
  it('prefixes the count only above zero', () => {
    expect(tabTitle('Agents', 2)).toBe('(2) Agents · Agent Wrangler');
    expect(tabTitle('Agents', 0)).toBe('Agents · Agent Wrangler');
  });
});

describe('badgeText', () => {
  it('is empty at zero, the number to nine, 9+ beyond', () => {
    expect(badgeText(0)).toBe('');
    expect(badgeText(4)).toBe('4');
    expect(badgeText(9)).toBe('9');
    expect(badgeText(10)).toBe('9+');
  });
});

describe('inboxBadgeText', () => {
  it('is empty at zero and uncapped above', () => {
    expect(inboxBadgeText(0)).toBe('');
    expect(inboxBadgeText(12)).toBe('12');
  });
});
