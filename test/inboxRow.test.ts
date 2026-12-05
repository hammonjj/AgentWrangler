/**
 * Inbox rows (#207): the summary and evidence lines, the inline ask buttons, the running row's
 * bar, the tooltip, `row.peek`, `inbox.action`, and snoozing a question (W8). Synthetic sessions
 * with `/Users/test/proj` paths only.
 */
import { describe, expect, it } from 'vitest';
import {
  PEEK_MAX_MS,
  PEEK_MIN_MS,
  PEEK_TOOLTIP_MS,
  RowPeekTracker,
  etaPct,
  etaProgressPct,
  evidenceText,
  filesText,
  inboxAskButtons,
  inboxEvidence,
  inboxRowTooltip,
  inboxSummary,
  rowPeekOf,
  testsText,
} from '../src/shared/inboxRow';
import { buildInbox, inboxGroupOfSession } from '../src/shared/inbox';
import { nextItem } from '../src/shared/inboxNext';
import { attentionParts } from '../src/shared/tabAttention';
import { parseAttentionReport, type AttentionRecord } from '../src/shared/attention';
import { AttentionRecorder } from '../src/core/telemetry/attentionRecorder';
import { AttentionTrace } from '../src/webview/common/attentionTrace';
import { inboxHtml, newInboxUiState } from '../src/webview/dashboard/inbox';
import type { AgentSession } from '../src/shared/model';
import type { TurnDigest } from '../src/shared/turnDigest';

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

const digest = (over: Partial<TurnDigest> = {}): TurnDigest => ({ leadSentence: 'Added the retry loop.', endedAt: NOW - 3 * MIN, ...over });

const question = { requestId: 'q1', questions: [{ question: 'Which colour?', header: '', options: [], multiSelect: false }] };
const plan = { requestId: 'p1', plan: '## Plan\n\n1. Do the thing' };

describe('the summary line', () => {
  it('a permission says the tool and the command it would run', () => {
    const x = s({ status: 'blocked', blockedReason: 'Bash', blockedAsk: { summary: 'Run the tests', body: 'npm run test\n  -- --watch', isCommand: true } });
    expect(inboxSummary(x, 'decision')).toBe('Permission · Bash: npm run test -- --watch');
  });

  it('a non-command permission uses Claude’s own description; with nothing known, just the tool', () => {
    expect(inboxSummary(s({ status: 'blocked', blockedReason: 'Edit', blockedAsk: { summary: 'Edit a file', body: '/Users/test/proj/a.ts' } }), 'decision')).toBe('Permission · Edit: Edit a file');
    expect(inboxSummary(s({ status: 'blocked', blockedReason: 'WebFetch' }), 'decision')).toBe('Permission · WebFetch');
    expect(inboxSummary(s({ status: 'blocked' }), 'decision')).toBe('Permission · permission');
  });

  it('a question is quoted, a plan gives its first line', () => {
    expect(inboxSummary(s({ status: 'blocked', pendingQuestion: question }), 'decision')).toBe('Question · "Which colour?"');
    expect(inboxSummary(s({ status: 'blocked', pendingPlan: plan }), 'decision')).toBe('Plan · Plan');
    expect(inboxSummary(s({ status: 'blocked', pendingPlan: { requestId: 'p', plan: '' } }), 'decision')).toBe('Plan to approve');
  });

  it('a finished turn shows the first sentence of the reply; running rows have none', () => {
    expect(inboxSummary(s({ turnDigest: digest() }), 'turn')).toBe('Added the retry loop.');
    expect(inboxSummary(s({ turnDigest: digest() }), 'parked')).toBe('Added the retry loop.');
    expect(inboxSummary(s({}), 'turn')).toBeUndefined();
    expect(inboxSummary(s({ status: 'busy', turnDigest: digest() }), 'running')).toBeUndefined();
  });

  it('a very long command is cut with an ellipsis', () => {
    const long = 'x'.repeat(1000);
    const out = inboxSummary(s({ status: 'blocked', blockedReason: 'Bash', blockedAsk: { body: long, isCommand: true } }), 'decision')!;
    expect(out.length).toBeLessThanOrEqual(320);
    expect(out.endsWith('…')).toBe(true);
  });
});

