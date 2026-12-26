/**
 * The work panel's projection (#248): what the daemon sends about work and its
 * workers, built from the records, the journal and the unfiled children, and the
 * words the page uses for each state. It is part of the table snapshot, so it
 * carries that snapshot's `sessions` revision and freshness (#241).
 *
 * Counts are not here: the page shows `ProjectView.counts`, the same numbers the
 * rail shows. Paths are host paths, shown and never sent back.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import type { SessionProvider } from './harness';
import { ageLabel } from './freshness';
import { workItemView, type WorkItemView, type WorkerView } from './projectViews';
import { BUSY_EXECUTIONS, type AskKind, type Certainty, type Disposition, type Evidence, type WorkerExecution, type WorkItem } from './workItems';

/** Finished items listed per project, newest first. Open ones are all listed. */
export const PANEL_FINISHED_PER_PROJECT = 10;
const MAX_TEXT = 600;
const MAX_CHECKS = 20;

/** The journal's kinds (`core/workJournal.ts`), as far as the page draws them. */
export type MilestoneKind = 'report' | 'failed' | 'ask' | 'rate-limit' | 'turn-ended' | 'stopped' | 'lost' | 'recovered';

export interface PanelMilestone {
  kind: MilestoneKind;
  at: number;
  certainty: Certainty;
  /** The worker's own words (a report, or the start of its last reply): untrusted. */
  text?: string;
  ask?: AskKind;
}

export interface PanelWorker extends WorkerView {
  milestone?: PanelMilestone;
}

export interface PanelCheck extends Pick<Evidence, 'id' | 'source' | 'kind' | 'result' | 'summary' | 'commit' | 'workerId' | 'at'> {
  /** Older than the newest turn or criteria change: it no longer describes the work. */
  outdated: boolean;
}

export interface PanelWork extends Omit<WorkItemView, 'workers' | 'closeout'> {
  workers: PanelWorker[];
  /** Absent while open. */
  closed?: Disposition;
  ownerName?: string;
  createdAt: number;
  checks: PanelCheck[];
}

/** A child conversation started before work records (#198): shown, with no record to describe it. */
export interface PanelUnfiled {
  projectId: string;
  agentId: string;
  childId: string;
  key: string;
  provider: SessionProvider;
  branch: string;
  running: boolean;
  needsYou: boolean;
}

export interface WorkPanelData {
  items: PanelWork[];
  unfiled: PanelUnfiled[];
  /** Finished items left out, by project id. */
  olderFinished: Record<string, number>;
}

/** A journal entry as `app/workPanel.ts` passes it in. */
export interface PanelJournalEntry {
  workId: string;
  workerId: string;
  kind: MilestoneKind;
  seq: number;
  at: number;
  certainty: Certainty;
  summary?: string;
  ask?: AskKind;
}

const clip = (s: string, max = MAX_TEXT): string => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

export function milestoneOf(e: PanelJournalEntry): PanelMilestone {
  return { kind: e.kind, at: e.at, certainty: e.certainty, ...(e.summary ? { text: clip(e.summary) } : {}), ...(e.ask ? { ask: e.ask } : {}) };
}

export function buildWorkPanel(input: {
  work: readonly WorkItem[];
  journal: readonly PanelJournalEntry[];
  unfiled: readonly PanelUnfiled[];
  agentName(id: string): string | undefined;
}): WorkPanelData {
  const latest = new Map<string, PanelJournalEntry>();
  for (const e of input.journal) {
    const at = `${e.workId}\n${e.workerId}`;
    if ((latest.get(at)?.seq ?? -1) < e.seq) latest.set(at, e);
  }
  const olderFinished: Record<string, number> = {};
  const finished: Record<string, number> = {};
  const items: PanelWork[] = [];
  for (const item of [...input.work].sort((a, b) => b.updatedAt - a.updatedAt)) {
    if (item.closeout.status === 'closed') {
      finished[item.projectId] = (finished[item.projectId] ?? 0) + 1;
      if (finished[item.projectId] > PANEL_FINISHED_PER_PROJECT) {
        olderFinished[item.projectId] = (olderFinished[item.projectId] ?? 0) + 1;
        continue;
      }
    }
    const { closeout: _closeout, workers, ...view } = workItemView(item);
    const ownerName = input.agentName(item.ownerAgentId);
    items.push({
      ...view,
      objective: clip(view.objective),
      criteria: view.criteria.map((c) => clip(c, 200)),
      openDecisions: view.openDecisions.map((d) => (d.summary ? { ...d, summary: clip(d.summary) } : d)),
      ...(item.closeout.status === 'closed' ? { closed: item.closeout.disposition } : {}),
      ...(ownerName ? { ownerName } : {}),
      createdAt: item.createdAt,
      // Reports are the workers' own lines, not checks.
      checks: item.evidence
        .filter((e) => e.kind !== 'report')
        .slice(-MAX_CHECKS)
        .map((e) => ({
          id: e.id,
          source: e.source,
          kind: e.kind,
          result: e.result,
          summary: clip(e.summary),
          ...(e.commit ? { commit: e.commit } : {}),
          ...(e.workerId ? { workerId: e.workerId } : {}),
          at: e.at,
          outdated: e.at < item.changedAt,
        })),
      workers: orderWorkers(workers).map((w) => {
        const entry = latest.get(`${item.id}\n${w.workerId}`);
        return {
          ...w,
          ...(w.report ? { report: { ...w.report, summary: clip(w.report.summary) } } : {}),
          ...(entry ? { milestone: milestoneOf(entry) } : {}),
        };
      }),
    });
  }
  // A child of closed work whose worktree is still there is not "unfiled". One
  // that is busy or waiting stays, since the project's counts include it.
  const recorded = new Set(input.work.flatMap((i) => i.workers.map((w) => `${i.ownerAgentId}\n${w.childId}`)));
  return { items, unfiled: input.unfiled.filter((u) => u.running || u.needsYou || !recorded.has(`${u.agentId}\n${u.childId}`)), olderFinished };
}

