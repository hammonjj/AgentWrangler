/**
 * Resume a stopped conversation with nobody at the keyboard (#247). It fails
 * closed: no dialog, nothing shown, no process ended to take a session over.
 * Anything that would need a person's say is a reason to wait instead.
 *
 * Only a conversation Agent Wrangler itself ran, and that nothing else holds,
 * is resumed.
 */
import { IDLE_PARKED } from '../core/session/recovery';
import type { SessionHandle } from '../core/session/sessionHandle';
import type { SessionRecord } from '../core/session/sessionRegistry';
import type { WakeHold } from '../shared/agentWake';
import type { AgentSession } from '../shared/model';

export interface HeadlessResumeDeps {
  record(sessionId: string): SessionRecord | undefined;
  row(key: string): AgentSession | undefined;
  exists(dir: string): boolean;
  /** Session ids some live `claude` process says it has (`~/.claude/sessions`). */
  claudeSessionsInUse(): Promise<string[]>;
  /** A live session host holds the id and this daemon is not following it. */
  hostHolds(sessionId: string): boolean;
  resumeClaude(record: SessionRecord): Promise<SessionHandle>;
  resumeCodex(record: SessionRecord, row: AgentSession | undefined): Promise<SessionHandle>;
}

export type ResumeResult = { handle: SessionHandle } | { hold: WakeHold; detail?: string };

export async function resumeHeadless(deps: HeadlessResumeDeps, ref: { provider: 'claude' | 'codex'; sessionId: string }, key: string): Promise<ResumeResult> {
  const record = deps.record(ref.sessionId);
  if (!record || record.provider !== ref.provider) return { hold: 'not-ours' };
  if (record.state === 'stopped' && record.endedReason !== IDLE_PARKED) return { hold: record.endedReason === 'open-elsewhere' ? 'elsewhere' : 'stopped-by-you' };
  if (record.state === 'failed') return { hold: 'failed-session' };
  if (record.endedReason === 'cleared') return { hold: 'no-conversation' };
  if (!deps.exists(record.cwd)) return { hold: 'folder-gone' };
  const row = deps.row(key);
  if (row?.paused) return { hold: 'paused' };
  if (ref.provider === 'claude') {
    if (deps.hostHolds(ref.sessionId)) return { hold: 'host-unreachable' };
    if (row && row.status !== 'ended') return { hold: 'elsewhere' };
    const id = ref.sessionId.toLowerCase();
    if ((await deps.claudeSessionsInUse()).some((s) => s.toLowerCase() === id)) return { hold: 'elsewhere' };
  } else if (row && (row.status === 'busy' || row.status === 'stuck' || row.status === 'blocked')) {
    return { hold: 'elsewhere' };
  }
  try {
    return { handle: ref.provider === 'claude' ? await deps.resumeClaude(record) : await deps.resumeCodex(record, row) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/already has (?:an active|a live local) writer/i.test(message)) return { hold: 'elsewhere' };
    return { hold: 'resume-failed', detail: message.slice(0, 200) };
  }
}
