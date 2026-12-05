/**
 * Attention records (#201): the browser report parser, the log (idempotent, off means off,
 * 90-day retention), the daemon's recorder, the tab's tracker, the report's aggregation on
 * synthetic streams, and the `aw metrics attention` arguments. Fixtures use made-up ids only.
 */
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createAccessGate, agentContext, ownerContext } from '../src/core/access';
import { ClientRegistry } from '../src/core/clients';
import { needsReplyReason, finishedTurn } from '../src/core/needsReply';
import { AttentionLog, readAttentionRecords, type AttentionFs } from '../src/core/telemetry/attentionLog';
import { AttentionRecorder, LOAD_HEARTBEAT_MS, SETTLE_MS, clientOf, startedWhere } from '../src/core/telemetry/attentionRecorder';
import { formatAttentionSummary, parseSince, summarizeAttention } from '../src/core/telemetry/attentionReport';
import { createBrowserConnections, type ClientSocket } from '../src/core/web/browserConnections';
import { parseArgs } from '../src/cli/args';
import { noticeKindOfTag, parseAttentionReport, type AttentionRecord, type AttentionReport } from '../src/shared/attention';
import type { AgentSession } from '../src/shared/model';
import { parseShellToHost } from '../src/shared/shellProtocol';
import { AttentionTrace, routeOfHash } from '../src/webview/common/attentionTrace';

const K1 = 'claude:11111111-aaaa-bbbb-cccc-000000000001';
const K2 = 'claude:11111111-aaaa-bbbb-cccc-000000000002';
const MIN = 60_000;

/** An in-memory folder. */
function memFs(): AttentionFs & { files: Map<string, string> } {
  const files = new Map<string, string>();
  return {
    files,
    appendFileSync: (f, d) => void files.set(f, (files.get(f) ?? '') + d),
    mkdirSync: () => undefined,
    readdirSync: (dir) => [...files.keys()].filter((f) => path.dirname(f) === dir).map((f) => path.basename(f)),
    readFileSync: (f) => {
      const v = files.get(f);
      if (v === undefined) throw new Error('ENOENT');
      return v;
    },
    unlinkSync: (f) => void files.delete(f),
  };
}

const DIR = '/Users/test/data/attention';

function session(over: Partial<AgentSession> & { key: string }): AgentSession {
  return {
    provider: 'claude',
    sessionId: over.key.slice(over.key.indexOf(':') + 1),
    title: 'A secret title',
    cwd: '/Users/test/proj',
    projectName: 'proj',
    status: 'busy',
    lastActivityAt: 0,
    ...over,
  };
}

