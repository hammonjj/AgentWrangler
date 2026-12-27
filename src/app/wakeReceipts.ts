/**
 * Whether a message reached a conversation (#247), from its transcript or
 * rollout: `send` answering `applied` only says it was handed over.
 *
 * Claude keeps the message's id as its transcript line's `uuid`. Codex writes it
 * to the rollout as `event_msg` `item_completed`, `payload.item.client_id` (#258).
 */
import * as fs from 'node:fs';
import * as readline from 'node:readline';
import { claudeTurns } from '../claude/turnLog';
import { codexTurns } from '../codex/turnLog';
import type { TurnOutcome } from '../core/turnLog';

export interface Receipt {
  received: boolean;
  /** The turn that took it has ended. */
  ended: boolean;
  outcome?: TurnOutcome;
}

const NOT_SEEN: Receipt = { received: false, ended: false };

function parse(line: string): any {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

export function claudeReceipt(lines: string[], messageId: string): Receipt {
  const at = lines.findIndex((l) => {
    if (!l.includes(messageId)) return false;
    const o = parse(l);
    if (!o || o.isSidechain === true) return false;
    // A message the CLI queued into a running turn is recorded as an attachment
    // naming it, not as a prompt line of its own.
    if (o.type === 'attachment') return o.attachment?.type === 'queued_command' && o.attachment.source_uuid === messageId;
    return o.type === 'user' && o.uuid === messageId;
  });
  if (at < 0) return NOT_SEEN;
  const turns = claudeTurns(lines.slice(at));
  const turn = turns[0];
  // A later prompt means this one's turn is over, however it ended.
  const ended = turns.length > 1 || turn?.outcome !== undefined;
  return { received: true, ended, ...(turn?.outcome ? { outcome: turn.outcome } : {}) };
}

export function codexReceipt(lines: string[], messageId: string): Receipt {
  let turnId: string | undefined;
  let received = false;
  for (let i = 0; i < lines.length; i++) {
    const o = parse(lines[i]);
    const p = o?.type === 'event_msg' ? o.payload : undefined;
    if (!p) continue;
    if (!received) {
      if (p.type === 'task_started') turnId = p.turn_id;
      else if (p.type === 'item_completed' && p.item?.client_id === messageId) {
        received = true;
        turnId = p.turn_id ?? turnId;
      }
      continue;
    }
    if ((p.type === 'task_complete' || p.type === 'turn_aborted') && (turnId === undefined || p.turn_id === undefined || p.turn_id === turnId)) {
      return { received: true, ended: true, outcome: codexTurns([lines[i]])[0]?.outcome };
    }
  }
  return { received, ended: false };
}

/** The permission mode on the last prompt in a Claude transcript, and when. */
export async function readLastMode(file: string): Promise<{ mode: string; at: number } | undefined> {
  let last: { mode: string; at: number } | undefined;
  try {
    await fs.promises.access(file, fs.constants.R_OK);
    const input = fs.createReadStream(file, 'utf8');
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      if (!line.includes('"permissionMode"')) continue;
      const o = parse(line);
      if (o?.type !== 'user' || o.isSidechain === true || typeof o.permissionMode !== 'string') continue;
      const at = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
      if (Number.isFinite(at)) last = { mode: o.permissionMode, at };
    }
  } catch {
    return undefined;
  }
  return last;
}

/**
 * The receipt in a file, or undefined when it cannot be read, which proves
 * nothing either way. Read in full, a line at a time: absence is used as proof.
 */
export async function readReceipt(file: string, provider: 'claude' | 'codex', messageId: string): Promise<Receipt | undefined> {
  const kept: string[] = [];
  let found = false;
  try {
    await fs.promises.access(file, fs.constants.R_OK);
    const input = fs.createReadStream(file, 'utf8');
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      if (!found && line.includes(messageId)) found = true;
      // Before the message only the turn boundary matters; after it, the whole turn.
      if (found) kept.push(line);
      else if (provider === 'codex' && line.includes('"task_started"')) kept[0] = line;
    }
  } catch {
    return undefined;
  }
  if (!found) return NOT_SEEN;
  return provider === 'claude' ? claudeReceipt(kept, messageId) : codexReceipt(kept, messageId);
}
