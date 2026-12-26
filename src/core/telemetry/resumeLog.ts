/**
 * Where cold-start and resume records go (#239): `<data dir>/resume/YYYY-MM.jsonl`, written and
 * pruned the way the attention records are. Local only; nothing here is sent anywhere.
 *
 * Bounded: month files past 90 days are deleted at start, and a month stops growing at
 * `RESUME_MAX_FILE_BYTES`.
 */
import * as nodeFs from 'node:fs';
import type { ResumeRecord } from '../web/resumeRecorder';
import { monthFile, pruneMonthFiles } from './telemetryLog';

export const RESUME_DIR = 'resume';
export const RESUME_RETENTION_DAYS = 90;
export const RESUME_MAX_FILE_BYTES = 4 * 1024 * 1024;
const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/;

export class ResumeLog {
  constructor(
    readonly dir: string,
    private readonly opts: { enabled?: () => boolean; log?: (line: string) => void; maxFileBytes?: number } = {},
  ) {}

  append(record: ResumeRecord): boolean {
    if (this.opts.enabled && !this.opts.enabled()) return false;
    try {
      nodeFs.mkdirSync(this.dir, { recursive: true });
      const file = monthFile(this.dir, record.at);
      const size = nodeFs.existsSync(file) ? nodeFs.statSync(file).size : 0;
      if (size >= (this.opts.maxFileBytes ?? RESUME_MAX_FILE_BYTES)) return false;
      nodeFs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8');
      return true;
    } catch (err) {
      this.opts.log?.(`resume: could not write a record: ${String(err)}`);
      return false;
    }
  }

  prune(now: number): string[] {
    return pruneMonthFiles(this.dir, now, RESUME_RETENTION_DAYS, nodeFs, (name, err) =>
      this.opts.log?.(`resume: could not remove ${name}: ${String(err)}`),
    );
  }
}

/** Every record at or after `since`. Lines that do not parse are skipped. */
export function readResumeRecords(dir: string, since: number): ResumeRecord[] {
  let names: string[];
  try {
    names = nodeFs.readdirSync(dir).filter((n) => MONTH_FILE.test(n)).sort();
  } catch {
    return [];
  }
  const out: ResumeRecord[] = [];
  for (const name of names) {
    for (const line of nodeFs.readFileSync(`${dir}/${name}`, 'utf8').split('\n')) {
      if (!line) continue;
      try {
        const r = JSON.parse(line) as ResumeRecord;
        if (r && r.v === 1 && typeof r.at === 'number' && r.at >= since && r.stages) out.push(r);
      } catch {
        // A half-written line.
      }
    }
  }
  return out;
}
