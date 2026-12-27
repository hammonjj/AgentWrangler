/**
 * Resume a stopped conversation with nobody at the keyboard (#247). It fails
 * closed: no dialog, nothing shown, no process ended to take a session over.
 * Anything that would need a person's say is a reason to wait instead.
 *
 * Only a Claude conversation Agent Wrangler itself ran, and that nothing else
 * holds, is resumed, in a permission mode no wider than its last.
 */
import { IDLE_PARKED } from '../core/session/recovery';
import type { SessionHandle } from '../core/session/sessionHandle';
import type { SessionRecord } from '../core/session/sessionRegistry';
import type { WakeHold } from '../shared/agentWake';
import type { PermissionModeName } from '../shared/conversation';
import type { AgentSession } from '../shared/model';
import { strictest } from '../shared/permissionModes';

export interface HeadlessResumeDeps {
  record(sessionId: string): SessionRecord | undefined;
  row(key: string): AgentSession | undefined;
  exists(dir: string): boolean;
  /** Session ids some live `claude` process says it has (`~/.claude/sessions`). */
  claudeSessionsInUse(): Promise<string[]>;
  /** A live session host holds the id and this daemon is not following it. */
  hostHolds(sessionId: string): boolean;
  /** The permission mode on the last prompt its transcript holds, and when. */
  transcriptMode(record: SessionRecord): Promise<{ mode: string; at: number } | undefined>;
  resumeClaude(record: SessionRecord, permissionMode: PermissionModeName): Promise<SessionHandle>;
}

/**
 * The mode an unattended resume runs in: the last one known, or the strictest
 * when none is. A prompt written after this app last saw the session (in a
 * terminal, say) can only make it stricter.
 */
export function unattendedMode(record: SessionRecord, seen: { mode: string; at: number } | undefined): PermissionModeName {
  const recorded = record.launch.permissionModeCurrent ? record.launch.permissionMode : undefined;
  const mode = strictest(recorded);
  return seen && seen.at > (record.stateChangedAt ?? record.updatedAt) ? strictest(mode, seen.mode) : mode;
}

export type ResumeResult = { handle: SessionHandle } | { hold: WakeHold; detail?: string };

export async function resumeHeadless(deps: HeadlessResumeDeps, ref: { provider: 'claude' | 'codex'; sessionId: string }, key: string): Promise<ResumeResult> {
  const record = deps.record(ref.sessionId);
  if (!record || record.provider !== ref.provider) return { hold: 'not-ours' };
  if (record.state === 'stopped' && record.endedReason !== IDLE_PARKED) return { hold: record.endedReason === 'open-elsewhere' ? 'elsewhere' : 'stopped-by-you' };
  if (record.state === 'failed') return { hold: 'failed-session' };
  if (record.endedReason === 'cleared') return { hold: 'no-conversation' };
  // Nothing says whether an idle Codex thread is open elsewhere, and resuming
  // one could take it over. One with a runner here never comes this way.
  if (ref.provider === 'codex') return { hold: 'not-open-here' };
  if (!deps.exists(record.cwd)) return { hold: 'folder-gone' };
  const row = deps.row(key);
  if (row?.paused) return { hold: 'paused' };
  if (deps.hostHolds(ref.sessionId)) return { hold: 'host-unreachable' };
  if (row && row.status !== 'ended') return { hold: 'elsewhere' };
  const id = ref.sessionId.toLowerCase();
  if ((await deps.claudeSessionsInUse()).some((s) => s.toLowerCase() === id)) return { hold: 'elsewhere' };
  try {
    return { handle: await deps.resumeClaude(record, unattendedMode(record, await deps.transcriptMode(record))) };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/already has (?:an active|a live local) writer/i.test(message)) return { hold: 'elsewhere' };
    return { hold: 'resume-failed', detail: message.slice(0, 200) };
  }
}