describe('the browser report parser', () => {
  it('accepts each kind with its fields, and nothing else', () => {
    expect(parseAttentionReport({ id: 'abcdef12', kind: 'pane.opened', session: K1, via: 'row', title: 'x' })).toEqual({ id: 'abcdef12', kind: 'pane.opened', session: K1, via: 'row' });
    expect(parseAttentionReport({ id: 'abcdef12', kind: 'pane.left', session: K1, visibleMs: 1234.6, scrolledToEnd: true, replied: false })).toMatchObject({ visibleMs: 1235 });
    expect(parseAttentionReport({ id: 'abcdef12', kind: 'compose.sent', session: K1, queued: false, hadAttachment: true, text: 'hi' })).toEqual({
      id: 'abcdef12',
      kind: 'compose.sent',
      session: K1,
      queued: false,
      hadAttachment: true,
    });
    expect(parseAttentionReport({ id: 'abcdef12', kind: 'tab.visibility', state: 'hidden', route: 'sessions' })).toBeDefined();
    expect(parseAttentionReport({ id: 'abcdef12', kind: 'notify.clicked', session: K1, tag: `attention:${K1}:done` })).toBeDefined();
  });

  it('refuses unknown kinds, bad ids, paths for keys and out-of-range numbers', () => {
    const bad: unknown[] = [
      null,
      'pane.opened',
      { id: 'abcdef12', kind: 'session.reviewed', session: K1 },
      { id: 'a b', kind: 'pane.opened', session: K1, via: 'row' },
      { id: 'abcdef12', kind: 'pane.opened', session: '/Users/test/proj', via: 'row' },
      { id: 'abcdef12', kind: 'pane.opened', session: K1, via: 'telepathy' },
      { id: 'abcdef12', kind: 'pane.opened', via: 'row' },
      { id: 'abcdef12', kind: 'pane.left', session: K1, visibleMs: -1, scrolledToEnd: true, replied: true },
      { id: 'abcdef12', kind: 'pane.left', session: K1, visibleMs: 1e12, scrolledToEnd: true, replied: true },
      { id: 'abcdef12', kind: 'pane.left', session: K1, visibleMs: 5, scrolledToEnd: 'yes', replied: true },
      { id: 'abcdef12', kind: 'tab.visibility', state: 'visible', route: '/etc' },
      { id: 'abcdef12', kind: 'notify.clicked', tag: 'has spaces in it' },
    ];
    for (const b of bad) expect(parseAttentionReport(b)).toBeUndefined();
  });

  it('rides the shell protocol as `attention`', () => {
    expect(parseShellToHost({ type: 'attention', report: { id: 'abcdef12', kind: 'pane.opened', session: K1, via: 'keyboard' } })).toEqual({
      type: 'attention',
      report: { id: 'abcdef12', kind: 'pane.opened', session: K1, via: 'keyboard' },
    });
    expect(parseShellToHost({ type: 'attention', report: { id: 'x', kind: 'pane.opened' } })).toBeUndefined();
  });

  it('reads what a notice was about from its tag', () => {
    expect(noticeKindOfTag(`attention:${K1}:blocked`)).toEqual({ session: K1, notify: 'ask' });
    expect(noticeKindOfTag(`attention:${K1}:done`)).toEqual({ session: K1, notify: 'done' });
    expect(noticeKindOfTag('mission-grant:m1')).toBeUndefined();
    expect(noticeKindOfTag(undefined)).toBeUndefined();
  });
});

describe('the idle reason', () => {
  it('names the rule, never the text', () => {
    expect(needsReplyReason('Which option do you want?')).toBe('question');
    expect(needsReplyReason('Let me know and I will continue.')).toBe('phrase');
    expect(needsReplyReason('Done.\n\nPlease confirm the version.')).toBe('request');
    expect(needsReplyReason('')).toBe('empty');
    expect(needsReplyReason('All tests pass.')).toBeUndefined();
    expect(finishedTurn('All tests pass.')).toEqual({ status: 'done', reason: 'none' });
    expect(finishedTurn('whatever', 'failed')).toEqual({ status: 'waiting', reason: 'failed' });
  });
});

describe('the attention log', () => {
  const rec = (id: string, at: number): AttentionRecord => ({ v: 1, id, at, kind: 'pane.opened', session: K1, via: 'row' });

  it('writes a record once however often it is appended', () => {
    const fs = memFs();
    const log = new AttentionLog(DIR, { fs });
    const at = Date.UTC(2026, 10, 3);
    expect(log.append(rec('r1', at))).toBe(true);
    expect(log.append(rec('r1', at))).toBe(false);
    expect(log.append(rec('r2', at))).toBe(true);
    expect(fs.files.get(path.join(DIR, '2026-11.jsonl'))!.trim().split('\n')).toHaveLength(2);
    expect(readAttentionRecords(DIR, 0, fs).map((r) => r.id)).toEqual(['r1', 'r2']);
  });

  it('writes nothing while the setting is off', () => {
    const fs = memFs();
    let on = false;
    const log = new AttentionLog(DIR, { fs, enabled: () => on });
    expect(log.append(rec('r1', Date.UTC(2026, 10, 3)))).toBe(false);
    expect(fs.files.size).toBe(0);
    on = true;
    expect(log.append(rec('r1', Date.UTC(2026, 10, 3)))).toBe(true);
  });

  it('deletes month files whose last day is past 90 days, and only those', () => {
    const fs = memFs();
    for (const name of ['2026-07.jsonl', '2026-08.jsonl', '2026-09.jsonl', '2026-12.jsonl', 'notes.txt']) fs.files.set(path.join(DIR, name), '');
    const log = new AttentionLog(DIR, { fs });
    // 2026-12-02: 90 days back is 2026-09-03, so July and August are wholly older; September is not.
    expect(log.prune(Date.UTC(2026, 11, 2)).sort()).toEqual(['2026-07.jsonl', '2026-08.jsonl']);
    expect([...fs.files.keys()].map((f) => path.basename(f)).sort()).toEqual(['2026-09.jsonl', '2026-12.jsonl', 'notes.txt']);
  });

  it('skips lines that are not records, repeats and anything before `since`', () => {
    const fs = memFs();
    const at = Date.UTC(2026, 10, 3);
    fs.files.set(path.join(DIR, '2026-11.jsonl'), [JSON.stringify(rec('a', at)), 'not json', '{"id":3}', JSON.stringify(rec('a', at)), JSON.stringify(rec('old', at - 10 * MIN))].join('\n'));
    expect(readAttentionRecords(DIR, at - MIN, fs).map((r) => r.id)).toEqual(['a']);
  });
});

