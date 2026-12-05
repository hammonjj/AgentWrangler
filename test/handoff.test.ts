/**
 * The handoff card (#208, triage inbox S6): when it shows, what it says, its actions and
 * overflow items, its patch for Open diff, and its two attention records. Synthetic sessions
 * and `/Users/test/proj` paths only.
 */
import { describe, expect, it } from 'vitest';
import {
  handoffEvidence,
  handoffMenuItems,
  handoffRead,
  handoffTurnId,
  handoffView,
  HANDOFF_MAX_FILES,
  sessionFilePath,
  showsHandoff,
  turnPatchOf,
} from '../src/shared/handoff';
import { parseAttentionReport, type AttentionRecord } from '../src/shared/attention';
import type { ConvBlock } from '../src/shared/conversation';
import type { AgentSession } from '../src/shared/model';
import { dismissAction } from '../src/shared/rowMenu';
import { AttentionRecorder } from '../src/core/telemetry/attentionRecorder';
import { AttentionTrace } from '../src/webview/common/attentionTrace';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function s(over: Partial<AgentSession> = {}): AgentSession {
  return {
    provider: 'claude',
    sessionId: 'a',
    key: 'claude:a',
    title: 'Test session',
    cwd: '/Users/test/proj',
    projectName: 'proj',
    status: 'done',
    lastActivityAt: NOW - 5 * MIN,
    pid: 4242,
    read: 'unread',
    ...over,
  };
}

describe('when the card shows', () => {
  it('shows for waiting and done, hides while busy, stuck, blocked or ended', () => {
    expect(showsHandoff(s({ status: 'done' }))).toBe(true);
    expect(showsHandoff(s({ status: 'waiting' }))).toBe(true);
    for (const status of ['busy', 'stuck', 'blocked', 'ended'] as const) {
      expect(showsHandoff(s({ status }))).toBe(false);
      expect(handoffView(s({ status }), NOW)).toBeUndefined();
    }
  });

  it('hides while a question or plan is open, and for an archived session', () => {
    expect(showsHandoff(s({ status: 'waiting', pendingQuestion: { requestId: 'r', questions: [] } }))).toBe(false);
    expect(showsHandoff(s({ status: 'waiting', pendingPlan: { requestId: 'r', plan: 'p' } as AgentSession['pendingPlan'] }))).toBe(false);
    expect(showsHandoff(s({ archived: true }))).toBe(false);
  });

  it('comes back unread with the next turn: the read style follows the daemon', () => {
    expect(handoffView(s({ read: 'reviewed' }), NOW)?.read).toBe('reviewed');
    // A new turn ended: S1 sets unread, and the card reads it.
    expect(handoffView(s({ read: 'unread' }), NOW)?.read).toBe('unread');
  });

  it('a session with no read state reads reviewed; an expired snooze reads unread', () => {
    expect(handoffRead({}, NOW)).toBe('reviewed');
    expect(handoffRead({ read: 'snoozed', snoozeUntil: NOW + MIN }, NOW)).toBe('snoozed');
    expect(handoffRead({ read: 'snoozed', snoozeUntil: NOW - 1 }, NOW)).toBe('unread');
  });
});