describe('the evidence line', () => {
  it('✓ tests only for a test run that exited 0, ✗ for non-zero, otherwise no checks run', () => {
    expect(inboxEvidence(s({ turnDigest: digest({ tests: { result: 'pass', kind: 'vitest' } }) }))!.tests).toBe('pass');
    expect(inboxEvidence(s({ turnDigest: digest({ tests: { result: 'fail', kind: 'npm' } }) }))!.tests).toBe('fail');
    expect(inboxEvidence(s({ turnDigest: digest({ tests: { result: 'none' } }) }))!.tests).toBe('none');
    // Unknown (a piped run, a partly read turn) is never shown as a pass.
    expect(inboxEvidence(s({ turnDigest: digest() }))!.tests).toBe('none');
    expect(testsText('pass')).toBe('✓ tests');
    expect(testsText('fail')).toBe('✗ tests');
    expect(testsText('none')).toBe('no checks run');
  });

  it('files and lines when known; nothing for no files; cost from the usage figure', () => {
    const e = inboxEvidence(
      s({
        turnDigest: digest({ files: ['a.ts', 'b.ts', 'c.ts'], added: 142, removed: 38, tests: { result: 'pass', kind: 'npm' } }),
        usage: { turns: 3, unknownTurns: 0, uncostedTurns: 0, tokens: { total: 1000 }, costUsd: 1.84, costBasis: 'harness-estimate' } as unknown as AgentSession['usage'],
      }),
    )!;
    expect(e).toEqual({ tests: 'pass', files: { count: 3, added: 142, removed: 38 }, cost: '$1.84' });
    expect(evidenceText(e)).toBe('✓ tests · 3 files +142 −38 · $1.84');
    expect(inboxEvidence(s({ turnDigest: digest({ files: [] }) }))!.files).toBeUndefined();
    expect(filesText({ count: 1 })).toBe('1 file');
    expect(filesText({ count: 2, added: 5 })).toBe('2 files +5');
  });

  it('no digest, no evidence', () => {
    expect(inboxEvidence(s({}))).toBeUndefined();
  });

  it('the tooltip has the title, the full summary and the evidence', () => {
    const x = s({ turnDigest: digest({ files: ['a.ts'], added: 1, removed: 0, tests: { result: 'fail', kind: 'npm' } }) });
    expect(inboxRowTooltip('Test session', x, 'turn')).toBe('Test session\nAdded the retry loop.\n✗ tests · 1 file +1 −0');
    expect(inboxRowTooltip('Test session', s({ status: 'busy' }), 'running')).toBe('Test session');
  });
});

describe('inline ask buttons', () => {
  it('a permission that can still be answered here: Allow, Deny, and Always allow when a rule is offered', () => {
    expect(inboxAskButtons(s({ status: 'blocked', permissionRequestId: 'r1' }))).toEqual(['allow', 'deny', 'open']);
    expect(inboxAskButtons(s({ status: 'blocked', permissionRequestId: 'r1', alwaysAllow: { rules: ['Bash(npm test:*)'], destination: 'localSettings' } }))).toEqual([
      'allow',
      'deny',
      'always',
      'open',
    ]);
  });

  it('a permission answered elsewhere (no request left): only Open', () => {
    expect(inboxAskButtons(s({ status: 'blocked' }))).toEqual(['open']);
  });

  it('questions and plans: Reply and Snooze', () => {
    expect(inboxAskButtons(s({ status: 'blocked', pendingQuestion: question }))).toEqual(['reply', 'snooze', 'open']);
    expect(inboxAskButtons(s({ status: 'blocked', pendingPlan: plan }))).toEqual(['reply', 'snooze', 'open']);
    expect(inboxAskButtons(s({ status: 'done' }))).toEqual([]);
  });

  it('the row carries the request it was drawn for, so a late click is told it was already answered', () => {
    const html = inboxHtml([s({ status: 'blocked', blockedReason: 'Bash', permissionRequestId: 'req-7' })], settings, { now: NOW, ui: newInboxUiState() });
    expect(html).toContain('data-request="req-7"');
    expect(html).toContain('data-inbox-ask="allow"');
    expect(html).toContain('data-inbox-ask="deny"');
    expect(html).not.toContain('data-inbox-ask="always"');
  });

  it('buttons are disabled while the answer is on its way (Open stays usable)', () => {
    const x = s({ status: 'blocked', permissionRequestId: 'req-7' });
    const html = inboxHtml([x], settings, { now: NOW, ui: newInboxUiState(), answering: new Set([x.key]) });
    expect(html).toMatch(/data-inbox-ask="allow"[^>]*disabled/);
    expect(html).not.toMatch(/data-inbox-ask="open"[^>]*disabled/);
  });
});

