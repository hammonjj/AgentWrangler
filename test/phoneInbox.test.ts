/**
 * The Inbox on a phone (#212): which rows swipe which way, the swipe gesture's thresholds, what a
 * swipe and its undo send, the bottom bar, where a tapped notice lands, Esc as *Back to the
 * list*, and the `inbox.action {where: swipe}` record. Synthetic sessions, `/Users/test/proj`.
 */
import { describe, expect, it } from 'vitest';
import {
  SWIPE_COMMIT_MIN_PX,
  SWIPE_LOCK_PX,
  commitDistance,
  swipeActionsOf,
  swipeAxis,
  swipeCommit,
  swipeHint,
  swipeMessage,
  swipeOffset,
  swipeToastText,
  undoMessage,
} from '../src/shared/inboxSwipe';
import {
  NOTICE_ECHO_MS,
  PHONE_MENU_ROUTES,
  PHONE_TABS,
  chatTarget,
  currentPhoneTab,
  escGoesBack,
  inboxTabLabel,
  isChatRoute,
  isNoticeEcho,
  noticeLanding,
  phoneTabsShown,
  revealPlan,
  workTabName,
  workTarget,
} from '../src/shared/phoneShell';
import { inboxGroupOfSession } from '../src/shared/inbox';
import { readMenuItems, rowMenuSize, ROW_MENU_WIDTH, ROW_MENU_WIDTH_TOUCH, type RowMenuItem } from '../src/shared/rowMenu';
import { parseAttentionReport, type AttentionRecord } from '../src/shared/attention';
import { AttentionRecorder } from '../src/core/telemetry/attentionRecorder';
import { AttentionTrace } from '../src/webview/common/attentionTrace';
import { inboxHtml, newInboxUiState } from '../src/webview/dashboard/inbox';
import type { AgentSession } from '../src/shared/model';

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

const group = (x: AgentSession) => inboxGroupOfSession(x, NOW, settings)!;
const actions = (x: AgentSession) => swipeActionsOf(x, group(x), NOW);
const question = { requestId: 'q1', questions: [{ question: 'Which colour?', header: '', options: [], multiSelect: false }] };

describe('which way a row swipes', () => {
  it('an unread finished turn: right reviews, left snoozes', () => {
    expect(actions(s({ read: 'unread' }))).toEqual({ right: 'review', left: 'snooze' });
  });

  it('a reviewed turn only snoozes: marking it reviewed again would do nothing', () => {
    expect(actions(s({ read: 'reviewed' }))).toEqual({ left: 'snooze' });
  });

  it('a permission ask never swipes: Allow and Deny need a deliberate tap', () => {
    expect(actions(s({ status: 'blocked', permissionRequestId: 'r1', read: 'unread' }))).toEqual({});
  });

  it('a question snoozes from its row, as its Snooze button does', () => {
    expect(actions(s({ status: 'waiting', pendingQuestion: question, read: 'unread' }))).toEqual({ left: 'snooze' });
  });

  it('running, ended, snoozed and parked rows do not swipe', () => {
    expect(actions(s({ status: 'busy', read: 'reviewed' }))).toEqual({});
    expect(actions(s({ status: 'ended', read: 'reviewed' }))).toEqual({});
    expect(actions(s({ read: 'snoozed', snoozeUntil: NOW + 30 * MIN }))).toEqual({});
    expect(actions(s({ read: 'reviewed', parked: true }))).toEqual({});
  });

  it('every swipe action is also in the long-press menu (D7)', () => {
    for (const x of [s({ read: 'unread' }), s({ read: 'reviewed' })]) {
      const menu = readMenuItems(x).map((i) => i.action);
      const a = actions(x);
      if (a.right) expect(menu).toContain('markReviewed');
      if (a.left) expect(menu).toContain('snooze');
    }
  });
});

