/**
 * Working the Inbox queue (#209, triage inbox S7, `docs/plans/triage-inbox.md` §5.3, §6.2,
 * §6.3): the next item, the up-next bar, row order for J/K, the keyboard shortcuts, and the
 * throttled live announcement of the attention count.
 *
 * Pure: no Node and no DOM. The dashboard (`webview/dashboard/main.ts`) reads keys and runs the
 * actions; the conversation pane draws the up-next bar and the shortcut strip.
 */
import { etaRemainingMs, isUnread, INBOX_FOLD_GROUPS, INBOX_MAIN_GROUPS, isSnoozableAsk, type InboxGroup, type InboxSession, type InboxView } from './inbox';
import { canPark } from './parking';

// ---- the next item ----

export type NextTarget = 'decision' | 'turn';

export interface NextItem {
  key: string;
  target: NextTarget;
}

export interface NextOptions {
  /** Sessions just dealt with (reviewed, answered, snoozed, parked, closed) whose snapshot may still say otherwise. */
  skip?: readonly string[];
  /** The conversation on screen: N moves past it when anything else is waiting. */
  current?: string;
}

type Keyed = InboxSession & { key: string };

/** Everything that would count as "next", in order: decisions (longest wait first), then unread turns (oldest first). */
function candidates<S extends Keyed>(view: Pick<InboxView<S>, 'groups'>, now: number, skip: readonly string[]): NextItem[] {
  const out: NextItem[] = [];
  for (const s of view.groups.decision) if (!skip.includes(s.key)) out.push({ key: s.key, target: 'decision' });
  for (const s of view.groups.turn) if (!skip.includes(s.key) && isUnread(s, now)) out.push({ key: s.key, target: 'turn' });
  return out;
}

/**
 * The next Inbox item (§6.2 N): the oldest decision, else the oldest unread *Your turn*.
 * Undefined when nothing is waiting: *All caught up*.
 *
 * The open conversation is passed over when something else waits, so N always moves; when it is
 * the only thing waiting, it is the answer.
 */
export function nextItem<S extends Keyed>(view: Pick<InboxView<S>, 'groups'>, now: number, opts: NextOptions = {}): NextItem | undefined {
  const list = candidates(view, now, opts.skip ?? []);
  if (opts.current !== undefined && list.length > 1) {
    const other = list.find((c) => c.key !== opts.current);
    if (other) return other;
  }
  return list[0];
}

/** What the up-next bar counts (§5.3): decisions and unread turns, less what was just dealt with. */
export function upNextCounts<S extends Keyed>(view: Pick<InboxView<S>, 'groups'>, now: number, skip: readonly string[] = []): { decisions: number; reviews: number } {
  const list = candidates(view, now, skip);
  return { decisions: list.filter((c) => c.target === 'decision').length, reviews: list.filter((c) => c.target === 'turn').length };
}

