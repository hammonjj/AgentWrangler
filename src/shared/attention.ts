/**
 * Attention records (#201; `docs/plans/attention-metrics.md`): how sessions that need you get
 * noticed and handled, so the Sessions redesign is based on numbers.
 *
 * Metadata only: ids, enums, timestamps and durations. Never a prompt, a reply, a title, a
 * nickname, a path, a tool input or a hook payload. `session` is the session key, `project` the
 * repo name the Project column shows.
 *
 * Kinds are namespaced and stable; a reader ignores kinds it does not know, so later ones
 * (`session.reviewed`, `session.snoozed`, `inbox.next`) need no schema change. Every v1 kind and
 * field keeps its meaning; new fields are additive (`docs/plans/triage-inbox.md` §8.1).
 *
 * No Node and no DOM: bundled into the daemon and the browser.
 */

import type { ReadBy, ReadState } from './readState';
import type { ParkBy } from './parking';
import type { SuppressReason } from './notifyPolicy';

export const ATTENTION_VERSION = 1;

/** `discord` is only in records written while Discord existed; nothing writes it now. */
export type AttentionClient = 'loopback' | 'lan' | 'relay' | 'discord' | 'cli' | 'daemon';
export type AskKind = 'permission' | 'question' | 'plan';
export type AskAnswer = 'allow' | 'always' | 'deny' | 'answered' | 'approved' | 'changes';
/**
 * Which rule filed an idle turn under Waiting or Done (`needsReplyReason`). Never the text.
 * `none`: nothing asked, so Done. `unknown`: the provider did not say.
 */
export type IdleReason = 'question' | 'phrase' | 'request' | 'empty' | 'failed' | 'none' | 'unknown';
export type LifecycleAction =
  | 'started'
  | 'ended'
  | 'closed'
  | 'archived'
  | 'unarchived'
  | 'paused'
  | 'resumed'
  | 'taken-over'
  | 'released'
  | 'assigned'
  | 'unassigned';
export type StartedWhere = 'aw' | 'terminal' | 'editor' | 'other';
export type NotifyKind = 'waiting' | 'done' | 'ask';
export type NotifyChannel = 'tab' | 'mac' | 'push';
/** A channel as a record names it: records written while Discord existed may still say `discord`. */
export type RecordedNotifyChannel = NotifyChannel | 'discord';
export type PaneVia = 'row' | 'notification' | 'keyboard' | 'deeplink' | 'auto-ask' | 'new-tab' | 'back' | 'other';
/** `analytics` is only in old records: the page was removed (#220), and a tab no longer reports it. */
export type TabRoute = 'sessions' | 'agents' | 'jobs' | 'skills' | 'missions' | 'analytics' | 'preferences' | 'conversation' | 'inbox';
export type TabState = 'visible' | 'hidden' | 'focus' | 'blur';
export type FeatureVia = 'route' | 'cli';
/** Where a prompt was typed (#202): through Agent Wrangler, or in a terminal or editor it does not run. */
export type PromptWhere = 'aw' | 'outside';
/**
 * Is the person around (#202; `presenceOf` in `presence.ts`): `active` at the Mac or in a paired
 * tab, `idle` for a few minutes, `away` for longer, `asleep` while the Mac slept.
 */
export type PresenceState = 'active' | 'idle' | 'asleep' | 'away';
/** The Inbox's project filter (#205): everything, or one project. Never which project. */
export type InboxFilterKind = 'all' | 'project';
/** What the person did to an Inbox item (§8.2 `inbox.action`). Never the reply text or the command. */
export type InboxActionKind = 'allow' | 'deny' | 'always' | 'reply' | 'review' | 'snooze' | 'close' | 'park';
/** Where they did it: the row (#207), the handoff card, the row menu, a swipe, a key, a notice. */
export type InboxActionWhere = 'row' | 'handoff' | 'menu' | 'swipe' | 'key' | 'notification';
/** How a row was peeked at without opening it (#207, `rowPeekOf` in `inboxRow.ts`). */
export type RowPeekHow = 'hover' | 'tooltip' | 'expand';
/** What asked for the next Inbox item (#209, §8.2 `inbox.next`): N, a button, R / *Mark reviewed → next*, the up-next bar's Go. */
export type InboxNextVia = 'key' | 'button' | 'after-review' | 'upnext';
/** What the next item was: a decision, an unread turn, or nothing (*All caught up*). */
export type InboxNextTarget = 'decision' | 'turn' | 'none';

