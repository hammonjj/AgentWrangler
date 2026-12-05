/**
 * Triage inbox S0 (#202; `docs/plans/triage-inbox.md` §8): the metrics groundwork. The golden v1
 * report, the new records (`prompt.submitted`, `presence`, `notify.sent.group`) and nothing more
 * in them, presence from the Mac's idle time, tabs and sleep, the new report sections, and
 * `--until`, `--compare` and `--snapshot`. Fixtures use made-up ids and `/Users/test` paths only.
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HookLog } from '../src/claude/hookLog';
import { parseArgs } from '../src/cli/args';
import { runMetricsAttention } from '../src/cli/metrics';
import { asBaseline, compareSummaries, formatComparison } from '../src/core/telemetry/attentionCompare';
import { AttentionRecorder, NOTICE_GROUP_MS } from '../src/core/telemetry/attentionRecorder';
import {
  V1_SUMMARY_KEYS,
  formatAttentionSummary,
  formatAttentionV1,
  parseUntil,
  summarizeAttention,
  type AttentionSummary,
} from '../src/core/telemetry/attentionReport';
import { PresenceTracker } from '../src/core/telemetry/presence';
import type { AttentionRecord, PresenceState } from '../src/shared/attention';
import type { AgentSession } from '../src/shared/model';
import { parseHidIdleMs, presenceOf } from '../src/shared/presence';
import { noticeParamOf } from '../src/webview/common/noticeTap';
import { GOLDEN_T0, GOLDEN_WINDOW, goldenLaterRecords, goldenV1Stream } from './fixtures/attentionGolden';

const MIN = 60_000;
const K1 = 'claude:22222222-aaaa-bbbb-cccc-000000000001';
const K2 = 'claude:22222222-aaaa-bbbb-cccc-000000000002';
const GOLDEN_DIR = path.join(__dirname, 'fixtures', 'attention-golden');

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

function rig(opts: { projectOf?: (key: string) => string | undefined } = {}) {
  const written: AttentionRecord[] = [];
  let on = true;
  let now = Date.UTC(2026, 11, 3, 9);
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
  const rec = new AttentionRecorder({ log, now: () => now, random: () => 0.5, ...opts });
  return { rec, written, advance: (ms: number) => (now += ms), now: () => now, setOn: (v: boolean) => (on = v) };
}

const pickV1 = (s: AttentionSummary) => Object.fromEntries(V1_SUMMARY_KEYS.map((k) => [k, s[k]]));

describe('the golden v1 report (§8.1)', () => {
  const text = fs.readFileSync(path.join(GOLDEN_DIR, 'v1-report.txt'), 'utf8').replace(/\n$/, '');
  const json = JSON.parse(fs.readFileSync(path.join(GOLDEN_DIR, 'v1-report.json'), 'utf8')) as Record<string, unknown>;

  it('prints the checked-in v1 text and JSON for the fixed stream', () => {
    const s = summarizeAttention(goldenV1Stream(), GOLDEN_WINDOW);
    expect(formatAttentionV1(s)).toBe(text);
    expect(JSON.parse(JSON.stringify(pickV1(s)))).toEqual(json);
    // The full report is the v1 report with sections after it, never in it.
    expect(formatAttentionSummary(s).startsWith(`${text}\n`)).toBe(true);
  });

  it('adds the Notifications (v2) section after v1 (#211): held back by reason, mutes, events vs deliveries', () => {
    const mixed = [...goldenV1Stream(), ...goldenLaterRecords()].sort((a, b) => a.at - b.at);
    const s = summarizeAttention(mixed, GOLDEN_WINDOW);
    expect(s.notificationsV2.suppressed).toEqual({ 'stale-wait': 3, muted: 3 });
    // Deliveries are v1's notices plus the digests, which v1 leaves out (§8.1).
    expect(s.notificationsV2).toMatchObject({ mutes: 3, mutedMs: 3 * 60 * MIN, digests: 3, digestSessions: 6, deliveries: s.notifications.sent + 3 });
    expect(s.notificationsV2.byChannel.tab).toBe((s.notifications.byChannel.tab ?? 0) + 3);
    expect(s.notificationsV2.events).toBeLessThanOrEqual(s.notificationsV2.deliveries);
    const report = formatAttentionSummary(s);
    expect(report.indexOf('Notifications (v2')).toBeGreaterThan(report.indexOf(text));
  });

  it('does not move for records of kinds added later', () => {
    const mixed = [...goldenV1Stream(), ...goldenLaterRecords()].sort((a, b) => a.at - b.at);
    const s = summarizeAttention(mixed, GOLDEN_WINDOW);
    expect(formatAttentionV1(s)).toBe(text);
    expect(JSON.parse(JSON.stringify(pickV1(s)))).toEqual(json);
  });
});

describe('the new records carry their §8.2 fields and nothing else', () => {
  const BASE = ['v', 'id', 'at', 'kind'];
  const keys = (r: AttentionRecord | undefined) => Object.keys(r ?? {}).sort();

  it('prompt.submitted: who, where, and the client when one sent it', () => {
    const t = rig();
    t.rec.observe([session({ key: K1 })]);
    t.rec.promptSubmitted(K1, 'outside');
    t.rec.promptSubmitted(K1, 'aw', 'relay');
    const [hook, sent] = t.written;
    expect(keys(hook)).toEqual([...BASE, 'session', 'project', 'provider', 'where'].sort());
    expect(hook).toMatchObject({ kind: 'prompt.submitted', where: 'outside', project: 'proj' });
    expect(keys(sent)).toEqual([...BASE, 'session', 'project', 'provider', 'client', 'where'].sort());
    expect(JSON.stringify(t.written)).not.toMatch(/secret|\/Users\/test/);
  });

  it('presence: the state, from the daemon, written on change only', () => {
    const t = rig();
    t.rec.presence('active');
    t.rec.presence('active');
    t.rec.presence('idle');
    t.rec.presence('asleep', t.now() - 5 * MIN);
    expect(t.written.map((r) => (r as { state?: PresenceState }).state)).toEqual(['active', 'idle', 'asleep']);
    expect(keys(t.written[0])).toEqual([...BASE, 'client', 'state'].sort());
    expect(t.written[2]!.at).toBe(t.now() - 5 * MIN);
  });

  it('notify.sent: the v1 fields plus a group', () => {
    const t = rig();
    t.rec.observe([session({ key: K1, status: 'done' })]);
    t.rec.notifySent(K1, 'done', 'push', `attention:${K1}:done`);
    expect(keys(t.written[0])).toEqual([...BASE, 'session', 'project', 'provider', 'client', 'notify', 'channel', 'group'].sort());
  });

  it('notify.sent for a digest (#211): no session, a group of its own, and digestOf; a tap joins to it', () => {
    const t = rig();
    const nid = t.rec.notifyDigest(3, 'push', 'digest:abc');
    expect(keys(t.written[0])).toEqual([...BASE, 'client', 'notify', 'channel', 'group', 'digestOf'].sort());
    expect(t.written[0]).toMatchObject({ notify: 'done', digestOf: 3, group: nid });
    t.rec.report({ id: 'tap00002', kind: 'notify.clicked', tag: 'digest:abc' }, 'relay');
    expect(t.written.find((r) => r.kind === 'notify.clicked')).toMatchObject({ nid });
  });

  it('notify.suppressed and notify.muted (#211): the reason, the length, and nothing else', () => {
    const t = rig();
    t.rec.observe([session({ key: K1, status: 'done' })]);
    t.rec.notifySuppressed(K1, 'stale-wait');
    t.rec.notifySuppressed(undefined, 'muted');
    t.rec.notifyMuted(3_600_000, 'loopback');
    const [held, muted, mute] = t.written;
    expect(keys(held)).toEqual([...BASE, 'session', 'project', 'provider', 'client', 'reason'].sort());
    expect(keys(muted)).toEqual([...BASE, 'client', 'reason'].sort());
    expect(keys(mute)).toEqual([...BASE, 'client', 'ms'].sort());
    expect(mute).toMatchObject({ ms: 3_600_000, client: 'loopback' });
  });
});

describe('notice groups', () => {
  it('gives one event delivered to push and Discord two records sharing one group', () => {
    const t = rig();
    t.rec.observe([session({ key: K1, status: 'done' }), session({ key: K2, status: 'done' })]);
    const push = t.rec.notifySent(K1, 'done', 'push', `attention:${K1}:done`);
    t.advance(5);
    t.rec.notifySent(K1, 'done', 'discord');
    t.rec.notifySent(K2, 'done', 'tab', `attention:${K2}:done`);
    const sent = t.written.filter((r): r is Extract<AttentionRecord, { kind: 'notify.sent' }> => r.kind === 'notify.sent');
    expect(sent.map((r) => r.channel)).toEqual(['push', 'discord', 'tab']);
    expect(sent[0]!.group).toBe(push);
    expect(sent[1]!.group).toBe(push);
    expect(sent[2]!.group).not.toBe(push);
    // The next finish of the same session, later, is a new event.
    t.advance(NOTICE_GROUP_MS);
    t.rec.notifySent(K1, 'done', 'push', `attention:${K1}:done`);
    expect((t.written.at(-1) as { group?: string }).group).not.toBe(push);
  });

  it('joins a tapped push notice to its notify.sent', () => {
    const t = rig();
    t.rec.observe([session({ key: K1, status: 'done' })]);
    const tag = `attention:${K1}:done`;
    const nid = t.rec.notifySent(K1, 'done', 'push', tag);
    t.rec.report({ id: 'tap00001', kind: 'notify.clicked', session: K1, tag }, 'relay');
    expect(t.written.find((r) => r.kind === 'notify.clicked')).toMatchObject({ nid, client: 'relay' });
  });

  it('reads the tag a service worker put in the address, and the address without it', () => {
    expect(noticeParamOf(`?awNotice=${encodeURIComponent(`attention:${K1}:done`)}`)).toEqual({ tag: `attention:${K1}:done`, rest: '' });
    expect(noticeParamOf('?code=abc&awNotice=x%3Ay')).toEqual({ tag: 'x:y', rest: '?code=abc' });
    expect(noticeParamOf('?code=abc')).toBeUndefined();
    expect(noticeParamOf('')).toBeUndefined();
  });
});

describe('telemetry.attention off', () => {
  it('stops every write, the new kinds included, and reads no idle time', async () => {
    const t = rig();
    t.rec.observe([session({ key: K1 })]);
    t.setOn(false);
    t.rec.promptSubmitted(K1, 'outside');
    t.rec.presence('active');
    expect(t.rec.notifySent(K1, 'done', 'push', 'attention:x:done')).toBeUndefined();
    let reads = 0;
    const tracker = new PresenceTracker({
      recorder: t.rec,
      enabled: () => false,
      readHidIdleMs: async () => (reads++, 0),
      setInterval: () => 0,
      clearInterval: () => undefined,
    });
    await tracker.poll();
    tracker.slept(10 * MIN);
    tracker.report({ id: 'abcdef12', kind: 'tab.visibility', state: 'visible', route: 'sessions' }, 'relay', 'web-1');
    expect(reads).toBe(0);
    expect(t.written).toEqual([]);
    // Back on: the first presence is written again, not taken as unchanged.
    t.setOn(true);
    t.rec.presence('active');
    expect(t.written.map((r) => r.kind)).toEqual(['presence']);
  });
});

describe('prompts and projects', () => {
  it('takes a turn starting in a Codex thread Agent Wrangler runs as a prompt sent through it', () => {
    const t = rig();
    const codex = (status: AgentSession['status'], runnerOwned = true) => session({ key: 'codex:0000bbbb', provider: 'codex', status, runnerOwned });
    t.rec.observe([codex('waiting')]);
    t.advance(2 * MIN);
    t.rec.observe([codex('busy')]);
    t.rec.observe([codex('done')]);
    t.rec.observe([codex('busy', false)]);
    expect(t.written.filter((r) => r.kind === 'prompt.submitted')).toHaveLength(1);
    expect(t.written.find((r) => r.kind === 'prompt.submitted')).toMatchObject({ where: 'aw', provider: 'codex' });
  });

  it('names the project of a session the list has not shown yet', () => {
    const t = rig({ projectOf: (key) => (key === K2 ? 'newproj' : undefined) });
    t.rec.report({ id: 'abcdef12', kind: 'pane.opened', session: K2, via: 'row' }, 'loopback');
    t.rec.promptSubmitted(K2, 'aw');
    t.rec.report({ id: 'abcdef13', kind: 'pane.opened', session: K1, via: 'row' }, 'loopback');
    expect(t.written.map((r) => r.project)).toEqual(['newproj', 'newproj', undefined]);
  });

  it('hears a UserPromptSubmit as it happens, and not one replayed from a log read the first time', async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aw-s0-hooks-'));
    const log = new HookLog(() => undefined, dir);
    const heard: string[] = [];
    log.onPromptSubmitted((e) => heard.push(e.sessionId));
    const ev = (name: string) =>
      `${JSON.stringify({ hook_event_name: name, session_id: 'AAAAAAAA-2222-3333-4444-555555555555', cwd: '/Users/test/proj', ...(name === 'UserPromptSubmit' ? { prompt: 'a made-up prompt' } : {}) })}\n`;
    try {
      await fsp.writeFile(path.join(dir, '999999.jsonl'), ev('UserPromptSubmit') + ev('Stop'));
      await log.scanAll();
      expect(heard).toEqual([]);
      await fsp.appendFile(path.join(dir, '999999.jsonl'), ev('UserPromptSubmit') + ev('PreToolUse'));
      await log.scanAll();
      expect(heard).toEqual(['aaaaaaaa-2222-3333-4444-555555555555']);
    } finally {
      log.dispose();
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('presence', () => {
  const tab = (client: 'loopback' | 'lan' | 'relay', showing: boolean, lastAt = 0) => ({ client, showing, lastAt });

  it('decides from the idle time at the Mac and tabs elsewhere', () => {
    expect(presenceOf({ now: 0, hidIdleMs: 60_000, tabs: [] })).toBe('active');
    expect(presenceOf({ now: 0, hidIdleMs: 6 * MIN, tabs: [] })).toBe('idle');
    expect(presenceOf({ now: 0, hidIdleMs: 45 * MIN, tabs: [] })).toBe('away');
    // A loopback tab is on the Mac: the idle time already speaks for it.
    expect(presenceOf({ now: 0, hidIdleMs: 45 * MIN, tabs: [tab('loopback', true)] })).toBe('away');
    expect(presenceOf({ now: 0, hidIdleMs: 45 * MIN, tabs: [tab('relay', true)] })).toBe('active');
    expect(presenceOf({ now: 0, hidIdleMs: 45 * MIN, tabs: [tab('relay', false)] })).toBe('away');
    // A tab that has said nothing for a long time no longer counts.
    expect(presenceOf({ now: 60 * MIN, hidIdleMs: 45 * MIN, tabs: [tab('lan', true, 0)] })).toBe('away');
    // No idle time: tabs only, any tab, and never away.
    expect(presenceOf({ now: 0, hidIdleMs: undefined, tabs: [tab('loopback', true)] })).toBe('active');
    expect(presenceOf({ now: 0, hidIdleMs: undefined, tabs: [] })).toBe('idle');
  });

  it('reads the HID idle time out of ioreg output', () => {
    expect(parseHidIdleMs('    | |   "HIDIdleTime" = 5158124666\n')).toBe(5158);
    expect(parseHidIdleMs('nothing here')).toBeUndefined();
  });

  it('writes on change, follows tabs and dates a sleep to when it began', async () => {
    const t = rig();
    let idle: number | undefined = 10 * MIN;
    const tracker = new PresenceTracker({
      recorder: t.rec,
      enabled: () => true,
      readHidIdleMs: async () => idle,
      now: t.now,
      setInterval: () => 0,
      clearInterval: () => undefined,
    });
    const states = () => t.written.map((r) => (r as { state?: string }).state);
    await tracker.poll();
    expect(states()).toEqual(['idle']);
    tracker.report({ id: 'abcdef12', kind: 'tab.visibility', state: 'visible', route: 'sessions' }, 'relay', 'web-7');
    expect(states()).toEqual(['idle', 'active']);
    tracker.report({ id: 'abcdef13', kind: 'tab.visibility', state: 'hidden', route: 'sessions' }, 'relay', 'web-7');
    expect(states()).toEqual(['idle', 'active', 'idle']);
    t.advance(30 * MIN);
    idle = 2_000;
    tracker.slept(25 * MIN);
    await tracker.poll();
    expect(states()).toEqual(['idle', 'active', 'idle', 'asleep', 'active']);
    expect(t.written[3]!.at).toBe(t.now() - 25 * MIN);
    // ioreg unreadable: decided from tabs alone.
    idle = undefined;
    await tracker.poll();
    expect(states().at(-1)).toBe('idle');
    tracker.report({ id: 'abcdef14', kind: 'tab.visibility', state: 'focus', route: 'sessions' }, 'loopback', 'web-8');
    expect(states().at(-1)).toBe('active');
    tracker.gone('web-8');
    expect(states().at(-1)).toBe('idle');
  });
});

describe('the sections added after v1', () => {
  type Body<R> = R extends unknown ? Omit<R, 'v' | 'id' | 'at'> : never;
  let seq = 0;
  const r = (atMin: number, body: Body<AttentionRecord>): AttentionRecord => ({ v: 1, id: `s${++seq}`, at: GOLDEN_T0 + atMin * MIN, ...body }) as AttentionRecord;
  const status = (atMin: number, session: string, from: string, to: string, idle?: 'none' | 'question') =>
    r(atMin, { kind: 'status.changed', session, project: 'proj', provider: 'claude', from, to, source: 'hooks', ...(idle ? { idle } : {}) });
  const presence = (atMin: number, state: PresenceState) => r(atMin, { client: 'daemon', kind: 'presence', state });
  const stream: AttentionRecord[] = [
    status(0, K2, 'busy', 'done', 'none'), // before any presence: unmeasured
    presence(5, 'active'),
    status(10, K1, 'busy', 'done', 'none'),
    presence(15, 'away'),
    presence(45, 'active'),
    r(50, { kind: 'pane.opened', session: K1, client: 'loopback', via: 'row' }),
    r(51, { kind: 'pane.opened', session: K2, client: 'loopback', via: 'row' }),
    r(52, { kind: 'prompt.submitted', session: K1, project: 'proj', provider: 'claude', where: 'outside' }),
    r(53, { kind: 'prompt.submitted', session: K1, project: 'proj', provider: 'claude', where: 'aw' }),
    r(54, { kind: 'prompt.submitted', session: K2, project: 'proj', provider: 'claude', where: 'outside' }),
    r(54, { kind: 'session.read', session: K2, project: 'proj', provider: 'claude', read: 'reviewed', by: 'outside' }),
  ];
  const summary = summarizeAttention(stream, { since: GOLDEN_T0, until: GOLDEN_T0 + 60 * MIN }, { hourOf: (ms) => new Date(ms).getUTCHours() });

  it('times the first look in active time only, next to the wall clock', () => {
    // K1 waited 40 min on the clock, 10 of them active (10→15, 45→50).
    expect(summary.timeToFirstLook.overall.n).toBe(2);
    expect(summary.activeFirstLook.overall).toMatchObject({ n: 1, median: 10 * MIN });
    expect(summary.activeFirstLook.unmeasured).toBe(1);
    expect(summary.presence.minutes).toEqual({ active: 25, idle: 0, away: 30, asleep: 0 });
  });

  it('counts prompts by where, and puts first looks and backlog under their local hour', () => {
    expect(summary.outsideWork).toEqual({ prompts: { aw: 1, outside: 2 }, reviewsOutside: 1 });
    // The window ends at 09:00 exactly: that one minute is sampled under 9.
    expect(summary.byHour.map((h) => h.hour)).toEqual([8, 9]);
    // v1's downtime rule applies: 26–49 min had no v1 record, so it is not sampled.
    expect(summary.byHour[0]).toMatchObject({ firstLooks: 2, backlogMedian: 1, minutesSampled: 36 });
  });

  it('prints them after the v1 sections', () => {
    const text = formatAttentionSummary(summary);
    const v1 = formatAttentionV1(summary);
    expect(text.startsWith(v1)).toBe(true);
    const rest = text.slice(v1.length);
    for (const heading of ['Active-time first look', 'Outside work', 'Why done', 'By hour of day']) expect(rest).toContain(heading);
    expect(rest).toContain('none 2');
    expect(JSON.stringify(summary)).not.toContain('22222222');
  });
});

describe('--compare', () => {
  const before = summarizeAttention(goldenV1Stream(), GOLDEN_WINDOW);
  const after = summarizeAttention([...goldenV1Stream(), ...goldenLaterRecords()].sort((a, b) => a.at - b.at), {
    since: GOLDEN_WINDOW.since,
    until: GOLDEN_WINDOW.until - 6 * 60 * MIN,
  });

  it('puts each figure next to the baseline, v1 first, with the change', () => {
    const baseline = asBaseline(JSON.parse(JSON.stringify(before)))!;
    const rows = compareSummaries(after, baseline);
    const ttfl = rows.find((r) => r.path === 'timeToFirstLook.overall.median')!;
    expect(ttfl).toMatchObject({ generation: 'v1', unit: 'ms', baseline: before.timeToFirstLook.overall.median });
    expect(rows.find((r) => r.path === 'backlog.median')).toMatchObject({ generation: 'v1', unit: 'count' });
    expect(rows.find((r) => r.path === 'outsideWork.prompts.outside')).toMatchObject({ generation: 'v2', current: after.outsideWork.prompts.outside, baseline: 0 });
    const gens = rows.map((r) => r.generation).join(',');
    expect(gens).toMatch(/^(v1,)+v2(,v2)*$/);
    expect(rows.some((r) => r.path.startsWith('projects.') || r.path.startsWith('window.since'))).toBe(false);
    const text = formatComparison(rows, baseline.window as { since: number; until: number });
    expect(text).toContain('v1 figures');
    expect(text).toMatch(/overall\.median\s+\S.* → /);
    expect(text).toContain('(no change)');
  });

  it('refuses a file that is not a report', () => {
    expect(asBaseline({ hello: 1 })).toBeUndefined();
    expect(asBaseline([])).toBeUndefined();
    expect(asBaseline({ window: { records: 3 } })).toBeDefined();
  });
});

describe('aw metrics attention --until, --compare, --snapshot', () => {
  it('parses them', () => {
    const until = parseUntil('2026-12-04')!;
    expect(new Date(until + 1).getDate()).toBe(5);
    expect(new Date(until).getDate()).toBe(4);
    expect(parseUntil('2026-02-30')).toBeUndefined();
    expect(parseUntil('2026-12-04T18:00:00Z')).toBe(Date.UTC(2026, 11, 4, 18));
    expect(parseUntil('yesterday')).toBeUndefined();
    expect(parseArgs(['metrics', 'attention', '--until', '2026-12-04'])).toMatchObject({ untilMs: until });
    expect(parseArgs(['metrics', 'attention', '--compare'])).toMatchObject({ compare: true });
    expect(parseArgs(['metrics', 'attention', '--compare', '--json'])).toMatchObject({ compare: true, json: true });
    expect(parseArgs(['metrics', 'attention', '--compare', '/Users/test/base.json'])).toMatchObject({ compare: '/Users/test/base.json' });
    expect(parseArgs(['metrics', 'attention', '--compare=/Users/test/b.json', '--snapshot'])).toMatchObject({ compare: '/Users/test/b.json', snapshot: true });
    expect(parseArgs(['metrics', 'attention', '--until', 'soon'])).toHaveProperty('error');
    expect(parseArgs(['metrics', 'attention'])).toEqual({ kind: 'metrics', what: 'attention', sinceMs: 7 * 24 * 60 * MIN, json: false });
  });

  describe('running', () => {
    let data: string;
    beforeEach(async () => {
      data = await fsp.mkdtemp(path.join(os.tmpdir(), 'aw-s0-metrics-'));
      const dir = path.join(data, 'attention');
      await fsp.mkdir(dir, { recursive: true });
      await fsp.writeFile(path.join(dir, '2026-11.jsonl'), goldenV1Stream().map((r) => JSON.stringify(r)).join('\n'));
    });
    afterEach(() => fsp.rm(data, { recursive: true, force: true }));

    const run = (argv: string[]) => {
      const cmd = parseArgs(['metrics', 'attention', ...argv]);
      if ('error' in cmd || cmd.kind !== 'metrics') throw new Error('bad args');
      let out = '';
      let err = '';
      const code = runMetricsAttention(cmd, data, { out: (t) => (out += t), err: (t) => (err += t), now: () => GOLDEN_WINDOW.until });
      return { code, out, err };
    };

    it('keeps a snapshot, compares with the default baseline, and says when there is none', () => {
      expect(run(['--compare']).code).toBe(1);
      const snap = run(['--since', '3d', '--snapshot', '--json']);
      expect(snap.code).toBe(0);
      const day = new Date(GOLDEN_WINDOW.until);
      const name = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}.json`;
      const file = path.join(data, 'attention', 'snapshots', name);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(JSON.parse(snap.out));
      fs.copyFileSync(file, path.join(data, 'attention', 'snapshots', 'baseline.json'));
      const cmp = run(['--since', '3d', '--compare']);
      expect(cmp.code).toBe(0);
      expect(cmp.out).toContain('Compared with the baseline');
      expect(cmp.out).toContain('timeToFirstLook');
      const json = JSON.parse(run(['--since', '3d', '--compare', '--json']).out) as { comparison: { change?: number }[] };
      expect(json.comparison.every((r) => r.change === undefined || r.change === 0)).toBe(true);
    });
  });
});
