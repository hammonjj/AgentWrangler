/**
 * Triage inbox S7 (#209): the next item, the up-next bar, J/K order, the keyboard shortcuts and
 * when they must not fire, which rows A/D/R/S/P/X act on, the throttled live region, the
 * `inbox.next` record, and the report's "Inbox flow" and "Where actions happen" sections.
 * Synthetic sessions with `/Users/test/proj` paths only.
 */
import { describe, expect, it } from 'vitest';
import {
  ANNOUNCE_INTERVAL_MS,
  SHORTCUTS,
  ThrottledAnnouncer,
  attentionAnnouncement,
  blocksShortcuts,
  caughtUpText,
  etaPhrase,
  keyActionApplies,
  nextItem,
  rowOrder,
  shortcutOf,
  soonestRunning,
  stepRow,
  upNextCounts,
  upNextText,
  type KeyLike,
} from '../src/shared/inboxNext';
import { buildInbox } from '../src/shared/inbox';
import { parseAttentionReport, type AttentionRecord } from '../src/shared/attention';
import { AttentionRecorder } from '../src/core/telemetry/attentionRecorder';
import { formatAttentionSummary, formatAttentionV1, summarizeAttention } from '../src/core/telemetry/attentionReport';
import { AttentionTrace } from '../src/webview/common/attentionTrace';
import type { AgentSession } from '../src/shared/model';
import { GOLDEN_WINDOW, goldenLaterRecords, goldenV1Stream } from './fixtures/attentionGolden';

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const settings = { parkAfterMinutes: 120 };

function s(id: string, over: Partial<AgentSession> = {}): AgentSession {
  return {
    provider: 'claude',
    sessionId: id,
    key: `claude:${id}`,
    title: 'Test session',
    cwd: '/Users/test/proj',
    projectName: 'proj',
    status: 'done',
    lastActivityAt: NOW - 5 * MIN,
    read: 'unread',
    ...over,
  };
}

const question = { requestId: 'q1', questions: [{ question: 'Which colour?', header: '', options: [], multiSelect: false }] };
const pace = (startedAgoMin: number, p50Min: number, p90Min: number) =>
  ({
    startedAtMs: NOW - startedAgoMin * MIN,
    blockedMs: 0,
    toolCalls: 0,
    pace: { band: 'normal', p50Ms: p50Min * MIN, p75Ms: p50Min * MIN, p90Ms: p90Min * MIN, samples: 10 },
  }) as unknown as AgentSession['progress'];

/** W1's morning: one decision, two unread turns and one reviewed, two running. */
function morning(): AgentSession[] {
  return [
    s('perm', { status: 'blocked', permissionRequestId: 'r1', lastActivityAt: NOW - 20 * MIN, read: 'reviewed' }),
    s('old', { lastActivityAt: NOW - 50 * MIN }),
    s('new', { lastActivityAt: NOW - 10 * MIN }),
    s('seen', { lastActivityAt: NOW - 60 * MIN, read: 'reviewed' }),
    s('run1', { status: 'busy', read: 'reviewed', progress: pace(2, 10, 20) }),
    s('run2', { status: 'busy', read: 'reviewed', progress: pace(1, 3, 6) }),
  ];
}

const view = (list = morning()) => buildInbox(list, NOW, settings);

