/**
 * Claude Code transcript lines → turns (#243). A real prompt starts one; an
 * assistant line with a final stop reason ends it. Sidechain (subagent) lines
 * are not this conversation's turns.
 */
import type { LoggedTurn } from '../core/turnLog';

const INTERRUPTED = '[Request interrupted by user';
const RATE_LIMITED = /\b429\b|rate.?limit|usage limit|hit your (session |weekly )?limit/i;

const textOf = (content: unknown): string =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((b: any) => (b?.type === 'text' && typeof b.text === 'string' ? b.text : '')).join('\n') : '';

const toolResultOnly = (content: unknown) => Array.isArray(content) && content.length > 0 && content.every((b: any) => b?.type === 'tool_result');

export function claudeTurns(lines: string[]): LoggedTurn[] {
  const turns: LoggedTurn[] = [];
  /** A turn whose prompt is above the part read: known by its first line here. */
  const current = (id: string): LoggedTurn => {
    if (turns.length === 0) turns.push({ id });
    return turns[turns.length - 1];
  };
  for (const line of lines) {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object' || obj.isSidechain === true || typeof obj.uuid !== 'string') continue;
    const ms = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
    const at = Number.isFinite(ms) ? ms : undefined;
    if (obj.type === 'user') {
      if (obj.isMeta === true || obj.isCompactSummary === true) continue;
      const content = obj.message?.content;
      if (toolResultOnly(content)) continue;
      if (textOf(content).startsWith(INTERRUPTED)) {
        if (turns.length) Object.assign(turns[turns.length - 1], { endedAt: at, outcome: 'interrupted' });
        continue;
      }
      turns.push({ id: obj.uuid, ...(at !== undefined ? { startedAt: at } : {}) });
      continue;
    }
    if (obj.type !== 'assistant') continue;
    const turn = current(obj.uuid);
    if (obj.isApiErrorMessage === true) {
      const limited = obj.apiErrorStatus === 429 || obj.error === 'rate_limit' || RATE_LIMITED.test(textOf(obj.message?.content));
      Object.assign(turn, { endedAt: at, outcome: limited ? 'rate-limited' : 'failed' });
      continue;
    }
    const stop = obj.message?.stop_reason;
    const finished = stop != null && stop !== 'tool_use';
    turn.endedAt = finished ? at : undefined;
    turn.outcome = finished ? 'completed' : undefined;
  }
  return turns;
}