describe('rows as drawn', () => {
  it('a finished turn has a summary and an evidence line', () => {
    const html = inboxHtml([s({ read: 'unread', turnDigest: digest({ tests: { result: 'pass', kind: 'npm' } }) })], settings, { now: NOW, ui: newInboxUiState() });
    expect(html).toContain('<div class="irow-summary">Added the retry loop.</div>');
    expect(html).toContain('<span class="ev-tests pass">✓ tests</span>');
  });

  it('a running row is one line with a progress bar against the ETA', () => {
    const x = s({ status: 'busy', activeTool: { name: 'Bash', sinceMs: NOW - 1000 }, progress: { startedAtMs: NOW - 2 * MIN, blockedMs: 0, toolCalls: 3, pace: { p50Ms: 4 * MIN, p90Ms: 10 * MIN, samples: 20 } } as AgentSession['progress'] });
    const html = inboxHtml([x], settings, { now: NOW, ui: newInboxUiState() });
    expect(html).toContain('class="irow-bar"');
    expect(html).toContain('data-w="40%"');
    expect(html).not.toContain('irow-summary');
    expect(html).not.toContain('irow-evidence');
  });

  it('the bar fills to 80% at the median, then towards p90, and is full when late', () => {
    expect(etaPct(0, 100, 200)).toBe(0);
    expect(etaPct(50, 100, 200)).toBe(40);
    expect(etaPct(100, 100, 200)).toBe(80);
    expect(etaPct(150, 100, 200)).toBe(90);
    expect(etaPct(250, 100, 200)).toBe(100);
    expect(etaPct(10, 0, 0)).toBe(0);
    expect(etaProgressPct(s({ status: 'busy' }), NOW)).toBeUndefined();
  });

  it('text is escaped', () => {
    const html = inboxHtml([s({ status: 'blocked', blockedReason: 'Bash', blockedAsk: { body: 'echo "<b>"', isCommand: true } })], settings, { now: NOW, ui: newInboxUiState() });
    expect(html).not.toContain('<b>');
    expect(html).toContain('&lt;b&gt;');
  });
});

describe('snoozing a question from its row (W8)', () => {
  it('a snoozed question or plan waits in Snoozed and leaves the count; a permission never does', () => {
    const q = s({ status: 'blocked', pendingQuestion: question, read: 'snoozed', snoozeUntil: NOW + 60 * MIN, snoozedAsk: 'q1' });
    const p = s({ sessionId: 'b', status: 'blocked', pendingPlan: plan, read: 'snoozed', snoozeUntil: NOW + 60 * MIN, snoozedAsk: 'p1' });
    const perm = s({ sessionId: 'c', status: 'blocked', read: 'snoozed', snoozeUntil: NOW + 60 * MIN });
    expect(inboxGroupOfSession(q, NOW, settings)).toBe('snoozed');
    expect(inboxGroupOfSession(p, NOW, settings)).toBe('snoozed');
    expect(inboxGroupOfSession(perm, NOW, settings)).toBe('decision');
    expect(attentionParts([q, p, perm], 0, NOW)).toEqual({ asks: 1, turns: 0, missions: 0, total: 1 });
  });

  it('only the ask that was snoozed is hidden: a new question or plan shows and counts (review #1)', () => {
    // Snoozed on question q1, answered, and now a plan p1 (another requestId) is open.
    const newPlan = s({ status: 'blocked', pendingPlan: plan, read: 'snoozed', snoozeUntil: NOW + 60 * MIN, snoozedAsk: 'q1' });
    expect(inboxGroupOfSession(newPlan, NOW, settings)).toBe('decision');
    expect(attentionParts([newPlan], 0, NOW).asks).toBe(1);
    // A snooze with no ask on record (set on a finished turn) hides no ask either.
    const later = s({ status: 'blocked', pendingQuestion: question, read: 'snoozed', snoozeUntil: NOW + 60 * MIN });
    expect(inboxGroupOfSession(later, NOW, settings)).toBe('decision');
    expect(attentionParts([later], 0, NOW).asks).toBe(1);
    // And N goes to it.
    const view = buildInbox([newPlan], NOW, settings);
    expect(nextItem(view, NOW)?.key).toBe(newPlan.key);
  });

  it('at the hour it comes back as a decision and counts again', () => {
    const q = s({ status: 'blocked', pendingQuestion: question, read: 'snoozed', snoozeUntil: NOW - 1, snoozedAsk: 'q1' });
    expect(inboxGroupOfSession(q, NOW, settings)).toBe('decision');
    expect(attentionParts([q], 0, NOW).asks).toBe(1);
  });

  it('a snoozed question still says what it asks in the fold', () => {
    expect(inboxSummary(s({ status: 'blocked', pendingQuestion: question }), 'snoozed')).toBe('Question · "Which colour?"');
  });
});