describe('nextItem (§6.2 N)', () => {
  it('the oldest decision first, then the oldest unread turn, never a reviewed or running one', () => {
    const v = view();
    expect(nextItem(v, NOW)).toEqual({ key: 'claude:perm', target: 'decision' });
    expect(nextItem(v, NOW, { skip: ['claude:perm'] })).toEqual({ key: 'claude:old', target: 'turn' });
    expect(nextItem(v, NOW, { skip: ['claude:perm', 'claude:old'] })).toEqual({ key: 'claude:new', target: 'turn' });
    expect(nextItem(v, NOW, { skip: ['claude:perm', 'claude:old', 'claude:new'] })).toBeUndefined();
  });

  it('two decisions: the longest wait first', () => {
    const list = [...morning(), s('perm2', { status: 'blocked', permissionRequestId: 'r2', lastActivityAt: NOW - 40 * MIN })];
    expect(nextItem(view(list), NOW)?.key).toBe('claude:perm2');
  });

  it('moves past the open conversation when anything else waits, and stays on it when it is the only one', () => {
    const v = view();
    expect(nextItem(v, NOW, { current: 'claude:perm' })?.key).toBe('claude:old');
    expect(nextItem(view([s('only')]), NOW, { current: 'claude:only' })?.key).toBe('claude:only');
  });

  it('W3: R on the last unread item finds nothing: All caught up, with the soonest ETA', () => {
    const list = [s('last'), s('run', { status: 'busy', read: 'reviewed', progress: pace(1, 5, 9) })];
    const v = view(list);
    expect(nextItem(v, NOW, { skip: ['claude:last'] })).toBeUndefined();
    expect(caughtUpText(v, NOW)).toBe('All caught up · next to finish in ~4 min');
    expect(caughtUpText(view([s('x', { read: 'reviewed' })]), NOW)).toBe('All caught up');
  });
});

describe('the up-next bar (§5.3)', () => {
  it('counts decisions and unread turns, less what was just dealt with', () => {
    expect(upNextCounts(view(), NOW)).toEqual({ decisions: 1, reviews: 2 });
    expect(upNextCounts(view(), NOW, ['claude:old'])).toEqual({ decisions: 1, reviews: 1 });
  });

  it('says it in the plan’s words, and nothing when both are zero', () => {
    expect(upNextText({ decisions: 1, reviews: 3 })).toBe('Up next: 1 decision · 3 reviews');
    expect(upNextText({ decisions: 2, reviews: 0 })).toBe('Up next: 2 decisions');
    expect(upNextText({ decisions: 0, reviews: 1 })).toBe('Up next: 1 review');
    expect(upNextText({ decisions: 0, reviews: 0 })).toBe('');
  });

  it('the soonest running ETA, and ETA phrases', () => {
    expect(soonestRunning(view(), NOW)).toEqual({ key: 'claude:run2', ms: 2 * MIN });
    expect(etaPhrase(30_000)).toBe('under a minute');
    expect(etaPhrase(4 * MIN)).toBe('~4 min');
    expect(etaPhrase(65 * MIN)).toBe('~1 h 5 min');
    expect(etaPhrase(120 * MIN)).toBe('~2 h');
  });
});

describe('J / K', () => {
  it('walks the rows in Inbox order, the fold only when open, and stops at the ends', () => {
    const list = [...morning(), s('gone', { status: 'ended', read: 'reviewed' })];
    const order = rowOrder(view(list), false);
    expect(order).toEqual(['claude:perm', 'claude:old', 'claude:new', 'claude:seen', 'claude:run2', 'claude:run1']);
    expect(rowOrder(view(list), true)).toContain('claude:gone');
    expect(stepRow(order, undefined, 1)).toBe('claude:perm');
    expect(stepRow(order, undefined, -1)).toBe('claude:run1');
    expect(stepRow(order, 'claude:old', 1)).toBe('claude:new');
    expect(stepRow(order, 'claude:old', -1)).toBe('claude:perm');
    expect(stepRow(order, 'claude:run1', 1)).toBe('claude:run1');
    expect(stepRow(order, 'claude:perm', -1)).toBe('claude:perm');
    expect(stepRow([], undefined, 1)).toBeUndefined();
  });
});

