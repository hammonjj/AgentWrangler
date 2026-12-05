import { describe, expect, it } from 'vitest';
import {
  DEFAULT_INBOX_SETTINGS,
  buildInbox,
  compareInGroup,
  inboxCountsText,
  inboxGroupOf,
  inboxGroupOfSession,
  inboxSettingsOf,
  projectHue,
  type InboxSession,
} from '../src/shared/inbox';
import type { AgentSession } from '../src/shared/model';
import { inboxHtml } from '../src/webview/dashboard/inbox';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const settings = { parkAfterMinutes: 120 };

function s(over: Partial<AgentSession> = {}): AgentSession {
  return {
    provider: 'claude',
    sessionId: over.sessionId ?? 'a',
    key: `claude:${over.sessionId ?? 'a'}`,
    title: 'Test session',
    cwd: '/Users/test/proj',
    projectName: 'proj',
    status: 'done',
    lastActivityAt: NOW - 5 * MIN,
    ...over,
  };
}

describe('inboxGroupOf: every row of the §3 table', () => {
  it('archived: no group, whatever else is true', () => {
    expect(inboxGroupOfSession(s({ archived: true, status: 'blocked' }), NOW, settings)).toBeUndefined();
    expect(inboxGroupOfSession(s({ archived: true, read: 'unread' }), NOW, settings)).toBeUndefined();
  });

  it('blocked, or an open question or plan: decision', () => {
    expect(inboxGroupOfSession(s({ status: 'blocked' }), NOW, settings)).toBe('decision');
    expect(inboxGroupOfSession(s({ status: 'waiting', pendingQuestion: { requestId: 'r', questions: [] } }), NOW, settings)).toBe('decision');
    expect(inboxGroupOfSession(s({ status: 'busy', pendingPlan: { requestId: 'r', plan: 'p' } }), NOW, settings)).toBe('decision');
    // An ask shows whatever `read` is, snoozed included.
    expect(inboxGroupOfSession(s({ status: 'blocked', read: 'snoozed', snoozeUntil: NOW + MIN }), NOW, settings)).toBe('decision');
    expect(inboxGroupOfSession(s({ status: 'blocked', paused: true }), NOW, settings)).toBe('decision');
  });

  it('ended: ended', () => {
    expect(inboxGroupOfSession(s({ status: 'ended' }), NOW, settings)).toBe('ended');
  });

  it('snoozed and snoozeUntil > now: snoozed', () => {
    expect(inboxGroupOfSession(s({ read: 'snoozed', snoozeUntil: NOW + MIN }), NOW, settings)).toBe('snoozed');
    expect(inboxGroupOfSession(s({ status: 'waiting', read: 'snoozed', snoozeUntil: NOW + MIN }), NOW, settings)).toBe('snoozed');
  });

  it('busy or stuck beats a snooze: running (review #5, the busy check is above the snoozed one)', () => {
    expect(inboxGroupOfSession(s({ status: 'busy', read: 'snoozed', snoozeUntil: NOW + MIN }), NOW, settings)).toBe('running');
    expect(inboxGroupOfSession(s({ status: 'stuck', read: 'snoozed', snoozeUntil: NOW + MIN }), NOW, settings)).toBe('running');
    // Paused stays below snoozed, as the table has it.
    expect(inboxGroupOfSession(s({ status: 'done', paused: true, read: 'snoozed', snoozeUntil: NOW + MIN }), NOW, settings)).toBe('snoozed');
  });

  it('a snooze that has passed comes back unread', () => {
    const x = s({ read: 'snoozed', snoozeUntil: NOW - 1 });
    expect(inboxGroupOfSession(x, NOW, settings)).toBe('turn');
  });

  it('busy or stuck: running', () => {
    expect(inboxGroupOfSession(s({ status: 'busy', read: 'unread' }), NOW, settings)).toBe('running');
    expect(inboxGroupOfSession(s({ status: 'stuck' }), NOW, settings)).toBe('running');
  });

  it('paused: running', () => {
    expect(inboxGroupOfSession(s({ status: 'done', paused: true, read: 'unread' }), NOW, settings)).toBe('running');
    expect(inboxGroupOfSession(s({ status: 'waiting', paused: true, lastActivityAt: NOW - 600 * MIN }), NOW, settings)).toBe('running');
  });

  it('waiting/done and unread: turn', () => {
    expect(inboxGroupOfSession(s({ status: 'waiting', read: 'unread' }), NOW, settings)).toBe('turn');
    // Unread never parks, however old.
    expect(inboxGroupOfSession(s({ status: 'done', read: 'unread', lastActivityAt: NOW - 600 * MIN }), NOW, settings)).toBe('turn');
  });

  it('waiting/done, reviewed, idle < parkAfter, not parked by hand: turn', () => {
    expect(inboxGroupOfSession(s({ read: 'reviewed', lastActivityAt: NOW - 119 * MIN }), NOW, settings)).toBe('turn');
    // A live session with no read state reads reviewed.
    expect(inboxGroupOfSession(s({ lastActivityAt: NOW - 10 * MIN }), NOW, settings)).toBe('turn');
  });

  it('otherwise: parked (idle past parkAfter, or parked by hand)', () => {
    expect(inboxGroupOfSession(s({ read: 'reviewed', lastActivityAt: NOW - 120 * MIN }), NOW, settings)).toBe('parked');
    expect(inboxGroupOfSession(s({ read: 'reviewed', parked: true }), NOW, settings)).toBe('parked');
  });

  it('idle is measured from the turn digest end when there is one', () => {
    const x = s({ read: 'reviewed', lastActivityAt: NOW - MIN, turnDigest: { endedAt: NOW - 130 * MIN } });
    expect(inboxGroupOfSession(x, NOW, settings)).toBe('parked');
  });

  it('parkAfterMinutes 0 never auto-parks, but a manual park still parks', () => {
    const old = s({ read: 'reviewed', lastActivityAt: NOW - 10_000 * MIN });
    expect(inboxGroupOfSession(old, NOW, { parkAfterMinutes: 0 })).toBe('turn');
    expect(inboxGroupOfSession({ ...old, parked: true }, NOW, { parkAfterMinutes: 0 })).toBe('parked');
  });

  it('takes the read state as an argument, as the plan names it', () => {
    const x: InboxSession = { status: 'done', lastActivityAt: NOW };
    expect(inboxGroupOf(x, { read: 'unread' }, NOW, settings)).toBe('turn');
    expect(inboxGroupOf(x, { read: 'snoozed', snoozeUntil: NOW + 1 }, NOW, settings)).toBe('snoozed');
  });

  it('a parked session that turns busy, asks or finishes unread comes back (W9)', () => {
    const parked = s({ read: 'reviewed', parked: true });
    expect(inboxGroupOfSession({ ...parked, status: 'busy' }, NOW, settings)).toBe('running');
    expect(inboxGroupOfSession({ ...parked, status: 'blocked' }, NOW, settings)).toBe('decision');
    expect(inboxGroupOfSession({ ...parked, read: 'unread' }, NOW, settings)).toBe('turn');
  });
});

