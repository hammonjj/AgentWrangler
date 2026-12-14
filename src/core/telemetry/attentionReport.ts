/**
 * `aw metrics attention` (#201; `docs/plans/attention-metrics.md` § Report): what the attention
 * records say about how sessions that need you get noticed and handled.
 *
 * Pure: a record stream in, a summary out, so it is tested on synthetic streams. The summary has
 * no session keys: aggregates and per-project counts only, safe to paste into a conversation.
 *
 * "Needs you" is a session going to `waiting`, `done` or `blocked` (asking). A *look* is the next
 * `pane.opened` for it. A session already on screen in a visible tab when it changed was seen
 * live, not looked at later.
 */
import type { AttentionRecord, FeatureVia, IdleReason, PresenceState, PromptWhere } from '../../shared/attention';
import { percentile } from '../../shared/trace';

const MIN = 60_000;
const HOUR = 60 * MIN;
/** A done session picked up again this soon was probably not done. */
const QUICK_REPLY_MS = 5 * MIN;
/** A look under this long is a glance. */
const QUICK_LOOK_MS = 10_000;
/** A notice nobody looked at within this long did not work. */
const NOTICE_LOOK_MS = 30 * MIN;
/** Needs-you this long with no look is "left sitting". */
const SITTING_MS = 60 * MIN;
/** No record for this long is downtime (daemon stopped, Mac asleep), not backlog. */
const GAP_MS = 15 * MIN;
/** A load sample stands for at most this long. */
const SAMPLE_SPAN_MS = 10 * MIN;
/** Notices for one session this close together are one notice (tab and push for the same change). */
const NOTICE_SAME_MS = 60_000;

export type NeedKind = 'waiting' | 'done' | 'asking';

export interface Dist {
  n: number;
  median?: number;
  p75?: number;
  p90?: number;
  max?: number;
}

export interface AttentionSummary {
  window: { since: number; until: number; records: number; sessions: number; projects: number };
  timeToFirstLook: {
    /** ms from needing you to the next look. */
    overall: Dist;
    byStatus: Record<NeedKind, Dist>;
    byVia: Record<string, Dist>;
    /** Already on screen when it changed. */
    seenLive: number;
    /** Went back to work with no look here: answered in a terminal, Discord or `aw`. */
    resolvedWithoutLook: number;
    /** Closed, archived or ended with no look. */
    closedWithoutLook: number;
  };
  backlog: { peak: number; median: number; minutesAtLeast3: number; minutesSampled: number };
  decisions: Record<string, Dist & { clients: Record<string, number> }>;
  lifecycle: {
    sessions: number;
    closed: number;
    archived: number;
    firstBusyToFirstDone: Dist;
    firstDoneToClosed: Dist;
    firstBusyToLastActivity: Dist;
    /** done → busy → done cycles per closed or archived session. */
    roundTrips: Dist;
  };
  load: { live: Dist; busy: Dist; needsYou: Dist; minutesSampled: number };
  switching: { looks: number; activeHours: number; looksPerActiveHour?: number; quickLooks: number; reads: number };
  notifications: {
    sent: number;
    byChannel: Record<string, number>;
    clicked: number;
    firstLooks: number;
    firstLooksViaNotification: number;
    shareViaNotification?: number;
    /** Distinct notices (one per session per minute) with no look at their session within 30 min. */
    notices: number;
    unlookedWithin30m: number;
  };
  heuristic: {
    doneEpisodes: number;
    /** Done, then picked up again within 5 min: probably misfiled. */
    doneReplyWithin5m: number;
    waitingEpisodes: number;
    /** Waiting, then closed, archived or ended with no reply. */
    waitingClosedWithoutReply: number;
    doneReasons: Partial<Record<IdleReason, number>>;
    waitingReasons: Partial<Record<IdleReason, number>>;
  };
  leftSitting: { total: number; byProject: Record<string, number> };
  projects: Record<string, { needsYou: number; looks: number; leftSitting: number }>;
  /** Feature usage (#214): uses and last use per feature name. */
  features: Record<string, FeatureUse>;
  // ---- Added by #202 (`docs/plans/triage-inbox.md` §8.3). Everything above keeps its v1 meaning. ----
  /** Minutes in each presence state, from the first `presence` record on. */
  presence: { records: number; minutes: Record<PresenceState, number> };
  /**
   * Time to first look counting only `presence: active` time. Only waits that began after the
   * first presence record count; the rest are `unmeasured` (the v1 figure still has them).
   */
  activeFirstLook: { overall: Dist; byStatus: Record<NeedKind, Dist>; unmeasured: number };
  /** Prompts by where they were typed. */
  outsideWork: { prompts: Record<PromptWhere, number>; reviewsOutside: number };
  /** Each local hour of the day with any data: the backlog median and the first-look median of waits that began in it. */
  byHour: { hour: number; backlogMedian: number; minutesSampled: number; firstLooks: number; firstLookMedian?: number }[];
  // ---- Added by #211 (§8.3 "Notifications (v2)"). ----
  /**
   * The notification policy: deliveries (`notify.sent`) against events (distinct groups), by
   * kind and channel; digests and how many sessions they counted; notices held back by reason;
   * mutes and their total length.
   */
  notificationsV2: {
    deliveries: number;
    events: number;
    byKind: Record<string, number>;
    byChannel: Record<string, number>;
    digests: number;
    digestSessions: number;
    suppressed: Record<string, number>;
    mutes: number;
    mutedMs: number;
  };
  /**
   * Attention (v2) backlog (#204, triage inbox §8.3): D1's count (asks + unread finished work)
   * from `load.sample.attentionV2`, time-weighted. Samples written before S2 have no v2 figure
   * and are left out, so `minutesSampled` says how much of the window it covers.
   */
  attentionV2: { peak: number; median: number; minutesAtLeast3: number; minutesSampled: number };
  // ---- Added by #209 (§8.3 "Inbox flow" and "Where actions happen"). ----
  /**
   * Inbox flow: `inbox.next` by what asked and what it found, per active hour (the v1 active
   * hours); the share of explicit reviews (`session.read: reviewed` by button, key or swipe)
   * followed by R / *Mark reviewed → next*; and *All caught up* (`target: none`) per day.
   */
  inboxFlow: {
    nexts: number;
    byVia: Record<string, number>;
    byTarget: Record<string, number>;
    perActiveHour?: number;
    reviews: number;
    reviewsThenNext: number;
    caughtUp: number;
    caughtUpPerDay: number;
  };
  /**
   * Where actions happen: `inbox.action` by `where` and by `action`; and asks answered
   * (`ask.answered`) from an Inbox row or key (permission answers), outside Agent Wrangler, from
   * Discord or `aw`, or elsewhere in Agent Wrangler (the conversation or the table's card).
   */
  actionsWhere: {
    byWhere: Record<string, number>;
    byAction: Record<string, number>;
    asksAnswered: { total: number; inbox: number; outside: number; discordOrCli: number; conversation: number };
  };
  // ---- Added by #213 (§8.3 "Time to review", "Parking" and "Glances"). ----
  /**
   * Time to review: a turn ending (`status.changed` to `waiting`/`done` from `busy`, `stuck` or
   * `blocked`, the read-state rule) → the next `session.read: reviewed` for that session, overall
   * and by the review's `by`. `unreviewed`: turns that ended with no review before the next turn
   * ended or the window closed.
   */
  timeToReview: { overall: Dist; byBy: Record<string, Dist>; unreviewed: number };
  /**
   * Parking: `session.parked` / `session.unparked` by `by` (`woke` = a parked session that started
   * work again by itself), and the parked count at each load sample, time-weighted like the load,
   * next to what the Inbox shows (live − parked). Sessions parked before the window starts are not
   * known, so the parked count can read low at its start.
   */
  parking: { parks: Record<string, number>; unparks: Record<string, number>; woke: number; parked: Dist; visible: Dist; minutesSampled: number };
  /**
   * Glances: opens under 10 s (the v1 quick looks, from `pane.left`) next to `row.peek`, a row
   * looked at without opening it. Does the row summary replace opens?
   */
  glances: { opens: number; quickOpens: number; quickShare?: number; peeks: number; peeksByHow: Record<string, number>; peekMs: Dist };
}

