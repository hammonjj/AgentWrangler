/**
 * `aw metrics attention` (#201, #202): the local attention records summarised, read straight from
 * the data folder so it works with the daemon stopped. `--compare` reads an earlier `--json`
 * report (the baseline, never committed: it names projects); `--snapshot` keeps this one's
 * `--json` summary under `attention/snapshots/`, which the 90-day prune does not touch.
 */
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import type { Command } from './args';
import { ATTENTION_DIR, readAttentionRecords } from '../core/telemetry/attentionLog';
import { asBaseline, compareSummaries, formatComparison } from '../core/telemetry/attentionCompare';
import { formatAttentionSummary, localDay, summarizeAttention } from '../core/telemetry/attentionReport';
import { RESUME_DIR, readResumeRecords } from '../core/telemetry/resumeLog';
import { formatResumeSummary, summarizeResume } from '../core/telemetry/resumeReport';

export const SNAPSHOTS_DIR = 'snapshots';
export const BASELINE_FILE = 'baseline.json';

export interface MetricsIo {
  out(text: string): void;
  err(text: string): void;
  now(): number;
  fs?: Pick<typeof nodeFs, 'readdirSync' | 'readFileSync' | 'writeFileSync' | 'mkdirSync'>;
}

/** `aw metrics resume` (#239). */
export function runMetricsResume(cmd: Extract<Command, { kind: 'metrics' }>, userDataDir: string, io: MetricsIo): number {
  const since = io.now() - cmd.sinceMs;
  const summary = summarizeResume(readResumeRecords(path.join(userDataDir, RESUME_DIR), since), since);
  io.out(`${cmd.json ? JSON.stringify(summary, null, 2) : formatResumeSummary(summary)}\n`);
  return 0;
}

export function runMetricsAttention(cmd: Extract<Command, { kind: 'metrics' }>, userDataDir: string, io: MetricsIo): number {
  const fs = io.fs ?? nodeFs;
  const dir = path.join(userDataDir, ATTENTION_DIR);
  const until = cmd.untilMs ?? io.now();
  const since = until - cmd.sinceMs;
  const summary = summarizeAttention(readAttentionRecords(dir, since, fs), { since, until });

  if (cmd.snapshot) {
    const file = path.join(dir, SNAPSHOTS_DIR, `${localDay(until)}.json`);
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(summary, null, 2)}\n`, 'utf8');
      io.err(`snapshot written: ${file}\n`);
    } catch (e) {
      io.err(`aw metrics attention: could not write the snapshot ${file}: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  }

  if (cmd.compare !== undefined) {
    const file = cmd.compare === true ? path.join(dir, SNAPSHOTS_DIR, BASELINE_FILE) : path.resolve(cmd.compare);
    let baseline: Record<string, unknown> | undefined;
    try {
      baseline = asBaseline(JSON.parse(fs.readFileSync(file, 'utf8')));
    } catch (e) {
      io.err(`aw metrics attention: cannot read the baseline ${file}: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
    if (!baseline) {
      io.err(`aw metrics attention: ${file} is not an \`aw metrics attention --json\` report\n`);
      return 1;
    }
    const rows = compareSummaries(summary, baseline);
    const window = baseline.window as { since?: unknown; until?: unknown };
    io.out(
      cmd.json
        ? `${JSON.stringify({ summary, baseline: { window }, comparison: rows }, null, 2)}\n`
        : `${formatAttentionSummary(summary).split('\n')[0]}\n\n${formatComparison(rows, window)}\n`,
    );
    return 0;
  }

  io.out(`${cmd.json ? JSON.stringify(summary, null, 2) : formatAttentionSummary(summary)}\n`);
  return 0;
}
