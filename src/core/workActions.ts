/**
 * What someone asked to be done to a worker or a work item (#252), written
 * **before** it is done. A request carries an id; the same id again answers
 * with what happened the first time and runs nothing.
 *
 * A request still `requested` when the daemon starts was cut off: whether it
 * took effect is unknown, so it is never run again. Ids and words only, never
 * the text of a message.
 */
import { randomUUID } from 'node:crypto';
import type { KeyValueStorage } from './keyValueStorage';
import { stableId } from '../shared/stableId';
import type { WorkerActionResult } from '../shared/workSteering';

export const WORK_ACTIONS_KEY = 'agentWrangler.workActions';
export const MAX_WORK_ACTIONS = 500;

export type WorkActionKind = 'send' | 'stop' | 'done' | 'cancel' | 'retry' | 'update';

export interface WorkAction {
  id: string;
  kind: WorkActionKind;
  /** `user`, or `agent:<id>`. */
  by: string;
  at: number;
  workId?: string;
  workerId?: string;
  childId?: string;
  /** A digest of what was asked, so one id cannot stand for two different requests. */
  digest: string;
  state: 'requested' | 'finished' | 'unknown';
  result?: WorkerActionResult;
}

export interface WorkActionRequest {
  requestId?: string;
  kind: WorkActionKind;
  by: string;
  workId?: string;
  workerId?: string;
  childId?: string;
  /** Anything else that makes two requests different (the message, the options). Stored only as a digest. */
  payload?: string;
}

export const AMBIGUOUS_ACTION =
  'The daemon stopped while this was being done, so it may or may not have happened. It was not run again: look at the worker, then ask again if it is still wanted.';

export class WorkActionStore {
  /** Requests being run by this process, so a resend joins one instead of calling it interrupted. */
  private running = new Map<string, Promise<WorkerActionResult>>();

  constructor(
    private storage: KeyValueStorage,
    private now: () => number = Date.now,
  ) {
    const all = this.read();
    if (all.some((a) => a.state === 'requested')) this.save(all.map((a) => (a.state === 'requested' ? { ...a, state: 'unknown' as const } : a)));
  }

  private read(): WorkAction[] {
    const raw = this.storage.get<unknown>(WORK_ACTIONS_KEY, []);
    return Array.isArray(raw) ? raw.filter((a): a is WorkAction => !!a && typeof a.id === 'string' && typeof a.digest === 'string') : [];
  }

  private save(all: WorkAction[]): void {
    void this.storage.update(WORK_ACTIONS_KEY, all.slice(-MAX_WORK_ACTIONS));
  }

  list(filter: { workId?: string } = {}): WorkAction[] {
    return this.read().filter((a) => filter.workId === undefined || a.workId === filter.workId);
  }

  private set(id: string, patch: Partial<WorkAction>): void {
    this.save(this.read().map((a) => (a.id === id ? { ...a, ...patch } : a)));
  }

  /** Record the request, then run it. A known id runs nothing. A run that throws stays ambiguous. */
  run(request: WorkActionRequest, act: () => Promise<WorkerActionResult>): Promise<WorkerActionResult> {
    const id = request.requestId ?? randomUUID();
    const digest = stableId('t', request.kind, request.by, request.workId ?? '', request.workerId ?? '', request.childId ?? '', request.payload ?? '');
    const held = this.read().find((a) => a.id === id);
    if (held) {
      if (held.digest !== digest) return Promise.resolve({ outcome: 'refused', message: 'That request id was already used for something else.' });
      const running = this.running.get(id);
      if (running) return running;
      if (held.state === 'finished' && held.result) return Promise.resolve(held.result);
      return Promise.resolve({ outcome: 'unknown', message: AMBIGUOUS_ACTION });
    }
    const { requestId: _requestId, payload: _payload, ...fields } = request;
    this.save([...this.read(), { ...fields, id, digest, at: this.now(), state: 'requested' }]);
    const done = (async () => {
      try {
        const result = await act();
        this.set(id, { state: 'finished', result });
        return result;
      } catch (error) {
        this.set(id, { state: 'unknown' });
        throw error;
      } finally {
        this.running.delete(id);
      }
    })();
    this.running.set(id, done);
    return done;
  }
}