export interface SummarizeOptions {
  /** The local hour (0–23) of a time; default the machine's time zone. */
  hourOf?: (ms: number) => number;
}

/**
 * Features taken out of the app. Their records still parse and their rows stay in the report
 * (workflow plan §0); this list is the removal note printed under the feature usage.
 */
export const REMOVED_FEATURES: ReadonlyArray<readonly [feature: string, note: string]> = [['route.analytics', 'the Analytics page was removed (#220); per-turn telemetry is still recorded']];

export interface FeatureUse {
  count: number;
  /** ms epoch of the latest use in the window. */
  lastUsed: number;
  via: FeatureVia;
}

interface SessionState {
  project: string;
  status?: string;
  pending?: { since: number; kind: NeedKind };
  viewing: boolean;
  firstBusy?: number;
  firstDone?: number;
  lastActivity?: number;
  closedAt?: number;
  doneAt?: number;
  sawDone: boolean;
  busyAfterDone: boolean;
  roundTrips: number;
  waitingOpen: boolean;
}

export function dist(values: readonly number[]): Dist {
  if (values.length === 0) return { n: 0 };
  return {
    n: values.length,
    median: percentile(values, 0.5),
    p75: percentile(values, 0.75),
    p90: percentile(values, 0.9),
    max: Math.max(...values),
  };
}

/** Percentiles of `value` weighted by how long each held. */
export function weightedDist(points: readonly { value: number; weight: number }[]): Dist {
  const rows = points.filter((p) => p.weight > 0).sort((a, b) => a.value - b.value);
  const total = rows.reduce((t, p) => t + p.weight, 0);
  if (total === 0) return { n: 0 };
  const at = (q: number) => {
    let acc = 0;
    for (const p of rows) {
      acc += p.weight;
      if (acc >= q * total) return p.value;
    }
    return rows[rows.length - 1]!.value;
  };
  return { n: rows.length, median: at(0.5), p75: at(0.75), p90: at(0.9), max: rows[rows.length - 1]!.value };
}

/** `7d`, `12h`, `30m`, `2w` in ms; undefined for anything else. */
export function parseSince(text: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([mhdw])$/.exec(text.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = { m: MIN, h: HOUR, d: 24 * HOUR, w: 7 * 24 * HOUR }[m[2] as 'm' | 'h' | 'd' | 'w'];
  return n > 0 ? n * unit : undefined;
}

/**
 * `--until`: `2026-12-04` is the end of that day in local time (so the day is included); a full
 * ISO time is that instant. Undefined for anything else.
 */
export function parseUntil(text: string): number | undefined {
  const t = text.trim();
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t);
  if (day) {
    const [y, m, d] = [Number(day[1]), Number(day[2]), Number(day[3])];
    const start = new Date(y, m - 1, d);
    if (start.getFullYear() !== y || start.getMonth() !== m - 1 || start.getDate() !== d) return undefined;
    return new Date(y, m - 1, d + 1).getTime() - 1;
  }
  if (!/^\d{4}-\d{2}-\d{2}T/.test(t)) return undefined;
  const ms = Date.parse(t);
  return Number.isFinite(ms) ? ms : undefined;
}

/** The local date of a time, `YYYY-MM-DD`: a snapshot's file name. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const BROWSER = new Set(['loopback', 'lan', 'relay']);

/**
 * The kinds the report was defined over before #202 (#201, plus #214's `feature.used`). Its
 * figures read these and nothing else (`docs/plans/triage-inbox.md` §8.1).
 */
export const V1_KINDS: ReadonlySet<string> = new Set([
  'feature.used',
  'status.changed',
  'ask.opened',
  'ask.answered',
  'session.lifecycle',
  'notify.sent',
  'load.sample',
  'pane.opened',
  'pane.left',
  'compose.sent',
  'tab.visibility',
  'notify.clicked',
]);

