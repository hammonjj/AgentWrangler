/**
 * Where attention records go (#201; `docs/plans/attention-metrics.md`): append-only JSONL, one
 * file per month (`<dir>/YYYY-MM.jsonl`, UTC), beside the per-turn telemetry and written the
 * same way (`TelemetryLog`).
 *
 * Local only, metadata only: nothing here is ever sent anywhere. Records are idempotent by `id`
 * (recent ids are remembered in memory). While `enabled()` says no, nothing is written at all.
 * Month files whose last day is more than 90 days past are deleted by `prune`, which the daemon
 * runs at start.
 */
import * as nodeFs from 'node:fs';
import * as path from 'node:path';
import type { AttentionRecord } from '../../shared/attention';
import { monthFile } from './telemetryLog';

export const ATTENTION_DIR = 'attention';
export const ATTENTION_SETTING_KEY = 'telemetry.attention';
export const ATTENTION_RETENTION_DAYS = 90;
const RECENT_IDS = 4000;
const MONTH_FILE = /^(\d{4})-(\d{2})\.jsonl$/;

export interface AttentionFs {
  appendFileSync(file: string, data: string, encoding: 'utf8'): void;
  mkdirSync(dir: string, opts: { recursive: true }): unknown;
  readdirSync(dir: string): string[];
  readFileSync(file: string, encoding: 'utf8'): string;
  unlinkSync(file: string): void;
}

export class AttentionLog {
  private readonly fs: AttentionFs;
  private readonly enabled: () => boolean;
  private readonly logLine: (line: string) => void;
  private recent = new Set<string>();

  constructor(
    readonly dir: string,
    opts: { fs?: AttentionFs; enabled?: () => boolean; log?: (line: string) => void } = {},
  ) {
    this.fs = opts.fs ?? nodeFs;
    this.enabled = opts.enabled ?? (() => true);
    this.logLine = opts.log ?? (() => undefined);
  }

  get isEnabled(): boolean {
    return this.enabled();
  }

  /** Append a record unless writing is off or one with its id was already written. True if written. */
  append(record: AttentionRecord): boolean {
    if (!this.enabled() || this.recent.has(record.id)) return false;
    try {
      this.fs.mkdirSync(this.dir, { recursive: true });
      this.fs.appendFileSync(monthFile(this.dir, record.at), `${JSON.stringify(record)}\n`, 'utf8');
    } catch (err) {
      this.logLine(`attention: could not write a record: ${String(err)}`);
      return false;
    }
    this.recent.add(record.id);
    if (this.recent.size > RECENT_IDS) this.recent.delete(this.recent.values().next().value as string);
    return true;
  }

  /** Delete month files whose last day is more than `days` past `now`. The names deleted. */
  prune(now: number, days = ATTENTION_RETENTION_DAYS): string[] {
    let names: string[];
    try {
      names = this.fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    const removed: string[] = [];
    for (const name of names) {
      const m = MONTH_FILE.exec(name);
      if (!m) continue;
      // The first instant of the next month: everything in the file is older than that.
      const end = Date.UTC(Number(m[1]), Number(m[2]), 1);
      if (end > cutoff) continue;
      try {
        this.fs.unlinkSync(path.join(this.dir, name));
        removed.push(name);
      } catch (err) {
        this.logLine(`attention: could not remove ${name}: ${String(err)}`);
      }
    }
    return removed;
  }
}

/**
 * Every record at or after `since`, oldest first, from the month files that can hold one.
 * Lines that do not parse, or are not records, are skipped; so is a repeated id.
 */
export function readAttentionRecords(dir: string, since: number, fs: Pick<AttentionFs, 'readdirSync' | 'readFileSync'> = nodeFs): AttentionRecord[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const out: AttentionRecord[] = [];
  const seen = new Set<string>();
  for (const name of names.sort()) {
    const m = MONTH_FILE.exec(name);
    if (!m || Date.UTC(Number(m[1]), Number(m[2]), 1) <= since) continue;
    let text: string;
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line) continue;
      let r: unknown;
      try {
        r = JSON.parse(line);
      } catch {
        continue;
      }
      const rec = r as Partial<AttentionRecord> | null;
      if (!rec || typeof rec !== 'object' || typeof rec.id !== 'string' || typeof rec.at !== 'number' || typeof rec.kind !== 'string') continue;
      if (rec.at < since || seen.has(rec.id)) continue;
      seen.add(rec.id);
      out.push(rec as AttentionRecord);
    }
  }
  return out.sort((a, b) => a.at - b.at);
}
