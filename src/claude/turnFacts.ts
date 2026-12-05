/**
 * Claude Code transcript lines → the facts of the turn in progress (#206).
 * Pure. Fed by the transcript tail reader chunk by chunk, so a tool call read
 * in one chunk finds its result in the next through `pending`.
 *
 * A real prompt starts a new turn (the same rule the tail uses to drop the old
 * reply). Edits count once their result says they succeeded; a test-like Bash
 * command counts once its result gives an exit status.
 */
import { askOf } from '../core/needsReply';
import {
  buildTurnDigest,
  capReply,
  cloneTurnFacts,
  contentLineCount,
  countPatchLines,
  emptyTurnFacts,
  noteFileChanged,
  testCommandIn,
  testOutcome,
  type TestCommandKind,
  type TurnDigest,
  type TurnDigestMemo,
  type TurnFacts,
} from '../shared/turnDigest';

/**
 * The digest of a session's last finished turn, built at most once per turn
 * (`memo`). Undefined while the turn is still going, or when nothing finished
 * has been read.
 */
export function claudeTurnDigest(
  memo: TurnDigestMemo,
  sessionKey: string,
  turn: ClaudeTurnState | undefined,
  cwd: string | undefined,
): TurnDigest | undefined {
  if (!turn || turn.facts.endedAt === undefined) return undefined;
  return memo.get(sessionKey, turn.facts, (facts) => buildTurnDigest(facts, { cwd, ask: askOf(facts.reply) }));
}

type PendingCall =
  | { tool: 'edit'; file: string }
  | { tool: 'test'; kind: TestCommandKind; trust: 'exact' | 'pass-only' | 'none' };

export interface ClaudeTurnState {
  facts: TurnFacts;
  /** tool_use id → what the call will tell us once its result lands. */
  pending: Record<string, PendingCall>;
  /** `message.id` of the assistant message `facts.reply` belongs to. */
  replyMsgId?: string;
}

/** Cap on calls awaiting a result; a transcript cut off mid-call must not grow it forever. */
const MAX_PENDING = 100;

export function createTurnState(startSeen: boolean): ClaudeTurnState {
  return { facts: emptyTurnFacts('tail', startSeen), pending: {} };
}

function cloneState(s: ClaudeTurnState): ClaudeTurnState {
  return { facts: cloneTurnFacts(s.facts), pending: { ...s.pending }, replyMsgId: s.replyMsgId };
}

function isToolResultOnly(content: unknown): boolean {
  return (
    Array.isArray(content) &&
    content.length > 0 &&
    content.every((b: any) => b && typeof b === 'object' && b.type === 'tool_result')
  );
}

function tsMs(ts: unknown): number | undefined {
  if (typeof ts !== 'string') return undefined;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : undefined;
}

/** Lines changed by a successful edit, from its `toolUseResult`; undefined when it does not say. */
function editLines(tur: unknown): { added: number; removed: number } | undefined {
  if (!tur || typeof tur !== 'object') return undefined;
  const o = tur as Record<string, unknown>;
  if (o.type === 'create' && typeof o.content === 'string') return { added: contentLineCount(o.content), removed: 0 };
  if (!Array.isArray(o.structuredPatch)) return undefined;
  const lines: string[] = [];
  for (const h of o.structuredPatch) {
    const hl = h && typeof h === 'object' ? (h as Record<string, unknown>).lines : undefined;
    if (Array.isArray(hl)) for (const l of hl) if (typeof l === 'string') lines.push(l);
  }
  return countPatchLines(lines);
}

function addPending(state: ClaudeTurnState, id: string, call: PendingCall): void {
  const keys = Object.keys(state.pending);
  if (keys.length >= MAX_PENDING) delete state.pending[keys[0]];
  state.pending[id] = call;
}

/**
 * Fold complete transcript lines into the turn state. Returns a new state;
 * `prev` is not modified.
 */
export function reduceTurnLines(prev: ClaudeTurnState, lines: string[]): ClaudeTurnState {
  let state = cloneState(prev);
  for (const line of lines) {
    if (!line) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object' || obj.isSidechain === true) continue;

    if (obj.type === 'user') {
      if (obj.isMeta === true) continue;
      const content = obj.message?.content;
      if (!isToolResultOnly(content)) {
        // A new prompt: the old turn is over and this one is read from its start.
        const id = typeof obj.uuid === 'string' && obj.uuid ? obj.uuid : `${state.facts.turnId}+`;
        state = { facts: emptyTurnFacts(id, true), pending: {} };
        continue;
      }
      const results = content as any[];
      // Claude Code writes one tool result per line, so `toolUseResult` is that result's.
      const tur = results.length === 1 ? obj.toolUseResult : undefined;
      for (const r of results) {
        const id = typeof r.tool_use_id === 'string' ? r.tool_use_id : undefined;
        const call = id ? state.pending[id] : undefined;
        if (!id || !call) continue;
        delete state.pending[id];
        const failed = r.is_error === true;
        if (call.tool === 'edit') {
          if (!failed) noteFileChanged(state.facts, call.file, editLines(tur));
        } else {
          const interrupted = tur && typeof tur === 'object' && (tur as any).interrupted === true;
          const outcome = interrupted ? undefined : testOutcome(call.trust, failed);
          state.facts.lastTest = { kind: call.kind, outcome };
          state.facts.version++;
        }
      }
      continue;
    }

    if (obj.type === 'assistant') {
      const content = obj.message?.content;
      if (!Array.isArray(content)) continue;
      const msgId = typeof obj.message?.id === 'string' ? obj.message.id : undefined;
      const stop = obj.message?.stop_reason;
      let touched = false;
      for (const b of content) {
        if (!b || typeof b !== 'object') continue;
        if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) {
          const same = msgId !== undefined && msgId === state.replyMsgId && state.facts.reply !== undefined;
          state.facts.reply = capReply(same ? `${state.facts.reply}\n${b.text}` : b.text);
          state.replyMsgId = msgId;
          touched = true;
        } else if (b.type === 'tool_use' && typeof b.id === 'string') {
          const input = b.input && typeof b.input === 'object' ? b.input : {};
          if ((b.name === 'Edit' || b.name === 'Write' || b.name === 'MultiEdit') && typeof input.file_path === 'string') {
            addPending(state, b.id, { tool: 'edit', file: input.file_path });
          } else if (b.name === 'Bash' && typeof input.command === 'string') {
            const test = testCommandIn(input.command);
            if (test) {
              // A backgrounded run reports its start, not its exit status.
              const trust = input.run_in_background === true ? 'none' : test.trust;
              addPending(state, b.id, { tool: 'test', kind: test.kind, trust });
              state.facts.lastTest = { kind: test.kind };
            }
          }
          touched = true;
        }
      }
      // The turn has ended only while its last assistant line is a finished reply.
      const finished = stop != null && stop !== 'tool_use';
      const endedAt = finished ? tsMs(obj.timestamp) : undefined;
      if (touched || endedAt !== state.facts.endedAt) {
        state.facts.endedAt = endedAt;
        state.facts.version++;
      }
    }
  }
  return state;
}