export function summarizeAttention(records: readonly AttentionRecord[], window: { since: number; until: number }, opts: SummarizeOptions = {}): AttentionSummary {
  const recs = records.filter((r) => r.at >= window.since && r.at <= window.until).sort((a, b) => a.at - b.at);
  const sessions = new Map<string, SessionState>();
  const projects: AttentionSummary['projects'] = {};
  const projectRow = (p: string) => (projects[p] ??= { needsYou: 0, looks: 0, leftSitting: 0 });
  const stateOf = (r: AttentionRecord): SessionState | undefined => {
    if (!r.session) return undefined;
    let s = sessions.get(r.session);
    if (!s) {
      s = { project: r.project ?? 'unknown', viewing: false, sawDone: false, busyAfterDone: false, roundTrips: 0, waitingOpen: false };
      sessions.set(r.session, s);
    } else if (r.project && s.project === 'unknown') s.project = r.project;
    return s;
  };

  const ttfl: { ms: number; kind: NeedKind; via: string; since: number; at: number }[] = [];
  // #202: presence as a step function, and prompts by where.
  const presenceSteps: { at: number; state: PresenceState }[] = [];
  const prompts: Record<PromptWhere, number> = { aw: 0, outside: 0 };
  let reviewsOutside = 0;
  // #211: the notification policy.
  const noticeGroups = new Set<string>();
  const noticeByKind: Record<string, number> = {};
  const suppressed: Record<string, number> = {};
  let digests = 0;
  let digestSessions = 0;
  // Every delivery, digests included (v2); v1's `sent`/`byChannel` leave digests out (§8.1).
  let deliveries = 0;
  const deliveriesByChannel: Record<string, number> = {};
  const digestGroups = new Set<string>();
  let mutes = 0;
  let mutedMs = 0;
  // #209: the Inbox flow and where actions happen.
  const nextByVia: Record<string, number> = {};
  const nextByTarget: Record<string, number> = {};
  let nexts = 0;
  let explicitReviews = 0;
  const actionByWhere: Record<string, number> = {};
  const actionByAction: Record<string, number> = {};
  let inboxAnswers = 0;
  let asksAnswered = 0;
  let asksOutside = 0;
  let asksDiscordOrCli = 0;
  // #213: time to review, parking, glances.
  const turnEndedAt = new Map<string, number>();
  const reviewMs: { ms: number; by: string }[] = [];
  let unreviewed = 0;
  const parkedNow = new Set<string>();
  const parks: Record<string, number> = {};
  const unparks: Record<string, number> = {};
  const parkedAtSample: number[] = [];
  const peekMs: number[] = [];
  const peeksByHow: Record<string, number> = {};
  let seenLive = 0;
  let resolvedWithoutLook = 0;
  let closedWithoutLook = 0;
  const sitting: Record<string, number> = {};
  let sittingTotal = 0;
  const sat = (s: SessionState, at: number) => {
    if (s.pending && at - s.pending.since > SITTING_MS) {
      sitting[s.project] = (sitting[s.project] ?? 0) + 1;
      sittingTotal++;
      projectRow(s.project).leftSitting++;
    }
  };

  // Backlog as a step function: how many sessions are pending, from each change on.
  const backlogSteps: { at: number; count: number }[] = [];
  let pendingCount = 0;
  const setPending = (s: SessionState, at: number, next: SessionState['pending']) => {
    const before = s.pending ? 1 : 0;
    s.pending = next;
    const after = next ? 1 : 0;
    if (before !== after) {
      pendingCount += after - before;
      backlogSteps.push({ at, count: pendingCount });
    }
  };

  const decisions: Record<string, { ms: number[]; clients: Record<string, number> }> = {};
  const lookTimes = new Map<string, number[]>();
  const noticeRecs: { session: string; at: number }[] = [];
  const byChannel: Record<string, number> = {};
  let sent = 0;
  let clicked = 0;
  const features: Record<string, FeatureUse> = {};
  let looks = 0;
  let quickLooks = 0;
  let reads = 0;
  let firstLooksViaNotification = 0;
  const activeHours = new Set<number>();
  const samples: Extract<AttentionRecord, { kind: 'load.sample' }>[] = [];
  let tabVisible = true;
  let closed = 0;
  let archived = 0;
  let doneEpisodes = 0;
  let doneReplyWithin5m = 0;
  let waitingEpisodes = 0;
  let waitingClosedWithoutReply = 0;
  const doneReasons: Partial<Record<IdleReason, number>> = {};
  const waitingReasons: Partial<Record<IdleReason, number>> = {};
  const recordTimes: number[] = [];

  const close = (s: SessionState, at: number) => {
    if (s.pending) {
      sat(s, at);
      closedWithoutLook++;
      setPending(s, at, undefined);
    }
    if (s.waitingOpen) {
      waitingClosedWithoutReply++;
      s.waitingOpen = false;
    }
  };

  /** #211's section: every delivery (digests included), events (groups) and digests. */
  const countDelivery = (r: Extract<AttentionRecord, { kind: 'notify.sent' }>): void => {
    deliveries++;
    deliveriesByChannel[r.channel] = (deliveriesByChannel[r.channel] ?? 0) + 1;
    noticeGroups.add(r.group ?? r.id);
    noticeByKind[r.notify] = (noticeByKind[r.notify] ?? 0) + 1;
    if (r.digestOf !== undefined) {
      digests++;
      digestSessions += r.digestOf;
      if (r.group !== undefined) digestGroups.add(r.group);
    }
  };

  let v1Records = 0;
  for (const r of recs) {
    // A digest (#211) is a `notify.sent` v1 never had, and a tap on one (joined by its group) a
    // v1 tap it never had: like a later kind, neither may move a v1 figure (§8.1).
    const digest = (r.kind === 'notify.sent' && r.digestOf !== undefined) || (r.kind === 'notify.clicked' && r.nid !== undefined && digestGroups.has(r.nid));
    // Kinds added after v1 (#202 on) feed only the sections added with them: the v1 figures
    // (record and session counts, downtime gaps, everything below) see the stream they always saw.
    if (!V1_KINDS.has(r.kind) || digest) {
      if (r.kind === 'notify.sent') countDelivery(r);
      else if (r.kind === 'presence') presenceSteps.push({ at: r.at, state: r.state });
      else if (r.kind === 'prompt.submitted' && (r.where === 'aw' || r.where === 'outside')) prompts[r.where]++;
      else if (r.kind === 'session.read' && r.read === 'reviewed') {
        if (r.by === 'outside') reviewsOutside++;
        if (r.by === 'button' || r.by === 'key' || r.by === 'swipe') explicitReviews++;
        const ended = r.session !== undefined ? turnEndedAt.get(r.session) : undefined;
        if (ended !== undefined) {
          reviewMs.push({ ms: r.at - ended, by: r.by });
          turnEndedAt.delete(r.session!);
        }
      } else if (r.kind === 'session.parked') {
        parks[r.by] = (parks[r.by] ?? 0) + 1;
        if (r.session) parkedNow.add(r.session);
      } else if (r.kind === 'session.unparked') {
        unparks[r.by] = (unparks[r.by] ?? 0) + 1;
        if (r.session) parkedNow.delete(r.session);
      } else if (r.kind === 'row.peek') {
        peeksByHow[r.how] = (peeksByHow[r.how] ?? 0) + 1;
        peekMs.push(r.ms);
      } else if (r.kind === 'inbox.next') {
        nexts++;
        nextByVia[r.via] = (nextByVia[r.via] ?? 0) + 1;
        nextByTarget[r.target] = (nextByTarget[r.target] ?? 0) + 1;
      } else if (r.kind === 'inbox.action') {
        actionByWhere[r.where] = (actionByWhere[r.where] ?? 0) + 1;
        actionByAction[r.action] = (actionByAction[r.action] ?? 0) + 1;
        if ((r.action === 'allow' || r.action === 'deny' || r.action === 'always') && r.where !== 'handoff' && r.where !== 'menu') inboxAnswers++;
      }
      else if (r.kind === 'notify.suppressed') suppressed[r.reason] = (suppressed[r.reason] ?? 0) + 1;
      else if (r.kind === 'notify.muted') {
        mutes++;
        mutedMs += r.ms;
      }
      continue;
    }
    v1Records++;
    recordTimes.push(r.at);
    if (r.client && BROWSER.has(r.client)) activeHours.add(Math.floor(r.at / HOUR));
    const s = stateOf(r);
    switch (r.kind) {
      case 'status.changed': {
        if (!s) break;
        const prev = s.status;
        s.status = r.to;
        s.lastActivity = r.at;
        // #213 only: a turn ended (the read-state rule), for Time to review.
        if ((r.to === 'waiting' || r.to === 'done') && (r.from === 'busy' || r.from === 'stuck' || r.from === 'blocked') && r.session) {
          if (turnEndedAt.has(r.session)) unreviewed++;
          turnEndedAt.set(r.session, r.at);
        }
        if (r.to === 'ended' && r.session) parkedNow.delete(r.session);
        if (r.to === 'waiting' || r.to === 'done' || r.to === 'blocked') {
          const kind: NeedKind = r.to === 'blocked' ? 'asking' : r.to;
          if (r.to === 'done') {
            doneEpisodes++;
            if (r.idle) doneReasons[r.idle] = (doneReasons[r.idle] ?? 0) + 1;
            s.firstDone ??= r.at;
            if (s.busyAfterDone) {
              s.roundTrips++;
              s.busyAfterDone = false;
            }
            s.sawDone = true;
            s.doneAt = r.at;
          }
          if (r.to === 'waiting') {
            waitingEpisodes++;
            if (r.idle) waitingReasons[r.idle] = (waitingReasons[r.idle] ?? 0) + 1;
            s.waitingOpen = true;
          }
          if (s.viewing && tabVisible) {
            seenLive++;
            setPending(s, r.at, undefined);
          } else if (!s.pending) {
            setPending(s, r.at, { since: r.at, kind });
            projectRow(s.project).needsYou++;
          }
        } else if (r.to === 'busy' || r.to === 'stuck') {
          if (s.pending) {
            sat(s, r.at);
            resolvedWithoutLook++;
            setPending(s, r.at, undefined);
          }
          if (prev === 'done' && s.doneAt !== undefined && r.at - s.doneAt <= QUICK_REPLY_MS) doneReplyWithin5m++;
          s.waitingOpen = false;
          s.firstBusy ??= r.at;
          if (s.sawDone) s.busyAfterDone = true;
        } else if (r.to === 'ended') {
          close(s, r.at);
        }
        break;
      }
      case 'session.lifecycle': {
        if (!s) break;
        if (r.action === 'closed' || r.action === 'archived' || r.action === 'ended') {
          close(s, r.at);
          // #213: no unpark record is written when a parked session ends or is put away.
          if (r.session) parkedNow.delete(r.session);
          if (r.action !== 'ended' && s.closedAt === undefined) {
            s.closedAt = r.at;
            if (r.action === 'closed') closed++;
            else archived++;
          }
        }
        break;
      }
      case 'ask.answered': {
        const row = (decisions[r.ask] ??= { ms: [], clients: {} });
        if (r.latencyMs !== undefined) row.ms.push(r.latencyMs);
        const who = r.client ?? (r.outside ? 'outside' : 'unknown');
        row.clients[who] = (row.clients[who] ?? 0) + 1;
        // #209's section only.
        asksAnswered++;
        if (r.outside) asksOutside++;
        else if (r.client === 'discord' || r.client === 'cli') asksDiscordOrCli++;
        break;
      }
      case 'notify.sent':
        sent++;
        byChannel[r.channel] = (byChannel[r.channel] ?? 0) + 1;
        if (r.session) noticeRecs.push({ session: r.session, at: r.at });
        countDelivery(r);
        break;
      case 'notify.clicked':
        clicked++;
        break;
      case 'feature.used': {
        const f = (features[r.feature] ??= { count: 0, lastUsed: r.at, via: r.via });
        f.count++;
        f.lastUsed = Math.max(f.lastUsed, r.at);
        break;
      }
      case 'pane.opened': {
        if (!s || !r.session) break;
        looks++;
        projectRow(s.project).looks++;
        let times = lookTimes.get(r.session);
        if (!times) lookTimes.set(r.session, (times = []));
        times.push(r.at);
        if (s.pending) {
          sat(s, r.at);
          ttfl.push({ ms: r.at - s.pending.since, kind: s.pending.kind, via: r.via, since: s.pending.since, at: r.at });
          if (r.via === 'notification') firstLooksViaNotification++;
          setPending(s, r.at, undefined);
        }
        // One conversation is on screen at a time: opening this one leaves the rest.
        for (const other of sessions.values()) other.viewing = false;
        s.viewing = true;
        break;
      }
      case 'pane.left':
        if (s) s.viewing = false;
        if (r.visibleMs < QUICK_LOOK_MS) quickLooks++;
        else reads++;
        break;
      case 'compose.sent':
        if (s) s.waitingOpen = false;
        break;
      case 'tab.visibility':
        tabVisible = r.state === 'visible' || r.state === 'focus';
        break;
      case 'load.sample':
        samples.push(r);
        parkedAtSample.push(parkedNow.size);
        break;
      default:
        break;
    }
  }

  // Still needing you when the window ends.
  for (const s of sessions.values()) sat(s, window.until);

  // Backlog, a minute at a time, skipping downtime.
  const backlogValues: number[] = [];
  const backlogTimes: number[] = [];
  {
    let step = 0;
    let rec = 0;
    let count = 0;
    let lastRecordAt: number | undefined;
    for (let t = window.since; t <= window.until; t += MIN) {
      while (step < backlogSteps.length && backlogSteps[step]!.at <= t) count = backlogSteps[step++]!.count;
      while (rec < recordTimes.length && recordTimes[rec]! <= t) lastRecordAt = recordTimes[rec++]!;
      if (lastRecordAt === undefined || t - lastRecordAt > GAP_MS) continue;
      backlogValues.push(count);
      backlogTimes.push(t);
    }
  }

  // Load, each sample standing until the next (at most ten minutes).
  const weighted = (pick: (s: (typeof samples)[number]) => number) =>
    weightedDist(
      samples.map((s, i) => ({
        value: pick(s),
        weight: Math.min(samples[i + 1]?.at ?? window.until, s.at + SAMPLE_SPAN_MS, window.until) - s.at,
      })),
    );
  const sampledMs = samples.reduce((t, s, i) => t + Math.max(0, Math.min(samples[i + 1]?.at ?? window.until, s.at + SAMPLE_SPAN_MS, window.until) - s.at), 0);

  // Attention (v2): the same weighting, over the samples that carry a v2 figure.
  const v2Points = samples.flatMap((s, i) =>
    s.attentionV2 === undefined
      ? []
      : [{ value: s.attentionV2, weight: Math.max(0, Math.min(samples[i + 1]?.at ?? window.until, s.at + SAMPLE_SPAN_MS, window.until) - s.at) }],
  );
  const v2Dist = weightedDist(v2Points);

  // Parking (#213): the parked count at each sample, and live − parked, weighted the same way.
  const sampleWeight = (i: number) => Math.max(0, Math.min(samples[i + 1]?.at ?? window.until, samples[i]!.at + SAMPLE_SPAN_MS, window.until) - samples[i]!.at);
  const parkedDist = weightedDist(samples.map((_, i) => ({ value: parkedAtSample[i]!, weight: sampleWeight(i) })));
  const visibleDist = weightedDist(samples.map((s, i) => ({ value: Math.max(0, s.live - parkedAtSample[i]!), weight: sampleWeight(i) })));
  unreviewed += turnEndedAt.size;
  const reviewBy: Record<string, Dist> = {};
  for (const by of [...new Set(reviewMs.map((x) => x.by))].sort()) reviewBy[by] = dist(reviewMs.filter((x) => x.by === by).map((x) => x.ms));
  const v2Minutes = (pred: (v: number) => boolean) => Math.round(v2Points.filter((p) => pred(p.value)).reduce((t, p) => t + p.weight, 0) / MIN);

  // Notices: one per session per minute; did anyone look within 30 min?
  let notices = 0;
  let unlooked = 0;
  {
    const lastNotice = new Map<string, number>();
    for (const n of noticeRecs) {
      const prev = lastNotice.get(n.session);
      lastNotice.set(n.session, n.at);
      if (prev !== undefined && n.at - prev < NOTICE_SAME_MS) continue;
      notices++;
      const looked = (lookTimes.get(n.session) ?? []).some((t) => t >= n.at && t - n.at <= NOTICE_LOOK_MS);
      if (!looked) unlooked++;
    }
  }

  const byStatus: Record<NeedKind, Dist> = {
    waiting: dist(ttfl.filter((x) => x.kind === 'waiting').map((x) => x.ms)),
    done: dist(ttfl.filter((x) => x.kind === 'done').map((x) => x.ms)),
    asking: dist(ttfl.filter((x) => x.kind === 'asking').map((x) => x.ms)),
  };
  const byVia: Record<string, Dist> = {};
  for (const via of [...new Set(ttfl.map((x) => x.via))].sort()) byVia[via] = dist(ttfl.filter((x) => x.via === via).map((x) => x.ms));

  const all = [...sessions.values()];
  const closedSessions = all.filter((s) => s.closedAt !== undefined);
  const hours = activeHours.size;

  // ---- #202's sections ----
  const presenceMinutes: Record<PresenceState, number> = { active: 0, idle: 0, away: 0, asleep: 0 };
  presenceSteps.sort((a, b) => a.at - b.at);
  presenceSteps.forEach((p, i) => {
    const end = Math.min(presenceSteps[i + 1]?.at ?? window.until, window.until);
    presenceMinutes[p.state] += Math.max(0, end - p.at);
  });
  for (const k of Object.keys(presenceMinutes) as PresenceState[]) presenceMinutes[k] = Math.round(presenceMinutes[k] / MIN);
  /** ms spent `active` between two times, or undefined before the first presence record. */
  const activeBetween = (from: number, to: number): number | undefined => {
    if (presenceSteps.length === 0 || from < presenceSteps[0]!.at) return undefined;
    let ms = 0;
    presenceSteps.forEach((p, i) => {
      if (p.state !== 'active') return;
      const start = Math.max(p.at, from);
      const end = Math.min(presenceSteps[i + 1]?.at ?? Infinity, to);
      if (end > start) ms += end - start;
    });
    return ms;
  };
  const active = ttfl.map((x) => ({ ...x, active: activeBetween(x.since, x.at) }));
  const measured = active.filter((x): x is typeof x & { active: number } => x.active !== undefined);
  const hourOf = opts.hourOf ?? ((ms: number) => new Date(ms).getHours());
  const byHour: AttentionSummary['byHour'] = [];
  for (let hour = 0; hour < 24; hour++) {
    const backlogHere = backlogValues.filter((_, i) => hourOf(backlogTimes[i]!) === hour);
    const looksHere = ttfl.filter((x) => hourOf(x.since) === hour).map((x) => x.ms);
    if (backlogHere.length === 0 && looksHere.length === 0) continue;
    const median = percentile(looksHere, 0.5);
    byHour.push({
      hour,
      backlogMedian: percentile(backlogHere, 0.5) ?? 0,
      minutesSampled: backlogHere.length,
      firstLooks: looksHere.length,
      ...(median !== undefined ? { firstLookMedian: median } : {}),
    });
  }

  return {
    window: { since: window.since, until: window.until, records: v1Records, sessions: sessions.size, projects: new Set(all.map((s) => s.project)).size },
    timeToFirstLook: { overall: dist(ttfl.map((x) => x.ms)), byStatus, byVia, seenLive, resolvedWithoutLook, closedWithoutLook },
    backlog: {
      peak: backlogValues.length > 0 ? Math.max(...backlogValues) : 0,
      median: percentile(backlogValues, 0.5) ?? 0,
      minutesAtLeast3: backlogValues.filter((v) => v >= 3).length,
      minutesSampled: backlogValues.length,
    },
    decisions: Object.fromEntries(Object.entries(decisions).map(([k, v]) => [k, { ...dist(v.ms), clients: v.clients }])),
    lifecycle: {
      sessions: all.filter((s) => s.firstBusy !== undefined || s.firstDone !== undefined).length,
      closed,
      archived,
      firstBusyToFirstDone: dist(all.flatMap((s) => (s.firstBusy !== undefined && s.firstDone !== undefined && s.firstDone >= s.firstBusy ? [s.firstDone - s.firstBusy] : []))),
      firstDoneToClosed: dist(closedSessions.flatMap((s) => (s.firstDone !== undefined && s.closedAt! >= s.firstDone ? [s.closedAt! - s.firstDone] : []))),
      firstBusyToLastActivity: dist(all.flatMap((s) => (s.firstBusy !== undefined && s.lastActivity !== undefined ? [s.lastActivity - s.firstBusy] : []))),
      roundTrips: dist(closedSessions.map((s) => s.roundTrips)),
    },
    load: { live: weighted((s) => s.live), busy: weighted((s) => s.busy), needsYou: weighted((s) => s.attention), minutesSampled: Math.round(sampledMs / MIN) },
    switching: {
      looks,
      activeHours: hours,
      ...(hours > 0 ? { looksPerActiveHour: Math.round((looks / hours) * 10) / 10 } : {}),
      quickLooks,
      reads,
    },
    notifications: {
      sent,
      byChannel,
      clicked,
      firstLooks: ttfl.length,
      firstLooksViaNotification,
      ...(ttfl.length > 0 ? { shareViaNotification: Math.round((firstLooksViaNotification / ttfl.length) * 1000) / 1000 } : {}),
      notices,
      unlookedWithin30m: unlooked,
    },
    heuristic: { doneEpisodes, doneReplyWithin5m, waitingEpisodes, waitingClosedWithoutReply, doneReasons, waitingReasons },
    leftSitting: { total: sittingTotal, byProject: sitting },
    projects,
    features,
    presence: { records: presenceSteps.length, minutes: presenceMinutes },
    activeFirstLook: {
      overall: dist(measured.map((x) => x.active)),
      byStatus: {
        waiting: dist(measured.filter((x) => x.kind === 'waiting').map((x) => x.active)),
        done: dist(measured.filter((x) => x.kind === 'done').map((x) => x.active)),
        asking: dist(measured.filter((x) => x.kind === 'asking').map((x) => x.active)),
      },
      unmeasured: active.length - measured.length,
    },
    outsideWork: { prompts, reviewsOutside },
    byHour,
    notificationsV2: {
      deliveries,
      events: noticeGroups.size,
      byKind: noticeByKind,
      byChannel: deliveriesByChannel,
      digests,
      digestSessions,
      suppressed,
      mutes,
      mutedMs,
    },
    attentionV2: {
      peak: v2Points.length > 0 ? Math.max(...v2Points.map((p) => p.value)) : 0,
      median: v2Dist.median ?? 0,
      minutesAtLeast3: v2Minutes((v) => v >= 3),
      minutesSampled: v2Minutes(() => true),
    },
    inboxFlow: {
      nexts,
      byVia: nextByVia,
      byTarget: nextByTarget,
      ...(hours > 0 ? { perActiveHour: Math.round((nexts / hours) * 10) / 10 } : {}),
      reviews: explicitReviews,
      reviewsThenNext: nextByVia['after-review'] ?? 0,
      caughtUp: nextByTarget.none ?? 0,
      caughtUpPerDay: Math.round(((nextByTarget.none ?? 0) / Math.max(1, (window.until - window.since) / (24 * HOUR))) * 10) / 10,
    },
    actionsWhere: {
      byWhere: actionByWhere,
      byAction: actionByAction,
      asksAnswered: {
        total: asksAnswered,
        inbox: Math.min(inboxAnswers, asksAnswered - asksOutside - asksDiscordOrCli),
        outside: asksOutside,
        discordOrCli: asksDiscordOrCli,
        conversation: Math.max(0, asksAnswered - asksOutside - asksDiscordOrCli - inboxAnswers),
      },
    },
    timeToReview: { overall: dist(reviewMs.map((x) => x.ms)), byBy: reviewBy, unreviewed },
    parking: {
      parks,
      unparks,
      woke: unparks.woke ?? 0,
      parked: parkedDist,
      visible: visibleDist,
      minutesSampled: Math.round(sampledMs / MIN),
    },
    glances: {
      opens: quickLooks + reads,
      quickOpens: quickLooks,
      ...(quickLooks + reads > 0 ? { quickShare: Math.round((quickLooks / (quickLooks + reads)) * 1000) / 1000 } : {}),
      peeks: peekMs.length,
      peeksByHow,
      peekMs: dist(peekMs),
    },
  };
}

