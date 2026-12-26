/**
 * Telling a project agent about its work (#238 contract, built by #247;
 * `docs/plans/project-workspaces.md` §7). `SessionHandle.send` answering
 * `applied` only means the message was handed over, so the record says what is
 * known, including that nothing is.
 *
 * Addressed to the **agent**, not a conversation: where it goes is decided when
 * it is sent.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import type { AgentSessionRef, DurableAgent } from './durableAgents';

/**
 * - `pending`: persisted, not handed over.
 * - `sending`: written down before `send` was called.
 * - `accepted`: `send` answered `applied`. Not a receipt.
 * - `received`: its id was found in the transcript or rollout.
 * - `consumed`: the turn that had it ended.
 * - `unknown`: it may or may not have arrived. Never resent on a guess.
 * - `dropped`: given up on by someone's decision.
 */
export const DISPATCH_STATES = ['pending', 'sending', 'accepted', 'received', 'consumed', 'unknown', 'dropped'] as const;
export type DispatchState = (typeof DISPATCH_STATES)[number];

export type DispatchSignal =
  | 'send-started'
  | 'send-applied'
  /** Certainly not handed over (`stale`, `unsupported`, a busy conversation). */
  | 'send-refused'
  /** `gone`, a timeout, or the daemon restarting mid-send. */
  | 'send-ambiguous'
  | 'seen-in-transcript'
  | 'turn-ended'
  /** Proof it cannot arrive: not in the transcript and the process that could hold it is gone. */
  | 'proven-absent'
  | 'drop';

const MOVES: Record<DispatchSignal, Partial<Record<DispatchState, DispatchState>>> = {
  'send-started': { pending: 'sending' },
  'send-applied': { sending: 'accepted' },
  'send-refused': { sending: 'pending' },
  'send-ambiguous': { sending: 'unknown', accepted: 'unknown' },
  'seen-in-transcript': { pending: 'received', sending: 'received', accepted: 'received', unknown: 'received' },
  'turn-ended': { received: 'consumed' },
  'proven-absent': { sending: 'pending', accepted: 'pending', unknown: 'pending' },
  drop: { pending: 'dropped', unknown: 'dropped' },
};

/** The state after `signal`, or undefined when it says nothing new (a repeat, a late one). */
export function nextDispatchState(state: DispatchState, signal: DispatchSignal): DispatchState | undefined {
  return MOVES[signal][state];
}

export interface Dispatch {
  id: string;
  agentId: string;
  /** The work events it carries. */
  eventIds: string[];
  /** The `clientMessageId` of every attempt. A UUID (Claude refuses anything else), minted once. */
  messageId: string;
  /** The conversation the last attempt went to: where reconciliation looks. */
  target?: Pick<AgentSessionRef, 'provider' | 'sessionId'>;
  state: DispatchState;
  attempts: number;
  createdAt: number;
  updatedAt: number;
}

export type DispatchTarget =
  | { ref: Pick<AgentSessionRef, 'provider' | 'sessionId'> }
  /** Stays `pending`: an event never starts a conversation, and an archived agent is not woken. */
  | { hold: 'archived' | 'no-conversation' }
  /** The agent was deleted. */
  | { drop: true };

/** Where a pending dispatch goes now: the agent's current conversation, whichever that is by then. */
export function dispatchTarget(agent: Pick<DurableAgent, 'archived' | 'current'> | undefined): DispatchTarget {
  if (!agent) return { drop: true };
  if (agent.archived) return { hold: 'archived' };
  return agent.current ? { ref: { provider: agent.current.provider, sessionId: agent.current.sessionId } } : { hold: 'no-conversation' };
}

/** Stored dispatches, read tolerantly. A state this build cannot read is `unknown`, so nothing is resent. */
export function parseStoredDispatches(raw: unknown): Dispatch[] {
  if (!Array.isArray(raw)) return [];
  const out = new Map<string, Dispatch>();
  for (const item of raw) {
    const d = item as Record<string, unknown> | null;
    if (!d || typeof d !== 'object' || typeof d.id !== 'string' || !d.id || typeof d.agentId !== 'string' || !d.agentId || typeof d.messageId !== 'string' || !d.messageId || out.has(d.id)) continue;
    const t = d.target as Record<string, unknown> | undefined;
    const target = t && (t.provider === 'claude' || t.provider === 'codex') && typeof t.sessionId === 'string' && t.sessionId ? { provider: t.provider, sessionId: t.sessionId } : undefined;
    out.set(d.id, {
      id: d.id,
      agentId: d.agentId,
      eventIds: Array.isArray(d.eventIds) ? d.eventIds.filter((e): e is string => typeof e === 'string') : [],
      messageId: d.messageId,
      ...(target ? { target: target as Dispatch['target'] } : {}),
      state: DISPATCH_STATES.includes(d.state as DispatchState) ? (d.state as DispatchState) : 'unknown',
      attempts: typeof d.attempts === 'number' ? d.attempts : 0,
      createdAt: typeof d.createdAt === 'number' ? d.createdAt : 0,
      updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : 0,
    });
  }
  return [...out.values()];
}
