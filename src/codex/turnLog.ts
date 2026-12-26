/**
 * Codex rollout lines → turns (#243): `task_started`, then `task_complete` or
 * `turn_aborted`, carrying the same `turn_id` the app server reports live.
 */
import { MAX_TURN_REPLY, type LoggedTurn, type TurnOutcome } from '../core/turnLog';

const RATE_LIMITED = /usage.?limit|rate.?limit|\b429\b/i;

/** How a failed Codex turn's `error` reads: a limit, or any other failure. */
export function codexErrorOutcome(error: unknown): Extract<TurnOutcome, 'failed' | 'rate-limited'> {
  return RATE_LIMITED.test(JSON.stringify(error) ?? '') ? 'rate-limited' : 'failed';
}

export function codexTurns(lines: string[]): LoggedTurn[] {
  const turns: LoggedTurn[] = [];
  for (const line of lines) {
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = obj?.payload;
    if (obj?.type !== 'event_msg' || !payload) continue;
    const ms = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
    const at = Number.isFinite(ms) ? ms : undefined;
    const id = typeof payload.turn_id === 'string' && payload.turn_id ? payload.turn_id : undefined;
    if (payload.type === 'task_started') {
      const started = typeof payload.started_at === 'number' ? payload.started_at * 1000 : at;
      const key = id ?? `t${started}`;
      turns.push({ id: key, ...(started !== undefined ? { startedAt: started } : {}) });
    } else if (payload.type === 'task_complete' || payload.type === 'turn_aborted') {
      let turn = id ? turns.find((t) => t.id === id) : turns[turns.length - 1];
      if (!turn) {
        turn = { id: id ?? `t${at}` };
        turns.push(turn);
      }
      turn.endedAt = at;
      const reply = typeof payload.last_agent_message === 'string' ? payload.last_agent_message.trim() : '';
      if (reply) turn.reply = reply.slice(0, MAX_TURN_REPLY);
      turn.outcome = payload.type === 'turn_aborted' ? 'interrupted' : payload.error ? codexErrorOutcome(payload.error) : 'completed';
    }
  }
  return turns;
}
