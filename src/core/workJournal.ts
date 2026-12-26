/**
 * The durable record of what happened to workers (#243), for whoever tells the
 * project agent about it (#247). Written from applied work events only
 * (`WorkStore`'s `onApply`), so nothing reaches it that the records refused,
 * and an entry's id is its event's id: the same occurrence is one entry.
 *
 * `attention` entries (a report, a turn that ended without one, a failure, a
 * prompt, a rate limit) wait until a reader acks them or a later event
 * supersedes them. A report made mid-turn is entered at once and again when
 * that turn ends, so a reader that acked the first hears the worker is done.
 * The rest are context,
 * one per worker and kind. Bounded: over the cap, acked and superseded entries
 * go first, then context, and only then the oldest waiting ones, counted in
 * `dropped` so the loss is visible. The work records still hold the state.
 */
import * as fs from 'node:fs';
import { Emitter, type Disposable, type Listener } from './events';
import { MAX_TURN_REPLY } from './turnLog';
import type { KeyValueStorage } from './keyValueStorage';
import type { AppliedWorkEvent, WorkEventVia } from './workStore';
import type { AskKind, Certainty } from '../shared/workItems';

export const WORK_JOURNAL_KEY = 'agentWrangler.workJournal';
export const MAX_JOURNAL_ENTRIES = 500;
/** Reports of one worker waiting at once; an older one is superseded. */
export const MAX_WAITING_REPORTS = 5;

export const JOURNAL_KINDS = ['report', 'failed', 'ask', 'rate-limit', 'turn-ended', 'stopped', 'lost', 'recovered'] as const;
export type JournalKind = (typeof JOURNAL_KINDS)[number];

const ATTENTION: ReadonlySet<JournalKind> = new Set<JournalKind>(['report', 'failed', 'ask', 'rate-limit', 'turn-ended']);

export interface JournalEntry {
  /** The work event's id. */
  id: string;
  /** Rises with every entry written, never reused: a reader's cursor. */
  seq: number;
  workId: string;
  ownerAgentId: string;
  workerId: string;
  childId?: string;
  kind: JournalKind;
  /** The agent has something to do or decide. */
  attention: boolean;
  /** Source time, ms. */
  at: number;
  via: WorkEventVia;
  /** `estimated`: inferred from a row. `unknown`: the worker was lost sight of. */
  certainty: Certainty;
  /**
   * A report's text, or on `turn-ended` the start of the turn's final reply,
   * as the worker wrote it: untrusted.
   */
  summary?: string;
  requestId?: string;
  ask?: AskKind;
  acked?: true;
  /** Overtaken: the prompt was answered, the worker carried on, a newer one says the same. */
  superseded?: true;
}

interface Stored {
  nextSeq: number;
  dropped: number;
  entries: JournalEntry[];
}

const waiting = (e: JournalEntry) => e.attention && !e.acked && !e.superseded;

const isEntry = (e: JournalEntry) => !!e && typeof e.id === 'string' && typeof e.workerId === 'string' && JOURNAL_KINDS.includes(e.kind);

/**
 * A journal file that cannot be read in full would be read as empty (or short)
 * and then overwritten. Keep it aside first. Call before opening the store.
 */
export function keepCorruptJournal(file: string, log: (line: string) => void, now: () => number = Date.now): void {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log(`work journal: cannot read ${file}: ${String(error)}`);
    return;
  }
  let whole = false;
  try {
    const doc = JSON.parse(text) as Record<string, Partial<Stored> | undefined> | null;
    if (doc && typeof doc === 'object' && !Array.isArray(doc)) {
      const held = doc[WORK_JOURNAL_KEY];
      whole = held === undefined || (Array.isArray(held?.entries) && held.entries.every(isEntry));
    }
  } catch {
    // Not JSON.
  }
  if (whole) return;
  const aside = `${file}.corrupt-${now()}`;
  try {
    fs.renameSync(file, aside);
    log(`work journal: ${file} could not be read in full; kept as ${aside} and starting again`);
  } catch (error) {
    log(`work journal: ${file} could not be read in full, nor set aside: ${String(error)}`);
  }
}

export class WorkJournal {
  private emitter = new Emitter<void>();

  constructor(
    private storage: KeyValueStorage,
    private max = MAX_JOURNAL_ENTRIES,
  ) {}

  readonly onDidChange = (listener: Listener<void>): Disposable => this.emitter.event(listener);

  private read(): Stored {
    const raw = this.storage.get<Partial<Stored> | undefined>(WORK_JOURNAL_KEY, undefined);
    const entries = Array.isArray(raw?.entries)
      ? raw.entries.filter((e) => e && typeof e.id === 'string' && typeof e.workerId === 'string' && JOURNAL_KINDS.includes(e.kind))
      : [];
    const highest = entries.reduce((n, e) => Math.max(n, typeof e.seq === 'number' ? e.seq : 0), 0);
    return { entries, nextSeq: Math.max(highest + 1, Number(raw?.nextSeq) || 1), dropped: Number(raw?.dropped) || 0 };
  }

  /** Everything kept, oldest first. */
  list(): JournalEntry[] {
    return this.read().entries;
  }

  /** What still needs an agent's attention, oldest first. */
  pending(filter: { ownerAgentId?: string } = {}): JournalEntry[] {
    return this.list().filter((e) => waiting(e) && (filter.ownerAgentId === undefined || e.ownerAgentId === filter.ownerAgentId));
  }

