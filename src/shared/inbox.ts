/**
 * The Inbox (#205, `docs/plans/triage-inbox.md` §2 D3/D6, §3): sessions grouped by what the
 * person has to do, not by agent status.
 *
 * - `decision`: an ask is open (a permission prompt, a question or a plan).
 * - `turn`: the agent finished and it is the person's turn; unread first.
 * - `running`: working, possibly stuck, or paused.
 * - `parked`, `snoozed`, `ended`: the folded footer.
 *
 * Archived sessions are in no group: they live in *All sessions* only. Statuses, `sectionOf`
 * and the status contract are unchanged; this only reads them.
 *
 * Pure: no Node and no DOM. The Inbox view (`webview/dashboard/inbox.ts`) draws the result;
 * S4 adds summary lines, S7 the next item (`nextItem` reads `InboxView`), S8 park actions.
 */
import type { AgentSession, SessionStatus } from './model';
import { projectGroupOf, workingElapsedMs } from './model';
import { isSnoozedAsk, type ReadView } from './readState';

export type InboxGroup = 'decision' | 'turn' | 'running' | 'parked' | 'snoozed' | 'ended';

/** The groups drawn as lists, in order. */
export const INBOX_MAIN_GROUPS = ['decision', 'turn', 'running'] as const;
/** The folded footer's groups, in order. */
export const INBOX_FOLD_GROUPS = ['parked', 'snoozed', 'ended'] as const;
export const INBOX_GROUPS: readonly InboxGroup[] = [...INBOX_MAIN_GROUPS, ...INBOX_FOLD_GROUPS];

export const INBOX_GROUP_LABEL: Record<InboxGroup, string> = {
  decision: 'Needs a decision',
  turn: 'Your turn',
  running: 'Running',
  parked: 'Parked',
  snoozed: 'Snoozed',
  ended: 'Ended',
};

/** The `inbox.*` settings (§7). */
export interface InboxSettings {
  /** The Inbox is the default route (`#/`). Off restores the session table there. */
  enabled: boolean;
  /** Reviewed and idle this long ⇒ parked. `0`: never auto-park. */
  parkAfterMinutes: number;
}

export const DEFAULT_INBOX_SETTINGS: InboxSettings = { enabled: true, parkAfterMinutes: 120 };

/** A setting read off disk, checked: a bad value falls back to the default, never throws. */
export function inboxSettingsOf(raw: { enabled?: unknown; parkAfterMinutes?: unknown }): InboxSettings {
  const enabled = typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_INBOX_SETTINGS.enabled;
  const n = Number(raw.parkAfterMinutes);
  const parkAfterMinutes = raw.parkAfterMinutes !== undefined && Number.isFinite(n) && n >= 0 ? n : DEFAULT_INBOX_SETTINGS.parkAfterMinutes;
  return { enabled, parkAfterMinutes };
}

/** What `inboxGroupOf` reads off a session. */
export type InboxSession = Pick<AgentSession, 'status' | 'lastActivityAt'> &
  Partial<Pick<AgentSession, 'archived' | 'paused' | 'pendingQuestion' | 'pendingPlan' | 'read' | 'snoozeUntil' | 'snoozedAsk' | 'parked' | 'turnDigest' | 'progress'>>;

/** An ask is open: a permission prompt (`blocked`), or a question or plan a runner holds. */
export function hasOpenAsk(s: Pick<InboxSession, 'status' | 'pendingQuestion' | 'pendingPlan'>): boolean {
  return s.status === 'blocked' || s.pendingQuestion !== undefined || s.pendingPlan !== undefined;
}

/** A question or a plan (a runner holds it), which the Inbox row can snooze; a permission prompt cannot be. */
export function isSnoozableAsk(s: { pendingQuestion?: unknown; pendingPlan?: unknown }): boolean {
  return s.pendingQuestion !== undefined || s.pendingPlan !== undefined;
}

function isTurnStatus(status: SessionStatus): boolean {
  return status === 'waiting' || status === 'done';
}

