/**
 * Child-worker lifecycle capture (#243): the live session of each worker is
 * listened to, and what it says becomes work events; what was said while nobody
 * listened is read from its transcript or rollout. No polling, and one
 * listener per live worker session, dropped with it.
 *
 * Nothing here claims an assignment is done. A finished turn is `idle`; only the
 * worker's own `aw work report` makes it `reported`, once its turn ends, and
 * even that is a claim. A turn that ends without one goes to the journal with
 * the start of its final reply.
 */
import type { Disposable } from '../core/events';
import type { SessionExecutors } from '../core/session/sessionExecutors';
import type { SessionHandle, SessionLifecycle, SessionViewEvent } from '../core/session/sessionHandle';
import { MAX_TURN_REPLY, TURN_INTERRUPTED_KEY, type LoggedTurn, type TurnOutcome } from '../core/turnLog';
import { codexErrorOutcome } from '../codex/turnLog';
import { parseChildOrigin } from '../shared/childConversations';
import type { ConvBlock } from '../shared/conversation';
import type { WorkEventBody } from '../shared/workEvents';
import { BUSY_EXECUTIONS, type AskKind, type Worker } from '../shared/workItems';
import { isWorkerOrigin, type WorkService } from './workService';

export interface WorkCaptureDeps {
  work: WorkService;
  sessions: Pick<SessionExecutors, 'list'>;
  /** The turns in a worker's transcript or rollout, oldest first. */
  turns(worker: Worker, sessionId: string): Promise<LoggedTurn[]>;
  log: (line: string) => void;
}

interface Attached {
  workId: string;
  workerId: string;
  handle: SessionHandle;
  sub: Disposable;
  last: SessionLifecycle;
  /** The provider's turn-end payload, waiting to be read with the idle that came with it. */
  raw?: unknown;
  scheduled: boolean;
  /** A turn ended with background work running: it is not idle until that stops. */
  background: boolean;
  /** That turn's final reply, for when the background work stops. */
  reply?: string;
  /** Prompts seen waiting, by block id. */
  asks: Map<string, { requestId: string; kind: AskKind }>;
  /** Counts turns started, so a slow read cannot end a newer one. */
  turn: number;
}

const ASK_BLOCKS: ReadonlySet<string> = new Set(['permission', 'question', 'plan']);
/** Executions a turn end can end. A launch not yet given its prompt, and a limit, are not. */
const MID_TURN: ReadonlySet<Worker['execution']> = new Set(['running', 'blocked']);

/**
 * How a turn ended, from the provider's own turn-end payload: a Codex
 * `turn/completed` or a Claude SDK `result`.
 */
export function turnOutcome(provider: 'claude' | 'codex', raw: unknown, rateLimited = false): { outcome: TurnOutcome; turnId?: string } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
  if (provider === 'codex') {
    const turn = r.turn ?? {};
    const turnId = typeof turn.id === 'string' ? { turnId: turn.id as string } : {};
    if (turn.error || turn.status === 'failed') return { outcome: codexErrorOutcome(turn.error), ...turnId };
    return { outcome: turn.status === 'interrupted' || turn.status === 'cancelled' ? 'interrupted' : 'completed', ...turnId };
  }
  if (r.api_error_status === 429 && r.is_error === true) return { outcome: 'rate-limited' };
  const subtype = typeof r.subtype === 'string' ? r.subtype : 'success';
  // An interrupted turn also reports an error during execution, as does one that
  // broke: only an abort, or our own interrupt, makes it the former.
  if (String(r.terminal_reason ?? '').startsWith('aborted') || r[TURN_INTERRUPTED_KEY] === true) return { outcome: 'interrupted' };
  if (r.is_error !== true && subtype === 'success') return { outcome: 'completed' };
  return { outcome: rateLimited ? 'rate-limited' : 'failed' };
}

/** The start of the turn's final reply: the payload's own, else the last thing the model said since it was asked. */
function finalReply(handle: SessionHandle, raw: unknown): string | undefined {
  const result = (raw as { result?: unknown } | undefined)?.result;
  if (typeof result === 'string' && result.trim()) return result.trim().slice(0, MAX_TURN_REPLY);
  for (let i = handle.blocks.length - 1; i >= 0; i--) {
    const block = handle.blocks[i];
    if (block.kind === 'user') break;
    if (block.kind === 'assistant' && block.text.trim()) return block.text.trim().slice(0, MAX_TURN_REPLY);
  }
  return undefined;
}

export type WorkCapture = ReturnType<typeof createWorkCapture>;