/** `42 s`, `7 min`, `2 h 5 min`. */
export function formatDuration(ms: number | undefined): string {
  if (ms === undefined) return '–';
  if (ms < MIN) return `${Math.round(ms / 1000)} s`;
  if (ms < HOUR) return `${Math.round(ms / MIN)} min`;
  const h = Math.floor(ms / HOUR);
  const m = Math.round((ms - h * HOUR) / MIN);
  return m > 0 ? `${h} h ${m} min` : `${h} h`;
}

const timeDist = (d: Dist) => (d.n === 0 ? 'no data' : `median ${formatDuration(d.median)}, p75 ${formatDuration(d.p75)}, p90 ${formatDuration(d.p90)} (n=${d.n})`);
const countDist = (d: Dist) => (d.n === 0 ? 'no data' : `median ${d.median}, p75 ${d.p75}, p90 ${d.p90}, max ${d.max}`);
const pct = (part: number, whole: number) => (whole > 0 ? `${Math.round((part / whole) * 100)}%` : '–');
const counts = (m: Record<string, number>) =>
  Object.entries(m)
    .sort((a, b) => b[1] - a[1])
    .map(([k, v]) => `${k} ${v}`)
    .join(', ') || 'none';

/** The summary as `aw metrics attention` prints it: the v1 sections exactly as #201 defined them, then #202's. */
export function formatAttentionSummary(s: AttentionSummary): string {
  const v1 = formatAttentionV1(s);
  if (s.window.records === 0) return v1;
  return `${v1}\n${formatAttentionV2(s).join('\n')}`;
}