describe('the gesture', () => {
  it('is nothing until the finger has moved, then sideways only when clearly more across than down', () => {
    expect(swipeAxis(SWIPE_LOCK_PX - 1, 0)).toBeUndefined();
    expect(swipeAxis(30, 5)).toBe('x');
    expect(swipeAxis(-30, 10)).toBe('x');
    expect(swipeAxis(20, 18)).toBe('y'); // a slanted scroll stays a scroll
    expect(swipeAxis(2, 40)).toBe('y');
  });

  it('acts past a third of the row, never under the minimum', () => {
    expect(commitDistance(100)).toBe(SWIPE_COMMIT_MIN_PX);
    expect(commitDistance(360)).toBe(119);
    const both = { right: 'review' as const, left: 'snooze' as const };
    expect(swipeCommit(118, both, 360)).toBeUndefined();
    expect(swipeCommit(119, both, 360)).toBe('review');
    expect(swipeCommit(-200, both, 360)).toBe('snooze');
  });

  it('does not move, or act, in a direction the row has no action for', () => {
    const left = { left: 'snooze' as const };
    expect(swipeOffset(80, left, 360)).toBe(0);
    expect(swipeOffset(-80, left, 360)).toBe(-80);
    expect(swipeOffset(-900, left, 360)).toBe(-360);
    expect(swipeCommit(300, left, 360)).toBeUndefined();
  });

  it('says what letting go will do', () => {
    expect(swipeHint('review', true)).toBe('Reviewed');
    expect(swipeHint('snooze', false)).toBe('Snooze 1h…');
  });
});

describe('what a swipe and its undo send', () => {
  it('the row menu’s own actions, recorded by: swipe', () => {
    expect(swipeMessage('claude:a', 'review')).toEqual({ type: 'action', key: 'claude:a', action: 'markReviewed', by: 'swipe' });
    expect(swipeMessage('claude:a', 'snooze')).toEqual({ type: 'action', key: 'claude:a', action: 'snooze', by: 'swipe' });
  });

  it('undo puts the read state back as it was', () => {
    expect(undoMessage('claude:a', 'unread').action).toBe('markUnread');
    expect(undoMessage('claude:a', 'reviewed').action).toBe('markReviewed');
    expect(undoMessage('claude:a', undefined).action).toBe('markUnread');
  });

  it('the toast names the row, cut short', () => {
    expect(swipeToastText('review', 'Short')).toBe('Marked reviewed: Short');
    expect(swipeToastText('snooze', 'x'.repeat(60))).toBe(`Snoozed for 1 hour: ${'x'.repeat(39)}…`);
  });
});

describe('the bottom bar', () => {
  it('is Chat, Work, Inbox · N, Projects', () => {
    expect(PHONE_TABS).toEqual(['chat', 'work', 'inbox', 'projects']);
    expect(inboxTabLabel(0)).toBe('Inbox');
    expect(inboxTabLabel(5)).toBe('Inbox · 5');
    expect(inboxTabLabel(12)).toBe('Inbox · 12'); // the nav badge's number (inboxBadgeText)
  });

  it('keeps every other route reachable from the header menu', () => {
    expect(PHONE_MENU_ROUTES).toEqual(['sessions', 'agents', 'jobs', 'skills', 'preferences']);
  });

  it('lights Chat for any conversation, Work over it, and nothing for a menu route', () => {
    expect(currentPhoneTab({ kind: 'inbox' }, false)).toBe('inbox');
    expect(currentPhoneTab({ kind: 'conversation', key: 'claude:a' }, false)).toBe('chat');
    expect(currentPhoneTab({ kind: 'projects', projectId: 'p', agentId: 'a' }, false)).toBe('chat');
    expect(currentPhoneTab({ kind: 'projects', projectId: 'p' }, false)).toBe('projects');
    expect(currentPhoneTab({ kind: 'projects', projectId: 'p', agentId: 'a' }, true)).toBe('work');
    for (const kind of ['sessions', 'agents', 'jobs', 'skills', 'preferences'] as const) expect(currentPhoneTab({ kind }, false)).toBeUndefined();
  });

  it('is on every one-pane screen, a conversation included', () => {
    expect(phoneTabsShown('table')).toBe(true);
    expect(phoneTabsShown('page')).toBe(true);
    expect(phoneTabsShown('conversation')).toBe(true);
    expect(phoneTabsShown('split')).toBe(false);
  });

  it('Chat goes back to the last conversation, else the last project', () => {
    const project = { kind: 'projects', projectId: 'p', agentId: 'a' } as const;
    const worker = { kind: 'conversation', key: 'claude:w' } as const;
    expect(chatTarget(worker, project)).toEqual(worker);
    expect(chatTarget(undefined, project)).toEqual(project);
    expect(chatTarget({ kind: 'inbox' }, project)).toEqual(project);
    expect(chatTarget(undefined, { kind: 'projects' })).toEqual({ kind: 'projects' });
    expect(isChatRoute({ kind: 'conversation' })).toBe(false);
  });

  it('Work lies over a chat that has a project, else goes to the last project', () => {
    const project = { kind: 'projects', projectId: 'p', agentId: 'a' } as const;
    const worker = { kind: 'conversation', key: 'claude:w' } as const;
    expect(workTarget(project, true, { kind: 'projects' })).toEqual(project);
    expect(workTarget(worker, true, project)).toEqual(worker);
    expect(workTarget(worker, false, project)).toEqual(project);
    expect(workTarget({ kind: 'inbox' }, false, project)).toEqual(project);
    expect(workTarget({ kind: 'projects' }, true, { kind: 'projects' })).toBeUndefined();
  });

  it('says what the Work number means', () => {
    expect(workTabName(undefined)).toBe('Work');
    expect(workTabName({ needsYou: 1, runningWorkers: 3, unknownWorkers: 0 })).toBe('Work, 1 needs you');
    expect(workTabName({ needsYou: 0, runningWorkers: 1, unknownWorkers: 1 })).toBe('Work, 2 workers running');
    expect(workTabName({ needsYou: 0, runningWorkers: 0, unknownWorkers: 0 })).toBe('Work');
  });
});

