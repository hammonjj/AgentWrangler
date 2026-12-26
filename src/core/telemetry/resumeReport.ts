/**
 * `aw metrics resume` (#239): the cold-start and resume records as p50/p95 by scenario, with
 * sample counts. Definitions and budgets: `docs/mobile-latency-baseline.md`.
 */
import { percentile } from '../../shared/trace';
import { RESUME_STAGES, type ResumeStage } from '../../shared/resumeTrace';
import type { ResumeRecord } from '../web/resumeRecorder';

/** Proposed budgets, in milliseconds. */
export const RESUME_BUDGETS = { warmShellMs: 250, freshLanMs: 500, freshRelayMs: 1_500, reconnectMs: 3_000 } as const;

/** Under this many samples a p95 is just the slowest one. */
const FEW = 20;

export interface Spread {
  n: number;
  p50: number;
  p95: number;
}

export interface ResumeScenario {
  scenario: string;
  /** Records in all, fresh or not. */
  count: number;
  abandoned: number;
  timeout: number;
  /** Trigger (or navigation) to the first frame painted. */
  shell?: Spread;
  /** Trigger (or navigation) to the first paint of state known to be current. Fresh records only. */
  fresh?: Spread;
  /** How long unconfirmed content stayed on screen: `fresh - shellPaint`, for `state: stale`. */
  staleVisible?: Spread;
  /** How old the data on screen was when the trace began. */
  ageMs?: Spread;
  stages: Partial<Record<ResumeStage, Spread>>;
  server: { buildMs?: Spread; heldMs?: Spread; relayQueueMs?: Spread; relaySealMs?: Spread; relaySendMs?: Spread };
  decodeMs?: Spread;
  /** None for a cold load: no budget has been proposed for it. */
  budget: { fresh?: number; shell?: number };
}

export interface ResumeSummary {
  since: number;
  records: number;
  scenarios: ResumeScenario[];
}

function spread(values: readonly (number | undefined)[]): Spread | undefined {
  const v = values.filter((x): x is number => typeof x === 'number');
  return v.length === 0 ? undefined : { n: v.length, p50: percentile(v, 0.5) as number, p95: percentile(v, 0.95) as number };
}

/** The buckets follow the relay's own thresholds: probe on return (15 s) and silence (3 min). */
export function awayBucket(awayMs: number | undefined): string {
  if (awayMs === undefined) return 'away ?';
  return awayMs <= 15_000 ? 'away <=15s' : awayMs <= 180_000 ? 'away 15s-3m' : 'away >3m';
}

export function scenarioOf(r: ResumeRecord): string {
  const base = `${r.form} ${r.transport} ${r.kind}/${r.path}`;
  if (r.kind === 'cold') return `${base} assets=${r.assets ?? '?'}${r.build === 'new' ? ' new-build' : ''} ${r.surface}`;
  if (r.kind === 'drop') return `${base} ${r.surface}`;
  return `${base} ${awayBucket(r.awayMs)} ${r.surface}`;
}

function budgetOf(r: ResumeRecord): ResumeScenario['budget'] {
  if (r.kind === 'cold') return {};
  const fresh = r.path === 'reconnect' ? RESUME_BUDGETS.reconnectMs : r.transport === 'relay' ? RESUME_BUDGETS.freshRelayMs : RESUME_BUDGETS.freshLanMs;
  return { fresh, ...(r.kind === 'resume' ? { shell: RESUME_BUDGETS.warmShellMs } : {}) };
}

