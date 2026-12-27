/**
 * Tells a durable agent what its workers did, and starts its follow-up (#247;
 * `docs/plans/project-workspaces.md` §7a).
 *
 * The journal (#243) says what is waiting. This decides when the agent's current
 * conversation can take it, writes the dispatch down, sends one bounded
 * message, and looks for it in the transcript. Nothing polls and no model runs
 * to decide anything: it moves on events, and on one timer set for the next
 * moment a wait can end.
 *
 * A person comes first: it waits for their turn, their open prompts and queued
 * messages, and a short quiet after. A message that may have arrived is never
 * sent again without proof that it did not, or the user asking.
 */
import { randomUUID } from 'node:crypto';
import { Emitter, type Disposable } from '../core/events';
import type { DispatchStore, WakeDispatch, WakeState } from '../core/dispatchStore';
import type { SessionExecutors } from '../core/session/sessionExecutors';
import type { SessionHandle, SessionViewEvent } from '../core/session/sessionHandle';
import type { WorkJournal, JournalEntry } from '../core/workJournal';
import {
  ASK_GRACE_MS,
  BATCH_MAX_MS,
  BATCH_QUIET_MS,
  isWakeMessage,
  MAX_BATCH_EVENTS,
  MAX_WAKE_AGE_MS,
  MAX_WAKE_ATTEMPTS,
  MAX_WAKE_CHAIN,
  MAX_WAKES_PER_DAY,
  MAX_WAKES_PER_HOUR,
  MAX_WAKES_PER_HOUR_ALL,
  MID_TURN_REPORT_MS,
  RECEIPT_GRACE_MS,
  RETRY_BACKOFF_MS,
  USER_QUIET_MS,
  WAKE_COOLDOWN_MS,
  wakeMessage,
  type WakeHold,
  type WakeOp,
  type WakeView,
} from '../shared/agentWake';
import { dispatchTarget, nextDispatchState, type DispatchSignal } from '../shared/dispatch';
import { sessionKeyOf, type DurableAgent } from '../shared/durableAgents';
import type { AgentSession } from '../shared/model';
import { BUSY_EXECUTIONS, type WorkItem } from '../shared/workItems';
import type { ResumeResult } from './headlessResume';
import type { Receipt } from './wakeReceipts';

export interface AgentWakeDeps {
  store: DispatchStore;
  /** The dispatch file is unreadable and could not be replaced: send nothing. */
  unusable?: boolean;
  /** Why automatic work may not start now (#249): fleet paused, or plan usage over the agent's limit. */
  admission(agentId: string, provider: 'claude' | 'codex'): string | undefined;
  journal: Pick<WorkJournal, 'pending' | 'ack' | 'onDidChange'>;
  agents: { get(id: string): DurableAgent | undefined; list: readonly DurableAgent[]; onDidChange(listener: () => void): Disposable };
  work: { get(id: string): WorkItem | undefined };
  sessions: Pick<SessionExecutors, 'get' | 'list' | 'onDidChange'>;
  row(key: string): AgentSession | undefined;
  /** Rows changed: a session open elsewhere may have closed. */
  onRows(listener: () => void): Disposable;
  /** A takeover or resume of this session is already under way. */
  adopting(key: string): boolean;
  /** Resume it headless, holding the same lock a person's send takes. */
  resume(ref: { provider: 'claude' | 'codex'; sessionId: string }): Promise<ResumeResult>;
  /** What the transcript or rollout says about a message. Undefined: it could not be read. */
  receipt(ref: { provider: 'claude' | 'codex'; sessionId: string }, messageId: string): Promise<Receipt | undefined>;
  /** Whether any process could still be holding a message for this Claude session. */
  claudeMayHold(sessionId: string): Promise<boolean>;
  /** Authorise and audit one send as the daemon. */
  admit(key: string): boolean;
  log(line: string): void;
  now?: () => number;
}

interface Watch {
  handle: SessionHandle;
  agentId: string;
  sub: Disposable;
  /** When it last became idle, for the user's quiet period. */
  idleAt?: number;
}

interface Waiting {
  hold?: WakeHold;
  detail?: string;
  /** When the wait can end on its own. */
  until?: number;
}

const HOUR = 60 * 60_000;
/** Between two looks at a conversation that is not running here. */
const RESUME_CHECK_MS = 30_000;
/** Between two looks while a pause or a usage limit holds it. */
const ADMISSION_CHECK_MS = 60_000;
/**
 * Between two reads of a transcript while nothing about its session has changed.
 * It is read in full, so a long turn or an old unconfirmed send is not reread on
 * every row tick.
 */