describe('the recorder', () => {
  function rig() {
    const written: AttentionRecord[] = [];
    let on = true;
    let now = Date.UTC(2026, 10, 3, 9);
    const log = {
      get isEnabled() {
        return on;
      },
      append: (r: AttentionRecord) => {
        if (!on || written.some((w) => w.id === r.id)) return false;
        written.push(r);
        return true;
      },
    };
    const rec = new AttentionRecorder({ log, now: () => now, random: () => 0.5 });
    return {
      rec,
      written,
      kinds: () => written.map((r) => r.kind),
      advance: (ms: number) => (now += ms),
      setOn: (v: boolean) => (on = v),
    };
  }

  it('takes a baseline first, then records changes, asks and lifecycle with ids and enums only', () => {
    const t = rig();
    t.rec.observe([session({ key: K1, status: 'busy' })]);
    expect(t.written).toEqual([]);
    // Still settling: a session found now was already running.
    t.advance(1000);
    t.rec.observe([session({ key: K1, status: 'busy' }), session({ key: 'codex:0000aaaa', provider: 'codex', status: 'waiting' })]);
    expect(t.written).toEqual([]);
    t.advance(SETTLE_MS);
    t.rec.observe([
      session({ key: K1, status: 'done', idleReason: 'none' }),
      session({ key: 'codex:0000aaaa', provider: 'codex', status: 'waiting' }),
      session({ key: K2, status: 'busy', runnerOwned: true }),
    ]);
    expect(t.written.map((r) => [r.kind, r.session])).toEqual([
      ['status.changed', K1],
      ['session.lifecycle', K2],
    ]);
    expect(t.written[0]).toMatchObject({ from: 'busy', to: 'done', source: 'hooks', idle: 'none', project: 'proj', provider: 'claude' });
    expect(t.written[1]).toMatchObject({ action: 'started', where: 'aw' });
    t.advance(1000);
    t.rec.observe([
      session({ key: K1, status: 'done', archived: true }),
      session({ key: 'codex:0000aaaa', provider: 'codex', status: 'waiting' }),
      session({ key: K2, status: 'blocked', runnerOwned: true, permissionRequestId: 'req-1' }),
    ]);
    expect(t.written.slice(2).map((r) => r.kind)).toEqual(['session.lifecycle', 'status.changed', 'ask.opened']);
    expect(t.written[2]).toMatchObject({ action: 'archived' });
    expect(t.written[4]).toMatchObject({ ask: 'permission', askId: 'req-1' });
    const text = JSON.stringify(t.written);
    expect(text).not.toContain('secret');
    expect(text).not.toContain('/Users/test');
  });

  it('records the latency and client of an answer given through approvals, and nothing more when the ask then closes', () => {
    const t = rig();
    t.rec.observe([session({ key: K1, status: 'busy' })]);
    t.rec.observe([session({ key: K1, status: 'blocked', pendingQuestion: { requestId: 'q1', questions: [] } })]);
    t.advance(42_000);
    t.rec.askAnswered(K1, 'question', 'answered', 'relay');
    t.rec.observe([session({ key: K1, status: 'busy' })]);
    const answers = t.written.filter((r) => r.kind === 'ask.answered');
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ ask: 'question', askId: 'q1', answer: 'answered', client: 'relay', latencyMs: 42_000 });
  });

  it('marks an ask settled where it cannot see as outside', () => {
    const t = rig();
    t.rec.observe([session({ key: K1, status: 'busy' })]);
    t.rec.observe([session({ key: K1, status: 'blocked', permissionRequestId: 'p1' })]);
    t.advance(5000);
    t.rec.observe([session({ key: K1, status: 'busy' })]);
    expect(t.written.find((r) => r.kind === 'ask.answered')).toMatchObject({ outside: true, latencyMs: 5000, askId: 'p1' });
    expect(t.written.find((r) => r.kind === 'ask.answered')).not.toHaveProperty('client');
  });

  it('records a session gone from the list as ended, once', () => {
    const t = rig();
    t.rec.observe([session({ key: K1, status: 'waiting' })]);
    t.rec.observe([]);
    t.rec.observe([]);
    expect(t.written.map((r) => (r.kind === 'session.lifecycle' ? r.action : r.kind))).toEqual(['ended']);
  });

  it('samples load, skips a repeat, and writes one at least every ten minutes', () => {
    const t = rig();
    t.rec.observe([session({ key: K1, status: 'busy' }), session({ key: K2, status: 'blocked', permissionRequestId: 'p' })]);
    t.rec.sample();
    expect(t.written.at(-1)).toMatchObject({ kind: 'load.sample', live: 2, busy: 1, permission: 1, attention: 1, attentionV2: 1 });
    t.advance(MIN);
    t.rec.sample();
    expect(t.kinds()).toEqual(['load.sample']);
    t.advance(LOAD_HEARTBEAT_MS);
    t.rec.sample();
    expect(t.kinds()).toEqual(['load.sample', 'load.sample']);
    t.rec.observe([]);
    t.rec.sample();
    t.rec.sample();
    expect(t.written.filter((r) => r.kind === 'load.sample').map((r) => (r as { live: number }).live)).toEqual([2, 2, 0]);
  });

  it('keeps load.sample.attention at v1 and adds attentionV2 (#204)', () => {
    const t = rig();
    t.rec.observe([
      session({ key: K1, status: 'blocked', permissionRequestId: 'p' }),
      session({ key: K2, status: 'done', read: 'unread' }),
      session({ key: 'claude:33333333-3333-3333-3333-333333333333', status: 'done', read: 'reviewed' }),
      session({ key: 'claude:44444444-4444-4444-4444-444444444444', status: 'waiting', read: 'snoozed', snoozeUntil: Date.UTC(2026, 10, 3, 10) }),
      session({ key: 'claude:55555555-5555-5555-5555-555555555555', status: 'done', read: 'unread' }),
    ]);
    t.rec.sample();
    // v1: blocked + waiting (the snoozed waiting row counts, the done rows don't). v2: the ask + the two unread done.
    expect(t.written.at(-1)).toMatchObject({ kind: 'load.sample', attention: 2, attentionV2: 3, waiting: 1, done: 3 });
    // The snooze runs out: v2 rises, v1 doesn't move.
    t.advance(2 * 3_600_000);
    t.rec.sample();
    expect(t.written.at(-1)).toMatchObject({ kind: 'load.sample', attention: 2, attentionV2: 4 });
  });

  it('writes nothing while off, and starts from a fresh baseline when back on', () => {
    const t = rig();
    t.setOn(false);
    t.rec.observe([session({ key: K1, status: 'busy' })]);
    t.rec.observe([session({ key: K1, status: 'done' })]);
    t.rec.sample();
    t.rec.askAnswered(K1, 'permission', 'allow', 'cli');
    t.rec.report({ id: 'abcdef12', kind: 'pane.opened', session: K1, via: 'row' }, 'loopback');
    expect(t.written).toEqual([]);
    t.setOn(true);
    t.rec.observe([session({ key: K1, status: 'waiting' })]);
    expect(t.written).toEqual([]);
  });

  it('stamps browser reports, and joins a tapped notice to the notice it answers', () => {
    const t = rig();
    t.rec.observe([session({ key: K1, status: 'done' })]);
    const tag = `attention:${K1}:done`;
    const nid = t.rec.notifySent(K1, 'done', 'tab', tag);
    t.rec.report({ id: 'abcdef12', kind: 'notify.clicked', session: K1, tag }, 'lan');
    t.rec.report({ id: 'abcdef12', kind: 'notify.clicked', session: K1, tag }, 'lan');
    const clicked = t.written.filter((r) => r.kind === 'notify.clicked');
    expect(clicked).toHaveLength(1);
    expect(clicked[0]).toMatchObject({ nid, client: 'lan', project: 'proj' });
  });

  it('names clients and where a session started', () => {
    expect(clientOf(undefined)).toBe('daemon');
    expect(clientOf(ownerContext('browser', { deviceScope: 'relay' }))).toBe('relay');
    expect(clientOf(ownerContext('browser'))).toBe('lan');
    expect(clientOf(ownerContext('discord'))).toBe('discord');
    expect(startedWhere({ entrypoint: 'cli' })).toBe('terminal');
    expect(startedWhere({ entrypoint: 'claude-vscode' })).toBe('editor');
    expect(startedWhere({ runnerOwned: true })).toBe('aw');
    expect(startedWhere({})).toBe('other');
  });
});

