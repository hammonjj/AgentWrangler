/**
 * What a browser is sent about projects and work (#238): the daemon builds
 * these, the page only draws them. No page computes a count of its own.
 *
 * Paths here are host paths (`worktree`): shown, never sent back as authority.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import { sessionKeyOf, type DurableAgent } from './durableAgents';
import type { SessionProvider } from './harness';
import type { SessionStatus } from './model';
import { defaultAgentFor, projectId, projectLabel, type ProjectDefaults, type ProjectRef } from './projects';
import { BUSY_EXECUTIONS, integrationOf, type Closeout, type HumanDecision, type Integration, type VerificationState, type Worker, type WorkItem, type WorkState } from './workItems';

/**
 * Whether you can talk to the agent now. From its current conversation alone:
 * what its workers are doing never makes it busy.
 */
export type ConversationAvailability =
  /** No conversation yet: the first message starts one. */
  | 'empty'
  | 'ready'
  /** A turn is running: a message queues. */
  | 'busy'
  /** A prompt of its own is waiting. */
  | 'needs-you'
  /** It has a current conversation nothing can find. */
  | 'missing';

export function conversationAvailability(current: DurableAgent['current'], statusOf: (key: string) => SessionStatus | undefined): ConversationAvailability {
  if (!current) return 'empty';
  const status = statusOf(sessionKeyOf(current));
  if (status === undefined) return 'missing';
  if (status === 'busy' || status === 'stuck') return 'busy';
  return status === 'blocked' ? 'needs-you' : 'ready';
}

export interface WorkerView extends Pick<Worker, 'workerId' | 'childId' | 'attempt' | 'provider' | 'branch' | 'worktree' | 'execution' | 'certainty' | 'integration'> {
  /** The session key to open, when the worker has a session. */
  key?: string;
  /** When its execution last changed. */
  since: number;
  /** Its latest report, labelled as its own claim by where it sits. */
  report?: { summary: string; at: number };
}

export interface WorkItemView {
  id: string;
  projectId: string;
  ownerAgentId: string;
  title: string;
  objective: string;
  criteria: string[];
  state: WorkState;
  verification: VerificationState;
  integration: Integration;
  closeout: Closeout['status'];
  openDecisions: HumanDecision[];
  workers: WorkerView[];
  updatedAt: number;
  version: number;
}

export function workItemView(item: WorkItem): WorkItemView {
  return {
    id: item.id,
    projectId: item.projectId,
    ownerAgentId: item.ownerAgentId,
    title: item.title ?? item.objective.split('\n')[0].slice(0, 120),
    objective: item.objective,
    criteria: item.criteria,
    state: item.state,
    verification: item.verification.state,
    integration: integrationOf(item),
    closeout: item.closeout.status,
    openDecisions: item.decisions.filter((d) => d.state === 'open'),
    workers: item.workers.map((w) => {
      const report = item.evidence.filter((e) => e.workerId === w.workerId && e.source === 'worker-report' && e.kind === 'report').sort((a, b) => b.at - a.at)[0];
      return {
        workerId: w.workerId,
        ...(w.childId ? { childId: w.childId } : {}),
        attempt: w.attempt,
        provider: w.provider,
        ...(w.branch ? { branch: w.branch } : {}),
        ...(w.worktree ? { worktree: w.worktree } : {}),
        execution: w.execution,
        certainty: w.certainty,
        integration: w.integration,
        ...(w.sessionId ? { key: sessionKeyOf({ provider: w.provider, sessionId: w.sessionId }) } : {}),
        since: w.executionAt,
        ...(report ? { report: { summary: report.summary, at: report.at } } : {}),
      };
    }),
    updatedAt: item.updatedAt,
    version: item.version,
  };
}

export interface ProjectCounts {
  /** Open work items. */
  activeWork: number;
  runningWorkers: number;
  /** Busy by the last thing seen, but not currently observable. */
  unknownWorkers: number;
  /** Open decisions. The same prompts the Inbox shows: never add the two. */
  needsYou: number;
}

export interface ProjectAgentView {
  id: string;
  name: string;
  role: string;
  provider: SessionProvider;
  availability: ConversationAvailability;
  currentKey?: string;
}

export interface ProjectView {
  id: string;
  kind: ProjectRef['kind'];
  label: string;
  agents: ProjectAgentView[];
  defaultAgentId?: string;
  counts: ProjectCounts;
}

/** A child started before work records existed (#198): counted, not listed as work. */
export interface UnfiledChild {
  projectId: string;
  running: boolean;
  needsYou: boolean;
}

export interface ProjectViewInput {
  /** Every project to list: the agents', the work's, and any the host adds. */
  projects: readonly ProjectRef[];
  agents: readonly (Pick<DurableAgent, 'id' | 'name' | 'role' | 'provider' | 'current' | 'archived'> & { projectId: string })[];
  work: readonly WorkItem[];
  unfiled?: readonly UnfiledChild[];
  defaults: ProjectDefaults;
  statusOf(key: string): SessionStatus | undefined;
}

export function projectViews(input: ProjectViewInput): ProjectView[] {
  const byId = new Map(input.projects.map((p) => [projectId(p), p]));
  return [...byId].map(([id, ref]) => {
    const open = input.work.filter((w) => w.projectId === id && w.closeout.status === 'open');
    const workers = open.flatMap((w) => w.workers).filter((w) => BUSY_EXECUTIONS.has(w.execution));
    const unfiled = (input.unfiled ?? []).filter((c) => c.projectId === id);
    const defaultAgentId = defaultAgentFor(id, input.agents, input.defaults);
    return {
      id,
      kind: ref.kind,
      label: projectLabel(ref),
      agents: input.agents
        .filter((a) => a.projectId === id && !a.archived)
        .map((a) => ({
          id: a.id,
          name: a.name,
          role: a.role,
          provider: a.provider,
          availability: conversationAvailability(a.current, input.statusOf),
          ...(a.current ? { currentKey: sessionKeyOf(a.current) } : {}),
        })),
      ...(defaultAgentId ? { defaultAgentId } : {}),
      counts: {
        activeWork: open.filter((w) => w.state === 'planned' || w.state === 'active').length,
        runningWorkers: workers.filter((w) => w.certainty !== 'unknown').length + unfiled.filter((c) => c.running).length,
        unknownWorkers: workers.filter((w) => w.certainty === 'unknown').length,
        needsYou: open.reduce((n, w) => n + w.decisions.filter((d) => d.state === 'open').length, 0) + unfiled.filter((c) => c.needsYou).length,
      },
    };
  });
}