/** The read state the wire model carries; a live session without one reads `reviewed` (#203). */
export function sessionReadView(s: Pick<InboxSession, 'read' | 'snoozeUntil' | 'snoozedAsk' | 'parked'>): ReadView {
  return {
    read: s.read ?? 'reviewed',
    ...(s.snoozeUntil !== undefined ? { snoozeUntil: s.snoozeUntil } : {}),
    ...(s.snoozedAsk !== undefined ? { snoozedAsk: s.snoozedAsk } : {}),
    ...(s.parked ? { parked: true as const } : {}),
  };
}

/**
 * Which Inbox group a session belongs to (§3), first match wins. Undefined for archived.
 *
 * A snooze whose time has passed counts as unread here, without waiting for the daemon's
 * timer to flip it: the row comes back the moment the clock says so.
 */
export function inboxGroupOf(s: InboxSession, read: ReadView, now: number, settings: Pick<InboxSettings, 'parkAfterMinutes'>): InboxGroup | undefined {
  if (s.archived) return undefined;
  const snoozed = read.read === 'snoozed' && read.snoozeUntil !== undefined && read.snoozeUntil > now;
  // The question or plan the person snoozed from its row waits in Snoozed (W8, #207); a later
  // ask (another requestId) does not. A permission prompt cannot be snoozed: it holds the
  // agent's tool call open.
  if (hasOpenAsk(s) && !isSnoozedAsk(s, read, now)) return 'decision';
  if (s.status === 'ended') return 'ended';
  // Working beats a snooze: the daemon ends the snooze when the session wakes, and until its
  // next list says so the row is shown where the work is.
  if (s.status === 'busy' || s.status === 'stuck') return 'running';
  if (snoozed) return 'snoozed';
  if (s.paused) return 'running';
  if (isTurnStatus(s.status)) {
    // Not snoozed any more (checked above): an expired snooze is unread.
    if (read.read !== 'reviewed') return 'turn';
    const parkAfterMs = settings.parkAfterMinutes * 60_000;
    const idle = now - turnEndedAt(s);
    if (!read.parked && (parkAfterMs <= 0 || idle < parkAfterMs)) return 'turn';
  }
  return 'parked';
}

/** `inboxGroupOf` with the read state the session itself carries. */
export function inboxGroupOfSession(s: InboxSession, now: number, settings: Pick<InboxSettings, 'parkAfterMinutes'>): InboxGroup | undefined {
  return inboxGroupOf(s, sessionReadView(s), now, settings);
}

/** When the last turn ended: the digest's time when it has one, else the last activity. */
export function turnEndedAt(s: Pick<InboxSession, 'lastActivityAt' | 'turnDigest'>): number {
  return s.turnDigest?.endedAt ?? s.lastActivityAt;
}

/** Unread finished work: shows a dot and a bold title. Only meaningful in `turn`. */
export function isUnread(s: InboxSession, now: number): boolean {
  const r = sessionReadView(s);
  if (r.read === 'unread') return true;
  return r.read === 'snoozed' && (r.snoozeUntil === undefined || r.snoozeUntil <= now);
}

/**
 * How long until a running turn is likely done, the way the ETA column counts (`etaText`):
 * to the median while under it, then to p90. Past p90, or with no estimate, Infinity.
 */
export function etaRemainingMs(s: Pick<InboxSession, 'status' | 'progress'>, now: number): number {
  const p = s.progress;
  if (s.status !== 'busy' || !p?.pace) return Infinity;
  const elapsed = workingElapsedMs(p, now);
  const { p50Ms, p90Ms } = p.pace;
  if (elapsed >= p90Ms) return Infinity;
  return (elapsed < p50Ms ? p50Ms : p90Ms) - elapsed;
}

/**
 * The order inside a group (§3). Decision: longest wait first. Turn: unread first, then the
 * oldest finished turn first. Running: soonest ETA first, paused last. The folded groups:
 * most recent first, snoozed by the soonest to come back.
 */
