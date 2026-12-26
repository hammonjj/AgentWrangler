/**
 * The daemon's epoch and revisions (#241; `src/shared/sync.ts`). One book per
 * process, shared by every connection, LAN and relay alike, so a tab that
 * reconnects can compare what it holds with what it is sent.
 */
import { randomUUID } from 'node:crypto';
import type { ProjectionScope } from '../../shared/sync';

export class SyncBook {
  private readonly latest = new Map<ProjectionScope, { print: string | undefined; revision: number }>();

  constructor(readonly epoch: string = randomUUID()) {}

  /**
   * The revision for state about to be sent whose digest is `print`: the same
   * one while it is what was last sent to anyone, else the next. It never goes
   * down, so anything sent later is never numbered older.
   */
  stamp(scope: ProjectionScope, print: string | undefined): number {
    const last = this.latest.get(scope);
    if (last && print !== undefined && last.print === print) return last.revision;
    const revision = (last?.revision ?? 0) + 1;
    this.latest.set(scope, { print, revision });
    return revision;
  }
}

export const processSyncBook = new SyncBook();