describe('reports through a browser connection', () => {
  function socket(): ClientSocket & { emit(line: string): void } {
    const listeners: ((d: Buffer, bin: boolean) => void)[] = [];
    return {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: () => undefined,
      ping() {},
      close() {},
      terminate() {},
      on(event: string, l: unknown) {
        if (event === 'message') listeners.push(l as (d: Buffer, bin: boolean) => void);
        return this;
      },
      emit: (line: string) => listeners.forEach((l) => l(Buffer.from(line), false)),
    } as never;
  }

  it('hands a valid report over with who sent it, gated by authorize; a malformed one never arrives', () => {
    const gate = createAccessGate();
    const got: { report: AttentionReport; client: string }[] = [];
    const conns = createBrowserConnections({
      clients: new ClientRegistry({ log: () => undefined }),
      log: () => undefined,
      build: () => 'b1',
      isMutating: () => false,
      limits: { pingIntervalMs: 0 },
      attention: (report, ctx) => {
        if (gate.admit(ctx, 'attention.report')) got.push({ report, client: clientOf(ctx) });
      },
      createPanes: () => ({ dashboard: { dispose() {} }, conversation: { dispose() {} } as never }),
    });
    const ws = socket();
    conns.attach(ws, ownerContext('browser', { deviceId: 'dev1', deviceScope: 'loopback' }));
    ws.emit(JSON.stringify({ pane: 'shell', body: { type: 'attention', report: { id: 'abcdef12', kind: 'pane.opened', session: K1, via: 'row' } } }));
    ws.emit(JSON.stringify({ pane: 'shell', body: { type: 'attention', report: { id: 'abcdef12', kind: 'pane.opened', session: K1, via: 'nope' } } }));
    expect(got).toEqual([{ report: { id: 'abcdef12', kind: 'pane.opened', session: K1, via: 'row' }, client: 'loopback' }]);
    expect(gate.admit(agentContext('a1'), 'attention.report')).toBe(false);
    conns.dispose();
  });
});