describe('sort order', () => {
  it('decision: longest wait first', () => {
    const a = s({ sessionId: 'a', status: 'blocked', lastActivityAt: NOW - MIN });
    const b = s({ sessionId: 'b', status: 'blocked', lastActivityAt: NOW - 9 * MIN });
    expect([a, b].sort(compareInGroup('decision', NOW)).map((x) => x.sessionId)).toEqual(['b', 'a']);
  });

  it('turn: unread first, then the oldest finished turn first', () => {
    const r1 = s({ sessionId: 'r1', read: 'reviewed', lastActivityAt: NOW - 50 * MIN });
    const u1 = s({ sessionId: 'u1', read: 'unread', lastActivityAt: NOW - 2 * MIN });
    const u2 = s({ sessionId: 'u2', read: 'unread', lastActivityAt: NOW - 20 * MIN });
    expect([r1, u1, u2].sort(compareInGroup('turn', NOW)).map((x) => x.sessionId)).toEqual(['u2', 'u1', 'r1']);
  });

  it('running: soonest ETA first, no estimate after, paused last', () => {
    const pace = { band: 'typical' as const, p50Ms: 10 * MIN, p75Ms: 20 * MIN, p90Ms: 30 * MIN, samples: 50, provisional: false };
    const soon = s({ sessionId: 'soon', status: 'busy', progress: { startedAtMs: NOW - 8 * MIN, blockedMs: 0, toolCalls: 3, pace } });
    const later = s({ sessionId: 'later', status: 'busy', progress: { startedAtMs: NOW - 2 * MIN, blockedMs: 0, toolCalls: 3, pace } });
    const none = s({ sessionId: 'none', status: 'stuck' });
    const paused = s({ sessionId: 'paused', status: 'busy', paused: true, progress: { startedAtMs: NOW - 9 * MIN, blockedMs: 0, toolCalls: 1, pace } });
    expect([paused, none, later, soon].sort(compareInGroup('running', NOW)).map((x) => x.sessionId)).toEqual(['soon', 'later', 'none', 'paused']);
  });
});