export function createWorkCapture(deps: WorkCaptureDeps) {
  const work = deps.work;
  const attached = new Map<SessionHandle, Attached>();
  const pending = new Set<Promise<unknown>>();
  let ready = false;

  const track = (p: Promise<unknown>) => {
    const held = p.catch((err) => deps.log(`work capture: ${String(err)}`)).finally(() => pending.delete(held));
    pending.add(held);
  };

  const workerOf = (workId: string, workerId: string) => work.store.get(workId)?.workers.find((w) => w.workerId === workerId);

  const apply = (s: { workId: string }, body: WorkEventBody, opts: { sourceKey?: string; at?: number; via?: 'live' | 'log' } = {}) =>
    work.record(s.workId, body, { kind: 'daemon' }, { via: 'live', ...opts });

  const signal = (s: Attached, sig: 'turn-started' | 'turn-ended' | 'rate-limited' | 'failed', extra: { backgroundTasks?: number; watermark?: string; reply?: string } = {}, sourceKey?: string) =>
    apply(s, { type: 'execution', workerId: s.workerId, signal: sig, ...extra }, sourceKey !== undefined ? { sourceKey } : {});

  /** A resume, compaction or `/clear` gives Claude a new id; the worker stays. */
  const link = (s: Attached) => {
    const sessionId = s.handle.sessionId;
    if (sessionId && workerOf(s.workId, s.workerId)?.sessionId !== sessionId) apply(s, { type: 'session-linked', workerId: s.workerId, sessionId });
  };

  // ---- prompts ----

  const raise = (s: Attached, block: ConvBlock) => {
    if (!ASK_BLOCKS.has(block.kind) || !('requestId' in block) || !('state' in block) || block.state !== 'pending') return;
    const ask = { requestId: block.requestId as string, kind: block.kind as AskKind };
    s.asks.set(block.id, ask);
    apply(s, { type: 'ask-raised', workerId: s.workerId, requestId: ask.requestId, ask: ask.kind }, { sourceKey: ask.requestId });
  };

  const resolveAsk = (workId: string, workerId: string, requestId: string, ask: AskKind, outcome: 'answered' | 'withdrawn', via: 'live' | 'log' = 'live') =>
    apply({ workId }, { type: 'ask-resolved', workerId, requestId, ask, outcome }, { sourceKey: requestId, via });

  /** The turn is over: nothing it was asking is still waiting. `before`: only what was asked by then. */
  const withdrawAsks = (s: { workId: string; workerId: string }, before = Infinity, via: 'live' | 'log' = 'live') => {
    for (const d of work.store.get(s.workId)?.decisions ?? []) {
      if (d.workerId !== s.workerId || d.state !== 'open' || d.requestId === undefined || d.at > before) continue;
      resolveAsk(s.workId, s.workerId, d.requestId, d.kind as AskKind, 'withdrawn', via);
    }
  };

  // ---- the transcript or rollout ----

  /**
   * Apply what the file shows that the record does not have. Source times, so
   * old news changes nothing. True when its newest turn has no end.
   */
  const catchUp = async (workId: string, workerId: string, sessionId: string | undefined, live?: SessionHandle): Promise<boolean> => {
    const worker = workerOf(workId, workerId);
    if (!worker || !sessionId) return false;
    const turns = await deps.turns(worker, sessionId);
    const now = workerOf(workId, workerId);
    if (!now) return false;
    const seen = now.watermark === undefined ? -1 : turns.findIndex((t) => t.id === now.watermark);
    for (const turn of turns.slice(seen + 1)) {
      const held = workerOf(workId, workerId)!;
      if (turn.startedAt !== undefined && turn.startedAt > held.executionAt) {
        apply({ workId }, { type: 'execution', workerId, signal: 'turn-started' }, { sourceKey: `start:${turn.id}`, at: turn.startedAt, via: 'log' });
      }
      if (turn.endedAt === undefined || turn.outcome === undefined) continue;
      if (turn.endedAt < workerOf(workId, workerId)!.executionAt) continue;
      const sig = turn.outcome === 'failed' ? 'failed' : turn.outcome === 'rate-limited' ? 'rate-limited' : 'turn-ended';
      // Idle is not done while this session's background work runs.
      const background = sig === 'turn-ended' ? (live?.backgroundTasks ?? 0) : 0;
      const reply = sig === 'turn-ended' && turn.reply ? { reply: turn.reply } : {};
      apply({ workId }, { type: 'execution', workerId, signal: sig, watermark: turn.id, ...reply, ...(background > 0 ? { backgroundTasks: background } : {}) }, { sourceKey: `turn:${turn.id}`, at: turn.endedAt, via: 'log' });
      withdrawAsks({ workId, workerId }, turn.endedAt, 'log');
    }
    const last = turns[turns.length - 1];
    return last !== undefined && last.endedAt === undefined;
  };

  // ---- a live session ----

  /** The turn is over, or the session says it is idle: read both once the callbacks of this moment are in. */
  const finishSoon = (s: Attached) => {
    if (s.scheduled) return;
    s.scheduled = true;
    track(
      Promise.resolve().then(async () => {
        s.scheduled = false;
        const raw = s.raw;
        s.raw = undefined;
        if (attached.get(s.handle) !== s || s.handle.lifecycle !== 'idle') return;
        let w = workerOf(s.workId, s.workerId);
        if (!w || !BUSY_EXECUTIONS.has(w.execution)) return;
        const turn = s.turn;
        // No payload (an interrupt that never answered, a rejoin): the file may say how it went.
        // A session that is merely up, or idle under a limit, has ended no turn.
        if (raw === undefined) {
          if (!MID_TURN.has(w.execution)) return;
          await catchUp(s.workId, s.workerId, s.handle.sessionId, s.handle);
          w = workerOf(s.workId, s.workerId);
          if (s.turn !== turn || s.handle.lifecycle !== 'idle' || !w || !MID_TURN.has(w.execution)) return;
        }
        const { outcome, turnId } = raw === undefined ? { outcome: 'completed' as const, turnId: undefined } : turnOutcome(s.handle.provider, raw, s.handle.rateLimit !== undefined);
        withdrawAsks(s);
        const key = turnId !== undefined ? `turn:${turnId}` : undefined;
        const mark = turnId !== undefined ? { watermark: turnId } : {};
        if (outcome === 'failed') signal(s, 'failed', mark, key);
        else if (outcome === 'rate-limited') signal(s, 'rate-limited', mark, key);
        else {
          const backgroundTasks = s.handle.backgroundTasks ?? 0;
          s.background = backgroundTasks > 0;
          s.reply = finalReply(s.handle, raw);
          // Still `running`: nothing to write.
          if (backgroundTasks > 0) return;
          signal(s, 'turn-ended', { ...mark, ...(s.reply ? { reply: s.reply } : {}) }, key);
        }
      }),
    );
  };

  /** Background work that ended without starting another turn: now it is idle. */
  const settleBackground = (s: Attached) => {
    if (!s.background || s.handle.lifecycle !== 'idle' || (s.handle.backgroundTasks ?? 0) > 0) return;
    s.background = false;
    if (workerOf(s.workId, s.workerId)?.execution === 'running') signal(s, 'turn-ended', s.reply ? { reply: s.reply } : {});
  };

  const started = (s: Attached, from: SessionLifecycle) => {
    const w = workerOf(s.workId, s.workerId);
    if (!w) return;
    s.turn++;
    const resumedWaiting = s.background;
    s.background = false;
    s.reply = undefined;
    // Already on record; or a reconnect to the turn that reported.
    if (MID_TURN.has(w.execution) && !resumedWaiting) return;
    if (from !== 'idle' && w.execution === 'reported') return;
    signal(s, 'turn-started');
  };

  const lifecycle = (s: Attached, next: SessionLifecycle) => {
    const from = s.last;
    s.last = next;
    const w = workerOf(s.workId, s.workerId);
    if (!w) return;
    if (next === 'unreachable') {
      // The link, not the worker.
      if (w.certainty !== 'unknown') apply(s, { type: 'certainty', workerId: s.workerId, certainty: 'unknown' });
      return;
    }
    if ((next === 'running' || next === 'idle') && w.certainty === 'unknown') apply(s, { type: 'certainty', workerId: s.workerId, certainty: 'exact' });
    if (next === 'running' && from !== 'running') started(s, from);
    else if (next === 'idle' && from !== 'idle') finishSoon(s);
    // While it was being ended, an error on the way out is the ending, not the work failing.
    else if (next === 'error' && from !== 'ending' && BUSY_EXECUTIONS.has(w.execution)) signal(s, 'failed');
    // A clean exit mid-turn is not a failure, and not a finished turn: unknown.
    else if ((next === 'ended' || next === 'error') && BUSY_EXECUTIONS.has(w.execution) && w.certainty !== 'unknown') apply(s, { type: 'certainty', workerId: s.workerId, certainty: 'unknown' });
  };

  const onEvent = (s: Attached, event: SessionViewEvent) => {
    switch (event.type) {
      case 'lifecycle':
        lifecycle(s, event.lifecycle);
        break;
      case 'turnEnd':
        // With another turn queued the session is still running: that one's end will say.
        if (s.handle.lifecycle !== 'running') {
          s.raw = event.raw;
          finishSoon(s);
        }
        break;
      case 'append':
        for (const block of event.blocks) raise(s, block);
        break;
      case 'patch': {
        const ask = s.asks.get(event.patch.id);
        const state = (event.patch.block as { state?: string }).state;
        if (ask && state && state !== 'pending') {
          s.asks.delete(event.patch.id);
          resolveAsk(s.workId, s.workerId, ask.requestId, ask.kind, state === 'expired' ? 'withdrawn' : 'answered');
        }
        break;
      }
    }
    settleBackground(s);
  };

  /** Make the record agree with what the session shows now, after what was missed has been read. */
  const reflect = (s: Attached, open: boolean) => {
    if (attached.get(s.handle) !== s) return;
    const w = workerOf(s.workId, s.workerId);
    if (!w) return;
    const now = s.handle.lifecycle;
    // Idle, yet the file shows its last turn never ended: it died under that turn
    // (a restart). Not a finished turn, and not a failure: unknown.
    if (now === 'idle' && open && MID_TURN.has(w.execution)) {
      withdrawAsks(s);
      if (w.certainty !== 'unknown') apply(s, { type: 'certainty', workerId: s.workerId, certainty: 'unknown' });
      return;
    }
    if ((now === 'running' || now === 'idle') && w.certainty === 'unknown') apply(s, { type: 'certainty', workerId: s.workerId, certainty: 'exact' });
    if (now === 'running') {
      if (!MID_TURN.has(w.execution) && w.execution !== 'reported') signal(s, 'turn-started');
    } else if (now === 'idle') {
      // A `launching` worker has not been given its prompt yet.
      if (!MID_TURN.has(w.execution)) return;
      withdrawAsks(s);
      if ((s.handle.backgroundTasks ?? 0) > 0) s.background = true;
      else signal(s, 'turn-ended');
    } else if (now === 'unreachable') lifecycle(s, now);
  };

  const attach = (handle: SessionHandle, workId: string, workerId: string) => {
    const snapshot = handle.snapshot();
    const s: Attached = { workId, workerId, handle, sub: { dispose: () => undefined }, last: handle.lifecycle, scheduled: false, background: false, asks: new Map(), turn: 0 };
    attached.set(handle, s);
    s.sub = handle.subscribe(snapshot.seq, (event) => onEvent(s, event));
    // Kept on the record: after a restart it says which file to read.
    link(s);
    for (const block of handle.blocks) raise(s, block);
    const at = s.turn;
    track(
      catchUp(workId, workerId, handle.sessionId, handle).then((open) => {
        // A turn that started meanwhile has said so itself.
        if (s.turn === at) reflect(s, open);
      }),
    );
  };

  const detach = (s: Attached) => {
    s.sub.dispose();
    attached.delete(s.handle);
  };

  /** Listen to every worker that has a live session, and to no other. */
  const sync = (): void => {
    const live = new Set(deps.sessions.list());
    for (const s of [...attached.values()]) {
      if (!live.has(s.handle)) {
        // Dropped without a last word (released, detached).
        const w = workerOf(s.workId, s.workerId);
        if (w && BUSY_EXECUTIONS.has(w.execution) && (s.handle.lifecycle === 'ended' || s.handle.lifecycle === 'error')) lifecycle(s, s.handle.lifecycle);
        detach(s);
      } else {
        link(s);
        settleBackground(s);
      }
    }
    for (const handle of live) {
      if (attached.has(handle) || handle.lifecycle === 'ended' || handle.lifecycle === 'error') continue;
      const origin = parseChildOrigin(handle.origin);
      if (!origin) continue;
      const found = work.store.findWorker((w, item) => item.closeout.status === 'open' && w.provider === handle.provider && isWorkerOrigin(origin, w));
      if (found) attach(handle, found.item.id, found.worker.workerId);
    }
  };

  const settled = async (): Promise<void> => {
    while (pending.size > 0) await Promise.all([...pending]);
  };

  return {
    sync,
    settled,

    /** Whether the row must not be read for this worker's turns: its session says them itself, or startup is not over. */
    defers(live: SessionHandle | undefined): boolean {
      return !ready || (live !== undefined && attached.has(live));
    },

    /** After a restart: read what every open worker did while nobody listened. */
    async reconcile(): Promise<void> {
      try {
        sync();
        await settled();
        for (const item of work.store.list) {
          if (item.closeout.status !== 'open') continue;
          for (const w of item.workers) {
            if ([...attached.values()].some((s) => s.workerId === w.workerId)) continue;
            const session = work.sessionFor(w);
            await catchUp(item.id, w.workerId, session?.sessionId ?? w.sessionId).catch((err) => deps.log(`work capture: ${String(err)}`));
          }
        }
      } finally {
        ready = true;
      }
    },

    /** For tests and shutdown. */
    listening: () => attached.size,
    dispose(): void {
      for (const s of [...attached.values()]) detach(s);
    },
  };
}