describe('a tapped notification (W4)', () => {
  it('one pane at a time: the Inbox at the row', () => {
    expect(noticeLanding('claude:a', 'single', 'inbox')).toEqual({ route: { kind: 'inbox' }, inbox: true, reveal: 'claude:a' });
  });

  it('side by side: the conversation, with the Inbox beside it at the row', () => {
    expect(noticeLanding('claude:a', 'split', 'inbox')).toEqual({ route: { kind: 'conversation', key: 'claude:a' }, inbox: true, reveal: 'claude:a' });
  });

  it('a digest (no session) opens the Inbox', () => {
    expect(noticeLanding(undefined, 'single', 'inbox')).toEqual({ route: { kind: 'inbox' }, inbox: true });
  });

  it('with the Inbox off, as before', () => {
    expect(noticeLanding('claude:a', 'single', 'sessions')).toEqual({ route: { kind: 'conversation', key: 'claude:a' }, inbox: false });
    expect(noticeLanding(undefined, 'single', 'sessions')).toEqual({ route: { kind: 'sessions' }, inbox: false });
  });

  it('a decision stays on the list (Allow is the second tap); anything else opens', () => {
    expect(revealPlan('decision', 'single')).toBe('show');
    expect(revealPlan('turn', 'single')).toBe('open');
    expect(revealPlan(undefined, 'single')).toBe('open');
    expect(revealPlan('turn', 'split')).toBe('show');
  });

  it('absorbs the loader’s own #/c/<key> that follows the tap, only for that key and only briefly', () => {
    const pending = { key: 'claude:a', at: NOW };
    expect(isNoticeEcho({ kind: 'conversation', key: 'claude:a' }, pending, NOW + 100)).toBe(true);
    expect(isNoticeEcho({ kind: 'conversation', key: 'claude:b' }, pending, NOW + 100)).toBe(false);
    expect(isNoticeEcho({ kind: 'conversation', key: 'claude:a' }, pending, NOW + NOTICE_ECHO_MS + 1)).toBe(false);
    expect(isNoticeEcho({ kind: 'inbox' }, pending, NOW)).toBe(false);
    expect(isNoticeEcho({ kind: 'conversation', key: 'claude:a' }, undefined, NOW)).toBe(false);
  });

  it('a notice-opened conversation is a look via: notification (S0’s path, which the landing keeps)', () => {
    const reports: Parameters<AttentionRecorder['report']>[0][] = [];
    const trace = new AttentionTrace({ now: () => NOW, report: (r) => reports.push(r), looking: () => true, scrolledToEnd: () => true, route: () => 'inbox', later: () => undefined, random: () => 0.3 });
    trace.notificationClicked('attention:claude:a:done', 'claude:a');
    // The Inbox opens the row itself (a finished turn on a phone): still the notice's look.
    trace.noteCause('notification');
    trace.outgoing({ pane: 'dashboard', body: { type: 'rowClick', key: 'claude:a' } });
    trace.incoming({ pane: 'conversation', body: { type: 'init', session: { key: 'claude:a', status: 'done' } } });
    expect(reports.filter((r) => r.kind === 'pane.opened').map((r) => (r as { via: string }).via)).toEqual(['notification']);
  });
});