describe('shortcuts', () => {
  const k = (key: string, over: Partial<KeyLike> = {}): KeyLike => ({ key, shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...over });

  it('maps every §6.2 key', () => {
    expect(['n', 'j', 'k', 'Enter', 'r', 's', 'a', 'd', 'x', 'p', 'Escape'].map((key) => shortcutOf(k(key)))).toEqual([
      'next',
      'down',
      'up',
      'open',
      'review',
      'snooze',
      'allow',
      'deny',
      'close',
      'park',
      'escape',
    ]);
    expect(shortcutOf(k('N'))).toBe('next'); // caps lock
    expect(shortcutOf(k('S', { shiftKey: true }))).toBe('snoozePick');
    expect(shortcutOf(k('?', { shiftKey: true }))).toBe('help');
  });

  it('never takes a key with Ctrl, ⌘ or Alt, or Shift on anything but S and ?, or mid-composition', () => {
    expect(shortcutOf(k('n', { ctrlKey: true }))).toBeUndefined(); // Ctrl+N is New conversation
    expect(shortcutOf(k('r', { metaKey: true }))).toBeUndefined(); // ⌘R reloads
    expect(shortcutOf(k('a', { altKey: true }))).toBeUndefined();
    expect(shortcutOf(k('N', { shiftKey: true }))).toBeUndefined();
    expect(shortcutOf(k('Enter', { shiftKey: true }))).toBeUndefined();
    expect(shortcutOf(k('n', { isComposing: true }))).toBeUndefined();
    expect(shortcutOf(k('z'))).toBeUndefined();
  });

  it('no shortcut fires while typing in the composer, the @ picker, a dialog or any input', () => {
    const body = { tag: 'BODY' };
    expect(blocksShortcuts([{ tag: 'TEXTAREA' }, { tag: 'DIV' }, body])).toBe(true); // the composer
    expect(blocksShortcuts([{ tag: 'INPUT' }, body])).toBe(true); // find, the stepper's box
    expect(blocksShortcuts([{ tag: 'SELECT' }, body])).toBe(true);
    expect(blocksShortcuts([{ tag: 'BUTTON' }, { tag: 'DIV', role: 'listbox' }, body])).toBe(true); // the @ and / pickers
    expect(blocksShortcuts([{ tag: 'BUTTON' }, { tag: 'DIALOG' }, body])).toBe(true);
    expect(blocksShortcuts([{ tag: 'BUTTON' }, { tag: 'DIV', role: 'dialog' }, body])).toBe(true); // the modal host
    expect(blocksShortcuts([{ tag: 'BUTTON', role: 'menuitem' }, { tag: 'DIV', role: 'menu' }, body])).toBe(true);
    expect(blocksShortcuts([{ tag: 'DIV', editable: true }, body])).toBe(true);
    expect(blocksShortcuts([{ tag: 'LI' }, { tag: 'UL' }, { tag: 'DIV' }, body])).toBe(false); // an Inbox row
    expect(blocksShortcuts([body])).toBe(false);
  });

  it('every shortcut is listed in the help, and the strip shows all but Shift+S and Esc', () => {
    expect(SHORTCUTS.map((x) => x.keys)).toEqual(['N', 'J', 'K', 'Enter', 'R', 'S', 'Shift+S', 'A', 'D', 'X', 'P', '?', 'Esc']);
    expect(SHORTCUTS.filter((x) => !x.strip).map((x) => x.id)).toEqual(['snoozePick', 'escape']);
  });
});