describe("the tab's tracker", () => {
  function rig() {
    const reports: AttentionReport[] = [];
    let now = 1_000_000;
    let looking = true;
    let scrolled = true;
    const timers: { at: number; run: () => void }[] = [];
    const trace = new AttentionTrace({
      now: () => now,
      report: (r) => reports.push(r),
      looking: () => looking,
      scrolledToEnd: () => scrolled,
      route: () => 'sessions',
      later: (run, ms) => void timers.push({ at: now + ms, run }),
      random: () => 0.1,
    });
    const init = (key: string, status = 'done') => trace.incoming({ pane: 'conversation', body: { type: 'init', session: { key, status, title: 'secret' } } });
    return {
      trace,
      reports,
      init,
      advance: (ms: number) => {
        now += ms;
        for (const t of timers.splice(0).filter((x) => x.at <= now)) t.run();
      },
      setLooking: (v: boolean) => (looking = v),
      setScrolled: (v: boolean) => (scrolled = v),
      kinds: () => reports.map((r) => r.kind),
    };
  }

  it('says why a conversation opened: a row, the keyboard, a notification, or on its own', () => {
    const t = rig();
    t.trace.outgoing({ pane: 'dashboard', body: { type: 'rowClick', key: K1 } });
    t.init(K1);
    t.trace.noteCause('keyboard');
    t.trace.outgoing({ pane: 'dashboard', body: { type: 'rowClick', key: K2 } });
    t.init(K2);
    t.trace.notificationClicked(`attention:${K1}:done`, K1);
    t.trace.outgoing({ pane: 'dashboard', body: { type: 'rowClick', key: K1 } });
    t.init(K1);
    t.init(K2, 'blocked');
    const opened = t.reports.filter((r) => r.kind === 'pane.opened').map((r) => (r as { via: string }).via);
    expect(opened).toEqual(['row', 'keyboard', 'notification', 'auto-ask']);
    expect(JSON.stringify(t.reports)).not.toContain('secret');
  });

  it('does not count the same conversation sent again as a new look', () => {
    const t = rig();
    t.init(K1);
    t.init(K1);
    expect(t.kinds()).toEqual(['pane.opened']);
  });

  it('counts visible time only while the tab is visible and focused, and says whether it was read to the end and replied to', () => {
    const t = rig();
    t.init(K1, 'busy');
    t.advance(4000);
    t.setLooking(false);
    t.trace.visibility('hidden');
    t.advance(60_000);
    t.setLooking(true);
    t.trace.visibility('visible');
    t.advance(3000);
    t.trace.outgoing({ pane: 'conversation', body: { type: 'send', text: 'secret reply', images: [{}] } });
    t.setScrolled(false);
    t.init(K2);
    const left = t.reports.find((r) => r.kind === 'pane.left');
    expect(left).toMatchObject({ session: K1, visibleMs: 7000, scrolledToEnd: false, replied: true });
    expect(t.reports.find((r) => r.kind === 'compose.sent')).toMatchObject({ queued: true, hadAttachment: true });
    expect(JSON.stringify(t.reports)).not.toContain('secret');
  });

  it('drops repeated visibility states and sends at most one a second', () => {
    const t = rig();
    t.trace.visibility('visible');
    t.trace.visibility('visible');
    t.trace.visibility('hidden');
    t.trace.visibility('visible');
    t.advance(1000);
    expect(t.reports.filter((r) => r.kind === 'tab.visibility').map((r) => (r as { state: string }).state)).toEqual(['visible']);
    t.trace.visibility('blur');
    t.advance(1000);
    expect(t.reports.filter((r) => r.kind === 'tab.visibility').map((r) => (r as { state: string }).state)).toEqual(['visible', 'blur']);
  });

  it('reads routes from the hash', () => {
    expect(routeOfHash('#/c/claude:x')).toBe('conversation');
    expect(routeOfHash('#/agents')).toBe('agents');
    expect(routeOfHash('#/pair')).toBe('preferences');
    expect(routeOfHash('')).toBe('sessions');
  });
});

