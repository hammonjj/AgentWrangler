/**
 * The turns a transcript or rollout shows (#243): what a worker did while
 * nobody was listening. Turn-end callbacks are lost across a daemon restart;
 * the file is not. The parsers are per provider (`claude/turnLog.ts`,
 * `codex/turnLog.ts`).
 */
import * as fs from 'node:fs/promises';
import { splitCompleteLines } from '../claude/transcriptTail';

/** How much of the end of a file is read. A turn that starts above it is seen only by its end. */
export const TURN_LOG_TAIL_BYTES = 2 * 1024 * 1024;

export type TurnOutcome = 'completed' | 'interrupted' | 'failed' | 'rate-limited';

/** Added to a Claude turn-end payload by `RunnerView` when it had interrupted that turn. */
export const TURN_INTERRUPTED_KEY = 'aw_interrupted';

/** How much of a turn's final reply is carried with its end: enough to say what was done. */
export const MAX_TURN_REPLY = 600;

export interface LoggedTurn {
  /** The final reply's first part, as the worker wrote it: untrusted. */
  reply?: string;
  /** Unique within the file: the prompt's uuid (Claude) or the turn id (Codex). */
  id: string;
  startedAt?: number;
  /** Absent with `outcome` while the file shows the turn still open. */
  endedAt?: number;
  outcome?: TurnOutcome;
}

/** A missing or unreadable file reads as no turns: nothing is claimed from it. */
export async function readTurnLog(file: string, parse: (lines: string[]) => LoggedTurn[]): Promise<LoggedTurn[]> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, 'r');
    const { size } = await handle.stat();
    const start = Math.max(0, size - TURN_LOG_TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buf, 0, buf.length, start);
    return parse(splitCompleteLines(buf.subarray(0, bytesRead), start > 0).lines);
  } catch {
    return [];
  } finally {
    await handle?.close();
  }
}
