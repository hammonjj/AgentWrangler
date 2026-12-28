/** The work panel (#248): the daemon's projection and reads, and what the page draws from them. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkPanelSource, MAX_PANEL_LINES } from '../src/app/workPanel';
import { dashboardRequest } from '../src/ui/dashboardHost';
import { guardedScope } from '../src/shared/freshness';
import type { ProjectView } from '../src/shared/projectViews';
import type { SessionDTO } from '../src/shared/model';
import { createWorkItem, type Worker, type WorkItem } from '../src/shared/workItems';
import { buildWorkPanel, PANEL_FINISHED_PER_PROJECT, workerStatus, workerTiming, type PanelJournalEntry } from '../src/shared/workPanel';
import { GUARDED_CONTROLS } from '../src/webview/common/freshnessUi';
import { openerLabel, panelHtml, type PanelState } from '../src/webview/workbench/workPanelView';

const NOW = 1_800_000_000_000;

function worker(id: string, over: Partial<Worker> = {}): Worker {
  return {
    workerId: id,
    spawnKey: id,
    childId: id,
    attempt: 1,
    provider: 'claude',
    sessionId: `s-${id}`,
    execution: 'running',
    certainty: 'exact',
    integration: 'pending',
    branch: `child/${id}`,
    executionAt: NOW - 60_000,
    certaintyAt: NOW,
    integrationAt: NOW,
    sessionAt: NOW,
    ...over,
  };
}

function item(id: string, over: Partial<WorkItem> = {}): WorkItem {
  const made = createWorkItem({ id, ownerAgentId: 'a1', project: { kind: 'global' }, objective: `Objective ${id}` }, NOW - 3_600_000);
  if ('error' in made) throw new Error(made.error);
  return { ...made.value, state: 'active', ...over };
}

const journal = (workId: string, workerId: string, seq: number, kind: PanelJournalEntry['kind']): PanelJournalEntry => ({ workId, workerId, seq, kind, at: NOW - 1000, certainty: 'exact' });

const build = (work: WorkItem[], entries: PanelJournalEntry[] = []) => buildWorkPanel({ work, journal: entries, unfiled: [], agentName: () => 'Lead' });

describe('the projection', () => {
  it('keeps each worker separate, busy first, with its latest milestone', () => {
    const data = build(
      [item('w1', { workers: [worker('done', { execution: 'reported' }), worker('busy'), worker('bad', { execution: 'failed' })] })],
      [journal('w1', 'busy', 1, 'ask'), journal('w1', 'busy', 2, 'recovered'), journal('w1', 'bad', 3, 'failed'), journal('other', 'done', 4, 'stopped')],
    );
    const workers = data.items[0].workers;
    expect(workers[0].workerId).toBe('busy');
    expect(workers.map((w) => [w.workerId, w.execution, w.milestone?.kind])).toEqual(
      expect.arrayContaining([
        ['busy', 'running', 'recovered'],
        ['bad', 'failed', 'failed'],
        ['done', 'reported', undefined],
      ]),
    );
  });

  it('lists every open item and bounds the finished ones, saying how many it left out', () => {
    const closed = Array.from({ length: PANEL_FINISHED_PER_PROJECT + 3 }, (_, i) => item(`c${i}`, { closeout: { status: 'closed', disposition: 'accepted', at: NOW }, updatedAt: NOW - i }));
    const data = build([...closed, item('open', { updatedAt: 1 })]);
    expect(data.items).toHaveLength(PANEL_FINISHED_PER_PROJECT + 1);
    expect(data.items.some((i) => i.id === 'open')).toBe(true);
    expect(Object.values(data.olderFinished)).toEqual([3]);
  });

  it('marks a check older than the latest changes, and leaves reports out of the checks', () => {
    const data = build([
      item('w1', {
        changedAt: NOW,
        evidence: [
          { id: 'e1', source: 'user', kind: 'check', result: 'passed', summary: 'old', at: NOW - 5 },
          { id: 'e2', source: 'worker-report', kind: 'report', result: 'none', summary: 'mine', at: NOW + 5 },
        ],
      }),
    ]);
    expect(data.items[0].checks).toEqual([expect.objectContaining({ id: 'e1', outdated: true })]);
  });
});

describe('words', () => {
  it('never reads an unseen or idle worker as done', () => {
    expect(workerStatus({ execution: 'running', certainty: 'unknown' })).toEqual({ text: 'Unknown (last seen: running)', tone: 'unknown' });
    expect(workerStatus({ execution: 'idle', certainty: 'estimated' }).text).toBe('Turn ended (estimated)');
    expect(workerStatus({ execution: 'reported', certainty: 'exact' }).text).toBe('Says it is finished');
  });

  it('gives a turn length only where the session says when it began', () => {
    const w = { execution: 'running' as const, certainty: 'exact' as const, since: NOW - 120_000 };
    expect(workerTiming(w, NOW, NOW - 240_000)).toBe('this turn 4 min');
    expect(workerTiming(w, NOW)).toBe('changed 2 min ago');
    expect(workerTiming({ ...w, certainty: 'unknown' }, NOW, NOW - 240_000)).toBe('changed 2 min ago');
  });
});

const project: ProjectView = { id: 'global', kind: 'global', label: 'Global', agents: [], counts: { activeWork: 1, runningWorkers: 1, unknownWorkers: 0, needsYou: 1 } };

function state(work: WorkItem[], over: Partial<PanelState> = {}): PanelState {
  return { project, projectId: 'global', data: build(work), rows: new Map(), now: NOW, seen: true, scanning: false, tab: 'conversation', answered: new Set(), open: new Set(), ...over };
}

const blocked = (over: Partial<SessionDTO> = {}) => new Map([['claude:s-k', { key: 'claude:s-k', title: 'k', status: 'blocked',permissionRequestId: 'r1', ...over } as SessionDTO]]);

describe('what the page draws', () => {
  it('escapes everything a worker or a record can say', () => {
    const html = panelHtml(state([item('w1', { objective: '<img src=x onerror=1>', workers: [worker('k', { childId: '"><script>' })] })]));
    expect(html).not.toContain('<img');
    expect(html).not.toContain('<script');
  });

  it('says when it has nothing yet or no records at all', () => {
    expect(panelHtml(state([], { seen: false }))).toContain('Loading');
    expect(panelHtml(state([], { data: undefined }))).toContain('not available');
    expect(panelHtml(state([], { scanning: true }))).toContain('still being read');
  });

  it('offers Allow and Deny only for a plain permission, through the guarded row action', () => {
    const work = [item('w1', { workers: [worker('k', { execution: 'blocked' })] })];
    const html = panelHtml(state(work, { rows: blocked() }));
    expect(html).toContain('data-wp-decide="allow"');
    expect(html).toContain('data-request="r1"');
    const question = panelHtml(state(work, { rows: blocked({ permissionRequestId: undefined, pendingQuestion: { requestId: 'q1', questions: [{ question: 'Which?' }] } as never }) }));
    expect(question).not.toContain('data-wp-decide');
    expect(question).toContain('Answer in its conversation');
    expect(panelHtml(state(work, { rows: blocked(), answered: new Set(['r1']) }))).toContain('disabled');
    expect(GUARDED_CONTROLS.priority).toContain('#wbWork button[data-wp-decide]');
    expect(guardedScope('dashboard', { type: 'action', action: 'allow' })).toBe('priority');
  });

  it('shows only the selected project, and opens a conversation in another tab', () => {
    const other = item('w2', { projectId: 'p-1', objective: 'Elsewhere' });
    const work = [item('w1', { workers: [worker('k')] }), other];
    expect(panelHtml(state(work))).not.toContain('Elsewhere');
    const html = panelHtml(state(work, { inspected: { workId: 'w1', workerId: 'k' } }));
    expect(html).toContain('href="#/c/claude%3As-k" target="_blank"');
    expect(panelHtml(state(work, { inspected: { workId: 'w1', workerId: 'gone' } }))).toContain('no longer listed');
  });

  it('counts what the daemon counted', () => {
    expect(openerLabel(project.counts)).toBe('Work · 1 !');
  });
});

describe('one worker, on request', () => {
  let root: string | undefined;
  afterEach(() => root && fs.rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' });

  function source(w: Worker, blocks: unknown[] = []) {
    const it_ = item('w1', { workers: [w] });
    return createWorkPanelSource({
      store: { list: [it_], get: (id) => (id === 'w1' ? it_ : undefined) },
      journal: { list: () => [] },
      sessionFor: () => undefined,
      history: async () => ({ blocks: blocks as never, truncated: false }),
      pathExists: (p) => fs.existsSync(p),
    });
  }

  it('reads a finished worker from its transcript, newest lines only', async () => {
    const blocks = Array.from({ length: MAX_PANEL_LINES + 5 }, (_, i) => ({ kind: 'assistant', id: `${i}`, text: `line ${i}` }));
    const d = await source(worker('k', { worktree: '/Users/test/gone' }), blocks).detail('w1', 'k', 'transcript');
    expect(d.lines).toHaveLength(MAX_PANEL_LINES);
    expect(d.truncated).toBe(true);
    expect(d.lines!.at(-1)).toEqual({ role: 'assistant', text: `line ${MAX_PANEL_LINES + 4}` });
  });

  it('diffs from the recorded base, with and without the worktree', async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'awpanel-')));
    const repo = path.join(root, 'proj');
    fs.mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git(repo, 'add', 'a.txt');
    git(repo, 'commit', '-q', '-m', 'init');
    const base = git(repo, 'rev-parse', 'HEAD').trim();
    const tree = path.join(root, 'proj-child');
    git(repo, 'worktree', 'add', '-q', tree, '-b', 'child/k');
    fs.writeFileSync(path.join(tree, 'a.txt'), 'two\n');
    git(tree, 'commit', '-q', '-am', 'change');
    fs.writeFileSync(path.join(tree, 'a.txt'), 'three\n');
    fs.writeFileSync(path.join(tree, 'new.txt'), 'x\n');
    const w = worker('k', { repo, worktree: tree, branch: 'child/k', baseCommit: base });

    const live = await source(w).detail('w1', 'k', 'changes');
    expect(live.patch).toContain('+three');
    expect(live.note).toContain('1 untracked file is not shown');

    git(repo, 'worktree', 'remove', '--force', tree);
    const gone = await source(w).detail('w1', 'k', 'changes');
    expect(gone.patch).toContain('+two');
    expect(gone.note).toContain('worktree is gone');
  });

  it('says so when there is nothing to read', async () => {
    expect((await source(worker('k', { branch: undefined })).detail('w1', 'k', 'changes')).error).toMatch(/no branch/);
    expect((await source(worker('k')).detail('w1', 'nobody', 'transcript')).error).toMatch(/not on record/);
  });

  it('is a read', () => {
    expect(dashboardRequest({ type: 'workerDetail', requestId: 'r', workId: 'w1', workerId: 'k', part: 'changes' })).toEqual({ action: 'work.read', resource: { kind: 'work', id: 'w1' } });
  });
});