/** Busy workers first, then by when each last changed, newest first. */
export function orderWorkers<T extends { execution: WorkerExecution; since: number }>(workers: readonly T[]): T[] {
  const busy = (w: T) => (BUSY_EXECUTIONS.has(w.execution) ? 0 : 1);
  return [...workers].sort((a, b) => busy(a) - busy(b) || b.since - a.since);
}

// ---- words ----

const EXECUTION_WORDS: Record<WorkerExecution, string> = {
  launching: 'Starting',
  running: 'Running',
  idle: 'Turn ended',
  blocked: 'Waiting on a prompt',
  'rate-limited': 'Rate limited',
  reported: 'Says it is finished',
  failed: 'Failed',
  stopped: 'Stopped',
};

export type Tone = 'busy' | 'ask' | 'quiet' | 'bad' | 'unknown';

/** A worker's status. What cannot be seen is said to be unknown, never read as done or failed. */
export function workerStatus(w: Pick<PanelWorker, 'execution' | 'certainty'>): { text: string; tone: Tone } {
  const words = EXECUTION_WORDS[w.execution];
  if (w.certainty === 'unknown') return { text: `Unknown (last seen: ${words.toLowerCase()})`, tone: 'unknown' };
  const tone: Tone =
    w.execution === 'failed' ? 'bad' : w.execution === 'blocked' || w.execution === 'rate-limited' ? 'ask' : BUSY_EXECUTIONS.has(w.execution) ? 'busy' : 'quiet';
  return { text: w.certainty === 'estimated' ? `${words} (estimated)` : words, tone };
}

const ago = (now: number, at: number): string => ageLabel(now - at);

/** A span, coarsely. */
export function durationLabel(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ${Math.floor((s % 3600) / 60)} min`;
  return `${Math.floor(s / 86400)} d`;
}

/**
 * How long: the running turn's length where the session says when it began,
 * else when the record last changed. No start time is invented.
 */
export function workerTiming(w: Pick<PanelWorker, 'execution' | 'certainty' | 'since'>, now: number, turnStartedAt?: number): string {
  if (w.certainty !== 'unknown' && turnStartedAt !== undefined && BUSY_EXECUTIONS.has(w.execution)) return `this turn ${durationLabel(now - turnStartedAt)}`;
  return `changed ${ago(now, w.since)}`;
}

const ASK_WORDS: Record<AskKind, string> = { permission: 'permission', question: 'an answer', plan: 'plan approval' };

export function milestoneWords(m: PanelMilestone): string {
  switch (m.kind) {
    case 'report':
      return 'Reported';
    case 'failed':
      return 'Failed';
    case 'ask':
      return `Asked for ${m.ask ? ASK_WORDS[m.ask] : 'input'}`;
    case 'rate-limit':
      return 'Hit a rate limit';
    case 'turn-ended':
      return 'Ended a turn without a report';
    case 'stopped':
      return 'Stopped';
    case 'lost':
      return 'Lost sight of it';
    case 'recovered':
      return 'Seen again';
  }
}

export const INTEGRATION_WORDS = { none: 'Nothing to merge', pending: 'Not merged', merged: 'Merged', discarded: 'Discarded' } as const;
export const VERIFICATION_WORDS = { unverified: 'Unverified', verified: 'Verified', rejected: 'Rejected' } as const;
export const SOURCE_WORDS = { 'worker-report': 'worker’s claim', 'agent-review': 'agent review', 'daemon-observed': 'observed', user: 'you' } as const;
export const DECISION_WORDS = { permission: 'Permission', question: 'Question', plan: 'Plan approval', review: 'Review', merge: 'Merge' } as const;

// ---- one worker, on request ----

export type WorkerDetailPart = 'transcript' | 'changes';

export interface PanelLine {
  role: 'user' | 'assistant' | 'tool';
  text: string;
}

export interface WorkerDetail {
  part: WorkerDetailPart;
  /** `transcript`: the newest lines, oldest first. */
  lines?: PanelLine[];
  /** `transcript`: the worker's journal entries, newest first. */
  log?: PanelMilestone[];
  /** `changes`: a unified patch. */
  patch?: string;
  /** What the patch is against, or what it leaves out. */
  note?: string;
  truncated?: boolean;
  error?: string;
}