export const PANE_VIAS: readonly PaneVia[] = ['row', 'notification', 'keyboard', 'deeplink', 'auto-ask', 'new-tab', 'back', 'other'];
export const TAB_ROUTES: readonly TabRoute[] = ['sessions', 'agents', 'jobs', 'skills', 'missions', 'analytics', 'preferences', 'conversation', 'inbox'];
const TAB_STATES: readonly TabState[] = ['visible', 'hidden', 'focus', 'blur'];
export const INBOX_FILTER_KINDS: readonly InboxFilterKind[] = ['all', 'project'];
export const INBOX_ACTION_KINDS: readonly InboxActionKind[] = ['allow', 'deny', 'always', 'reply', 'review', 'snooze', 'close', 'park'];
export const INBOX_ACTION_WHERES: readonly InboxActionWhere[] = ['row', 'handoff', 'menu', 'swipe', 'key', 'notification'];
export const ROW_PEEK_HOWS: readonly RowPeekHow[] = ['hover', 'tooltip', 'expand'];
export const INBOX_NEXT_VIAS: readonly InboxNextVia[] = ['key', 'button', 'after-review', 'upnext'];
export const INBOX_NEXT_TARGETS: readonly InboxNextTarget[] = ['decision', 'turn', 'none'];
/** The longest `row.peek.ms` accepted off the wire (a minute, `PEEK_MAX_MS`). */
const MAX_PEEK_MS = 60_000;
/** What a handoff card could show as evidence (#208): tests that ran, files changed, or neither. */
export type HandoffEvidence = 'tests' | 'files' | 'none';
export const HANDOFF_EVIDENCE: readonly HandoffEvidence[] = ['tests', 'files', 'none'];
const READ_VALUES: readonly ReadState[] = ['unread', 'reviewed', 'snoozed'];

interface Base {
  v: number;
  id: string;
  /** ms epoch, on the daemon's clock. */
  at: number;
  session?: string;
  project?: string;
  provider?: string;
  client?: AttentionClient;
}

export type AttentionRecord = Base &
  (
    | { kind: 'status.changed'; from: string; to: string; source: 'hooks' | 'inference'; idle?: IdleReason }
    | { kind: 'ask.opened'; ask: AskKind; askId: string }
    | { kind: 'ask.answered'; ask: AskKind; askId?: string; answer?: AskAnswer; latencyMs?: number; outside?: true }
    | { kind: 'session.lifecycle'; action: LifecycleAction; where?: StartedWhere; how?: 'x' | 'menu' }
    /**
     * `group` (#202): one id shared by every channel that delivered the same event (tab, push and
     * once Discord for one finish), so deliveries and events can be told apart. Absent on v1 records.
     */
    /**
     * `digestOf` (#211): the batched notice for finished work left unread, and how many sessions
     * it counted. A digest has no `session`; its `notify` is `done`.
     */
    | { kind: 'notify.sent'; notify: NotifyKind; channel: RecordedNotifyChannel; group?: string; digestOf?: number }
    /** A notice the policy did not send (#211), and why. `session` when it was about one. */
    | { kind: 'notify.suppressed'; reason: SuppressReason }
    /** *Mute* was turned on (#211) for `ms`. */
    | { kind: 'notify.muted'; ms: number }
    /** A prompt reached a session (#202): from a `UserPromptSubmit` hook, or a send through Agent Wrangler. */
    | { kind: 'prompt.submitted'; where: PromptWhere }
    /** The person's presence changed (#202). Written on change only; `asleep` is dated to when the sleep began. */
    | { kind: 'presence'; state: PresenceState }
    | {
        kind: 'load.sample';
        live: number;
        busy: number;
        permission: number;
        question: number;
        plan: number;
        waiting: number;
        done: number;
        stuck: number;
        paused: number;
        /** The v1 count (`attentionV1`): blocked + waiting. Kept as it was (§8.1). */
        attention: number;
        /** D1's count (#204, `attentionTotal`): asks + unread waiting/done. Absent before S2. */
        attentionV2?: number;
      }
    | { kind: 'pane.opened'; via: PaneVia }
    | { kind: 'pane.left'; visibleMs: number; scrolledToEnd: boolean; replied: boolean }
    | { kind: 'compose.sent'; queued: boolean; hadAttachment: boolean }
    | { kind: 'tab.visibility'; state: TabState; route: TabRoute }
    | { kind: 'notify.clicked'; nid?: string }
    /** Triage read state (#203): one per transition. `snoozeMs`: how long a snooze was set for. */
    | { kind: 'session.read'; read: ReadState; by: ReadBy; snoozeMs?: number }
    /**
     * Parking (#210, §8.2): a session went into or out of the Inbox's Parked group. `idleMs`: how
     * long it had been idle since its last turn ended, measured before whatever woke it.
     */
    | { kind: 'session.parked'; by: ParkBy; idleMs: number }
    | { kind: 'session.unparked'; by: ParkBy; idleMs: number }
    /** A feature was used (#214): `feature` is a fixed name (`route.missions`, `cli.job.add`), never an argument. */
    | { kind: 'feature.used'; feature: string; via: FeatureVia }
    /** The Inbox's project filter was changed (#205, §8.2). No project name. */
    | { kind: 'inbox.filter'; filter: InboxFilterKind }
    /** An Inbox action (#207, §8.2): what and where. The answer itself is `ask.answered`. */
    | { kind: 'inbox.action'; action: InboxActionKind; where: InboxActionWhere }
    /** A row looked at without opening it (#207): hovered at least 600 ms. `ms` capped at a minute. */
    | { kind: 'row.peek'; how: RowPeekHow; ms: number }
    /** A handoff card was shown for a finished turn (#208): once per turn per tab. `evidence`: flags, `['none']` for neither. */
    | { kind: 'handoff.shown'; read: ReadState; evidence: HandoffEvidence[] }
    /** The next Inbox item was asked for (#209, §8.2). `session`: the one it opened; none for `target: none`. */
    | { kind: 'inbox.next'; via: InboxNextVia; target: InboxNextTarget }
  );