export function summarizeResume(records: readonly ResumeRecord[], since: number): ResumeSummary {
  const groups = new Map<string, ResumeRecord[]>();
  for (const r of records) {
    const key = scenarioOf(r);
    const rows = groups.get(key);
    if (rows) rows.push(r);
    else groups.set(key, [r]);
  }
  const scenarios = [...groups].sort(([a], [b]) => a.localeCompare(b)).map(([scenario, rows]): ResumeScenario => {
    const done = rows.filter((r) => r.outcome === 'fresh');
    const stages: ResumeScenario['stages'] = {};
    for (const stage of RESUME_STAGES) {
      const s = spread(rows.map((r) => r.stages[stage]));
      if (s) stages[stage] = s;
    }
    const shell = spread(rows.map((r) => r.stages.shellPaint));
    const fresh = spread(done.map((r) => r.stages.fresh));
    const staleVisible = spread(
      done.map((r) =>
        r.state === 'stale' && r.stages.fresh !== undefined && r.stages.shellPaint !== undefined
          ? Math.max(0, r.stages.fresh - r.stages.shellPaint)
          : undefined,
      ),
    );
    const ageMs = spread(rows.map((r) => r.ageMs));
    const decodeMs = spread(rows.map((r) => r.decodeMs));
    const server: ResumeScenario['server'] = {};
    const parts = {
      buildMs: spread(rows.map((r) => r.server?.buildMs)),
      heldMs: spread(rows.map((r) => r.server?.heldMs)),
      relayQueueMs: spread(rows.map((r) => r.server?.relay?.queuedMs)),
      relaySealMs: spread(rows.map((r) => r.server?.relay?.sealMs)),
      relaySendMs: spread(rows.map((r) => r.server?.relay?.sendMs)),
    };
    for (const [k, v] of Object.entries(parts)) if (v) server[k as keyof typeof server] = v;
    return {
      scenario,
      count: rows.length,
      abandoned: rows.filter((r) => r.outcome === 'abandoned').length,
      timeout: rows.filter((r) => r.outcome === 'timeout').length,
      ...(shell ? { shell } : {}),
      ...(fresh ? { fresh } : {}),
      ...(staleVisible ? { staleVisible } : {}),
      ...(ageMs ? { ageMs } : {}),
      stages,
      server,
      ...(decodeMs ? { decodeMs } : {}),
      budget: budgetOf(rows[0] as ResumeRecord),
    };
  });
  return { since, records: records.length, scenarios };
}

const cell = (s: Spread | undefined): string => (s ? `${s.p50} / ${s.p95} (${s.n})` : '-');

export function formatResumeSummary(summary: ResumeSummary): string {
  if (summary.records === 0) {
    return 'No cold-start or resume records in this window. Open Agent Wrangler on the phone, leave it, come back, and run this again.';
  }
  const out = [
    `${summary.records} cold-start and resume records. Times are ms, p50 / p95 (samples).`,
    '',
    '| Scenario | Records | Abandoned | Timed out | Shell paint | Fresh state | Stale on screen | Budget (fresh p95) |',
    '|---|---|---|---|---|---|---|---|',
  ];
  for (const s of summary.scenarios) {
    const budget = s.budget.fresh;
    const verdict =
      budget === undefined
        ? '-'
        : !s.fresh
          ? `${budget}: no fresh samples`
          : `${budget}: ${s.fresh.p95 <= budget ? 'within' : 'over'}${s.fresh.n < FEW ? ' (few samples)' : ''}`;
    out.push(`| ${s.scenario} | ${s.count} | ${s.abandoned} | ${s.timeout} | ${cell(s.shell)} | ${cell(s.fresh)} | ${cell(s.staleVisible)} | ${verdict} |`);
  }
  out.push('', `Warm shell budget: ${RESUME_BUDGETS.warmShellMs} ms (resume rows, shell paint).`, '', 'Stages (ms from the start of the trace, p50 / p95 (samples)):');
  for (const s of summary.scenarios) {
    out.push('', `${s.scenario}`);
    for (const [stage, v] of Object.entries(s.stages)) out.push(`  ${stage.padEnd(18)} ${cell(v)}`);
    for (const [name, v] of Object.entries(s.server)) out.push(`  daemon ${name.padEnd(11)} ${cell(v)}`);
    if (s.decodeMs) out.push(`  relay decode       ${cell(s.decodeMs)}`);
    if (s.ageMs) out.push(`  data age at start  ${cell(s.ageMs)}`);
  }
  out.push('', `With fewer than ${FEW} samples a p95 is the slowest one.`);
  return out.join('\n');
}
