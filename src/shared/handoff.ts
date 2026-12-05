/**
 * The handoff card (#208, triage inbox S6, `docs/plans/triage-inbox.md` §5.2): what a finished
 * turn did, what it needs from the person, and the evidence, pinned at the top of the
 * conversation pane while the session is the person's turn.
 *
 * Everything here is pure, so the rules are tested without a browser: when the card shows,
 * what it says, which actions and overflow items it offers, the evidence flags its
 * `handoff.shown` record carries, and the turn's patch for *Open diff*. The pane
 * (`webview/conversation/handoff.ts`) only draws the result and posts the actions.
 *
 * Reads `AgentSession.turnDigest` (#206) and the read state (#203). The digest holds reply text
 * and paths: none of it is ever logged or put in an attention record.
 */
import type { HandoffEvidence } from './attention';
import type { ConvBlock } from './conversation';
import type { DashboardAction } from './messages';
import { formatDuration, type SessionDTO } from './model';
import { canCloseSession } from './rowMenu';
import { usageCellText } from './sessionUsage';
import type { ReadState, SnoozeChoice } from './readState';

/** At most this many file names are listed in the evidence column; the rest are counted. */
export const HANDOFF_MAX_FILES = 6;

export interface HandoffFile {
  /** As the digest has it: relative to the session folder when inside it. */
  label: string;
  /** Absolute, for the file viewer. */
  path: string;
}

export interface HandoffView {
  /** The card's read style. An expired snooze already reads `unread`, as the Inbox does. */
  read: ReadState;
  /** `Finished 12m ago`. */
  headline: string;
  /** After the headline: `you haven't reviewed it`, `Reviewed`, `Snoozed until 14:05`. */
  headNote: string;
  /** The agent is waiting on a reply (a question), not just done. */
  waiting: boolean;
  /** What it did: the reply's opening paragraph, and whether the reply says more. */
  did?: { text: string; more: boolean };
  /** What it needs from you: the ask or *Nothing blocking*, then a follow-up sentence. */
  needs: string[];
  tests?: { result: 'pass' | 'fail' | 'none'; text: string };
  /** Files the turn changed. Absent when unknown; `count: 0` when it changed none. */
  files?: { count: number; lines?: string; list: HandoffFile[]; more: number };
  /** Worktree or branch. */
  checkout?: string;
  /** The usage line the table shows (`3.1M tok · $24.2 est`). */
  usage?: string;
  /** *Ticket done*: the same action, and so the same confirm rule, as the row's ×. */
  close: { action: Extract<DashboardAction, 'dismiss' | 'archive'>; label: string; title: string };
  /** Flags for the `handoff.shown` record. */
  evidence: HandoffEvidence[];
}

type HandoffSession = Pick<SessionDTO, 'key' | 'status' | 'lastActivityAt'> &
  Partial<
    Pick<
      SessionDTO,
      | 'archived'
      | 'pendingQuestion'
      | 'pendingPlan'
      | 'read'
      | 'snoozeUntil'
      | 'turnDigest'
      | 'cwd'
      | 'worktree'
      | 'gitBranch'
      | 'usage'
      | 'runnerOwned'
      | 'pid'
    >
  >;

/**
 * Whether the card shows: the agent finished (`waiting` or `done`), nothing is asking (an open
 * question or plan is *Needs a decision*, drawn in the transcript), and it is not archived.
 * It hides while the session works and comes back with the next finished turn.
 */
export function showsHandoff(s: Pick<HandoffSession, 'status' | 'archived' | 'pendingQuestion' | 'pendingPlan'>): boolean {
  if (s.archived) return false;
  if (s.status !== 'waiting' && s.status !== 'done') return false;
  return s.pendingQuestion === undefined && s.pendingPlan === undefined;
}

/** The card's read style: the daemon's value, an expired snooze reading unread; no value reads reviewed (#203). */
export function handoffRead(s: Pick<HandoffSession, 'read' | 'snoozeUntil'>, now: number): ReadState {
  const read = s.read ?? 'reviewed';
  if (read === 'snoozed' && (s.snoozeUntil === undefined || s.snoozeUntil <= now)) return 'unread';
  return read;
}

