/**
 * The header of a durable agent's conversation (#245): who you are talking to, whether you can talk
 * now, and, separately, what is going on in the background. The daemon builds the view; the page
 * only words it.
 *
 * The two are never mixed: a busy worker does not make the agent busy, and stopping a reply does
 * not stop a worker.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import type { WakeView } from './agentWake';
import type { AgentHistoryView } from './durableAgents';
import type { SessionProvider } from './harness';
import type { ConversationAvailability, ProjectCounts } from './projectViews';

export interface AgentHeaderView {
  agentId: string;
  agentName: string;
  role: string;
  provider: SessionProvider;
  /** The agent's current conversation, whatever the pane is showing. */
  availability: ConversationAvailability;
  /** `earlier`: the pane shows a conversation that is not the one the agent continues. */
  shown: 'current' | 'earlier';
  /** The current conversation's session key, when there is one. */
  currentKey?: string;
  /** The project the agent is in; absent for an archived agent, which no project lists. */
  project?: { label: string; agents: number; counts: ProjectCounts };
  /** Worker updates waiting to be told to the agent, and whether it follows up by itself (#247). */
  wake?: WakeView;
  /** Earlier conversations, newest first. */
  history: AgentHistoryView[];
}

/** How many earlier conversations the header lists; the Agents view has the rest. */
export const HEADER_HISTORY = 20;

/** The turn the pane itself is driving, which is newer than the last snapshot. */
export interface LiveTurn {
  busy: boolean;
}

export interface AvailabilityText {
  tone: ConversationAvailability | 'earlier';
  label: string;
}

const AVAILABILITY_LABEL: Record<ConversationAvailability, string> = {
  empty: 'No conversation yet',
  ready: 'Ready',
  busy: 'Replying',
  'needs-you': 'Needs you',
  missing: 'Last conversation not found',
};

/**
 * Whether you can talk to the agent now. A conversation this app drives says for itself whether a
 * turn is running (`live`): a session that reads as busy only because of background work is Ready.
 */
export function availabilityText(header: Pick<AgentHeaderView, 'availability' | 'shown'>, live: LiveTurn | undefined, queued: number): AvailabilityText {
  if (header.shown === 'earlier') return { tone: 'earlier', label: 'Earlier conversation' };
  let tone = header.availability;
  if (live && tone !== 'needs-you') {
    if (live.busy) tone = 'busy';
    else if (tone === 'busy') tone = 'ready';
  }
  const waiting = queued > 0 ? ` · ${queued} queued` : '';
  return { tone, label: `${AVAILABILITY_LABEL[tone]}${waiting}` };
}

export interface WorkSummary {
  text: string;
  needsYou: boolean;
}

/**
 * The background work of the agent's project, from the daemon's counts. `replying` adds what Stop
 * does not do, while there is something it might be taken to stop.
 */
export function workSummary(project: AgentHeaderView['project'], replying = false): WorkSummary | undefined {
  if (!project) return undefined;
  const c = project.counts;
  const parts = [
    ...(c.needsYou ? [`${c.needsYou} to decide`] : []),
    ...(c.runningWorkers ? [`${c.runningWorkers} worker${c.runningWorkers === 1 ? '' : 's'} running`] : []),
    ...(c.unknownWorkers ? [`${c.unknownWorkers} unknown`] : []),
    ...(c.activeWork ? [`${c.activeWork} open`] : []),
  ];
  if (parts.length === 0) return { text: 'No workers running', needsYou: false };
  // The counts are the whole project's: said so when another agent shares it.
  if (project.agents > 1) parts.push('across this project');
  if (replying && c.runningWorkers + c.unknownWorkers > 0) parts.push('Stop ends only this reply');
  return { text: parts.join(' · '), needsYou: c.needsYou > 0 };
}
