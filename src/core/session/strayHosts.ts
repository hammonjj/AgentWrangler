/**
 * Session hosts that hold resources but have no row in the table (#236), so
 * nothing in the UI can close them:
 *
 * - `foreign`: a live host whose manifest is from a version this build does
 *   not know (after a downgrade). Never adopted; it runs on its own terms.
 * - `neverStarted`: a session waiting for a first message that never came. It
 *   has no transcript, so no row. The idle rule and housekeeping end these in
 *   time; until then `aw status` counts them and `aw stop` can end one.
 */

export interface StrayHost {
  kind: 'foreign' | 'neverStarted';
  hostId?: string;
  sessionId?: string;
  cwd?: string;
  startedAt: number;
}

/** A never-started session is reported once it has waited this long. */
export const NEVER_STARTED_REPORT_MS = 30 * 60 * 1000;

/**
 * The stray `ref` names: a host id, or a session id or a unique prefix of one
 * (4+ characters), as `aw stop` takes for sessions.
 */
export function matchStray(ref: string, strays: StrayHost[]): StrayHost | 'ambiguous' | undefined {
  const r = ref.trim().toLowerCase();
  if (r.length < 4) return undefined;
  const exact = strays.filter((s) => s.hostId?.toLowerCase() === r || s.sessionId?.toLowerCase() === r);
  if (exact.length === 1) return exact[0];
  if (exact.length > 1) return 'ambiguous';
  const prefixed = strays.filter((s) => s.sessionId?.toLowerCase().startsWith(r) || s.hostId?.toLowerCase().startsWith(r));
  if (prefixed.length === 1) return prefixed[0];
  return prefixed.length > 1 ? 'ambiguous' : undefined;
}

/** One line for `aw status`, or nothing when there are none. */
export function strayHostsLine(counts: { foreign: number; neverStarted: number } | undefined): string | undefined {
  if (!counts || (counts.foreign === 0 && counts.neverStarted === 0)) return undefined;
  const parts: string[] = [];
  if (counts.foreign > 0) parts.push(`${counts.foreign} from a build this one does not know`);
  if (counts.neverStarted > 0) parts.push(`${counts.neverStarted} never sent a message`);
  return `Session hosts holding resources for nothing: ${parts.join(', ')}. aw stop <host or session id> ends one; aw doctor lists them.`;
}