describe('what the card says', () => {
  it('unread: finished N ago, you have not reviewed it', () => {
    const v = handoffView(s({ turnDigest: { endedAt: NOW - 12 * MIN } }), NOW)!;
    expect(v.headline).toBe('Finished 12m ago');
    expect(v.headNote).toBe("you haven't reviewed it");
  });

  it('reviewed and snoozed have their own quiet notes', () => {
    expect(handoffView(s({ read: 'reviewed' }), NOW)!.headNote).toBe('Reviewed');
    const snoozeUntil = new Date(NOW).setHours(23, 59, 0, 0);
    const v = handoffView(s({ read: 'snoozed', snoozeUntil }), Math.min(NOW, snoozeUntil - MIN))!;
    expect(v.headNote).toMatch(/^Snoozed until (\w{3} )?\d\d:\d\d$/);
  });

  it('what it did is the lead, with Show the rest when the reply says more', () => {
    expect(handoffView(s({ turnDigest: { lead: 'Fixed the bug.', leadMore: true } }), NOW)!.did).toEqual({ text: 'Fixed the bug.', more: true });
    expect(handoffView(s({ turnDigest: { lead: 'Fixed the bug.' } }), NOW)!.did).toEqual({ text: 'Fixed the bug.', more: false });
    expect(handoffView(s(), NOW)!.did).toBeUndefined();
  });

  it('what it needs: done is Nothing blocking; waiting is the ask; a follow-up comes after', () => {
    expect(handoffView(s({ status: 'done' }), NOW)!.needs).toEqual(['Nothing blocking.']);
    expect(handoffView(s({ status: 'waiting', turnDigest: { ask: 'Should I merge it?' } }), NOW)!.needs).toEqual(['Should I merge it?']);
    expect(handoffView(s({ status: 'waiting' }), NOW)!.needs).toEqual(['It is waiting for your reply.']);
    expect(handoffView(s({ status: 'done', turnDigest: { followUp: 'Worth a look before you merge.' } }), NOW)!.needs).toEqual([
      'Nothing blocking.',
      'Worth a look before you merge.',
    ]);
  });

  it('tests: passed, failed, no checks run, or nothing when unknown', () => {
    expect(handoffView(s({ turnDigest: { tests: { result: 'pass', kind: 'vitest' } } }), NOW)!.tests).toEqual({ result: 'pass', text: '✓ vitest passed' });
    expect(handoffView(s({ turnDigest: { tests: { result: 'fail', kind: 'npm' } } }), NOW)!.tests).toEqual({ result: 'fail', text: '✗ npm test failed' });
    expect(handoffView(s({ turnDigest: { tests: { result: 'none' } } }), NOW)!.tests).toEqual({ result: 'none', text: 'no checks run' });
    expect(handoffView(s({ turnDigest: {} }), NOW)!.tests).toBeUndefined();
  });

  it('files: counted with lines, each made absolute for the viewer, the rest counted', () => {
    const files = Array.from({ length: HANDOFF_MAX_FILES + 2 }, (_, i) => `src/f${i}.ts`);
    const v = handoffView(s({ turnDigest: { files, added: 12, removed: 3 } }), NOW)!;
    expect(v.files!.count).toBe(files.length);
    expect(v.files!.lines).toBe('+12 −3');
    expect(v.files!.list).toHaveLength(HANDOFF_MAX_FILES);
    expect(v.files!.list[0]).toEqual({ label: 'src/f0.ts', path: '/Users/test/proj/src/f0.ts' });
    expect(v.files!.more).toBe(2);
    expect(handoffView(s({ turnDigest: { files: [] } }), NOW)!.files).toEqual({ count: 0, list: [], more: 0 });
    expect(handoffView(s({ turnDigest: {} }), NOW)!.files).toBeUndefined();
  });

  it('sessionFilePath keeps absolute paths and joins relative ones to the folder', () => {
    expect(sessionFilePath('/Users/test/proj/', './a.ts')).toBe('/Users/test/proj/a.ts');
    expect(sessionFilePath('/Users/test/proj', '/Users/test/other/b.ts')).toBe('/Users/test/other/b.ts');
    expect(sessionFilePath(undefined, 'c.ts')).toBe('c.ts');
  });

  it('checkout: the worktree, else a named branch', () => {
    expect(handoffView(s({ worktree: 'proj-topic', gitBranch: 'feat/topic' }), NOW)!.checkout).toBe('worktree proj-topic');
    expect(handoffView(s({ gitBranch: 'main' }), NOW)!.checkout).toBe('branch main');
    expect(handoffView(s({ gitBranch: 'HEAD' }), NOW)!.checkout).toBeUndefined();
  });
});