export function compareInGroup(group: InboxGroup, now: number): (a: InboxSession, b: InboxSession) => number {
  switch (group) {
    case 'decision':
      return (a, b) => a.lastActivityAt - b.lastActivityAt;
    case 'turn':
      return (a, b) => Number(isUnread(b, now)) - Number(isUnread(a, now)) || turnEndedAt(a) - turnEndedAt(b);
    case 'running':
      return (a, b) => {
        const paused = Number(!!a.paused) - Number(!!b.paused);
        if (paused !== 0) return paused;
        const ea = etaRemainingMs(a, now);
        const eb = etaRemainingMs(b, now);
        if (ea !== eb) return ea === Infinity ? 1 : eb === Infinity ? -1 : ea - eb;
        return b.lastActivityAt - a.lastActivityAt;
      };
    case 'snoozed':
      return (a, b) => (a.snoozeUntil ?? Infinity) - (b.snoozeUntil ?? Infinity);
    default:
      return (a, b) => b.lastActivityAt - a.lastActivityAt;
  }
}

/** The project filter: everything, or one project (by the name the Project view groups on). */
export type InboxFilter = { project?: string };

export interface InboxProjectCount {
  name: string;
  count: number;
}

export interface InboxView<S extends InboxSession = InboxSession> {
  groups: Record<InboxGroup, S[]>;
  /** Projects with something in the working set (decision, turn, running), most first; the chosen one always. */
  projects: InboxProjectCount[];
  /** The working set's size across every project: what the *All* chip says. */
  total: number;
  /** Unread rows in `turn`, after the filter. */
  unread: number;
}

/**
 * The whole Inbox for one snapshot: every non-archived session in its group and order, after
 * the project filter. The project chips are counted before the filter, so they don't vanish.
 */
export function buildInbox<S extends InboxSession & Pick<AgentSession, 'projectName'>>(
  sessions: readonly S[],
  now: number,
  settings: Pick<InboxSettings, 'parkAfterMinutes'>,
  filter: InboxFilter = {},
): InboxView<S> {
  const groups: Record<InboxGroup, S[]> = { decision: [], turn: [], running: [], parked: [], snoozed: [], ended: [] };
  const perProject = new Map<string, number>();
  let total = 0;
  for (const s of sessions) {
    const group = inboxGroupOfSession(s, now, settings);
    if (!group) continue;
    const project = projectGroupOf(s);
    if (group === 'decision' || group === 'turn' || group === 'running') {
      total++;
      perProject.set(project, (perProject.get(project) ?? 0) + 1);
    }
    if (filter.project !== undefined && project !== filter.project) continue;
    groups[group].push(s);
  }
  for (const g of INBOX_GROUPS) groups[g].sort(compareInGroup(g, now));
  if (filter.project !== undefined && !perProject.has(filter.project)) perProject.set(filter.project, 0);
  const projects = [...perProject].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  const unread = groups.turn.filter((s) => isUnread(s, now)).length;
  return { groups, projects, total, unread };
}

/** `2 need a decision · 3 to review · 4 running`, leaving out what is zero; `All caught up` when nothing is. */
export function inboxCountsText(view: Pick<InboxView, 'groups'>): string {
  const d = view.groups.decision.length;
  const t = view.groups.turn.length;
  const r = view.groups.running.length;
  const parts = [d > 0 ? `${d} need${d === 1 ? 's' : ''} a decision` : '', t > 0 ? `${t} to review` : '', r > 0 ? `${r} running` : ''].filter(Boolean);
  return parts.length > 0 ? parts.join(' · ') : 'All caught up';
}

/** What a row's age measures: the wait for an ask, the time since the turn ended, else last activity. */
export function inboxAgeSince(s: InboxSession, group: InboxGroup): number {
  if (group === 'turn' || group === 'parked') return turnEndedAt(s);
  return s.lastActivityAt;
}

/** The project chip's hue, one of six: a stable hash of the repo name (§5.1). */
export const PROJECT_HUES = 6;
export function projectHue(name: string): number {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return h % PROJECT_HUES;
}