/** Which evidence the card can show, for the record: tests that ran, files that changed, or none. */
export function handoffEvidence(d: SessionDTO['turnDigest']): HandoffEvidence[] {
  const flags: HandoffEvidence[] = [];
  if (d?.tests && d.tests.result !== 'none') flags.push('tests');
  if (d?.files && d.files.length > 0) flags.push('files');
  return flags.length > 0 ? flags : ['none'];
}

/** A digest path made absolute against the session folder. Absolute paths are kept. */
export function sessionFilePath(cwd: string | undefined, file: string): string {
  if (file.startsWith('/') || !cwd) return file;
  return `${cwd.replace(/\/+$/, '')}/${file.replace(/^\.\//, '')}`;
}

/** `14:05`, or `Tue 09:00` when not today. Local time. */
export function clockText(at: number, now: number): string {
  const d = new Date(at);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const today = new Date(now);
  if (d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate()) return hm;
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()]} ${hm}`;
}

const TEST_KIND_LABEL: Record<string, string> = {
  npm: 'npm test',
  vitest: 'vitest',
  jest: 'jest',
  pytest: 'pytest',
  go: 'go test',
  cargo: 'cargo test',
  dotnet: 'dotnet test',
};

/** The card's content, or undefined when it does not show. */
export function handoffView(s: HandoffSession, now: number): HandoffView | undefined {
  if (!showsHandoff(s)) return undefined;
  const d = s.turnDigest;
  const read = handoffRead(s, now);
  const endedAt = d?.endedAt ?? s.lastActivityAt;
  const headline = `Finished ${formatDuration(now - endedAt)} ago`;
  const headNote =
    read === 'unread' ? "you haven't reviewed it" : read === 'snoozed' && s.snoozeUntil !== undefined ? `Snoozed until ${clockText(s.snoozeUntil, now)}` : 'Reviewed';
  const waiting = s.status === 'waiting';

  const needs: string[] = [];
  if (waiting) needs.push(d?.ask ?? 'It is waiting for your reply.');
  else needs.push('Nothing blocking.');
  if (d?.followUp && d.followUp !== d.ask) needs.push(d.followUp);

  let tests: HandoffView['tests'];
  if (d?.tests) {
    const kind = d.tests.kind ? TEST_KIND_LABEL[d.tests.kind] ?? d.tests.kind : 'tests';
    tests =
      d.tests.result === 'pass'
        ? { result: 'pass', text: `✓ ${kind} passed` }
        : d.tests.result === 'fail'
          ? { result: 'fail', text: `✗ ${kind} failed` }
          : { result: 'none', text: 'no checks run' };
  }

  let files: HandoffView['files'];
  if (d?.files) {
    const lines = d.added !== undefined && d.removed !== undefined ? `+${d.added} −${d.removed}` : undefined;
    const shown = d.files.slice(0, HANDOFF_MAX_FILES);
    files = {
      count: d.files.length,
      ...(lines ? { lines } : {}),
      list: shown.map((f) => ({ label: f, path: sessionFilePath(s.cwd, f) })),
      more: d.files.length - shown.length,
    };
  }

  const checkout = s.worktree ? `worktree ${s.worktree}` : s.gitBranch && s.gitBranch !== 'HEAD' ? `branch ${s.gitBranch}` : undefined;
  const closable = canCloseSession(s as SessionDTO);

  return {
    read,
    headline,
    headNote,
    waiting,
    ...(d?.lead ? { did: { text: d.lead, more: d.leadMore === true } } : {}),
    needs,
    ...(tests ? { tests } : {}),
    ...(files ? { files } : {}),
    ...(checkout ? { checkout } : {}),
    ...(s.usage ? { usage: usageCellText(s.usage) } : {}),
    close: closable
      ? { action: 'dismiss', label: 'Ticket done · close session', title: 'Close the session, as × does: it asks first only while a turn is in flight. The transcript is kept.' }
      : { action: 'archive', label: 'Ticket done · archive', title: 'Nothing here to stop, so archive it, as × does for a session with no process.' },
    evidence: handoffEvidence(d),
  };
}

/**
 * What the card's DOM is built from, as one string: the view minus the headline's "N ago" (the
 * only part the clock moves every tick), plus the card's own UI state. Same key: the card only
 * updates its age text, so a redraw does not take the keyboard focus away (#208 review).
 */
export function handoffRenderKey(v: HandoffView, ui: { turn: string; folded: boolean; menuOpen: boolean; parked: boolean }): string {
  const { headline: _h, ...rest } = v;
  return JSON.stringify([rest, ui]);
}

/** The once-per-turn identity of a card, so `handoff.shown` is written once per turn shown, not per redraw. */
export function handoffTurnId(s: Pick<HandoffSession, 'key' | 'lastActivityAt' | 'turnDigest'>): string {
  return `${s.key}@${s.turnDigest?.endedAt ?? s.lastActivityAt}`;
}

/** An item of the card's overflow menu. */
export interface HandoffMenuItem {
  id: 'snooze-3h' | 'snooze-tomorrow' | 'mark-unread' | 'mark-reviewed' | 'park';
  label: string;
  title?: string;
  /** For the snooze items. */
  snooze?: SnoozeChoice;
}

/**
 * The overflow menu: the other snooze lengths, the read toggle the primary button is not
 * showing, and *Park* (#210) unless it is parked already.
 */
export function handoffMenuItems(read: ReadState, parked = false): HandoffMenuItem[] {
  const items: HandoffMenuItem[] = [
    { id: 'snooze-3h', label: 'Snooze 3 hours', snooze: '3h', title: 'It comes back unread in three hours' },
    { id: 'snooze-tomorrow', label: 'Snooze until tomorrow 9:00', snooze: 'tomorrow', title: 'It comes back unread tomorrow at 9:00' },
  ];
  if (read === 'reviewed') items.push({ id: 'mark-unread', label: 'Mark unread', title: 'Keep it on your list as unread' });
  else items.push({ id: 'mark-reviewed', label: 'Mark reviewed (stay here)', title: 'Mark it reviewed without moving on' });
  if (!parked) {
    items.push({
      id: 'park',
      label: 'Park',
      title: 'Put it away in Parked (marked reviewed). Nothing stops; it comes back by itself when it works, asks or finishes a new turn.',
    });
  }
  return items;
}

/**
 * The finished turn's changes as one unified diff, for *Open diff*: every edit after the last
 * prompt in the blocks the pane holds, each under a `---`/`+++` header naming its file. Empty
 * when none of them carries a patch (or the turn's start is not loaded and nothing after it
 * edited anything).
 */
export function turnPatchOf(blocks: readonly ConvBlock[], cwd?: string): string {
  let start = 0;
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i]!.kind === 'user') {
      start = i + 1;
      break;
    }
  }
  const parts: string[] = [];
  for (const b of blocks.slice(start)) {
    if (b.kind !== 'tool' || !b.result || b.parentToolUseId) continue;
    const diffs = b.result.diffs ?? (b.result.diff ? [b.result.diff] : []);
    for (const { file, patch } of diffs) {
      if (!patch.trim()) continue;
      if (/^(diff |--- )/.test(patch)) {
        parts.push(patch.replace(/\n+$/, ''));
        continue;
      }
      const name = relativeTo(cwd, file);
      parts.push(`--- a/${name}\n+++ b/${name}\n${patch.replace(/\n+$/, '')}`);
    }
  }
  return parts.join('\n');
}

function relativeTo(cwd: string | undefined, file: string): string {
  if (!cwd) return file.replace(/^\/+/, '');
  const root = `${cwd.replace(/\/+$/, '')}/`;
  return file.startsWith(root) ? file.slice(root.length) : file.replace(/^\/+/, '');
}