export type AttentionKind = AttentionRecord['kind'];

/** What a browser tab reports, before the daemon stamps `at` and `client`. */
export type AttentionReport = { id: string; session?: string } & (
  | { kind: 'pane.opened'; via: PaneVia }
  | { kind: 'pane.left'; visibleMs: number; scrolledToEnd: boolean; replied: boolean }
  | { kind: 'compose.sent'; queued: boolean; hadAttachment: boolean }
  | { kind: 'tab.visibility'; state: TabState; route: TabRoute }
  /** `tag`: the notice's tag, which the daemon maps back to its `notify.sent`. */
  | { kind: 'notify.clicked'; tag?: string }
  /** The tab moved to a workbench route (#214). */
  | { kind: 'feature.used'; route: TabRoute }
  /** The Inbox's project filter changed (#205). */
  | { kind: 'inbox.filter'; filter: InboxFilterKind }
  /** An Inbox action (#207; the handoff card's, #208). */
  | { kind: 'inbox.action'; action: InboxActionKind; where: InboxActionWhere }
  /** A row peek (#207). */
  | { kind: 'row.peek'; how: RowPeekHow; ms: number }
  /** A handoff card was shown for a finished turn (#208). */
  | { kind: 'handoff.shown'; read: ReadState; evidence: HandoffEvidence[] }
  /** The next Inbox item was asked for (#209). */
  | { kind: 'inbox.next'; via: InboxNextVia; target: InboxNextTarget }
);

/** A report id: short, URL-safe, random; not a secret. */
const REPORT_ID = /^[A-Za-z0-9_-]{6,32}$/;
/** A session key as the store spells it: `<provider>:<id>`, ids only. */
const SESSION_KEY = /^[a-z]{2,12}:[A-Za-z0-9._-]{1,128}$/;
/** A notice tag as `createApp` writes it: `attention:<key>:<status>`. */
const NOTICE_TAG = /^[a-z-]{1,24}:[A-Za-z0-9.:_-]{1,200}$/;
const MAX_VISIBLE_MS = 7 * 24 * 60 * 60 * 1000;

export function newReportId(random: () => number = Math.random): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let id = '';
  for (let i = 0; i < 12; i++) id += alphabet[Math.floor(random() * alphabet.length)];
  return id;
}

export function isSessionKey(value: unknown): value is string {
  return typeof value === 'string' && SESSION_KEY.test(value);
}

/**
 * A report off the wire, checked. Foreign input: unknown kinds, wrong types, ids of the wrong
 * shape and out-of-range numbers are refused whole, and only the fields named here survive.
 */
