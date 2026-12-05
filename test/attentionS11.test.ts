/**
 * Triage inbox S11 (#213; `docs/plans/triage-inbox.md` §8.3): the last report sections, *Time to
 * review*, *Parking* and *Glances*, after every existing one; the golden v1 report does not move;
 * and `--compare` picks every §8.3 section up as a v2 figure. Made-up ids only.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import { compareSummaries } from '../src/core/telemetry/attentionCompare';
import { formatAttentionSummary, formatAttentionV1, summarizeAttention } from '../src/core/telemetry/attentionReport';
import type { AttentionRecord } from '../src/shared/attention';
import { GOLDEN_WINDOW, goldenLaterRecords, goldenV1Stream } from './fixtures/attentionGolden';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 6, 9);
const A = 'claude:33333333-aaaa-bbbb-cccc-00000000000a';
const B = 'claude:33333333-aaaa-bbbb-cccc-00000000000b';
const C = 'claude:33333333-aaaa-bbbb-cccc-00000000000c';
const WINDOW = { since: T0, until: T0 + 120 * MIN };

type Body<R> = R extends unknown ? Omit<R, 'v' | 'id' | 'at'> : never;

function stream(): AttentionRecord[] {
  const out: AttentionRecord[] = [];
  let seq = 0;
  const at = (min: number, body: Body<AttentionRecord>) => out.push({ v: 1, id: `s${++seq}`, at: T0 + min * MIN, ...body } as AttentionRecord);
  const who = (session: string) => ({ session, project: 'proj', provider: 'claude' });
  const sample = (min: number, live: number) =>
    at(min, { client: 'daemon', kind: 'load.sample', live, busy: 0, permission: 0, question: 0, plan: 0, waiting: 0, done: live, stuck: 0, paused: 0, attention: 0 });

  // A: a turn ends, reviewed by key 4 min later. Then another turn, reviewed from outside after 10 min.
  at(0, { ...who(A), kind: 'status.changed', from: 'waiting', to: 'busy', source: 'hooks' });
  at(1, { ...who(A), kind: 'status.changed', from: 'busy', to: 'done', source: 'hooks', idle: 'none' });
  at(5, { ...who(A), client: 'loopback', kind: 'session.read', read: 'reviewed', by: 'key' });
  at(20, { ...who(A), kind: 'status.changed', from: 'done', to: 'busy', source: 'hooks' });
  at(30, { ...who(A), kind: 'status.changed', from: 'busy', to: 'waiting', source: 'hooks', idle: 'question' });
  at(40, { ...who(A), kind: 'session.read', read: 'reviewed', by: 'outside' });
  // B: two turns end and neither is reviewed; waiting → done is not a turn.
  at(2, { ...who(B), kind: 'status.changed', from: 'busy', to: 'waiting', source: 'hooks', idle: 'question' });
  at(3, { ...who(B), kind: 'status.changed', from: 'waiting', to: 'done', source: 'hooks', idle: 'none' });
  at(4, { ...who(B), kind: 'status.changed', from: 'done', to: 'busy', source: 'hooks' });
  at(6, { ...who(B), kind: 'status.changed', from: 'busy', to: 'done', source: 'hooks', idle: 'none' });
  // A review with no turn end before it in the window is not timed.
  at(7, { ...who(C), client: 'loopback', kind: 'session.read', read: 'reviewed', by: 'button' });

  // Parking: C and B park; B wakes; C is archived (no unpark record).
  sample(0, 3);
  at(10, { ...who(C), kind: 'session.parked', by: 'auto', idleMs: 120 * MIN });
  at(10, { ...who(B), client: 'loopback', kind: 'session.parked', by: 'sweep', idleMs: 4 * MIN });
  sample(10, 3);
  at(50, { ...who(B), kind: 'session.unparked', by: 'woke', idleMs: 44 * MIN });
  sample(50, 3);
  at(60, { ...who(C), kind: 'session.lifecycle', action: 'archived' });
  sample(60, 2);
  for (let m = 70; m <= 110; m += 10) sample(m, 2);

  // Glances: three opens, two of them under 10 s; three peeks.
  for (const [min, ms] of [[11, 3_000], [12, 4_000], [13, 30_000]] as const) {
    at(min, { ...who(A), client: 'loopback', kind: 'pane.opened', via: 'row' });
    at(min, { ...who(A), client: 'loopback', kind: 'pane.left', visibleMs: ms, scrolledToEnd: false, replied: false });
  }
  at(14, { ...who(A), client: 'loopback', kind: 'row.peek', how: 'hover', ms: 800 });
  at(15, { ...who(B), client: 'loopback', kind: 'row.peek', how: 'hover', ms: 1_200 });
  at(16, { ...who(B), client: 'loopback', kind: 'row.peek', how: 'tooltip', ms: 2_000 });
  return out.sort((a, b) => a.at - b.at);
}

describe('report: Time to review, Parking and Glances (§8.3, #213)', () => {
  const s = summarizeAttention(stream(), WINDOW);

  it('times a turn end to the next review, by how it was reviewed, and counts turns never reviewed', () => {
    expect(s.timeToReview.overall).toMatchObject({ n: 2, max: 10 * MIN });
    expect(s.timeToReview.byBy.key).toMatchObject({ n: 1, median: 4 * MIN });
    expect(s.timeToReview.byBy.outside).toMatchObject({ n: 1, median: 10 * MIN });
    expect(s.timeToReview.byBy.button).toBeUndefined();
    // B: its first turn was overtaken by the second, which was still unreviewed at the end.
    expect(s.timeToReview.unreviewed).toBe(2);
  });

  it('counts parks and wakes, and the parked and visible counts over time', () => {
    expect(s.parking.parks).toEqual({ auto: 1, sweep: 1 });
    expect(s.parking.unparks).toEqual({ woke: 1 });
    expect(s.parking.woke).toBe(1);
    // 0 parked for 10 min, 2 for 40, 1 for 10, then 0 (C archived) for the last hour.
    expect(s.parking.parked).toMatchObject({ median: 0, max: 2 });
    expect(s.parking.visible).toMatchObject({ max: 3 });
    expect(s.parking.visible.median).toBeLessThanOrEqual(2);
    expect(s.parking.minutesSampled).toBe(s.load.minutesSampled);
  });

  it('puts opens under 10 s next to row peeks', () => {
    expect(s.glances).toMatchObject({ opens: 3, quickOpens: 2, quickShare: 0.667, peeks: 3, peeksByHow: { hover: 2, tooltip: 1 } });
    expect(s.glances.peekMs.median).toBe(1_200);
    expect(s.glances.quickOpens).toBe(s.switching.quickLooks);
  });

  it('prints the three sections last, in that order', () => {
    const report = formatAttentionSummary(s);
    const review = report.indexOf('Time to review');
    const parking = report.indexOf('Parking (');
    const glances = report.indexOf('Glances (');
    expect(review).toBeGreaterThan(report.indexOf('Where actions happen'));
    expect(parking).toBeGreaterThan(review);
    expect(glances).toBeGreaterThan(parking);
    expect(report).toContain('opens under 10 s (v1): 2 of 3 (67%)');
    expect(report).toContain('parked sessions that woke: 1');
    expect(report).toMatch(/by key\s+median 4 min/);
  });

  it('with no new records the sections say so rather than inventing figures', () => {
    const empty = summarizeAttention(goldenV1Stream(), GOLDEN_WINDOW);
    expect(empty.parking).toMatchObject({ parks: {}, unparks: {}, woke: 0 });
    expect(empty.glances.peeks).toBe(0);
    expect(formatAttentionSummary(empty)).toContain('no reviews after a turn ended yet');
  });
});

describe('every §8.3 section is in the report and in --compare (#213)', () => {
  const mixed = [...goldenV1Stream(), ...goldenLaterRecords()].sort((a, b) => a.at - b.at);
  const s = summarizeAttention(mixed, GOLDEN_WINDOW);

  it('the golden v1 report does not move', () => {
    const text = fs.readFileSync(path.join(__dirname, 'fixtures', 'attention-golden', 'v1-report.txt'), 'utf8').replace(/\n$/, '');
    expect(formatAttentionV1(s)).toBe(text);
    expect(formatAttentionV1(summarizeAttention(stream(), WINDOW))).toBe(formatAttentionV1(summarizeAttention(stream().filter((r) => !['session.read', 'session.parked', 'session.unparked', 'row.peek'].includes(r.kind)), WINDOW)));
  });

  it('prints every section §8.3 names', () => {
    const report = formatAttentionSummary(s);
    for (const title of [
      'Active-time first look',
      'Time to review',
      'Attention (v2) backlog',
      'Inbox flow',
      'Where actions happen',
      'Parking',
      'Notifications (v2',
      'Outside work',
      'Glances',
      'By hour of day',
    ])
      expect(report).toContain(title);
  });

  it('--compare carries each as v2 figures, with durations and shares in their own units', () => {
    const rows = compareSummaries(summarizeAttention(stream(), WINDOW), JSON.parse(JSON.stringify(s)) as Record<string, unknown>);
    const tops = new Set(rows.filter((r) => r.generation === 'v2').map((r) => r.path.split('.')[0]));
    for (const top of ['activeFirstLook', 'timeToReview', 'attentionV2', 'inboxFlow', 'actionsWhere', 'parking', 'notificationsV2', 'outsideWork', 'glances']) expect(tops.has(top)).toBe(true);
    expect(rows.find((r) => r.path === 'timeToReview.overall.median')).toMatchObject({ unit: 'ms', current: 4 * MIN });
    expect(rows.find((r) => r.path === 'glances.peekMs.median')).toMatchObject({ unit: 'ms' });
    expect(rows.find((r) => r.path === 'glances.quickShare')).toMatchObject({ unit: 'share', current: 0.667 });
    expect(rows.find((r) => r.path === 'parking.visible.median')).toMatchObject({ unit: 'count' });
  });
});
