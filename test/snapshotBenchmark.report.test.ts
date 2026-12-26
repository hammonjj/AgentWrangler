/**
 * `npm run bench:snapshot`: what table messages cost, for `docs/mobile-latency-baseline.md`
 * (#246). Synthetic fleets; times are this machine's. Skipped in an ordinary test run.
 */
import { describe, expect, it } from 'vitest';
import { FLEETS } from './bench/snapshotFleet';
import { CHANGES, measureFleet } from './bench/snapshotSim';

describe.skipIf(!process.env.SNAPSHOT_BENCH_REPORT)('table message cost, synthetic fleets', () => {
  it('prints bytes and times by fleet and change', async () => {
    const kb = (n: number) => (n / 1024).toFixed(n < 10 * 1024 ? 2 : 1);
    const ms = (v: { p50: number; p95: number }) => `${v.p50.toFixed(2)} / ${v.p95.toFixed(2)}`;
    const out = ['| Fleet | Change | Messages | KB JSON | KB deflated | First message, KB deflated | Daemon ms p50 / p95 | Client ms p50 / p95 |', '|---|---|---|---|---|---|---|---|'];
    for (const fleet of FLEETS) {
      for (const change of CHANGES) {
        const c = await measureFleet(fleet, change);
        out.push(`| ${c.fleet} | ${c.change} | ${c.messages} | ${kb(c.raw)} | ${kb(c.deflated)} | ${kb(c.firstDeflated)} | ${ms(c.daemonMs)} | ${ms(c.clientMs)} |`);
      }
    }
    process.stdout.write(`${out.join('\n')}\n`);
    expect(out.length).toBeGreaterThan(2);
  }, 120_000);
});
