/**
 * Work items (#242), kept in Agent Wrangler's own state. The daemon is the only
 * writer. As `DurableAgentStore` does, every write applies to freshly read
 * storage; the records change only through `applyWorkEvent`, and a change that
 * is refused stores nothing. Open items are never dropped; old closed ones are
 * (`pruneWorkItems`).
 */
import { Emitter, type Disposable, type Listener } from './events';
import type { KeyValueStorage } from './keyValueStorage';
import { applyWorkEvent, type ApplyResult, type WorkEvent } from '../shared/workEvents';
import { createWorkItem, parseStoredWorkItems, pruneWorkItems, type NewWorkItem, type Worker, type WorkItem } from '../shared/workItems';

export const WORK_STORAGE_KEY = 'agentWrangler.workItems';

/**
 * Where an applied event came from: `live` a session's own events, `log` its
 * transcript or rollout read afterwards, `observed` inferred from its row,
 * `report` the worker's own `aw work report`, `daemon` anything else.
 */
export type WorkEventVia = 'live' | 'log' | 'observed' | 'report' | 'daemon';

/** One event that changed an item, with the item before and after it. */
export interface AppliedWorkEvent {
  event: WorkEvent;
  before: WorkItem;
  after: WorkItem;
  via: WorkEventVia;
}

export class WorkStore {
  private items: WorkItem[];
  private emitter = new Emitter<void>();

  constructor(
    private storage: KeyValueStorage,
    private now: () => number = Date.now,
    /**
     * Told of applied events **before** they are saved: a crash in between
     * leaves an event to be applied again, never a change nobody heard of.
     * It must not call back into the store; what it returns is run after the
     * save, so anything that does (its subscribers) sees the saved state.
     */
    private onApply?: (applied: readonly AppliedWorkEvent[]) => void | (() => void),
  ) {
    this.items = this.read();
  }

  readonly onDidChange = (listener: Listener<void>): Disposable => this.emitter.event(listener);

  private read(): WorkItem[] {
    return parseStoredWorkItems(this.storage.get<unknown>(WORK_STORAGE_KEY, []));
  }

  get list(): readonly WorkItem[] {
    return this.items;
  }

  get(id: string): WorkItem | undefined {
    return this.items.find((i) => i.id === id);
  }

  /** A worker and the item it is on. */
  findWorker(match: (w: Worker, item: WorkItem) => boolean): { item: WorkItem; worker: Worker } | undefined {
    for (const item of this.items) {
      const worker = item.workers.find((w) => match(w, item));
      if (worker) return { item, worker };
    }
    return undefined;
  }

  /** Make an item, or give back the one that id already is: `create` sent twice makes one. */
  create(input: NewWorkItem): { item: WorkItem; created: boolean } | { error: string } {
    const all = this.read();
    const held = all.find((i) => i.id === input.id);
    if (held) return { item: held, created: false };
    const made = createWorkItem(input, this.now());
    if ('error' in made) return made;
    this.save([...all, made.value]);
    return { item: made.value, created: true };
  }

  /**
   * Apply events in order, all or nothing: one refusal, or a version that does
   * not match, stores none of them. A duplicate or out-of-date event is a no-op.
   */
  apply(id: string, events: readonly WorkEvent[], via: WorkEventVia = 'daemon'): ApplyResult | { outcome: 'missing' } {
    const applied: AppliedWorkEvent[] = [];
    const all = this.read();
    const held = all.find((i) => i.id === id);
    if (!held) return { outcome: 'missing' };
    let item = held;
    let last: ApplyResult = { outcome: 'duplicate', item };
    for (const event of events) {
      const result = applyWorkEvent(item, event);
      if (result.outcome === 'refused') return { ...result, item: held };
      if (result.outcome === 'stale' && event.expectedVersion !== undefined && event.expectedVersion !== item.version) return { outcome: 'stale', item: held };
      if (result.outcome === 'applied') applied.push({ event, before: item, after: result.item, via });
      item = result.item;
      if (result.outcome === 'applied' || last.outcome !== 'applied') last = result;
    }
    if (item !== held) {
      const notify = this.onApply?.(applied);
      this.save(all.map((i) => (i === held ? item : i)), notify);
    }
    return { ...last, item };
  }

  private save(next: WorkItem[], notify?: void | (() => void)): void {
    this.items = pruneWorkItems(next);
    void this.storage.update(WORK_STORAGE_KEY, this.items);
    if (notify) notify();
    this.emitter.fire();
  }
}