describe('which rows a key acts on', () => {
  const perm = s('p', { status: 'blocked', permissionRequestId: 'r1' });
  const q = s('q', { status: 'waiting', pendingQuestion: question });
  const plan = s('pl', { status: 'waiting', pendingPlan: { requestId: 'p1', plan: 'Do it' } });

  it('A and D act only on a permission row, never on a question or plan', () => {
    for (const a of ['allow', 'deny'] as const) {
      expect(keyActionApplies(a, perm)).toBe(true);
      expect(keyActionApplies(a, q)).toBe(false);
      expect(keyActionApplies(a, plan)).toBe(false);
      expect(keyActionApplies(a, s('d'))).toBe(false);
      // A permission Agent Wrangler cannot answer (no request id) is not answered by a key either.
      expect(keyActionApplies(a, s('b', { status: 'blocked' }))).toBe(false);
    }
  });

  it('R marks an unread finished turn; S snoozes a turn, a question or a plan but never a permission', () => {
    expect(keyActionApplies('review', s('d'))).toBe(true);
    expect(keyActionApplies('review', s('d', { read: 'reviewed' }))).toBe(false);
    expect(keyActionApplies('review', s('b', { status: 'busy' }))).toBe(false);
    expect(keyActionApplies('snooze', s('d'))).toBe(true);
    expect(keyActionApplies('snooze', q)).toBe(true);
    expect(keyActionApplies('snooze', plan)).toBe(true);
    expect(keyActionApplies('snooze', perm)).toBe(false);
    expect(keyActionApplies('snooze', s('b', { status: 'busy' }))).toBe(false);
  });

  it('P follows Park’s rules; X any live session', () => {
    expect(keyActionApplies('park', s('d'))).toBe(true);
    expect(keyActionApplies('park', s('b', { status: 'busy' }))).toBe(false);
    expect(keyActionApplies('park', perm)).toBe(false);
    expect(keyActionApplies('close', s('b', { status: 'busy' }))).toBe(true);
    expect(keyActionApplies('close', s('e', { status: 'ended' }))).toBe(false);
    expect(keyActionApplies('close', s('a', { archived: true }))).toBe(false);
  });
});

describe('the live region (§6.3)', () => {
  it('says the count in words', () => {
    expect(attentionAnnouncement(3)).toBe('3 need you');
    expect(attentionAnnouncement(1)).toBe('1 needs you');
    expect(attentionAnnouncement(0)).toBe('Nothing needs you');
  });

  it('is silent on the first count, then speaks at most once every 10 s, with the latest value', () => {
    let now = 0;
    const said: string[] = [];
    const timers: { at: number; run: () => void }[] = [];
    const a = new ThrottledAnnouncer(
      (t) => said.push(t),
      () => now,
      (run, ms) => timers.push({ at: now + ms, run }),
    );
    const advance = (ms: number) => {
      now += ms;
      for (const t of timers.splice(0).filter((x) => x.at <= now)) t.run();
    };
    a.update(2);
    expect(said).toEqual([]);
    a.update(3);
    expect(said).toEqual(['3 need you']);
    advance(1000);
    a.update(4);
    a.update(5);
    expect(said).toEqual(['3 need you']);
    advance(ANNOUNCE_INTERVAL_MS);
    expect(said).toEqual(['3 need you', '5 need you']);
    // Back where it was before the window ended: nothing to say.
    advance(1000);
    a.update(6);
    a.update(5);
    advance(ANNOUNCE_INTERVAL_MS);
    expect(said).toEqual(['3 need you', '5 need you']);
    a.update(5);
    expect(said).toHaveLength(2);
  });
});