  /** How many waiting entries the cap has ever discarded. */
  get dropped(): number {
    return this.read().dropped;
  }

  ack(ids: readonly string[]): void {
    const wanted = new Set(ids);
    const stored = this.read();
    let changed = false;
    stored.entries = stored.entries.map((e) => {
      if (!wanted.has(e.id) || e.acked) return e;
      changed = true;
      return { ...e, acked: true as const };
    });
    if (changed) this.save(stored)();
  }

  /** `WorkStore`'s `onApply`: written now; listeners are told by what it returns, after the records are saved. */
  readonly record = (applied: readonly AppliedWorkEvent[]): void | (() => void) => {
    const stored = this.read();
    let changed = false;
    for (const a of applied) changed = fold(stored, a) || changed;
    if (!changed) return;
    this.trim(stored);
    return this.save(stored);
  };

  private trim(stored: Stored): void {
    let extra = stored.entries.length - this.max;
    if (extra <= 0) return;
    const gone = new Set<JournalEntry>();
    for (const test of [(e: JournalEntry) => !!(e.acked || e.superseded), (e: JournalEntry) => !e.attention, () => true]) {
      for (const e of stored.entries) {
        if (extra <= 0) break;
        if (gone.has(e) || !test(e)) continue;
        gone.add(e);
        extra--;
        if (waiting(e)) stored.dropped++;
      }
    }
    stored.entries = stored.entries.filter((e) => !gone.has(e));
  }

  private save(stored: Stored): () => void {
    void this.storage.update(WORK_JOURNAL_KEY, stored);
    return () => this.emitter.fire();
  }
}

/** Fold one applied event into the journal. True when it changed. */
function fold(stored: Stored, { event, before, after, via }: AppliedWorkEvent): boolean {
  const workerId = 'workerId' in event ? event.workerId : undefined;
  if (workerId === undefined) return false;
  const was = before.workers.find((w) => w.workerId === workerId);
  const now = after.workers.find((w) => w.workerId === workerId);
  if (!was || !now) return false;
  let changed = false;

  const supersede = (match: (e: JournalEntry) => boolean) => {
    stored.entries = stored.entries.map((e) => {
      if (e.workerId !== workerId || e.workId !== after.id || e.superseded || !match(e)) return e;
      changed = true;
      return { ...e, superseded: true as const };
    });
  };
  const add = (kind: JournalKind, extra: Partial<JournalEntry> = {}) => {
    if (stored.entries.some((e) => e.id === event.id)) return;
    const same = (e: JournalEntry) => e.workerId === workerId && e.workId === after.id && e.kind === kind;
    if (!ATTENTION.has(kind)) stored.entries = stored.entries.filter((e) => !same(e));
    else if (kind === 'failed' || kind === 'rate-limit' || kind === 'turn-ended') supersede(same);
    stored.entries.push({
      id: event.id,
      seq: stored.nextSeq++,
      workId: after.id,
      ownerAgentId: after.ownerAgentId,
      workerId,
      ...(now.childId ? { childId: now.childId } : {}),
      kind,
      attention: ATTENTION.has(kind),
      at: event.at,
      via,
      certainty: kind === 'lost' ? 'unknown' : via === 'observed' ? 'estimated' : 'exact',
      ...extra,
    });
    changed = true;
  };

  switch (event.type) {
    case 'execution':
      // It is working again: that it had stopped, failed or hit a limit is no longer news.
      if (event.signal === 'turn-started') supersede((e) => e.kind === 'failed' || e.kind === 'rate-limit' || e.kind === 'turn-ended');
      if (now.execution === was.execution) break;
      // Ended without a report: the reader is told, with what it said last.
      if (now.execution === 'idle') add('turn-ended', event.reply?.trim() ? { summary: event.reply.trim().slice(0, MAX_TURN_REPLY) } : {});
      // The turn that reported is over.
      else if (now.execution === 'reported') {
        const summary = [...after.evidence].reverse().find((e) => e.workerId === workerId && e.kind === 'report')?.summary;
        supersede((e) => e.kind === 'report' && e.at >= (now.reportedAt ?? event.at));
        add('report', summary ? { summary } : {});
      }
      else if (now.execution === 'failed') add('failed');
      else if (now.execution === 'rate-limited') add('rate-limit');
      else if (now.execution === 'stopped') add('stopped');
      if (event.signal === 'failed' || event.signal === 'stopped') supersede((e) => e.kind === 'ask');
      break;
    case 'report': {
      const summary = after.evidence.find((e) => e.id === event.id)?.summary;
      if (now.execution === 'reported') supersede((e) => e.kind === 'turn-ended');
      add('report', summary ? { summary } : {});
      const reports = stored.entries.filter((e) => e.workerId === workerId && e.workId === after.id && e.kind === 'report' && waiting(e));
      const old = new Set(reports.slice(0, -MAX_WAITING_REPORTS).map((e) => e.id));
      if (old.size) supersede((e) => old.has(e.id));
      break;
    }
    case 'ask-raised':
      add('ask', { requestId: event.requestId, ask: event.ask });
      break;
    case 'ask-resolved':
      supersede((e) => e.kind === 'ask' && e.requestId === event.requestId);
      break;
    case 'certainty':
      if (event.certainty === 'unknown' && was.certainty !== 'unknown') add('lost');
      else if (event.certainty === 'exact' && was.certainty === 'unknown') add('recovered');
      break;
  }
  return changed;
}