describe('the report', () => {
  const T0 = Date.UTC(2026, 10, 2, 9);
  let seq = 0;
  type Body<R> = R extends unknown ? Omit<R, 'v' | 'id' | 'at'> : never;
  const r = (atMin: number, body: Body<AttentionRecord>): AttentionRecord => ({ v: 1, id: `r${++seq}`, at: T0 + atMin * MIN, ...body }) as AttentionRecord;
  const status = (atMin: number, session: string, from: string, to: string, project = 'proj', idle?: 'question' | 'none') =>
    r(atMin, { kind: 'status.changed', session, project, provider: 'claude', from, to, source: 'hooks', ...(idle ? { idle } : {}) });
  const open = (atMin: number, session: string, via: 'row' | 'notification' = 'row') => r(atMin, { kind: 'pane.opened', session, client: 'loopback', via });
  const sample = (atMin: number, live: number, busy: number, attention: number) =>
    r(atMin, { kind: 'load.sample', client: 'daemon', live, busy, permission: 0, question: 0, plan: 0, waiting: attention, done: 0, stuck: 0, paused: 0, attention });

  const stream: AttentionRecord[] = [
    sample(0, 2, 2, 0),
    status(1, K1, 'idle', 'busy'),
    status(2, K2, 'idle', 'busy', 'other'),
    status(10, K1, 'busy', 'done', 'proj', 'none'),
    r(10, { kind: 'notify.sent', session: K1, client: 'daemon', notify: 'done', channel: 'tab' }),
    sample(10, 2, 1, 1),
    open(14, K1, 'notification'),
    r(15, { kind: 'pane.left', session: K1, client: 'loopback', visibleMs: 4000, scrolledToEnd: true, replied: true }),
    status(16, K1, 'done', 'busy'),
    status(20, K1, 'busy', 'done', 'proj', 'none'),
    status(20, K2, 'busy', 'waiting', 'other', 'question'),
    sample(20, 2, 0, 2),
    r(21, { kind: 'ask.answered', session: K2, client: 'relay', ask: 'permission', answer: 'allow', latencyMs: 30_000 }),
    r(22, { kind: 'ask.answered', session: K2, ask: 'permission', outside: true, latencyMs: 90_000 }),
    sample(30, 2, 0, 2),
    open(40, K1),
    r(41, { kind: 'pane.left', session: K1, client: 'loopback', visibleMs: 60_000, scrolledToEnd: true, replied: false }),
    r(42, { kind: 'session.lifecycle', session: K1, action: 'closed', how: 'x' }),
    sample(40, 1, 0, 1),
    sample(50, 1, 0, 1),
    sample(60, 1, 0, 1),
    sample(70, 1, 0, 1),
    sample(80, 1, 0, 1),
    sample(90, 1, 0, 1),
    r(95, { kind: 'session.lifecycle', session: K2, action: 'archived' }),
  ];

  const summary = summarizeAttention(stream, { since: T0, until: T0 + 100 * MIN });

  it('times the first look after a session needs you, by status and by how it was opened', () => {
    expect(summary.timeToFirstLook.overall.n).toBe(2);
    expect(summary.timeToFirstLook.byStatus.done).toMatchObject({ n: 2, median: 4 * MIN, max: 20 * MIN });
    expect(Object.keys(summary.timeToFirstLook.byVia)).toEqual(['notification', 'row']);
    expect(summary.timeToFirstLook.closedWithoutLook).toBe(1);
  });

  it('measures the unread backlog over time', () => {
    expect(summary.backlog.peak).toBe(2);
    expect(summary.backlog.minutesAtLeast3).toBe(0);
    expect(summary.backlog.minutesSampled).toBeGreaterThan(90);
  });

  it('gives decision latency per kind and who answered', () => {
    expect(summary.decisions.permission).toMatchObject({ n: 2, clients: { relay: 1, outside: 1 } });
  });

  it('follows a ticket: round trips before close, and how long from first busy to first done', () => {
    expect(summary.lifecycle.closed).toBe(1);
    expect(summary.lifecycle.archived).toBe(1);
    expect(summary.lifecycle.roundTrips).toMatchObject({ n: 2, max: 1 });
    expect(summary.lifecycle.firstBusyToFirstDone).toMatchObject({ median: 9 * MIN });
  });

  it('weights load by how long each sample held', () => {
    expect(summary.load.live.max).toBe(2);
    expect(summary.load.needsYou.median).toBe(1);
  });

  it('has no v2 backlog for samples written before #204, and says so', () => {
    expect(summary.attentionV2).toEqual({ peak: 0, median: 0, minutesAtLeast3: 0, minutesSampled: 0 });
    expect(formatAttentionSummary(summary)).toContain('no samples with a v2 figure yet');
  });

  it('adds the Attention (v2) backlog from attentionV2, leaving every v1 figure as it was', () => {
    const v2 = (atMin: number, live: number, attention: number, attentionV2: number) =>
      r(atMin, { kind: 'load.sample', client: 'daemon', live, busy: 0, permission: 0, question: 0, plan: 0, waiting: attention, done: 0, stuck: 0, paused: 0, attention, attentionV2 });
    const withV2 = stream.map((rec) => (rec.kind === 'load.sample' && rec.at >= T0 + 40 * MIN ? { ...rec, attentionV2: rec.at < T0 + 70 * MIN ? 4 : 1 } : rec));
    const s = summarizeAttention([...withV2, v2(99, 1, 1, 1)], { since: T0, until: T0 + 100 * MIN });
    // 40–70 min at 4, then 70–100 at 1.
    expect(s.attentionV2).toEqual({ peak: 4, median: 1, minutesAtLeast3: 30, minutesSampled: 60 });
    const v1 = summarizeAttention([...stream, v2(99, 1, 1, 1)], { since: T0, until: T0 + 100 * MIN });
    const { attentionV2: _a, ...v1With } = s;
    const { attentionV2: _b, ...v1Without } = v1;
    expect(v1With).toEqual(v1Without);
    const text = formatAttentionSummary(s);
    expect(text).toContain('Attention (v2) backlog');
    expect(text).toContain('peak 4, median 1, 30 min at 3 or more (of 60 min sampled)');
  });

  it('counts switching, notifications and the heuristic check', () => {
    expect(summary.switching).toMatchObject({ looks: 2, quickLooks: 1, reads: 1 });
    expect(summary.notifications).toMatchObject({ sent: 1, firstLooks: 2, firstLooksViaNotification: 1, shareViaNotification: 0.5, notices: 1, unlookedWithin30m: 0 });
    expect(summary.heuristic).toMatchObject({ doneEpisodes: 2, waitingEpisodes: 1, waitingClosedWithoutReply: 1 });
  });

  it('finds sessions left sitting, by project', () => {
    expect(summary.leftSitting).toEqual({ total: 1, byProject: { other: 1 } });
    expect(summary.projects.other).toMatchObject({ needsYou: 1, leftSitting: 1 });
  });

  it('flags a done session picked up again within five minutes, and counts one seen live', () => {
    const s = summarizeAttention(
      [status(0, K1, 'idle', 'busy'), open(1, K1), status(2, K1, 'busy', 'done', 'proj', 'none'), status(4, K1, 'done', 'busy')],
      { since: T0, until: T0 + 10 * MIN },
    );
    expect(s.heuristic.doneReplyWithin5m).toBe(1);
    expect(s.timeToFirstLook.seenLive).toBe(1);
    expect(s.timeToFirstLook.overall.n).toBe(0);
  });

  it('puts no session key in the JSON, and prints every section', () => {
    const json = JSON.stringify(summary);
    expect(json).not.toContain(K1);
    expect(json).not.toContain('11111111');
    const text = formatAttentionSummary(summary);
    for (const heading of ['Time to first look', 'Unread backlog', 'Decision latency', 'Ticket lifecycle', 'Parallel load', 'Switching', 'Notifications', 'heuristic check', 'left sitting']) {
      expect(text).toContain(heading);
    }
    expect(formatAttentionSummary(summarizeAttention([], { since: T0, until: T0 + MIN }))).toContain('Nothing recorded yet');
  });
});

describe('aw metrics attention', () => {
  it('parses --since and --json, and refuses anything else', () => {
    expect(parseArgs(['metrics', 'attention'])).toEqual({ kind: 'metrics', what: 'attention', sinceMs: 7 * 24 * 60 * MIN, json: false });
    expect(parseArgs(['metrics', 'attention', '--since', '12h', '--json'])).toEqual({ kind: 'metrics', what: 'attention', sinceMs: 12 * 60 * MIN, json: true });
    expect(parseArgs(['metrics', 'attention', '--since=2w'])).toMatchObject({ sinceMs: 14 * 24 * 60 * MIN });
    expect(parseArgs(['metrics', 'attention', '--since', 'forever'])).toHaveProperty('error');
    expect(parseArgs(['metrics', 'attention', '--verbose'])).toHaveProperty('error');
    expect(parseArgs(['metrics'])).toHaveProperty('error');
    expect(parseSince('30m')).toBe(30 * MIN);
    expect(parseSince('0d')).toBeUndefined();
  });
});