export function parseAttentionReport(body: unknown): AttentionReport | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const m = body as Record<string, unknown>;
  if (typeof m.id !== 'string' || !REPORT_ID.test(m.id)) return undefined;
  if (m.session !== undefined && !isSessionKey(m.session)) return undefined;
  const base = { id: m.id, ...(m.session !== undefined ? { session: m.session as string } : {}) };
  const bool = (v: unknown): v is boolean => typeof v === 'boolean';
  switch (m.kind) {
    case 'pane.opened':
      if (!base.session || !PANE_VIAS.includes(m.via as PaneVia)) return undefined;
      return { ...base, kind: 'pane.opened', via: m.via as PaneVia };
    case 'pane.left': {
      const ms = m.visibleMs;
      if (!base.session || typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > MAX_VISIBLE_MS) return undefined;
      if (!bool(m.scrolledToEnd) || !bool(m.replied)) return undefined;
      return { ...base, kind: 'pane.left', visibleMs: Math.round(ms), scrolledToEnd: m.scrolledToEnd, replied: m.replied };
    }
    case 'compose.sent':
      if (!base.session || !bool(m.queued) || !bool(m.hadAttachment)) return undefined;
      return { ...base, kind: 'compose.sent', queued: m.queued, hadAttachment: m.hadAttachment };
    case 'tab.visibility':
      if (!TAB_STATES.includes(m.state as TabState) || !TAB_ROUTES.includes(m.route as TabRoute)) return undefined;
      return { ...base, kind: 'tab.visibility', state: m.state as TabState, route: m.route as TabRoute };
    case 'notify.clicked':
      if (m.tag !== undefined && (typeof m.tag !== 'string' || !NOTICE_TAG.test(m.tag))) return undefined;
      return { ...base, kind: 'notify.clicked', ...(m.tag !== undefined ? { tag: m.tag as string } : {}) };
    case 'feature.used':
      if (!TAB_ROUTES.includes(m.route as TabRoute)) return undefined;
      return { ...base, kind: 'feature.used', route: m.route as TabRoute };
    case 'inbox.filter':
      if (!INBOX_FILTER_KINDS.includes(m.filter as InboxFilterKind)) return undefined;
      return { id: base.id, kind: 'inbox.filter', filter: m.filter as InboxFilterKind };
    case 'inbox.action':
      if (!base.session || !INBOX_ACTION_KINDS.includes(m.action as InboxActionKind) || !INBOX_ACTION_WHERES.includes(m.where as InboxActionWhere)) return undefined;
      return { ...base, kind: 'inbox.action', action: m.action as InboxActionKind, where: m.where as InboxActionWhere };
    case 'row.peek': {
      const ms = m.ms;
      if (!base.session || !ROW_PEEK_HOWS.includes(m.how as RowPeekHow)) return undefined;
      if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > MAX_PEEK_MS) return undefined;
      return { ...base, kind: 'row.peek', how: m.how as RowPeekHow, ms: Math.round(ms) };
    }
    case 'handoff.shown': {
      if (!base.session || !READ_VALUES.includes(m.read as ReadState) || !Array.isArray(m.evidence)) return undefined;
      const flags = m.evidence as unknown[];
      if (flags.length === 0 || flags.length > HANDOFF_EVIDENCE.length || !flags.every((f) => HANDOFF_EVIDENCE.includes(f as HandoffEvidence))) return undefined;
      const evidence = HANDOFF_EVIDENCE.filter((f) => flags.includes(f));
      if (evidence.includes('none') && evidence.length > 1) return undefined;
      return { ...base, kind: 'handoff.shown', read: m.read as ReadState, evidence };
    }
    case 'inbox.next': {
      if (!INBOX_NEXT_VIAS.includes(m.via as InboxNextVia) || !INBOX_NEXT_TARGETS.includes(m.target as InboxNextTarget)) return undefined;
      // An opened item names its session; *All caught up* has none to name.
      if ((m.target === 'none') !== !base.session) return undefined;
      return { ...base, kind: 'inbox.next', via: m.via as InboxNextVia, target: m.target as InboxNextTarget };
    }
    default:
      return undefined;
  }
}

/** The feature name a workbench route is recorded under. */
export function routeFeature(route: TabRoute): string {
  return `route.${route}`;
}

/** What a notice's tag says it was about (`attention:<key>:<status>`), or undefined for any other notice. */
export function noticeKindOfTag(tag: string | undefined): { session: string; notify: NotifyKind } | undefined {
  if (!tag?.startsWith('attention:')) return undefined;
  const rest = tag.slice('attention:'.length);
  const cut = rest.lastIndexOf(':');
  if (cut <= 0) return undefined;
  const session = rest.slice(0, cut);
  const status = rest.slice(cut + 1);
  const notify: NotifyKind | undefined = status === 'blocked' ? 'ask' : status === 'done' ? 'done' : status === 'waiting' ? 'waiting' : undefined;
  return notify && isSessionKey(session) ? { session, notify } : undefined;
}