describe('Esc on a phone', () => {
  it('goes back from a lone conversation, never while typing or in a dialog', () => {
    expect(escGoesBack('conversation', false, false)).toBe(true);
    expect(escGoesBack('conversation', true, false)).toBe(false);
    expect(escGoesBack('conversation', false, true)).toBe(false);
    expect(escGoesBack('table', false, false)).toBe(false);
    expect(escGoesBack('split', false, false)).toBe(false);
  });
});

describe('inbox.action {where: swipe}', () => {
  it('is a valid report, and the daemon writes exactly the §8.2 fields', () => {
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'inbox.action', action: 'review', where: 'swipe', title: 'x' })).toEqual({
      id: 'abcdef123456',
      session: 'claude:abc',
      kind: 'inbox.action',
      action: 'review',
      where: 'swipe',
    });
    const reports: Parameters<AttentionRecorder['report']>[0][] = [];
    const trace = new AttentionTrace({ now: () => 0, report: (r) => reports.push(r), looking: () => true, scrolledToEnd: () => true, route: () => 'inbox', later: () => undefined, random: () => 0.3 });
    trace.inboxAction('claude:abc', 'review', 'swipe');
    trace.inboxAction('claude:abc', 'snooze', 'swipe');
    const written: AttentionRecord[] = [];
    const log = { isEnabled: true, append: (r: AttentionRecord) => (written.push(r), true) };
    const rec = new AttentionRecorder({ log, now: () => NOW, random: () => 0.5 });
    for (const r of reports) rec.report(r, 'lan');
    expect(written.map(({ id: _id, ...r }) => r)).toEqual([
      { v: 1, at: NOW, session: 'claude:abc', provider: 'claude', client: 'lan', kind: 'inbox.action', action: 'review', where: 'swipe' },
      { v: 1, at: NOW, session: 'claude:abc', provider: 'claude', client: 'lan', kind: 'inbox.action', action: 'snooze', where: 'swipe' },
    ]);
  });
});

describe('the rows on a phone', () => {
  it('mark which rows swipe, and the row a notice landed on', () => {
    const ui = { ...newInboxUiState(), revealKey: 'claude:u', revealUntil: NOW + 1000 };
    const html = inboxHtml(
      [s({ sessionId: 'u', read: 'unread' }), s({ sessionId: 'p', status: 'blocked', permissionRequestId: 'r1', read: 'reviewed' })],
      settings,
      { now: NOW, ui, swipeHint: true },
    );
    expect(html).toMatch(/class="irow g-turn[^"]*unread[^"]*revealed swipe-r swipe-l"/);
    expect(html).toMatch(/class="irow g-decision ask"/);
    expect(html).toContain('irow-swipe-hint');
  });

  it('says nothing about swiping once this browser has swiped', () => {
    const html = inboxHtml([s({ sessionId: 'u', read: 'unread' })], settings, { now: NOW, ui: newInboxUiState() });
    expect(html).not.toContain('irow-swipe-hint');
  });

  it('a finger’s row menu is clamped at its own width', () => {
    const items: RowMenuItem[] = [{ action: 'copyId', label: 'Copy' }];
    expect(rowMenuSize(items).width).toBe(ROW_MENU_WIDTH);
    expect(rowMenuSize(items, 44, ROW_MENU_WIDTH_TOUCH).width).toBe(220);
  });
});