describe('row.peek', () => {
  it('passing over (under 600 ms) is not a peek; resting is; long enough for the tooltip is a tooltip peek', () => {
    expect(rowPeekOf(PEEK_MIN_MS - 1, false)).toBeUndefined();
    expect(rowPeekOf(PEEK_MIN_MS, false)).toEqual({ how: 'hover', ms: PEEK_MIN_MS });
    expect(rowPeekOf(PEEK_TOOLTIP_MS, false)).toEqual({ how: 'tooltip', ms: PEEK_TOOLTIP_MS });
    expect(rowPeekOf(10 * MIN, false)).toEqual({ how: 'tooltip', ms: PEEK_MAX_MS });
    expect(rowPeekOf(5000, true)).toBeUndefined();
  });

  it('the tracker follows the key across redraws, and an open is not a peek', () => {
    let t = 0;
    const peeks: [string, string, number][] = [];
    const tr = new RowPeekTracker(() => t, (k, how, ms) => peeks.push([k, how, ms]));
    // A mouse sweeping down the list.
    tr.over('claude:a');
    t += 80;
    tr.over('claude:b');
    t += 80;
    tr.over('claude:c');
    t += 100;
    // Resting on c, while the list is redrawn under it (same key again).
    tr.over('claude:c');
    t += 700;
    tr.out();
    expect(peeks).toEqual([['claude:c', 'hover', 800]]);
    // Rested, then clicked: an open.
    tr.over('claude:d');
    t += 2000;
    tr.opened();
    expect(peeks).toHaveLength(1);
  });

  it('reports are strict and carry ids, enums and a duration only', () => {
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'row.peek', how: 'hover', ms: 812.4, text: 'secret' })).toEqual({
      id: 'abcdef123456',
      session: 'claude:abc',
      kind: 'row.peek',
      how: 'hover',
      ms: 812,
    });
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'row.peek', how: 'stare', ms: 800 })).toBeUndefined();
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'row.peek', how: 'hover', ms: 61_000 })).toBeUndefined();
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'row.peek', how: 'hover', ms: 800 })).toBeUndefined();
  });
});

describe('inbox.action', () => {
  it('reports are strict: a known action and place, on a session, nothing else', () => {
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'inbox.action', action: 'allow', where: 'row', command: 'npm test' })).toEqual({
      id: 'abcdef123456',
      session: 'claude:abc',
      kind: 'inbox.action',
      action: 'allow',
      where: 'row',
    });
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'inbox.action', action: 'launch', where: 'row' })).toBeUndefined();
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'inbox.action', action: 'allow', where: 'sidebar' })).toBeUndefined();
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'inbox.action', action: 'allow', where: 'row' })).toBeUndefined();
  });

  it('the tab reports both kinds, and the daemon writes exactly the §8.2 fields', () => {
    const reports: Parameters<AttentionRecorder['report']>[0][] = [];
    const trace = new AttentionTrace({ now: () => 0, report: (r) => reports.push(r), looking: () => true, scrolledToEnd: () => true, route: () => 'inbox', later: () => undefined, random: () => 0.3 });
    trace.inboxAction('claude:abc', 'snooze', 'row');
    trace.rowPeek('claude:abc', 'tooltip', 1600);
    expect(reports.map(({ id: _id, ...r }) => r)).toEqual([
      { kind: 'inbox.action', session: 'claude:abc', action: 'snooze', where: 'row' },
      { kind: 'row.peek', session: 'claude:abc', how: 'tooltip', ms: 1600 },
    ]);

    const written: AttentionRecord[] = [];
    const log = { isEnabled: true, append: (r: AttentionRecord) => (written.push(r), true) };
    const rec = new AttentionRecorder({ log, now: () => NOW, random: () => 0.5 });
    for (const r of reports) rec.report(r, 'lan');
    expect(written.map(({ id: _id, ...r }) => r)).toEqual([
      { v: 1, at: NOW, session: 'claude:abc', provider: 'claude', client: 'lan', kind: 'inbox.action', action: 'snooze', where: 'row' },
      { v: 1, at: NOW, session: 'claude:abc', provider: 'claude', client: 'lan', kind: 'row.peek', how: 'tooltip', ms: 1600 },
    ]);
  });
});
