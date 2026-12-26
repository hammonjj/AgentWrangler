/**
 * `npm run bench:resume`: the SIMULATED cold-start and resume table in
 * `docs/mobile-latency-baseline.md` (#239). Skipped in an ordinary test run.
 */
import { describe, expect, it } from 'vitest';
import { formatResumeSummary, summarizeResume } from '../src/core/telemetry/resumeReport';
import type { ResumeRecord } from '../src/core/web/resumeRecorder';
import { resumeMatrix, runResume } from './bench/resumeSim';

const RUNS = 30;

describe.skipIf(!process.env.RESUME_BENCH_REPORT)('simulated resume latency', () => {
  it('prints p50/p95 by scenario', async () => {
    const out: string[] = [];
    for (const profile of ['lan', 'relay-good', 'relay-poor']) {
      const records: ResumeRecord[] = [];
      for (const spec of resumeMatrix().filter((s) => s.profile.name === profile)) {
        for (let i = 0; i < RUNS; i++) records.push(await runResume(spec, 20261226 + i));
      }
      out.push(`## SIMULATED: ${profile}`, '', formatResumeSummary(summarizeResume(records, 0)), '');
    }
    process.stdout.write(`${out.join('\n')}\n`);
    expect(out.length).toBeGreaterThan(0);
  }, 120_000);
});