describe('Ticket done', () => {
  it('uses the row ×’s own action, so the same confirm rule applies', () => {
    for (const session of [s({ pid: 1 }), s({ pid: undefined, runnerOwned: true }), s({ pid: undefined })]) {
      expect(handoffView(session, NOW)!.close.action).toBe(dismissAction(session, 'status'));
    }
    expect(handoffView(s({ pid: undefined }), NOW)!.close.label).toBe('Ticket done · archive');
    expect(handoffView(s(), NOW)!.close.label).toBe('Ticket done · close session');
  });
});

describe('the overflow menu', () => {
  it('offers the other snoozes and the read toggle the primary button is not showing', () => {
    expect(handoffMenuItems('unread').map((i) => i.id)).toEqual(['snooze-3h', 'snooze-tomorrow', 'mark-reviewed', 'park']);
    expect(handoffMenuItems('reviewed').map((i) => i.id)).toEqual(['snooze-3h', 'snooze-tomorrow', 'mark-unread', 'park']);
    expect(handoffMenuItems('unread')[0]!.snooze).toBe('3h');
  });

  it('offers Park (#210) unless it is parked by hand already', () => {
    expect(handoffMenuItems('reviewed', true).map((i) => i.id)).not.toContain('park');
  });
});

describe('the turn patch for Open diff', () => {
  const tool = (id: string, diff?: { file: string; patch: string }, extra: Partial<Extract<ConvBlock, { kind: 'tool' }>> = {}): ConvBlock => ({
    kind: 'tool',
    id,
    toolUseId: `t${id}`,
    name: 'Edit',
    inputPreview: '',
    state: 'done',
    ...(diff ? { result: { text: '', isError: false, truncated: false, diff } } : {}),
    ...extra,
  });

  it('takes every edit after the last prompt, each under a file header', () => {
    const blocks: ConvBlock[] = [
      { kind: 'user', id: 'u1', text: 'first' },
      tool('1', { file: '/Users/test/proj/old.ts', patch: '@@ -1 +1 @@\n-a\n+b' }),
      { kind: 'user', id: 'u2', text: 'second' },
      tool('2', { file: '/Users/test/proj/src/a.ts', patch: '@@ -1,1 +1,1 @@\n-x\n+y' }),
      tool('3'),
      tool('4', { file: '/Users/test/proj/src/sub.ts', patch: '@@ -1 +1 @@\n-p\n+q' }, { parentToolUseId: 't2' }),
      { kind: 'assistant', id: 'a1', text: 'Done.' },
    ];
    expect(turnPatchOf(blocks, '/Users/test/proj')).toBe('--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,1 +1,1 @@\n-x\n+y');
  });

  it('keeps a patch that already has headers (Codex), and is empty with no edits', () => {
    const codex = '--- a/x.ts\n+++ b/x.ts\n@@ -1 +1 @@\n-1\n+2\n';
    const blocks: ConvBlock[] = [
      { kind: 'user', id: 'u', text: 'go' },
      { ...(tool('1') as Extract<ConvBlock, { kind: 'tool' }>), result: { text: '', isError: false, truncated: false, diffs: [{ file: 'x.ts', patch: codex }] } },
    ];
    expect(turnPatchOf(blocks)).toBe(codex.trimEnd());
    expect(turnPatchOf([{ kind: 'user', id: 'u', text: 'go' }, { kind: 'assistant', id: 'a', text: 'ok' }])).toBe('');
  });
});

