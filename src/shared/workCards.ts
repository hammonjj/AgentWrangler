/**
 * Work cards and the activity feed beside a project agent's conversation (#253). A live overlay
 * built from the work records and the journal (#242, #243): no model writes any of it, and no
 * transcript text is changed. What the records cannot say is listed as unknown, and a worker's own
 * report is always labelled as its claim.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import type { AskKind, WorkItem } from './workItems';
import { BUSY_EXECUTIONS } from './workItems';
import { SOURCE_WORDS, milestoneWords, type PanelJournalEntry, type PanelWork, type PanelWorker } from './workPanel';

/** Closed items sent per agent, newest first: older cards say how many were left out. */
export const CARD_CLOSED_LIMIT = 30;
export const FEED_LIMIT = 60;
const MAX_FEED_TEXT = 200;
/** A record filed this long after a conversation's last message still belongs to its last turn. */
export const TRAILING_SLACK_MS = 5 * 60_000;

export interface FeedEntry {
  /** The work event's id, or one made from the record's own fact: the same occurrence is one entry. */
  id: string;
  at: number;
  workId: string;
  /** Who or what it is about: a worker's name, else the work's title. */
  subject: string;
  text: string;
  /** A worker's or checker's own words: untrusted. */
  quote?: string;
  tone: 'quiet' | 'ask' | 'bad' | 'good';
  /** Progress nobody has to act on: runs of these are batched. */
  routine?: true;
}

export interface WorkCardsData {
  agentId: string;
  /** This agent's work, newest change first. */
  items: PanelWork[];
  /** Workers a later attempt replaced. */
  retried: string[];
  /** Newest first. */
  feed: FeedEntry[];
  /** Closed items left out. */
  older: number;
}

export interface FeedJournalEntry extends PanelJournalEntry {
  id: string;
  superseded?: true;
  ask?: AskKind;
}

const clip = (s: string): string => (s.length > MAX_FEED_TEXT ? `${s.slice(0, MAX_FEED_TEXT - 1)}…` : s);

export const workerName = (w: { childId?: string; workerId: string }): string => w.childId ?? w.workerId;

const titleOf = (i: WorkItem): string => i.title ?? i.objective.split('\n')[0].slice(0, 120);

/**
 * Every significant thing that happened to these items, deduplicated by id. Starts are left out
 * (the card shows them), and so is anything the journal says was overtaken.
 */
export function buildFeed(items: readonly WorkItem[], journal: readonly FeedJournalEntry[]): FeedEntry[] {
  const out = new Map<string, FeedEntry>();
  const add = (e: FeedEntry) => {
    if (!out.has(e.id)) out.set(e.id, e);
  };
  const byId = new Map(items.map((i) => [i.id, i]));
  for (const e of journal) {
    const item = byId.get(e.workId);
    if (!item || e.superseded) continue;
    const worker = item.workers.find((w) => w.workerId === e.workerId);
    if (!worker) continue;
    const words = milestoneWords({ kind: e.kind, at: e.at, certainty: e.certainty, ...(e.ask ? { ask: e.ask } : {}) });
    const tone = e.kind === 'failed' ? 'bad' : e.kind === 'ask' || e.kind === 'rate-limit' ? 'ask' : 'quiet';
    const routine = e.kind === 'turn-ended' || e.kind === 'stopped' || e.kind === 'lost' || e.kind === 'recovered';
    add({
      id: e.id,
      at: e.at,
      workId: item.id,
      subject: workerName(worker),
      text: e.kind === 'report' ? 'Reported it is finished (its own claim)' : words,
      ...(e.summary ? { quote: clip(e.summary) } : {}),
      tone,
      ...(routine ? { routine: true as const } : {}),
    });
  }
  for (const item of items) {
    const title = titleOf(item);
    for (const c of item.evidence) {
      // A report is already in the journal.
      if (c.kind === 'report') continue;
      const worker = item.workers.find((w) => w.workerId === c.workerId);
      const word = c.result === 'passed' ? 'Check passed' : c.result === 'failed' ? 'Check failed' : 'Note';
      add({
        id: c.id,
        at: c.at,
        workId: item.id,
        subject: worker ? workerName(worker) : title,
        text: `${word} (${SOURCE_WORDS[c.source]})`,
        quote: clip(c.summary),
        tone: c.result === 'failed' ? 'bad' : c.result === 'passed' ? 'good' : 'quiet',
      });
    }
    const v = item.verification;
    if (v.state !== 'unverified' && v.at !== undefined) {
      add({ id: `verify:${item.id}:${v.at}`, at: v.at, workId: item.id, subject: title, text: v.state === 'verified' ? 'Verified' : 'Verification rejected', tone: v.state === 'verified' ? 'good' : 'bad' });
    }
    for (const w of item.workers) {
      if (w.integration !== 'merged' && w.integration !== 'discarded') continue;
      add({ id: `integration:${w.workerId}:${w.integration}:${w.integrationAt}`, at: w.integrationAt, workId: item.id, subject: workerName(w), text: w.integration === 'merged' ? 'Merged' : 'Discarded', tone: w.integration === 'merged' ? 'good' : 'quiet' });
    }
    if (item.closeout.status === 'closed') {
      add({ id: `close:${item.id}`, at: item.closeout.at, workId: item.id, subject: title, text: item.closeout.disposition === 'accepted' ? 'Closed: accepted' : 'Closed: abandoned', tone: 'quiet' });
    }
  }
  return [...out.values()].sort((a, b) => b.at - a.at || a.id.localeCompare(b.id)).slice(0, FEED_LIMIT);
}

