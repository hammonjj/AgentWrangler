/**
 * Cold-start and resume timing (#239): the trace's fields, the daemon's join, the summary, and
 * that nothing but enums and numbers gets through any of it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseArgs } from '../src/cli/args';
import { runMetricsResume } from '../src/cli/metrics';
import { ResumeLog, readResumeRecords, RESUME_DIR } from '../src/core/telemetry/resumeLog';
import { formatResumeSummary, summarizeResume } from '../src/core/telemetry/resumeReport';
import { ResumeRecorder, type ResumeRecord } from '../src/core/web/resumeRecorder';
import { parseResumeReport, type ResumeReport } from '../src/shared/resumeTrace';
import { parseShellToHost } from '../src/shared/shellProtocol';
import { ResumeTrace, RESUME_TIMEOUT_MS } from '../src/webview/common/resumeTrace';
import { runResume, resumeMatrix, type Shape } from './bench/resumeSim';
import { PROFILES } from './bench/relaySim';

function page(surface: 'table' | 'conversation' = 'table') {
  let t = 0;
  let wall = 1_000_000;
  const reports: ResumeReport[] = [];
  const paints: (() => void)[] = [];
  const timers: { run: () => void; at: number; dead?: boolean }[] = [];
  const probes: string[] = [];
  const trace = new ResumeTrace({
    now: () => t,
    wall: () => wall,
    afterPaint: (run) => paints.push(run),
    later: (run, ms) => {
      const timer = { run, at: t + ms, dead: false };
      timers.push(timer);
      return () => void (timer.dead = true);
    },
    probe: (cid) => (probes.push(cid), true),
    report: (r) => reports.push(r),
    surface: () => surface,
    form: () => 'phone',
    standalone: () => true,
  });
  const run = () => {
    for (const timer of timers.filter((x) => !x.dead && x.at <= t)) {
      timer.dead = true;
      timer.run();
    }
    while (paints.length) paints.shift()!();
  };
  const advance = (ms: number) => {
    t += ms;
    wall += ms;
    run();
  };
  return { trace, reports, probes, advance, run };
}

const snapshot = (rev: number) => ({ pane: 'dashboard', rev, body: { type: 'snapshot', sessions: [{ title: 'secret title' }] } });

describe('ResumeTrace (the page)', () => {
  it('ignores a return it never left, and reports age, away time and state for one it did', () => {
    const p = page();
    p.trace.received(snapshot(1));
    p.trace.back('focus', true);
    expect(p.probes).toHaveLength(0);
    p.advance(1_000);
    p.trace.away();
    p.advance(60_000);
    p.trace.back('visibilitychange', true);
    p.trace.back('pageshow', true);
    p.advance(5);
    p.advance(95);
    p.trace.freshness(p.probes[0]!, 1, false);
    p.run();
    expect(p.reports).toEqual([
      expect.objectContaining({
        kind: 'resume',
        path: 'healthy',
        state: 'stale',
        outcome: 'fresh',
        awayMs: 60_000,
        ageMs: 61_000,
        rev: 1,
        triggers: ['visibilitychange', 'pageshow'],
        stages: expect.objectContaining({ shellPaint: 5, 'sync.sent': 5, 'sync.reply': 100, fresh: 100 }),
      }),
    ]);
  });

  it('is not fresh while the daemon still owes a table', () => {
    const p = page();
    p.trace.received(snapshot(1));
    p.trace.away();
    p.trace.back('visibilitychange', true);
    p.advance(0);
    p.trace.freshness(p.probes[0]!, 1, true);
    p.run();
    expect(p.reports).toHaveLength(0);
    p.advance(400);
    p.trace.received(snapshot(2));
    p.run();
    expect(p.reports[0]?.stages.fresh).toBe(400);
  });

  it('after a reconnect waits for data on the new socket, not the reply', () => {
    const p = page('conversation');
    p.trace.received(snapshot(3));
    p.trace.away();
    p.trace.back('online', false);
    expect(p.probes).toHaveLength(0);
    p.advance(300);
    p.trace.socketStart();
    p.trace.live();
    p.trace.freshness(p.probes[0]!, 0, false);
    p.run();
    expect(p.reports).toHaveLength(0);
    p.advance(100);
    p.trace.received({ pane: 'conversation', body: { type: 'init' } });
    p.run();
    expect(p.reports[0]).toMatchObject({ path: 'reconnect', outcome: 'fresh', stages: { 'ws.start': 300, 'data.recv': 400, fresh: 400 } });
  });

  it('reports a cold load from navigation, a drop while looking, and abandoned and timed-out traces', () => {
    const p = page();
    p.advance(120);
    p.trace.cold('new', 'http');
    p.trace.shellReady();
    p.advance(30);
    p.trace.received(snapshot(1));
    p.run();
    expect(p.reports[0]).toMatchObject({ kind: 'cold', path: 'connect', state: 'empty', build: 'new', assets: 'http', stages: { shellPaint: 150, fresh: 150 } });
    p.trace.socketClosed(true);
    p.trace.away();
    expect(p.reports[1]).toMatchObject({ kind: 'drop', path: 'reconnect', outcome: 'abandoned', triggers: ['closed'] });
    p.trace.back('visibilitychange', true);
    p.advance(RESUME_TIMEOUT_MS);
    expect(p.reports[2]).toMatchObject({ outcome: 'timeout' });
    expect(JSON.stringify(p.reports)).not.toContain('secret title');
  });
});

const good = { cid: 'abcdef1234', kind: 'resume', path: 'healthy', surface: 'table', form: 'phone', standalone: true, state: 'stale', outcome: 'fresh', triggers: ['focus'], stages: { fresh: 90 } };

describe('what may be recorded', () => {
  it('keeps only known enums and numbers, whatever a peer sends', () => {
    const hostile = {
      ...good,
      title: '/Users/test/proj secret',
      deviceId: 'device-1234',
      key: 'sk-secret',
      triggers: ['focus', 'rm -rf'],
      build: 'sk-secret',
      stages: { fresh: 90, 'prompt text': 1, hello: 'a string', 'sync.sent': -1 },
    };
    const parsed = parseShellToHost({ type: 'resumeReport', report: hostile });
    expect(parsed).toEqual({ type: 'resumeReport', report: good });
    expect(parseResumeReport({ ...good, kind: 'secret' })).toBeUndefined();
    expect(parseResumeReport({ ...good, cid: '/Users/test' })).toBeUndefined();
    expect(parseShellToHost({ type: 'freshnessProbe', cid: 'a path/with space' })).toBeUndefined();
  });
});

describe('records, summary and aw metrics resume', () => {
  let dir: string | undefined;
  afterEach(() => dir && fs.rmSync(dir, { recursive: true, force: true }));

  it('joins the daemon numbers, writes a bounded file and summarises p50/p95 with counts', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-resume-'));
    const log = new ResumeLog(path.join(dir, RESUME_DIR));
    const lines: string[] = [];
    let at = Date.UTC(2026, 11, 26);
    const recorder = new ResumeRecorder({ write: (r) => void log.append(r), log: (l) => lines.push(l), now: () => at++ });
    for (const ms of [100, 200, 900]) {
      const report = parseResumeReport({ ...good, awayMs: 400_000, stages: { shellPaint: 20, fresh: ms } })!;
      recorder.probe(report.cid, { buildMs: 12, heldMs: 0 });
      recorder.relayBatch(report.cid, { items: 1, queueDepth: 0, behindBatch: false, queuedMs: 3, sealMs: 1, sendMs: 70, parts: 1, bytes: 500 });
      recorder.complete('relay', report);
    }
    recorder.complete('relay', parseResumeReport({ ...good, awayMs: 400_000, outcome: 'timeout', stages: {} })!);
    const records = readResumeRecords(log.dir, 0);
    expect(records[0]?.server).toEqual({ buildMs: 12, heldMs: 0, relay: { queuedMs: 3, sealMs: 1, sendMs: 70, parts: 1, bytes: 500 } });
    const s = summarizeResume(records, 0).scenarios[0]!;
    expect(s).toMatchObject({ scenario: 'phone relay resume/healthy away >3m table', count: 4, timeout: 1, fresh: { n: 3, p50: 200, p95: 900 }, staleVisible: { p50: 180 }, budget: { fresh: 1_500, shell: 250 } });
    expect(formatResumeSummary(summarizeResume(records, 0))).toContain('200 / 900 (3)');

    let out = '';
    const cmd = parseArgs(['metrics', 'resume', '--since', '2d']);
    if ('error' in cmd || cmd.kind !== 'metrics') throw new Error('not parsed');
    runMetricsResume(cmd, dir, { out: (t) => void (out += t), err: () => undefined, now: () => at });
    expect(out).toContain('phone relay resume/healthy');
    expect(parseArgs(['metrics', 'resume', '--snapshot'])).toHaveProperty('error');

    const full = new ResumeLog(log.dir, { maxFileBytes: 10 });
    expect(full.append(records[0] as ResumeRecord)).toBe(false);
  });
});

describe('simulated scenarios (the real daemon and page code, a modelled network)', () => {
  const spec = (shape: Shape, awayMs: number, lan = false) =>
    resumeMatrix().find((s) => s.shape === shape && s.awayMs === awayMs && s.profile.name === (lan ? PROFILES.lan.name : PROFILES.relayGood.name))!;

  it('a healthy return is confirmed by the reply, with the daemon stages joined', async () => {
    const r = await runResume(spec('healthy', 10_000), 1);
    expect(r).toMatchObject({ transport: 'relay', kind: 'resume', path: 'healthy', outcome: 'fresh', server: { buildMs: 30 } });
    expect(r.stages.fresh).toBeGreaterThan(r.stages.shellPaint!);
    expect(r.server?.relay?.sendMs).toBeGreaterThan(0);
  });

  it('a changed table is waited for', async () => {
    const r = await runResume(spec('healthy-changed', 60_000), 1);
    expect(r.outcome).toBe('fresh');
    expect(r.stages['data.recv']).toBeDefined();
  });

  it('a dead relay link costs the probe window and a new connection', async () => {
    const r = await runResume(spec('dead-link', 300_000), 1);
    expect(r).toMatchObject({ path: 'reconnect', outcome: 'fresh' });
    expect(r.stages['probe.dead']).toBeGreaterThanOrEqual(5_000);
    expect(r.stages.fresh).toBeGreaterThan(r.stages['probe.dead']!);
  });

  it('a link that died in a short absence is not probed and times out', async () => {
    const r = await runResume(spec('dead-link', 10_000), 1);
    expect(r).toMatchObject({ outcome: 'timeout' });
    expect(r.stages['probe.sent']).toBeUndefined();
  });

  it('a cold load has every connection stage and no text in its record', async () => {
    const r = await runResume(spec('cold', 0), 1);
    for (const stage of ['shellPaint', 'relay.session', 'relay.joined', 'relay.connectSent', 'relay.open', 'hello', 'data.recv', 'fresh'] as const) {
      expect(r.stages[stage], stage).toBeDefined();
    }
    expect(JSON.stringify(r)).not.toMatch(/claude:|sessions|b1/);
  });
});