const RECHECK_MS: Partial<Record<WakeDispatch['state'], number>> = { accepted: 5_000, received: 10_000, unknown: 60_000 };
/** Session and row changes come in bursts. */
const DEBOUNCE_MS = 500;
/** A transcript is written a moment after its turn ends. */
const FLUSH_MS = 3_000;

export type AgentWake = ReturnType<typeof createAgentWake>;

export function createAgentWake(deps: AgentWakeDeps) {
  const now = deps.now ?? Date.now;
  const store = deps.store;
  const emitter = new Emitter<void>();
  const watches = new Map<SessionHandle, Watch>();
  /** Why each agent is waiting, as last worked out. */
  const waits = new Map<string, Waiting>();
  const resumeFailures = new Map<string, { count: number; until: number; detail?: string }>();
  const lastResumeCheck = new Map<string, number>();
  const lastRead = new Map<string, { as: string; at: number }>();
  const subs: Disposable[] = [];
  let debounce: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> | undefined;
  let again = false;
  let started = false;
  let disposed = false;
  let shown = '';

  // ---- reading ----

  const itemOf = (e: JournalEntry) => deps.work.get(e.workId);

  /** The agent's waiting entries that are in no dispatch, with closed work acknowledged on the way. */
  function untold(agentId: string, state: WakeState): JournalEntry[] {
    const carried = new Set(state.dispatches.filter((d) => d.state !== 'dropped' && d.state !== 'pending').flatMap((d) => d.eventIds));
    return deps.journal.pending({ ownerAgentId: agentId }).filter((e) => !carried.has(e.id) && itemOf(e)?.closeout.status !== 'closed');
  }

  /** Why this agent's follow-up is switched off, if it is. */
  const offBy = (agentId: string, state: WakeState): 'off' | 'settings-lost' | undefined => {
    if (deps.unusable) return 'settings-lost';
    if (state.off.includes(agentId)) return 'off';
    const agent = deps.agents.get(agentId);
    return state.lostAt !== undefined && !state.released.includes(agentId) && (agent?.createdAt ?? 0) <= state.lostAt ? 'settings-lost' : undefined;
  };

  const viewOf = (agentId: string, state: WakeState = store.read()): WakeView => {
    const unconfirmed = state.dispatches.filter((d) => d.agentId === agentId && d.state === 'unknown').reduce((n, d) => n + d.eventIds.length, 0);
    const waiting = untold(agentId, state).length;
    const held = waits.get(agentId);
    const off = offBy(agentId, state);
    const enabled = !off;
    const hold = off ?? held?.hold;
    return { enabled, waiting, unconfirmed, ...(waiting && hold ? { hold } : {}), ...(waiting && held?.detail && enabled ? { detail: held.detail } : {}) };
  };

  /** Pause all and usage limits hold a wake as they hold any automatic start. */
  const refusedNow = (agentId: string, provider: 'claude' | 'codex'): Waiting | undefined => {
    const why = deps.admission(agentId, provider);
    return why ? { hold: 'admission', detail: why, until: now() + ADMISSION_CHECK_MS } : undefined;
  };

  function announce(): void {
    const state = store.read();
    const next = JSON.stringify(deps.agents.list.map((a) => viewOf(a.id, state)));
    if (next === shown) return;
    shown = next;
    emitter.fire();
  }

  // ---- dispatches ----

  /** Move one dispatch, if the contract allows that signal from where it is. */
  function signal(id: string, sig: DispatchSignal, extra: Partial<WakeDispatch> = {}): boolean {
    let moved = false;
    store.update((s) => {
      const d = s.dispatches.find((x) => x.id === id);
      const next = d && nextDispatchState(d.state, sig);
      if (!d || !next) return;
      Object.assign(d, extra, { state: next, updatedAt: now() });
      moved = true;
    });
    return moved;
  }

  /** Where a sent message might be: where it went, and the id that conversation goes by now. */
  function placesOf(d: WakeDispatch): { provider: 'claude' | 'codex'; sessionId: string }[] {
    const agent = deps.agents.get(d.agentId);
    const out = d.target ? [d.target] : [];
    const refs = agent ? [...(agent.current ? [agent.current] : []), ...agent.history] : [];
    for (const r of refs) {
      // A resumed Claude conversation can take a new id, linked after the one it was sent to.
      if (d.target && r.provider === d.target.provider && r.sessionId !== d.target.sessionId && r.linkedAt >= (d.ownerLinkedAt ?? Infinity)) out.push(r);
    }
    return out;
  }

  const liveHandle = (ref: { sessionId: string } | undefined): SessionHandle | undefined => {
    const h = ref && deps.sessions.get(ref.sessionId);
    return h && h.lifecycle !== 'ended' && h.lifecycle !== 'error' ? h : undefined;
  };

  async function reconcileOne(d: WakeDispatch): Promise<void> {
    if (!d.target) return;
    const running = placesOf(d).map(liveHandle).find((h) => h !== undefined);
    const as = `${d.state}:${running ? `${running.lifecycle}:${running.composer.busy}` : 'none'}`;
    const read = lastRead.get(d.id);
    if (read && read.as === as && now() - read.at < (RECHECK_MS[d.state] ?? 0)) return;
    lastRead.set(d.id, { as, at: now() });
    let receipt: Receipt | undefined;
    let unread = false;
    for (const place of placesOf(d)) {
      const r = await deps.receipt(place, d.messageId);
      if (!r) unread = true;
      else if (r.received) {
        receipt = r;
        break;
      }
    }
    const handle = placesOf(d).map(liveHandle).find((h) => h !== undefined);
    const quiet = !handle || (handle.lifecycle === 'idle' && !handle.composer.busy);
    if (receipt) {
      if (signal(d.id, 'seen-in-transcript')) {
        // In the conversation: it is not told again, whatever the turn does with it.
        deps.journal.ack(d.eventIds);
        deps.log(`agent wake: dispatch ${d.id} received by agent ${d.agentId}`);
      }
      // A turn that left no end behind is over once its session is quiet.
      if (receipt.ended || (quiet && now() - d.updatedAt >= RECEIPT_GRACE_MS)) {
        if (signal(d.id, 'turn-ended', receipt.outcome ? { outcome: receipt.outcome } : {})) {
          deps.log(`agent wake: dispatch ${d.id} consumed (${receipt.outcome ?? 'outcome unknown'}); events ${d.eventIds.join(',')}`);
        }
      }
      return;
    }
    if (d.state === 'received') {
      if (quiet && now() - d.updatedAt >= RECEIPT_GRACE_MS) signal(d.id, 'turn-ended');
      return;
    }
    // Held by Codex to run later: handed over, not lost.
    const held = d.target.provider === 'codex' ? await handle?.heldMessages?.() : undefined;
    if (held?.some((m) => m.includes(d.messageId))) return;
    // Codex gives no proof of absence: its server can hold a message nobody can see (#258).
    if (d.target.provider === 'claude' && !unread && !handle && !(await mayHold(d))) {
      if (signal(d.id, 'proven-absent')) deps.log(`agent wake: dispatch ${d.id} never arrived (its process is gone); it can be sent again`);
      return;
    }
    if (d.state === 'accepted' && quiet && now() - d.updatedAt >= RECEIPT_GRACE_MS) {
      if (signal(d.id, 'send-ambiguous')) deps.log(`agent wake: dispatch ${d.id} is unconfirmed; it will not be resent on its own`);
    }
  }

  async function mayHold(d: WakeDispatch): Promise<boolean> {
    for (const place of placesOf(d)) if (await deps.claudeMayHold(place.sessionId)) return true;
    return false;
  }

  // ---- deciding ----

  /** Which of the untold entries may be sent now, or when to look again. */
  function batch(entries: JournalEntry[], baselineAt: number): { send: JournalEntry[] } | Waiting {
    const t = now();
    let until: number | undefined;
    let hold: WakeHold = 'batching';
    const soonest = (at: number, why: WakeHold) => {
      if (until === undefined || at < until) [until, hold] = [at, why];
    };
    const ready: JournalEntry[] = [];
    const triggers: JournalEntry[] = [];
    for (const e of entries) {
      const worker = itemOf(e)?.workers.find((w) => w.workerId === e.workerId);
      if (e.kind === 'report' && worker && BUSY_EXECUTIONS.has(worker.execution) && t - e.at < MID_TURN_REPORT_MS) {
        soonest(e.at + MID_TURN_REPORT_MS, 'worker-busy');
        continue;
      }
      if (e.kind === 'ask' && t - e.at < ASK_GRACE_MS) {
        soonest(e.at + ASK_GRACE_MS, 'batching');
        continue;
      }
      ready.push(e);
      // A limit is nothing the agent can act on: it goes along with other news.
      if (e.kind !== 'rate-limit' && e.at > baselineAt && t - e.at <= MAX_WAKE_AGE_MS) triggers.push(e);
    }
    if (triggers.length === 0) {
      if (until !== undefined) return { hold, until };
      return entries.every((e) => e.at <= baselineAt) ? { hold: 'from-before' } : {};
    }
    const newest = Math.max(...triggers.map((e) => e.at));
    const oldest = Math.min(...triggers.map((e) => e.at));
    const at = Math.min(newest + BATCH_QUIET_MS, oldest + BATCH_MAX_MS);
    if (t < at) return { hold: 'batching', until: at };
    const chosen = [...new Set([...triggers.slice(0, MAX_BATCH_EVENTS), ...ready])].slice(0, MAX_BATCH_EVENTS);
    return { send: chosen.sort((a, b) => a.seq - b.seq) };
  }

  function bounds(agentId: string, state: WakeState): Waiting | undefined {
    const t = now();
    if ((state.chain[agentId] ?? 0) >= MAX_WAKE_CHAIN) return { hold: 'chain-cap' };
    const mine = state.wakes.filter((w) => w.agentId === agentId && w.at > t - 24 * HOUR).map((w) => w.at).sort((a, b) => a - b);
    const last = mine[mine.length - 1];
    if (last !== undefined && t < last + WAKE_COOLDOWN_MS) return { hold: 'cooldown', until: last + WAKE_COOLDOWN_MS };
    const full = (times: number[], max: number, window: number): number | undefined => {
      const inWindow = times.filter((at) => at > t - window);
      return inWindow.length >= max ? inWindow[inWindow.length - max] + window : undefined;
    };
    const all = state.wakes.map((w) => w.at).sort((a, b) => a - b);
    const free = Math.max(full(mine, MAX_WAKES_PER_HOUR, HOUR) ?? 0, full(mine, MAX_WAKES_PER_DAY, 24 * HOUR) ?? 0, full(all, MAX_WAKES_PER_HOUR_ALL, HOUR) ?? 0);
    return free ? { hold: 'rate-cap', until: free } : undefined;
  }

  /** Why a running conversation cannot take a message this instant. */
  function liveHold(handle: SessionHandle, key: string): Waiting | undefined {
    const row = deps.row(key);
    if (handle.lifecycle === 'unreachable' || handle.lifecycle === 'connecting') return { hold: 'host-unreachable' };
    if (!handle.canSend) return { hold: 'read-only' };
    // Before "busy": a turn stopped on a prompt is waiting for the user, not working.
    if (handle.pendingQuestion || handle.pendingPlan || handle.blocks.some((b) => b.kind === 'permission' && b.state === 'pending') || row?.status === 'blocked') return { hold: 'asking' };
    // A conversation resumed and never sent anything says `starting` until its first message.
    if ((!handle.awaitingFirstMessage && handle.lifecycle !== 'idle') || handle.composer.busy) return { hold: 'busy' };
    if (handle.composer.queued) return { hold: 'queued' };
    if (handle.rateLimit) return { hold: 'rate-limited' };
    if (row?.paused) return { hold: 'paused' };
    const idleAt = watches.get(handle)?.idleAt;
    if (idleAt !== undefined && now() < idleAt + USER_QUIET_MS) return { hold: 'quiet', until: idleAt + USER_QUIET_MS };
    return undefined;
  }

  /** Tell one agent what is waiting, or say why not. */
  async function consider(agentId: string): Promise<Waiting | undefined> {
    const state = store.read();
    const agent = deps.agents.get(agentId);
    const target = dispatchTarget(agent);
    const mine = state.dispatches.filter((d) => d.agentId === agentId);
    if ('drop' in target) {
      for (const d of mine) signal(d.id, 'drop');
      return undefined;
    }
    const entries = untold(agentId, state);
    if (entries.length === 0) {
      // What a refused send carried has since been dealt with.
      for (const d of mine) if (d.state === 'pending') signal(d.id, 'drop');
      return undefined;
    }
    const off = offBy(agentId, state);
    if (off) return { hold: off };
    if ('hold' in target) return { hold: target.hold };
    if (mine.some((d) => d.state === 'sending' || d.state === 'accepted')) return { hold: 'busy' };
    const refused = mine.find((d) => d.state === 'pending');
    if (refused && refused.attempts >= MAX_WAKE_ATTEMPTS) return { hold: 'send-failed' };
    if (refused && refused.attempts > 0) {
      const at = refused.updatedAt + RETRY_BACKOFF_MS * 2 ** (refused.attempts - 1);
      if (now() < at) return { hold: 'send-failed', until: at };
    }
    const chosen = batch(entries, state.baselineAt ?? now());
    if (!('send' in chosen)) return chosen.hold ? chosen : undefined;
    const bounded = bounds(agentId, state);
    if (bounded) return bounded;

    const ref = target.ref;
    const key = sessionKeyOf(ref);
    if (deps.adopting(key)) return { hold: 'busy' };
    // Before anything is resumed, and again before the send.
    const refusal = refusedNow(agentId, ref.provider);
    if (refusal) return refusal;
    const linkedAt = agent!.current!.linkedAt;
    let handle = liveHandle(ref);
    let resumed = false;
    if (handle) {
      const why = liveHold(handle, key);
      if (why) return why;
    } else {
      const failed = resumeFailures.get(agentId);
      if (failed && (failed.count >= MAX_WAKE_ATTEMPTS || now() < failed.until)) {
        return { hold: 'resume-failed', detail: failed.detail, ...(failed.count < MAX_WAKE_ATTEMPTS ? { until: failed.until } : {}) };
      }
      const checked = lastResumeCheck.get(agentId);
      if (checked !== undefined && now() < checked + RESUME_CHECK_MS) return { ...waits.get(agentId), until: checked + RESUME_CHECK_MS };
      lastResumeCheck.set(agentId, now());
      // Authorised inside, at the point something is actually started.
      const result = await deps.resume(ref);
      if ('hold' in result) {
        if (result.hold === 'resume-failed') {
          const count = (failed?.count ?? 0) + 1;
          const until = now() + RETRY_BACKOFF_MS * 2 ** (count - 1);
          resumeFailures.set(agentId, { count, until, detail: result.detail });
          return { hold: result.hold, detail: result.detail, ...(count < MAX_WAKE_ATTEMPTS ? { until } : {}) };
        }
        return { hold: result.hold };
      }
      resumeFailures.delete(agentId);
      handle = result.handle;
      resumed = true;
      watch(handle, agentId);
    }

    // Codex can be holding messages this pane has not counted yet (#258).
    if (handle.heldMessages) {
      const held = await handle.heldMessages();
      if (!held || held.length > 0) return { hold: 'queued', until: now() + RECEIPT_GRACE_MS };
    }

    // Everything above may have waited: check again, then send with no gap.
    const fresh = deps.agents.get(agentId);
    const still = dispatchTarget(fresh);
    if (!('ref' in still) || offBy(agentId, store.read())) return { hold: 'busy', until: now() + DEBOUNCE_MS };
    const moved = still.ref.sessionId !== ref.sessionId || fresh!.current!.linkedAt !== linkedAt;
    // A resume may have linked a new id for the same conversation; anything else moved the agent on.
    if (moved && !(resumed && handle.sessionId === still.ref.sessionId)) return { hold: 'busy', until: now() + DEBOUNCE_MS };
    const why = liveHold(handle, sessionKeyOf(still.ref)) ?? refusedNow(agentId, still.ref.provider);
    if (why) return why;
    if (!deps.admit(sessionKeyOf(still.ref))) return { hold: 'not-permitted' };
    const current = untold(agentId, store.read());
    const events = chosen.send.filter((e) => current.some((c) => c.id === e.id));
    if (events.length === 0) return { until: now() + DEBOUNCE_MS };
    const items = [...new Set(events.map((e) => e.workId))].map((id) => deps.work.get(id)).filter((i): i is WorkItem => i !== undefined);
    const text = wakeMessage(events, items, `--worker-text-${randomUUID().slice(0, 8)}--`);

    const id = refused?.id ?? randomUUID();
    const messageId = refused?.messageId ?? randomUUID();
    const carry = {
      eventIds: events.map((e) => e.id),
      workIds: items.map((i) => i.id),
      target: { provider: still.ref.provider, sessionId: still.ref.sessionId },
      ownerLinkedAt: fresh!.current!.linkedAt,
    };
    // Written before the send: a crash from here on leaves `sending`, which is never resent on a guess.
    store.update((s) => {
      const held = s.dispatches.find((d) => d.id === id);
      if (held) Object.assign(held, carry, { state: 'sending', attempts: held.attempts + 1, updatedAt: now() });
      else s.dispatches.push({ id, agentId, messageId, ...carry, state: 'sending', attempts: 1, createdAt: now(), updatedAt: now() });
    });
    let outcome: DispatchSignal;
    try {
      const sent = await handle.send(text, [], { clientMessageId: messageId });
      outcome = sent === 'applied' ? 'send-applied' : sent === 'gone' ? 'send-ambiguous' : 'send-refused';
    } catch (error) {
      deps.log(`agent wake: dispatch ${id} send failed: ${String(error)}`);
      outcome = 'send-ambiguous';
    }
    signal(id, outcome);
    if (outcome !== 'send-refused') {
      store.update((s) => {
        s.wakes.push({ agentId, at: now() });
        s.chain[agentId] = (s.chain[agentId] ?? 0) + 1;
      });
    }
    deps.log(`agent wake: dispatch ${id} to agent ${agentId}: ${outcome}, ${events.length} event(s) ${events.map((e) => e.id).join(',')}`);
    return { until: now() + FLUSH_MS };
  }

  // ---- running ----

  async function pass(): Promise<void> {
    for (const d of store.read().dispatches) {
      if (d.state === 'sending' || d.state === 'accepted' || d.state === 'unknown' || d.state === 'received') await reconcileOne(d);
    }
    const state = store.read();
    const ids = new Set([...deps.journal.pending().map((e) => e.ownerAgentId), ...state.dispatches.filter((d) => d.state === 'pending').map((d) => d.agentId)]);
    for (const id of [...waits.keys()]) if (!ids.has(id)) waits.delete(id);
    for (const id of ids) {
      if (disposed) return;
      try {
        const wait = await consider(id);
        if (wait) waits.set(id, wait);
        else waits.delete(id);
      } catch (error) {
        deps.log(`agent wake: agent ${id}: ${String(error)}`);
      }
    }
    schedule();
    announce();
  }

  /** One timer, for the next moment a wait can end by itself. */
  function schedule(): void {
    clearTimeout(timer);
    const times = [...waits.values()].map((w) => w.until).filter((t): t is number => t !== undefined);
    // An unconfirmed hand-over is looked at again once its grace has passed.
    for (const d of store.read().dispatches) if (d.state === 'accepted' || d.state === 'received') times.push(Math.max(d.updatedAt + RECEIPT_GRACE_MS, now() + FLUSH_MS));
    if (times.length === 0 || disposed) return;
    timer = setTimeout(() => void run(), Math.min(Math.max(Math.min(...times) - now(), DEBOUNCE_MS), HOUR));
    timer.unref?.();
  }

  /** One pass at a time; a change during one runs another. */
  function run(): Promise<void> {
    if (!started || disposed) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await pass();
      } while (again && !disposed);
    })()
      .catch((error) => deps.log(`agent wake: ${String(error)}`))
      .finally(() => (running = undefined));
    return running;
  }

  function poke(delay = DEBOUNCE_MS): void {
    if (!started || disposed || debounce) return;
    debounce = setTimeout(() => {
      debounce = undefined;
      void run();
    }, delay);
    debounce.unref?.();
  }

  // ---- watching the agents' conversations ----

  function onEvent(w: Watch, event: SessionViewEvent): void {
    if (event.type === 'append') {
      // The user spoke: the run of automatic follow-ups is over.
      if (event.blocks.some((b) => b.kind === 'user' && !isWakeMessage(b.text)) && store.read().chain[w.agentId]) {
        store.update((s) => void delete s.chain[w.agentId]);
        poke();
      }
      return;
    }
    if (event.type === 'lifecycle' && event.lifecycle === 'idle') {
      w.idleAt = now();
      poke(FLUSH_MS);
    } else if (event.type !== 'reset') poke(event.type === 'turnEnd' ? FLUSH_MS : DEBOUNCE_MS);
  }

  function watch(handle: SessionHandle, agentId: string): void {
    if (watches.has(handle)) return;
    const w: Watch = { handle, agentId, sub: { dispose: () => undefined } };
    watches.set(handle, w);
    w.sub = handle.subscribe(handle.snapshot().seq, (event) => onEvent(w, event));
  }

  /** At once, not debounced: a first message is sent right after its session appears. */
  function sync(): void {
    if (disposed) return;
    const owners = new Map<string, string>();
    for (const a of deps.agents.list) if (a.current) owners.set(sessionKeyOf(a.current), a.id);
    const live = new Set<SessionHandle>();
    for (const h of deps.sessions.list()) {
      const agentId = h.sessionId ? owners.get(sessionKeyOf({ provider: h.provider, sessionId: h.sessionId })) : undefined;
      if (!agentId) continue;
      live.add(h);
      watch(h, agentId);
    }
    for (const [h, w] of watches) {
      // One just resumed for an agent is kept until it is gone.
      if (live.has(h) || deps.sessions.get(h.sessionId) === h) continue;
      w.sub.dispose();
      watches.delete(h);
    }
  }

  return {
    onDidChange: (listener: () => void): Disposable => emitter.event(listener),

    /** Watch from the start; decide nothing until `start`. */
    attach(): void {
      // A lost record: everything waiting may already have been sent. Marked
      // now, before anything else can add to the journal or restart.
      const lost = store.read();
      if (!deps.unusable && lost.lostAt !== undefined && !lost.marked) {
        store.update((s) => {
          const byAgent = new Map<string, string[]>();
          for (const e of deps.journal.pending()) byAgent.set(e.ownerAgentId, [...(byAgent.get(e.ownerAgentId) ?? []), e.id]);
          for (const [agentId, eventIds] of byAgent) {
            s.dispatches.push({ id: randomUUID(), agentId, messageId: randomUUID(), eventIds, workIds: [], state: 'unknown', attempts: 0, createdAt: now(), updatedAt: now() });
          }
          s.marked = true;
          s.baselineAt = s.lostAt;
        });
      }
      subs.push(
        deps.sessions.onDidChange(() => {
          sync();
          poke();
        }),
        deps.agents.onDidChange(() => {
          sync();
          poke();
        }),
        deps.journal.onDidChange(() => {
          poke();
          announce();
        }),
        deps.onRows(() => poke()),
      );
      sync();
    },

    /** Once hosts are adopted and the work records are caught up. */
    async start(): Promise<void> {
      if (started || disposed || deps.unusable) return;
      // The first run ever draws the line: what was already waiting stays put.
      if (store.read().baselineAt === undefined) store.update((s) => void (s.baselineAt = now()));
      // A send in flight when the daemon stopped may or may not have gone.
      for (const d of store.read().dispatches) if (d.state === 'sending') signal(d.id, 'send-ambiguous');
      // A crash between the receipt and the acknowledgement.
      deps.journal.ack(store.read().dispatches.filter((d) => d.state === 'received' || d.state === 'consumed').flatMap((d) => d.eventIds));
      started = true;
      sync();
      await run();
    },

    view(agentId: string): WakeView {
      return viewOf(agentId);
    },

    /** The user's own controls. The caller has authorised it. */
    control(agentId: string, op: WakeOp): void {
      if (!deps.agents.get(agentId) || deps.unusable) return;
      const given: string[] = [];
      store.update((s) => {
        if (op === 'off' && !s.off.includes(agentId)) s.off.push(agentId);
        if (op === 'off') s.released = s.released.filter((id) => id !== agentId);
        if (op === 'on') s.off = s.off.filter((id) => id !== agentId);
        if (op === 'on' && s.lostAt !== undefined && !s.released.includes(agentId)) s.released.push(agentId);
        if (op === 'resume' || op === 'retry') delete s.chain[agentId];
        if (op === 'retry' || op === 'dismiss') {
          for (const d of s.dispatches) {
            if (d.agentId !== agentId || (d.state !== 'unknown' && d.state !== 'pending')) continue;
            // Asked for by name: a second copy is now the user's choice.
            d.state = nextDispatchState(d.state, 'drop')!;
            d.updatedAt = now();
            given.push(...d.eventIds);
          }
        }
      });
      if (op === 'dismiss') deps.journal.ack(given);
      if (op === 'retry' || op === 'resume' || op === 'on') {
        resumeFailures.delete(agentId);
        lastResumeCheck.delete(agentId);
      }
      deps.log(`agent wake: ${op} for agent ${agentId}`);
      poke();
      announce();
    },

    run,

    dispose(): void {
      disposed = true;
      clearTimeout(debounce);
      clearTimeout(timer);
      for (const s of subs) s.dispose();
      for (const w of watches.values()) w.sub.dispose();
      watches.clear();
    },
  };
}