export type FeedRow = { entry: FeedEntry } | { batch: FeedEntry[] };

/** Runs of two or more routine entries become one row. */
export function batchFeed(feed: readonly FeedEntry[]): FeedRow[] {
  const rows: FeedRow[] = [];
  let run: FeedEntry[] = [];
  const flush = () => {
    if (run.length === 1) rows.push({ entry: run[0] });
    else if (run.length > 1) rows.push({ batch: run });
    run = [];
  };
  for (const entry of feed) {
    if (entry.routine) run.push(entry);
    else {
      flush();
      rows.push({ entry });
    }
  }
  flush();
  return rows;
}

// ---- outcomes ----

export type Phase = 'needs-you' | 'running' | 'unknown' | 'failed' | 'stopped' | 'no-report' | 'reported' | 'completed' | 'cancelled' | 'not-started';

export const PHASE_WORDS: Record<Phase, string> = {
  'needs-you': 'needs you',
  running: 'running',
  unknown: 'unknown',
  failed: 'failed',
  stopped: 'stopped',
  'no-report': 'ended without a report',
  reported: 'says finished',
  completed: 'completed',
  cancelled: 'cancelled',
  'not-started': 'not started',
};

export function latestWorkers(item: PanelWork, retried: ReadonlySet<string>): PanelWorker[] {
  return item.workers.filter((w) => !retried.has(w.workerId));
}

/** Where one assignment stands. A worker nothing can see is `unknown`, never finished or failed. */
export function phaseOf(item: PanelWork, retried: ReadonlySet<string>): Phase {
  const workers = latestWorkers(item, retried);
  if (item.state === 'cancelled' || item.closed === 'abandoned') return item.state === 'failed' ? 'failed' : 'cancelled';
  if (item.openDecisions.length > 0 || workers.some((w) => w.certainty !== 'unknown' && w.execution === 'blocked')) return 'needs-you';
  if (workers.some((w) => w.certainty !== 'unknown' && BUSY_EXECUTIONS.has(w.execution))) return 'running';
  if (workers.some((w) => w.certainty === 'unknown')) return 'unknown';
  if (item.state === 'failed' || workers.some((w) => w.execution === 'failed')) return 'failed';
  if (item.state === 'completed' || item.closed === 'accepted') return 'completed';
  if (workers.length === 0) return 'not-started';
  if (workers.some((w) => w.execution === 'stopped')) return 'stopped';
  if (workers.some((w) => w.execution === 'idle')) return 'no-report';
  return 'reported';
}

/** Nothing is still running as far as can be seen, so there is an outcome to report. */
export function isSettled(item: PanelWork, retried: ReadonlySet<string>): boolean {
  const workers = latestWorkers(item, retried);
  // A worker's prompt is waiting: its turn has not ended, whatever can be seen of it.
  if (item.openDecisions.some((d) => d.requestId !== undefined)) return false;
  if (workers.length === 0) return item.state === 'completed' || item.state === 'failed' || item.state === 'cancelled';
  return !workers.some((w) => w.certainty !== 'unknown' && BUSY_EXECUTIONS.has(w.execution));
}

