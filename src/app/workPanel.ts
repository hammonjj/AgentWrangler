/**
 * The daemon's side of the work panel (#248): the projection sent with each table
 * snapshot, and one worker's transcript, log or changes on request. Reads only.
 *
 * Every path and branch comes from the work record; a browser names only the work
 * and the worker.
 */
import { nodeGit, type GitExec } from '../core/childWorktree';
import type { SessionHandle } from '../core/session/sessionHandle';
import type { WorkStore } from '../core/workStore';
import type { WorkJournal } from '../core/workJournal';
import type { ConvBlock } from '../shared/conversation';
import { buildWorkPanel, milestoneOf, type PanelLine, type PanelUnfiled, type WorkerDetail, type WorkerDetailPart, type WorkPanelData } from '../shared/workPanel';
import type { Worker } from '../shared/workItems';

export const MAX_PANEL_LINES = 40;
const MAX_LINE = 2000;
export const MAX_PANEL_PATCH = 200_000;

export interface WorkPanelSourceDeps {
  store: Pick<WorkStore, 'list' | 'get'>;
  journal: Pick<WorkJournal, 'list'>;
  /** The worker's session, when it is known. */
  sessionFor(w: Worker): { sessionId: string; live?: SessionHandle } | undefined;
  /** The transcript or rollout of a worker with no live session. */
  history(provider: Worker['provider'], sessionId: string, cwd: string): Promise<{ blocks: ConvBlock[]; truncated: boolean }>;
  pathExists(path: string): boolean;
  git?: GitExec;
}

export interface WorkPanelSource {
  data(unfiled: readonly PanelUnfiled[], agentName: (id: string) => string | undefined): WorkPanelData;
  detail(workId: string, workerId: string, part: WorkerDetailPart): Promise<WorkerDetail>;
}

const clip = (s: string): string => (s.length > MAX_LINE ? `${s.slice(0, MAX_LINE - 1)}…` : s);

function linesOf(blocks: readonly ConvBlock[]): PanelLine[] {
  const out: PanelLine[] = [];
  for (const b of blocks) {
    if (b.kind === 'user' || b.kind === 'assistant') {
      if (b.text.trim()) out.push({ role: b.kind, text: clip(b.text) });
    } else if (b.kind === 'tool') {
      out.push({ role: 'tool', text: clip(`${b.name} ${b.inputPreview}${b.state === 'error' ? ' (failed)' : b.state === 'running' ? ' (running)' : ''}`) });
    }
  }
  return out;
}

export function createWorkPanelSource(deps: WorkPanelSourceDeps): WorkPanelSource {
  const git = deps.git ?? nodeGit;
  // A repository's config must not choose a program to run for a read.
  const DIFF = ['diff', '--no-color', '--no-ext-diff', '--no-textconv'];

  const transcript = async (w: Worker): Promise<Pick<WorkerDetail, 'lines' | 'truncated' | 'error'>> => {
    const s = deps.sessionFor(w);
    const snap = s?.live?.snapshot();
    const sessionId = s?.sessionId ?? w.sessionId;
    let read: { blocks: readonly ConvBlock[]; truncated: boolean };
    if (snap && snap.blocks.length > 0) read = { blocks: snap.blocks, truncated: snap.truncated ?? false };
    else if (sessionId && w.worktree) read = await deps.history(w.provider, sessionId, w.worktree);
    else return { lines: [], error: 'This worker has no conversation yet.' };
    const lines = linesOf(read.blocks);
    return {
      lines: lines.slice(-MAX_PANEL_LINES),
      truncated: read.truncated || lines.length > MAX_PANEL_LINES,
      ...(lines.length === 0 ? { error: 'Nothing could be read from its conversation.' } : {}),
    };
  };

  const changes = async (w: Worker): Promise<Pick<WorkerDetail, 'patch' | 'note' | 'truncated' | 'error'>> => {
    if (!w.branch || !w.repo) return { error: 'This worker has no branch.' };
    const notes: string[] = [];
    let run;
    if (w.worktree && deps.pathExists(w.worktree)) {
      // The working tree, so work not committed yet is in it.
      run = await git([...DIFF, w.baseCommit ?? 'HEAD', '--'], w.worktree);
      notes.push(w.baseCommit ? `Against ${w.baseCommit.slice(0, 12)}, including uncommitted changes.` : 'The base commit is unknown: uncommitted changes only.');
      const untracked = await git(['ls-files', '--others', '--exclude-standard'], w.worktree);
      const count = untracked.code === 0 ? untracked.stdout.split('\n').filter(Boolean).length : 0;
      if (count > 0) notes.push(`${count} untracked file${count === 1 ? ' is' : 's are'} not shown.`);
    } else {
      if (!w.baseCommit) return { error: 'The worktree is gone and the base commit is unknown.' };
      run = await git([...DIFF, `${w.baseCommit}...refs/heads/${w.branch}`, '--'], w.repo);
      notes.push(`Committed changes on ${w.branch} since ${w.baseCommit.slice(0, 12)}; its worktree is gone.`);
    }
    if (run.code !== 0) return { error: 'The changes can no longer be read: the branch or its base is gone.' };
    const cut = run.stdout.length > MAX_PANEL_PATCH;
    if (cut) notes.push('Only the first part is shown.');
    return { patch: cut ? run.stdout.slice(0, MAX_PANEL_PATCH) : run.stdout, note: notes.join(' '), truncated: cut };
  };

  return {
    data: (unfiled, agentName) => buildWorkPanel({ work: deps.store.list, journal: deps.journal.list(), unfiled, agentName }),
    async detail(workId, workerId, part) {
      const w = deps.store.get(workId)?.workers.find((x) => x.workerId === workerId);
      if (!w) return { part, error: 'That worker is not on record any more.' };
      try {
        if (part === 'changes') return { part, ...(await changes(w)) };
        const log = deps.journal
          .list()
          .filter((e) => e.workId === workId && e.workerId === workerId)
          .sort((a, b) => b.seq - a.seq)
          .slice(0, 30)
          .map(milestoneOf);
        return { part, log, ...(await transcript(w)) };
      } catch {
        return { part, error: part === 'changes' ? 'The changes could not be read.' : 'The conversation could not be read.' };
      }
    },
  };
}