/** The sections added after v1 (#202, `docs/plans/triage-inbox.md` §8.3). */
function formatAttentionV2(s: AttentionSummary): string[] {
  const out: string[] = [];
  const a = s.activeFirstLook;
  out.push('', 'Active-time first look (needs you → conversation opened, counting only time you were active)');
  if (s.presence.records === 0) out.push('  no presence records yet');
  else {
    out.push(`  all       ${timeDist(a.overall)}   (wall clock: ${timeDist(s.timeToFirstLook.overall)})`);
    for (const k of ['waiting', 'done', 'asking'] as const) out.push(`  ${k.padEnd(9)} ${timeDist(a.byStatus[k])}`);
    if (a.unmeasured > 0) out.push(`  ${a.unmeasured} first look(s) began before presence was recorded and are not counted here`);
    const m = s.presence.minutes;
    out.push(`  presence: active ${formatDuration(m.active * MIN)}, idle ${formatDuration(m.idle * MIN)}, away ${formatDuration(m.away * MIN)}, asleep ${formatDuration(m.asleep * MIN)}`);
  }

  const p = s.outsideWork.prompts;
  out.push('', 'Outside work (prompts by where they were typed)');
  out.push(`  through Agent Wrangler ${p.aw}, in a terminal or editor ${p.outside} (${pct(p.outside, p.aw + p.outside)} outside)`);
  out.push(`  sessions marked reviewed by work done outside: ${s.outsideWork.reviewsOutside}`);

  out.push('', 'Why done (the rule that filed a finished turn as Done)');
  out.push(`  ${counts(s.heuristic.doneReasons as Record<string, number>)}`);

  const n = s.notificationsV2;
  out.push('', 'Notifications (v2: one channel per event, finished work batched)');
  out.push(`  ${n.deliveries} delivered for ${n.events} event(s); by kind: ${counts(n.byKind)}; by channel: ${counts(n.byChannel)}`);
  out.push(`  digests ${n.digests}, counting ${n.digestSessions} session(s)`);
  out.push(`  held back: ${counts(n.suppressed)}`);
  out.push(`  muted ${n.mutes} time(s), ${formatDuration(n.mutedMs)} in all (feature removed 2026-12-14, #223)`);

  out.push('', 'By hour of day (local)');
  if (s.byHour.length === 0) out.push('  no data');
  for (const h of s.byHour) {
    const look = h.firstLooks > 0 ? `first look median ${formatDuration(h.firstLookMedian)} (n=${h.firstLooks})` : 'no first looks';
    out.push(`  ${String(h.hour).padStart(2, '0')}:00  backlog median ${h.backlogMedian} (${h.minutesSampled} min)  ${look}`);
  }

  // #204: D1's count over time, next to the v1 needs-you figure.
  const a2 = s.attentionV2;
  out.push('', 'Attention (v2) backlog (asks + unread finished work, the badge since #204)');
  if (a2.minutesSampled === 0) out.push('  no samples with a v2 figure yet');
  else
    out.push(
      `  peak ${a2.peak}, median ${a2.median}, ${a2.minutesAtLeast3} min at 3 or more (of ${a2.minutesSampled} min sampled); v1 needs you median ${s.load.needsYou.median ?? '–'}`,
    );

  // #209: working the queue.
  const f = s.inboxFlow;
  out.push('', 'Inbox flow (next item: N, R → next, the up-next bar)');
  if (f.nexts === 0) out.push('  no next-item requests yet');
  else {
    out.push(`  ${f.nexts} next-item request(s)${f.perActiveHour !== undefined ? ` (${f.perActiveHour} an active hour)` : ''}; by what asked: ${counts(f.byVia)}; found: ${counts(f.byTarget)}`);
    out.push(`  reviews followed by next: ${f.reviewsThenNext} of ${f.reviews} (${pct(Math.min(f.reviewsThenNext, f.reviews), f.reviews)})`);
    out.push(`  All caught up reached ${f.caughtUp} time(s), ${f.caughtUpPerDay} a day`);
  }

  const w = s.actionsWhere;
  const a3 = w.asksAnswered;
  out.push('', 'Where actions happen (Inbox actions by place; asks answered by where)');
  out.push(`  Inbox actions by where: ${counts(w.byWhere)}; by action: ${counts(w.byAction)}`);
  out.push(
    `  asks answered ${a3.total}: from an Inbox row or key ${a3.inbox}, in the conversation or table ${a3.conversation}, Discord or aw ${a3.discordOrCli}, outside Agent Wrangler ${a3.outside}`,
  );

  // #213: the last three §8.3 sections.
  const r = s.timeToReview;
  out.push('', 'Time to review (turn ended → marked reviewed)');
  if (r.overall.n === 0) out.push('  no reviews after a turn ended yet');
  else {
    out.push(`  all       ${timeDist(r.overall)}`);
    for (const [by, d] of Object.entries(r.byBy)) out.push(`  by ${by.padEnd(14)} ${timeDist(d)}`);
  }
  out.push(`  turns not reviewed before the next turn or the end of the window: ${r.unreviewed}`);

  const pk = s.parking;
  out.push('', 'Parking (parked sessions over time; parks and wakes)');
  out.push(`  parked    ${countDist(pk.parked)}`);
  out.push(`  visible in the Inbox (live − parked) ${countDist(pk.visible)}; live ${countDist(s.load.live)}`);
  out.push(`  parked by: ${counts(pk.parks)}; unparked by: ${counts(pk.unparks)}; parked sessions that woke: ${pk.woke} (park-by-sweep removed 2026-12-14, #224)`);
  if (s.lifecycle.archived > 0) out.push('  archived sessions are still counted in Ticket lifecycle: archiving was removed 2026-12-14, #222, and what was archived then was parked');

  const g = s.glances;
  out.push('', 'Glances (opens under 10 s next to row peeks)');
  out.push(`  opens under 10 s (v1): ${g.quickOpens} of ${g.opens} (${pct(g.quickOpens, g.opens)})`);
  out.push(`  row peeks (looked at without opening): ${g.peeks}${g.peeks > 0 ? ` (${counts(g.peeksByHow)}), ${timeDist(g.peekMs)}` : ''}`);
  return out;
}