const PHASE_ORDER: readonly Phase[] = ['needs-you', 'failed', 'unknown', 'running', 'not-started', 'no-report', 'stopped', 'reported', 'completed', 'cancelled'];

/** `3 assignments: 1 needs you · 2 running`. One assignment says its own state only. */
export function headline(items: readonly PanelWork[], retried: ReadonlySet<string>): string {
  const phases = items.map((i) => phaseOf(i, retried));
  if (phases.length === 1) return PHASE_WORDS[phases[0]].replace(/^./, (c) => c.toUpperCase());
  const counts = PHASE_ORDER.map((p) => [p, phases.filter((x) => x === p).length] as const).filter(([, n]) => n > 0);
  return `${items.length} assignments: ${counts.map(([p, n]) => `${n} ${PHASE_WORDS[p]}`).join(' · ')}`;
}

export interface Report {
  /** `1 of 3 verified`. */
  verified: string;
  /** Checks made by someone other than the worker. */
  evidence: string[];
  failures: string[];
  unknowns: string[];
  remaining: string[];
}

/** The consolidated outcome of assignments delegated together. Each line names its assignment. */
export function reportOf(items: readonly PanelWork[], retried: ReadonlySet<string>): Report {
  const report: Report = { verified: '', evidence: [], failures: [], unknowns: [], remaining: [] };
  for (const item of items) {
    const at = (text: string) => (items.length > 1 ? `${item.title}: ${text}` : text);
    const current = item.checks.filter((c) => !c.outdated);
    for (const c of current) {
      if (c.source === 'worker-report' || c.result === 'none') continue;
      (c.result === 'passed' ? report.evidence : report.failures).push(at(`${c.result === 'passed' ? 'passed' : 'failed check'} (${SOURCE_WORDS[c.source]}): ${c.summary}`));
    }
    for (const w of item.workers) {
      const name = workerName(w);
      if (w.certainty === 'unknown') report.unknowns.push(at(`${name} cannot be seen, so how it ended is unknown`));
      else if (w.execution === 'failed') report.failures.push(at(`${name} failed${retried.has(w.workerId) ? ' (retried)' : ''}`));
      else if (w.execution === 'idle' && !retried.has(w.workerId)) report.unknowns.push(at(`${name} ended its turn without a report`));
      if (w.integration === 'pending' && !retried.has(w.workerId)) report.remaining.push(at(`${name} is not merged`));
    }
    const over = item.state === 'cancelled' || item.closed !== undefined;
    if (!current.some((c) => c.source !== 'worker-report' && c.result !== 'none') && !over) {
      report.unknowns.push(at('nothing has checked this; only the worker says what was done'));
    }
    if (item.checks.some((c) => c.outdated && c.result !== 'none')) report.unknowns.push(at('some checks predate the latest changes and do not count'));
    if (item.verification === 'rejected') report.failures.push(at('verification was rejected'));
    else if (item.verification === 'unverified' && !over) report.remaining.push(at(item.criteria.length ? `not verified against its ${item.criteria.length === 1 ? 'criterion' : `${item.criteria.length} criteria`}` : 'not verified'));
    for (const d of item.openDecisions) report.remaining.push(at(`waiting on you: ${d.summary ?? d.kind}`));
  }
  const n = items.filter((i) => i.verification === 'verified').length;
  report.verified = items.length === 1 ? (n ? 'Verified' : 'Not verified') : `${n} of ${items.length} verified`;
  return report;
}

// ---- where a card goes ----

export interface AnchorBlock {
  /** ms; undefined when the block carries no time. */
  at?: number;
  user: boolean;
}

/**
 * The index of the block a card goes before (`blocks.length`: at the end), which is the end of the
 * turn that was running when the work was filed. Undefined: it was not filed during what is shown
 * (an earlier conversation, or above the loaded part), or no block says when it happened and this
 * is not the current conversation.
 */
export function anchorIndex(blocks: readonly AnchorBlock[], createdAt: number, current: boolean): number | undefined {
  const times = blocks.map((b) => b.at).filter((t): t is number => t !== undefined);
  if (blocks.length === 0) return undefined;
  if (times.length === 0) return current ? blocks.length : undefined;
  if (createdAt < times[0]) return undefined;
  if (!current && createdAt > times[times.length - 1] + TRAILING_SLACK_MS) return undefined;
  const next = blocks.findIndex((b) => b.user && b.at !== undefined && b.at > createdAt);
  return next === -1 ? blocks.length : next;
}