describe('inbox.next (§8.2)', () => {
  it('reports are strict: a known via and target; a session for an opened item, none for All caught up', () => {
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'inbox.next', via: 'key', target: 'decision', title: 'x' })).toEqual({
      id: 'abcdef123456',
      session: 'claude:abc',
      kind: 'inbox.next',
      via: 'key',
      target: 'decision',
    });
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'inbox.next', via: 'after-review', target: 'none' })).toEqual({
      id: 'abcdef123456',
      kind: 'inbox.next',
      via: 'after-review',
      target: 'none',
    });
    expect(parseAttentionReport({ id: 'abcdef123456', kind: 'inbox.next', via: 'key', target: 'turn' })).toBeUndefined();
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'inbox.next', via: 'key', target: 'none' })).toBeUndefined();
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'inbox.next', via: 'swipe', target: 'turn' })).toBeUndefined();
    expect(parseAttentionReport({ id: 'abcdef123456', session: 'claude:abc', kind: 'inbox.next', via: 'key', target: 'running' })).toBeUndefined();
  });

  it('the tab reports it, and the daemon writes exactly the §8.2 fields', () => {
    const reports: Parameters<AttentionRecorder['report']>[0][] = [];
    const trace = new AttentionTrace({ now: () => 0, report: (r) => reports.push(r), looking: () => true, scrolledToEnd: () => true, route: () => 'inbox', later: () => undefined, random: () => 0.3 });
    trace.inboxNext('key', 'turn', 'claude:abc');
    trace.inboxNext('after-review', 'none', 'claude:abc');
    trace.inboxAction('claude:abc', 'allow', 'key');
    expect(reports.map(({ id: _id, ...r }) => r)).toEqual([
      { kind: 'inbox.next', via: 'key', target: 'turn', session: 'claude:abc' },
      { kind: 'inbox.next', via: 'after-review', target: 'none' },
      { kind: 'inbox.action', session: 'claude:abc', action: 'allow', where: 'key' },
    ]);
    const written: AttentionRecord[] = [];
    const log = { isEnabled: true, append: (r: AttentionRecord) => (written.push(r), true) };
    const rec = new AttentionRecorder({ log, now: () => NOW, random: () => 0.5 });
    for (const r of reports) rec.report(r, 'loopback');
    expect(written.map(({ id: _id, ...r }) => r)).toEqual([
      { v: 1, at: NOW, session: 'claude:abc', provider: 'claude', client: 'loopback', kind: 'inbox.next', via: 'key', target: 'turn' },
      { v: 1, at: NOW, client: 'loopback', kind: 'inbox.next', via: 'after-review', target: 'none' },
      { v: 1, at: NOW, session: 'claude:abc', provider: 'claude', client: 'loopback', kind: 'inbox.action', action: 'allow', where: 'key' },
    ]);
  });
});

describe('report: Inbox flow and Where actions happen (§8.3)', () => {
  const text = formatAttentionV1(summarizeAttention(goldenV1Stream(), GOLDEN_WINDOW));
  const mixed = [...goldenV1Stream(), ...goldenLaterRecords()].sort((a, b) => a.at - b.at);
  const sum = summarizeAttention(mixed, GOLDEN_WINDOW);

  it('counts nexts by via and target, reviews followed by next, and All caught up per day', () => {
    expect(sum.inboxFlow).toMatchObject({
      nexts: 6,
      byVia: { 'after-review': 3, key: 3 },
      byTarget: { turn: 3, none: 3 },
      reviews: 3,
      reviewsThenNext: 3,
      caughtUp: 3,
    });
    expect(sum.inboxFlow.caughtUpPerDay).toBeGreaterThan(0);
  });

  it('counts Inbox actions by where, and asks answered by where they were answered', () => {
    expect(sum.actionsWhere.byWhere).toEqual({ key: 3 });
    expect(sum.actionsWhere.byAction).toEqual({ allow: 3 });
    const a = sum.actionsWhere.asksAnswered;
    expect(a.total).toBeGreaterThan(0);
    expect(a.inbox + a.conversation + a.discordOrCli + a.outside).toBe(a.total);
  });

  it('prints both sections after the existing ones; the v1 report does not move', () => {
    const report = formatAttentionSummary(sum);
    expect(report.startsWith(`${text}\n`)).toBe(true);
    const flow = report.indexOf('Inbox flow');
    const where = report.indexOf('Where actions happen');
    expect(flow).toBeGreaterThan(report.indexOf('Attention (v2) backlog'));
    expect(where).toBeGreaterThan(flow);
    expect(report).toContain('reviews followed by next: 3 of 3 (100%)');
    expect(formatAttentionV1(sum)).toBe(text);
  });

  it('with no Inbox records the sections say so rather than inventing figures', () => {
    const empty = summarizeAttention(goldenV1Stream(), GOLDEN_WINDOW);
    expect(empty.inboxFlow).toMatchObject({ nexts: 0, reviews: 0, caughtUp: 0, caughtUpPerDay: 0 });
    expect(formatAttentionSummary(empty)).toContain('no next-item requests yet');
  });
});