/** The v1 summary's own fields, as #201 shipped them: what the golden test pins and `--compare` reads first. */
export const V1_SUMMARY_KEYS = [
  'window',
  'timeToFirstLook',
  'backlog',
  'decisions',
  'lifecycle',
  'load',
  'switching',
  'notifications',
  'heuristic',
  'leftSitting',
  'projects',
  'features',
] as const;

/** The v1 text, exactly as #201 printed it. */
export function formatAttentionV1(s: AttentionSummary): string {
  const span = s.window.until - s.window.since;
  const days = Math.round((span / (24 * HOUR)) * 10) / 10;
  const out: string[] = [];
  out.push(
    `Attention, last ${span < 2 * 24 * HOUR ? formatDuration(span) : `${days} days`}: ${s.window.records} records, ${s.window.sessions} sessions in ${s.window.projects} projects`,
  );
  if (s.window.records === 0) {
    out.push('', 'Nothing recorded yet. Use the workbench as usual (telemetry.attention must be on), then run this again.');
    return out.join('\n');
  }
  const t = s.timeToFirstLook;
  out.push('', 'Time to first look (needs you → conversation opened)');
  out.push(`  all       ${timeDist(t.overall)}`);
  for (const k of ['waiting', 'done', 'asking'] as const) out.push(`  ${k.padEnd(9)} ${timeDist(t.byStatus[k])}`);
  for (const [via, d] of Object.entries(t.byVia)) out.push(`  via ${via.padEnd(12)} ${timeDist(d)}`);
  out.push(`  seen live ${t.seenLive}; back to work with no look ${t.resolvedWithoutLook}; closed with no look ${t.closedWithoutLook}`);

  out.push('', 'Unread backlog (needs you, not looked at since)');
  out.push(`  peak ${s.backlog.peak}, median ${s.backlog.median}, ${s.backlog.minutesAtLeast3} min at 3 or more (of ${s.backlog.minutesSampled} min sampled)`);

  out.push('', 'Decision latency');
  const kinds = Object.keys(s.decisions);
  if (kinds.length === 0) out.push('  no asks answered');
  for (const k of kinds) out.push(`  ${k.padEnd(10)} ${timeDist(s.decisions[k]!)}; answered by ${counts(s.decisions[k]!.clients)}`);

  const l = s.lifecycle;
  out.push('', `Ticket lifecycle (${l.sessions} sessions; ${l.closed} closed, ${l.archived} archived)`);
  out.push(`  first busy → first done      ${timeDist(l.firstBusyToFirstDone)}`);
  out.push(`  first done → closed/archived ${timeDist(l.firstDoneToClosed)}`);
  out.push(`  first busy → last activity   ${timeDist(l.firstBusyToLastActivity)}`);
  out.push(`  done → reply → done round trips before close: ${countDist(l.roundTrips)}`);

  out.push('', `Parallel load (time-weighted over ${s.load.minutesSampled} min)`);
  out.push(`  live      ${countDist(s.load.live)}`);
  out.push(`  busy      ${countDist(s.load.busy)}`);
  out.push(`  needs you ${countDist(s.load.needsYou)}`);

  const w = s.switching;
  out.push('', 'Switching');
  out.push(`  ${w.looks} conversations opened over ${w.activeHours} active hours${w.looksPerActiveHour !== undefined ? ` (${w.looksPerActiveHour} an hour)` : ''}`);
  out.push(`  quick looks (< 10 s) ${w.quickLooks}, reads ${w.reads} (${pct(w.quickLooks, w.quickLooks + w.reads)} quick)`);

  const n = s.notifications;
  out.push('', 'Notifications');
  out.push(`  sent ${n.sent} (${counts(n.byChannel)}), tapped ${n.clicked}`);
  out.push(`  first looks via a notification: ${n.firstLooksViaNotification} of ${n.firstLooks} (${pct(n.firstLooksViaNotification, n.firstLooks)})`);
  out.push(`  notices with no look within 30 min: ${n.unlookedWithin30m} of ${n.notices}`);

  const h = s.heuristic;
  out.push('', 'Waiting/Done heuristic check');
  out.push(`  done, then picked up again within 5 min (probably misfiled): ${h.doneReplyWithin5m} of ${h.doneEpisodes}`);
  out.push(`  waiting, then closed with no reply: ${h.waitingClosedWithoutReply} of ${h.waitingEpisodes}`);
  out.push(`  why waiting: ${counts(h.waitingReasons as Record<string, number>)}`);

  out.push('', `Sessions left sitting (needs you > 60 min, no look): ${s.leftSitting.total}`);
  if (s.leftSitting.total > 0) out.push(`  ${counts(s.leftSitting.byProject)}`);

  out.push('', 'Feature usage (route changes in the workbench, aw subcommands)');
  const rows = Object.entries(s.features).sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
  if (rows.length === 0) out.push('  none recorded');
  const width = Math.max(0, ...rows.map(([name]) => name.length));
  for (const [name, f] of rows) out.push(`  ${name.padEnd(width)}  ${String(f.count).padStart(5)}  last ${formatDuration(s.window.until - f.lastUsed)} ago`);
  const removed = REMOVED_FEATURES.filter(([name]) => name in s.features);
  if (removed.length > 0) {
    out.push('', 'Removed features (counts above are history; nothing new is recorded)');
    for (const [name, note] of removed) out.push(`  ${name}: ${note}`);
  }
  return out.join('\n');
}