describe('buildInbox', () => {
  /** W1: 17 sessions left overnight. */
  function w1(): AgentSession[] {
    const list: AgentSession[] = [
      s({ sessionId: 'ask', status: 'blocked', projectName: 'alpha' }),
      s({ sessionId: 'u1', read: 'unread', projectName: 'alpha', lastActivityAt: NOW - 30 * MIN }),
      s({ sessionId: 'u2', read: 'unread', projectName: 'beta', lastActivityAt: NOW - 3 * MIN }),
      s({ sessionId: 'rev', read: 'reviewed', projectName: 'beta', lastActivityAt: NOW - 40 * MIN }),
      s({ sessionId: 'b1', status: 'busy', projectName: 'alpha' }),
      s({ sessionId: 'b2', status: 'busy', projectName: 'gamma' }),
      s({ sessionId: 'arch', archived: true, status: 'done', read: 'unread' }),
    ];
    for (let i = 0; i < 11; i++) list.push(s({ sessionId: `p${i}`, read: 'reviewed', lastActivityAt: NOW - (200 + i) * MIN }));
    for (let i = 0; i < 4; i++) list.push(s({ sessionId: `e${i}`, status: 'ended' }));
    return list;
  }

  it('W1: decisions on top, unread first in Your turn, footer counts right', () => {
    const view = buildInbox(w1(), NOW, settings);
    expect(view.groups.decision.map((x) => x.sessionId)).toEqual(['ask']);
    expect(view.groups.turn.map((x) => x.sessionId)).toEqual(['u1', 'u2', 'rev']);
    expect(view.groups.running.map((x) => x.sessionId).sort()).toEqual(['b1', 'b2']);
    expect(view.groups.parked).toHaveLength(11);
    expect(view.groups.snoozed).toHaveLength(0);
    expect(view.groups.ended).toHaveLength(4);
    expect(view.unread).toBe(2);
    expect(inboxCountsText(view)).toBe('1 needs a decision · 3 to review · 2 running');
  });

  it('archived sessions are in no group', () => {
    const view = buildInbox(w1(), NOW, settings);
    const all = Object.values(view.groups).flat().map((x) => x.sessionId);
    expect(all).not.toContain('arch');
  });

  it('a project filter keeps the chips counted across every project', () => {
    const view = buildInbox(w1(), NOW, settings, { project: 'beta' });
    expect(view.groups.turn.map((x) => x.sessionId)).toEqual(['u2', 'rev']);
    expect(view.groups.decision).toHaveLength(0);
    expect(view.total).toBe(6);
    expect(view.projects).toEqual([
      { name: 'alpha', count: 3 },
      { name: 'beta', count: 2 },
      { name: 'gamma', count: 1 },
    ]);
  });

  it('a remembered project with nothing in it still has a chip, at zero', () => {
    const view = buildInbox(w1(), NOW, settings, { project: 'gone' });
    expect(view.projects.find((p) => p.name === 'gone')).toEqual({ name: 'gone', count: 0 });
    expect(view.groups.turn).toHaveLength(0);
  });

  it('a status change moves the row with the next snapshot', () => {
    const list = w1();
    const b1 = list.find((x) => x.sessionId === 'b1')!;
    b1.status = 'done';
    b1.read = 'unread';
    b1.lastActivityAt = NOW;
    const view = buildInbox(list, NOW, settings);
    expect(view.groups.running.map((x) => x.sessionId)).toEqual(['b2']);
    expect(view.groups.turn.map((x) => x.sessionId)).toContain('b1');
  });

  it('says All caught up when nothing needs doing', () => {
    expect(inboxCountsText(buildInbox([s({ status: 'ended' })], NOW, settings))).toBe('All caught up');
  });
});

