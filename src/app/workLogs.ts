/**
 * A worker's transcript or rollout (#243): where it is, its turns, and its
 * recent blocks for a child Agent Wrangler is not running. Reads only, and only
 * files the daemon locates itself.
 */
import * as path from 'node:path';
import { transcriptPathFor, readTranscriptTail } from '../claude/transcriptHistory';
import { claudeTurns } from '../claude/turnLog';
import { codexSessionsDir } from '../codex/paths';
import { findRollouts, readRolloutBlocks } from '../codex/rollout';
import { codexTurns } from '../codex/turnLog';
import { readTurnLog, type LoggedTurn } from '../core/turnLog';
import type { ConvBlock } from '../shared/conversation';
import { sessionKeyOf, type AgentSessionRef } from '../shared/durableAgents';

export interface WorkLogDeps {
  /** The rollout or transcript path the session's row already knows. */
  knownPath(key: string): string | undefined;
}

export function createWorkLogs(deps: WorkLogDeps) {
  /** `cwd`: the worker's worktree, which names Claude's project folder even once it is removed. */
  const file = async (provider: AgentSessionRef['provider'], sessionId: string, cwd: string | undefined): Promise<string | undefined> => {
    const known = deps.knownPath(sessionKeyOf({ provider, sessionId }));
    if (known) return known;
    if (provider === 'claude') return cwd ? transcriptPathFor(sessionId, cwd) : undefined;
    // Codex files a thread by date; its name ends with the thread id.
    const id = sessionId.toLowerCase();
    return (await findRollouts(codexSessionsDir(), 0)).find((f) => path.basename(f).toLowerCase().endsWith(`${id}.jsonl`));
  };

  return {
    file,

    async turns(worker: { provider: AgentSessionRef['provider']; worktree?: string }, sessionId: string): Promise<LoggedTurn[]> {
      const at = await file(worker.provider, sessionId, worker.worktree);
      return at ? readTurnLog(at, worker.provider === 'claude' ? claudeTurns : codexTurns) : [];
    },

    async history(provider: AgentSessionRef['provider'], sessionId: string, cwd: string): Promise<{ blocks: ConvBlock[]; truncated: boolean }> {
      const empty = { blocks: [], truncated: false };
      const at = await file(provider, sessionId, cwd);
      if (!at) return empty;
      const read = provider === 'claude' ? readTranscriptTail(at) : readRolloutBlocks(at);
      return read.then(
        (r) => ({ blocks: r.blocks, truncated: r.truncated }),
        () => empty,
      );
    },
  };
}