/** `Up next: 1 decision · 3 reviews`, leaving out a zero; empty when both are zero (the bar hides). */
export function upNextText(c: { decisions: number; reviews: number }): string {
  const parts = [
    c.decisions > 0 ? `${c.decisions} decision${c.decisions === 1 ? '' : 's'}` : '',
    c.reviews > 0 ? `${c.reviews} review${c.reviews === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return parts.length > 0 ? `Up next: ${parts.join(' · ')}` : '';
}

/** `~4 min`, `under a minute`, `~1 h 5 min`. */
export function etaPhrase(ms: number): string {
  if (ms < 60_000) return 'under a minute';
  const min = Math.ceil(ms / 60_000);
  if (min < 60) return `~${min} min`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m > 0 ? `~${h} h ${m} min` : `~${h} h`;
}

/** The running session likely to finish first, and in how long; undefined when none has an estimate. */
export function soonestRunning<S extends Keyed>(view: Pick<InboxView<S>, 'groups'>, now: number): { key: string; ms: number } | undefined {
  let best: { key: string; ms: number } | undefined;
  for (const s of view.groups.running) {
    const ms = etaRemainingMs(s, now);
    if (ms !== Infinity && (!best || ms < best.ms)) best = { key: s.key, ms };
  }
  return best;
}

/** The *All caught up* line (§5.3, W3): with the soonest running ETA when there is one. */
export function caughtUpText<S extends Keyed>(view: Pick<InboxView<S>, 'groups'>, now: number): string {
  const soon = soonestRunning(view, now);
  if (soon) return `All caught up · next to finish in ${etaPhrase(soon.ms)}`;
  if (view.groups.running.length > 0) return `All caught up · ${view.groups.running.length} running`;
  return 'All caught up';
}

// ---- J / K ----

/** The rows J and K walk, in Inbox order: the main groups, then the fold's when it is open. */
export function rowOrder<S extends Keyed>(view: Pick<InboxView<S>, 'groups'>, foldOpen: boolean): string[] {
  const groups: InboxGroup[] = [...INBOX_MAIN_GROUPS, ...(foldOpen ? INBOX_FOLD_GROUPS : [])];
  return groups.flatMap((g) => view.groups[g].map((s) => s.key));
}

/** The row after (`1`) or before (`-1`) `current`; from nowhere, the first or the last. Stops at the ends. */
export function stepRow(order: readonly string[], current: string | undefined, dir: 1 | -1): string | undefined {
  if (order.length === 0) return undefined;
  const i = current === undefined ? -1 : order.indexOf(current);
  if (i < 0) return dir === 1 ? order[0] : order[order.length - 1];
  return order[Math.min(order.length - 1, Math.max(0, i + dir))];
}

// ---- shortcuts ----

export type ShortcutId = 'next' | 'down' | 'up' | 'open' | 'review' | 'snooze' | 'snoozePick' | 'allow' | 'deny' | 'close' | 'park' | 'help' | 'escape';

export interface ShortcutDef {
  id: ShortcutId;
  keys: string;
  label: string;
  /** Shown in the strip (with `?` last). J and K share one entry there. */
  strip: boolean;
}

/** §6.2, in the order the help dialog lists them. */
export const SHORTCUTS: readonly ShortcutDef[] = [
  { id: 'next', keys: 'N', label: 'Open the next item', strip: true },
  { id: 'down', keys: 'J', label: 'Next row', strip: true },
  { id: 'up', keys: 'K', label: 'Previous row', strip: true },
  { id: 'open', keys: 'Enter', label: 'Open the focused row', strip: true },
  { id: 'review', keys: 'R', label: 'Mark reviewed, then open the next item', strip: true },
  { id: 'snooze', keys: 'S', label: 'Snooze for an hour', strip: true },
  { id: 'snoozePick', keys: 'Shift+S', label: 'Snooze for…', strip: false },
  { id: 'allow', keys: 'A', label: 'Allow the focused permission', strip: true },
  { id: 'deny', keys: 'D', label: 'Deny the focused permission', strip: true },
  { id: 'close', keys: 'X', label: 'Close the session', strip: true },
  { id: 'park', keys: 'P', label: 'Park it', strip: true },
  { id: 'help', keys: '?', label: 'Shortcut help', strip: true },
  { id: 'escape', keys: 'Esc', label: 'Clear focus', strip: false },
];

export interface KeyLike {
  key: string;
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  isComposing?: boolean;
}

/** Which shortcut a key press is, if any. A modifier other than Shift is never one (Ctrl+N, ⌘R…). */
export function shortcutOf(e: KeyLike): ShortcutId | undefined {
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return undefined;
  if (e.key === '?') return 'help';
  if (e.key === 'Escape') return 'escape';
  if (e.key === 'Enter') return e.shiftKey ? undefined : 'open';
  const k = e.key.length === 1 ? e.key.toLowerCase() : '';
  if (e.shiftKey) return k === 's' ? 'snoozePick' : undefined;
  switch (k) {
    case 'n':
      return 'next';
    case 'j':
      return 'down';
    case 'k':
      return 'up';
    case 'r':
      return 'review';
    case 's':
      return 'snooze';
    case 'a':
      return 'allow';
    case 'd':
      return 'deny';
    case 'x':
      return 'close';
    case 'p':
      return 'park';
    default:
      return undefined;
  }
}

/** One element on the way from the key's target up to the document: what it is. */
export interface FocusNode {
  tag: string;
  role?: string | null;
  editable?: boolean;
}

const TEXT_TAGS = new Set(['input', 'textarea', 'select', 'dialog']);
const BLOCKING_ROLES = new Set(['dialog', 'alertdialog', 'listbox', 'combobox', 'menu', 'textbox', 'searchbox']);

/**
 * Whether a key pressed here belongs to what has focus (§6.2): any text field (the composer,
 * the find bar, the question stepper's box), the `@` and `/` pickers (listboxes), a menu or a
 * dialog. `chain` is the target first, then its ancestors.
 */
export function blocksShortcuts(chain: readonly FocusNode[]): boolean {
  return chain.some((n) => n.editable === true || TEXT_TAGS.has(n.tag.toLowerCase()) || (n.role ? BLOCKING_ROLES.has(n.role) : false));
}

// ---- which actions a row takes ----

export type KeyAction = 'review' | 'snooze' | 'allow' | 'deny' | 'close' | 'park';

/** What the key rules read off a session. */
export type KeySession = InboxSession & { key: string; permissionRequestId?: string };

/**
 * Whether a key's action applies to this row (§6.2, S7 acceptance):
 * - A and D: only a permission ask Agent Wrangler can answer, never a question or a plan;
 * - R: a finished turn with no ask open (after it, R moves on whatever it marked);
 * - S: a finished turn, or a question or plan (a permission cannot be snoozed);
 * - P: what Park allows (`canPark`);
 * - X: any live session (the × rules decide how it closes).
 */
export function keyActionApplies(action: KeyAction, s: KeySession): boolean {
  const finished = s.status === 'waiting' || s.status === 'done';
  const permission = s.status === 'blocked' && s.permissionRequestId !== undefined && !isSnoozableAsk(s);
  switch (action) {
    case 'allow':
    case 'deny':
      return permission;
    case 'review':
      return finished && !isSnoozableAsk(s) && s.read !== 'reviewed' && !s.archived;
    case 'snooze':
      return !s.archived && s.status !== 'blocked' && (isSnoozableAsk(s) || finished);
    case 'park':
      return canPark(s);
    case 'close':
      return !s.archived && s.status !== 'ended';
  }
}

/**
 * When a key's row joins the skip list (the 15 s "just dealt with" list `nextItem` passes over):
 * - `now`: the action was posted (A, D, S, P; R that marked something; X that archives);
 * - `on-confirm`: X's close may still be declined at its confirm, so only once the host says it
 *   closed (`dismissResult` ok);
 * - `never`: nothing was done (R with nothing to mark, any key that does not apply).
 */
export type KeySkip = 'now' | 'on-confirm' | 'never';

export function keySkip(action: KeyAction, applies: boolean, closeAction?: string): KeySkip {
  if (!applies) return 'never';
  if (action === 'close') return closeAction === 'archive' ? 'now' : 'on-confirm';
  return 'now';
}

// ---- the live region (§6.3) ----

/** `3 need you`, `1 needs you`, `Nothing needs you`. */
export function attentionAnnouncement(n: number): string {
  if (n <= 0) return 'Nothing needs you';
  return `${n} need${n === 1 ? 's' : ''} you`;
}

/** One announcement every this long at most. */
export const ANNOUNCE_INTERVAL_MS = 10_000;

/**
 * The polite live region's throttle: count changes are spoken at most once every 10 s, and a
 * change inside the window is spoken (as its latest value) when the window ends. The first
 * count is the baseline and is not spoken: loading the page is not news.
 */
export class ThrottledAnnouncer {
  private said: number | undefined;
  private latest: number | undefined;
  private lastAt = -Infinity;
  private pending = false;

  constructor(
    private readonly say: (text: string) => void,
    private readonly now: () => number,
    private readonly later: (run: () => void, ms: number) => void,
    private readonly intervalMs = ANNOUNCE_INTERVAL_MS,
  ) {}

  update(count: number): void {
    if (this.latest === undefined) {
      this.latest = count;
      this.said = count;
      return;
    }
    this.latest = count;
    if (count === this.said || this.pending) return;
    const wait = this.lastAt + this.intervalMs - this.now();
    if (wait <= 0) this.flush();
    else {
      this.pending = true;
      this.later(() => {
        this.pending = false;
        if (this.latest !== this.said) this.flush();
      }, wait);
    }
  }

  private flush(): void {
    this.said = this.latest;
    this.lastAt = this.now();
    this.say(attentionAnnouncement(this.latest ?? 0));
  }
}