describe('the Inbox view markup', () => {
  const ui = { filter: {}, foldOpen: false };

  it('a row has its chip, title, age and dot; unread is said in words; text is escaped', () => {
    const html = inboxHtml([s({ sessionId: 'u', read: 'unread', title: 'Fix <b> & co', projectName: 'proj' })], settings, { now: NOW, ui });
    expect(html).toContain('class="pchip h');
    expect(html).toContain('>proj<');
    expect(html).toContain('Fix &lt;b&gt; &amp; co');
    expect(html).toContain('irow-dot unread');
    expect(html).toContain('Unread: ');
    expect(html).toContain('data-age-ts=');
    expect(html).toContain('data-key="claude:u"');
  });

  it('draws the groups in order, decisions first, and folds the footer with its counts', () => {
    const list = [s({ sessionId: 't', read: 'unread' }), s({ sessionId: 'd', status: 'blocked' }), s({ sessionId: 'e', status: 'ended' })];
    const html = inboxHtml(list, settings, { now: NOW, ui });
    expect(html.indexOf('Needs a decision')).toBeLessThan(html.indexOf('Your turn'));
    expect(html).toContain('Ended (1)');
    expect(html).not.toContain('data-key="claude:e"');
    const open = inboxHtml(list, settings, { now: NOW, ui: { filter: {}, foldOpen: true } });
    expect(open).toContain('data-key="claude:e"');
  });

  it('marks the open conversation and leaves room for later lines', () => {
    const html = inboxHtml([s({ sessionId: 'x', read: 'unread' })], settings, { now: NOW, ui: { ...ui, selectedKey: 'claude:x' }, extra: () => '<div class="later"></div>' });
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('<div class="later"></div>');
  });

  it('says All caught up when nothing is waiting', () => {
    expect(inboxHtml([], settings, { now: NOW, ui })).toContain('All caught up');
  });
});

describe('settings and chips', () => {
  it('defaults: enabled, two hours', () => {
    expect(DEFAULT_INBOX_SETTINGS).toEqual({ enabled: true, parkAfterMinutes: 120 });
    expect(inboxSettingsOf({})).toEqual(DEFAULT_INBOX_SETTINGS);
    expect(inboxSettingsOf({ enabled: false, parkAfterMinutes: 0 })).toEqual({ enabled: false, parkAfterMinutes: 0 });
    expect(inboxSettingsOf({ enabled: 'no', parkAfterMinutes: -5 })).toEqual(DEFAULT_INBOX_SETTINGS);
  });

  it('a project keeps its hue', () => {
    expect(projectHue('proj')).toBe(projectHue('proj'));
    for (const name of ['a', 'proj', 'another-repo', '']) {
      expect(projectHue(name)).toBeGreaterThanOrEqual(0);
      expect(projectHue(name)).toBeLessThan(6);
    }
  });
});
