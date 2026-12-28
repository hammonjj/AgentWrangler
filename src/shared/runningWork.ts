/**
 * Everything running now, for the Work panel: each conversation that is working or waiting on a
 * prompt, with its subagents and child conversations under it. Every project, not only the
 * selected one, so nothing that is running is missing from Work.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import { projectGroupOf, type SessionDTO, type SessionStatus, type SubagentInfo } from './model';

export interface RunningConversation {
  row: SessionDTO;
  /** Its own subagents that are still working or need attention. */
  subagents: SubagentInfo[];
  /** Child conversations (#198) that are running, nested here rather than listed on their own. */
  children: RunningConversation[];
}

export interface RunningGroup {
  project: string;
  conversations: RunningConversation[];
}

const RUNNING: ReadonlySet<SessionStatus> = new Set(['busy', 'blocked', 'stuck']);

const liveSubagents = (row: SessionDTO) => (row.subagentList ?? []).filter((s) => s.status !== 'done');

export function runningWork(rows: Iterable<SessionDTO>, first?: string): RunningGroup[] {
  const all = [...rows].filter((r) => r.status !== 'ended');
  const running = new Map(all.filter((r) => RUNNING.has(r.status) || liveSubagents(r).length > 0).map((r) => [r.key, r]));
  // An idle parent is listed for the sake of a running child.
  for (const row of [...running.values()]) {
    const parent = all.find((r) => r.key === row.childOf?.parentKey);
    if (parent) running.set(parent.key, parent);
  }
  const under = (parent: string) => [...running.values()].filter((r) => r.childOf?.parentKey === parent && r.key !== parent);
  const node = (row: SessionDTO, seen: ReadonlySet<string>): RunningConversation => {
    const next = new Set(seen).add(row.key);
    return { row, subagents: liveSubagents(row), children: under(row.key).filter((c) => !next.has(c.key)).map((c) => node(c, next)) };
  };
  const groups = new Map<string, RunningConversation[]>();
  for (const row of running.values()) {
    const parent = row.childOf?.parentKey;
    if (parent && parent !== row.key && running.has(parent)) continue;
    const project = projectGroupOf(row);
    groups.set(project, [...(groups.get(project) ?? []), node(row, new Set())]);
  }
  return [...groups]
    .map(([project, conversations]) => ({ project, conversations: conversations.sort((a, b) => a.row.title.localeCompare(b.row.title)) }))
    .sort((a, b) => Number(b.project === first) - Number(a.project === first) || a.project.localeCompare(b.project));
}

export function runningCounts(groups: readonly RunningGroup[]): { conversations: number; subagents: number } {
  const out = { conversations: 0, subagents: 0 };
  const visit = (c: RunningConversation) => {
    out.conversations++;
    out.subagents += c.subagents.length;
    c.children.forEach(visit);
  };
  groups.forEach((g) => g.conversations.forEach(visit));
  return out;
}