describe('records', () => {
  it('handoff.shown carries the read style and evidence flags, once per turn identity', () => {
    expect(handoffEvidence({ tests: { result: 'pass', kind: 'npm' }, files: ['a.ts'] })).toEqual(['tests', 'files']);
    expect(handoffEvidence({ tests: { result: 'none' }, files: [] })).toEqual(['none']);
    expect(handoffEvidence(undefined)).toEqual(['none']);
    expect(handoffView(s({ turnDigest: { files: ['a.ts'] } }), NOW)!.evidence).toEqual(['files']);
    expect(handoffTurnId(s({ turnDigest: { endedAt: 5 } }))).toBe('claude:a@5');
    expect(handoffTurnId(s({ turnDigest: { endedAt: 6 } }))).not.toBe(handoffTurnId(s({ turnDigest: { endedAt: 5 } })));
  });

  it('parses only the §8.2 fields, refusing bad enums and text', () => {
    const id = 'abcdef123456';
    expect(parseAttentionReport({ id, session: 'claude:a', kind: 'inbox.action', action: 'review', where: 'handoff', title: 'x' })).toEqual({
      id,
      session: 'claude:a',
      kind: 'inbox.action',
      action: 'review',
      where: 'handoff',
    });
    expect(parseAttentionReport({ id, session: 'claude:a', kind: 'inbox.action', action: 'merge', where: 'handoff' })).toBeUndefined();
    expect(parseAttentionReport({ id, session: 'claude:a', kind: 'inbox.action', action: 'review', where: 'popup' })).toBeUndefined();
    expect(parseAttentionReport({ id, kind: 'inbox.action', action: 'review', where: 'handoff' })).toBeUndefined();

    expect(parseAttentionReport({ id, session: 'claude:a', kind: 'handoff.shown', read: 'unread', evidence: ['files', 'tests'] })).toEqual({
      id,
      session: 'claude:a',
      kind: 'handoff.shown',
      read: 'unread',
      evidence: ['tests', 'files'],
    });
    expect(parseAttentionReport({ id, session: 'claude:a', kind: 'handoff.shown', read: 'unread', evidence: [] })).toBeUndefined();
    expect(parseAttentionReport({ id, session: 'claude:a', kind: 'handoff.shown', read: 'unread', evidence: ['none', 'files'] })).toBeUndefined();
    expect(parseAttentionReport({ id, session: 'claude:a', kind: 'handoff.shown', read: 'seen', evidence: ['none'] })).toBeUndefined();
    expect(parseAttentionReport({ id, session: 'claude:a', kind: 'handoff.shown', read: 'unread', evidence: ['src/a.ts'] })).toBeUndefined();
  });

  it('the tab reports both, and the daemon writes exactly their fields, nothing while off', () => {
    const reports: unknown[] = [];
    const trace = new AttentionTrace({ now: () => 0, report: (r) => reports.push(r), looking: () => true, scrolledToEnd: () => true, route: () => 'conversation', later: () => undefined, random: () => 0.3 });
    trace.inboxAction('claude:a', 'close', 'handoff');
    trace.handoffShown('claude:a', 'reviewed', ['none']);
    expect(reports).toEqual([
      { id: expect.any(String), kind: 'inbox.action', session: 'claude:a', action: 'close', where: 'handoff' },
      { id: expect.any(String), kind: 'handoff.shown', session: 'claude:a', read: 'reviewed', evidence: ['none'] },
    ]);

    const written: AttentionRecord[] = [];
    let on = true;
    const log = {
      get isEnabled() {
        return on;
      },
      append: (r: AttentionRecord) => {
        if (!on) return false;
        written.push(r);
        return true;
      },
    };
    const rec = new AttentionRecorder({ log, now: () => NOW, random: () => 0.5 });
    rec.report({ id: 'abcdef12', session: 'claude:a', kind: 'inbox.action', action: 'review', where: 'handoff' }, 'loopback');
    rec.report({ id: 'abcdef13', session: 'claude:a', kind: 'handoff.shown', read: 'unread', evidence: ['tests', 'files'] }, 'lan');
    expect(written.map(({ id: _id, ...rest }) => rest)).toEqual([
      { v: 1, at: NOW, session: 'claude:a', provider: 'claude', client: 'loopback', kind: 'inbox.action', action: 'review', where: 'handoff' },
      { v: 1, at: NOW, session: 'claude:a', provider: 'claude', client: 'lan', kind: 'handoff.shown', read: 'unread', evidence: ['tests', 'files'] },
    ]);
    on = false;
    rec.report({ id: 'abcdef14', session: 'claude:a', kind: 'inbox.action', action: 'snooze', where: 'handoff' }, 'loopback');
    expect(written).toHaveLength(2);
  });
});
