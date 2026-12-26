/**
 * The daemon's half of cold-start and resume timing (#239; `src/shared/resumeTrace.ts`).
 *
 * A tab's `freshnessProbe` opens an entry under its correlation id; what the daemon did for that
 * tab (the table it sent, how long it took to build and how long it was held, how the relay batch
 * went) is noted there, and the tab's report closes it into one record. Numbers and enums only.
 */
import type { ResumeReport } from '../../shared/resumeTrace';
import type { RelayBatchStats } from './interactionTrace';

export type ResumeTransport = 'loopback' | 'lan' | 'relay';

export interface ResumeServerStats {
  /** Building the last table sent to this tab. */
  buildMs?: number;
  /** How long that table waited in the coalescer. */
  heldMs?: number;
  /** The relay batch carrying the reply or the table. */
  relay?: Pick<RelayBatchStats, 'queuedMs' | 'sealMs' | 'sendMs' | 'parts' | 'bytes'>;
}

export interface ResumeRecord extends ResumeReport {
  v: 1;
  /** When the daemon received the report. A tab that could not send at once reports late. */
  at: number;
  transport: ResumeTransport;
  server?: ResumeServerStats;
}

const MAX_PENDING = 64;

export class ResumeRecorder {
  private readonly pending = new Map<string, ResumeServerStats>();

  constructor(
    private readonly opts: {
      write(record: ResumeRecord): void;
      log(line: string): void;
      now?: () => number;
    },
  ) {}

  /** A tab asked what it is owed. */
  probe(cid: string, known: ResumeServerStats): void {
    while (this.pending.size >= MAX_PENDING) this.pending.delete(this.pending.keys().next().value as string);
    this.pending.set(cid, { ...known });
  }

  /** A table was sent to the tab whose probe is `cid`. */
  sent(cid: string, stats: ResumeServerStats): void {
    const entry = this.pending.get(cid);
    if (entry) Object.assign(entry, stats);
  }

  relayBatch(cid: string, stats: RelayBatchStats): void {
    const entry = this.pending.get(cid);
    const { queuedMs, sealMs, sendMs, parts, bytes } = stats;
    if (entry) entry.relay = { queuedMs, sealMs, sendMs, parts, bytes };
  }

  complete(transport: ResumeTransport, report: ResumeReport): ResumeRecord {
    const server = this.pending.get(report.cid);
    this.pending.delete(report.cid);
    const record: ResumeRecord = {
      v: 1,
      at: (this.opts.now ?? Date.now)(),
      transport,
      ...report,
      ...(server && Object.keys(server).length > 0 ? { server } : {}),
    };
    this.opts.write(record);
    const fresh = record.stages.fresh;
    this.opts.log(
      `resume: ${record.cid} ${transport} ${record.kind}/${record.path} ${record.outcome}` +
        (fresh !== undefined ? ` in ${fresh} ms` : '') +
        (record.awayMs !== undefined ? `, away ${Math.round(record.awayMs / 1000)} s` : ''),
    );
    return record;
  }
}
