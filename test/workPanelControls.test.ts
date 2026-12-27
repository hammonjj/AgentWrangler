/** The work panel's controls and review view (#252): what is offered, what is refused and why, and what a discard names. */
import { describe, expect, it } from 'vitest';
import { guardedScope } from '../src/shared/freshness';
import { workItemView, type ProjectView } from '../src/shared/projectViews';
import { createWorkItem, type Worker, type WorkItem } from '../src/shared/workItems';
import { buildWorkPanel } from '../src/shared/workPanel';
import type { ReviewWorker, WorkReview } from '../src/shared/workSteering';
import { GUARDED_CONTROLS } from '../src/webview/common/freshnessUi';
import { actionKey, type PanelReview } from '../src/webview/workbench/workPanelControls';
import { panelHtml, type PanelState } from '../src/webview/workbench/workPanelView';

const NOW = 1_800_000_000_000;

const worker: Worker = {
  workerId: 'k',
  spawnKey: 'k',
  childId: 'fix-login',
  attempt: 1,
  provider: 'claude',
  sessionId: 's-k',
  execution: 'reported',
  certainty: 'exact',
  integration: 'pending',
  branch: 'child/fix-login',
  executionAt: NOW,
  certaintyAt: NOW,
  integrationAt: NOW,
  sessionAt: NOW,
};

function item(): WorkItem {
  const made = createWorkItem({ id: 'w1', ownerAgentId: 'a1', project: { kind: 'global' }, objective: 'Fix the login' }, NOW - 1000);
  if ('error' in made) throw new Error(made.error);
  return { ...made.value, state: 'active', workers: [worker] };
}

const yes = { ok: true };
const reviewWorker = (over: Partial<ReviewWorker> = {}): ReviewWorker => ({
  workerId: 'k',
  childId: 'fix-login',
  attempt: 1,
  provider: 'claude',
  execution: 'reported',
  certainty: 'exact',
  integration: 'pending',
  reports: [{ summary: 'Done <b>', at: NOW }],
  branch: { name: 'child/fix-login', worktree: '/Users/test/proj-child-fix-login', worktreeExists: true, dirty: ['src/a.ts', '<x>.ts'], dirtyCount: 25, head: 'abcdef1234', defaultBranch: 'main', merged: false, commits: 2, files: 3, insertions: 10, deletions: 4 },
  can: { send: yes, stop: { ok: false, reason: 'It is not running.' }, retry: { ok: false, reason: 'No retries left.' }, done: { ok: false, reason: 'its worktree has uncommitted changes' } },
  ...over,
});

const project: ProjectView = { id: 'global', kind: 'global', label: 'Global', agents: [], counts: { activeWork: 1, runningWorkers: 0, unknownWorkers: 0, needsYou: 0 } };

function review(w: ReviewWorker = reviewWorker(), over: Partial<WorkReview> = {}): PanelReview {
  return {
    workId: 'w1',
    loading: false,
    fetchedAt: NOW,
    value: {
      work: workItemView(item()),
      outcome: { failed: false, partial: true, verified: false, merged: false },
      checks: [{ source: 'user', result: 'failed', summary: 'typecheck', at: NOW, outdated: true }],
      missing: ['No passing check of the current work that is not a worker’s own report.'],
      workers: [w],
      canCancel: yes,
      ...over,
    },
  };
}

function state(over: Partial<PanelState> = {}): PanelState {
  return {
    project,
    projectId: 'global',
    data: buildWorkPanel({ work: [item()], journal: [], unfiled: [], agentName: () => 'Lead' }),
    rows: new Map(),
    now: NOW,
    seen: true,
    scanning: false,
    tab: 'conversation',
    answered: new Set(),
    open: new Set(),
    ...over,
  };
}

const inspected = { workId: 'w1', workerId: 'k' };
/** The tag of the control `act`, or undefined when it is not offered. */
const button = (html: string, act: string) => html.match(new RegExp(`<button[^>]*data-wp-act="${act}"[^>]*>`))?.[0];
const enabled = (html: string, act: string) => {
  const tag = button(html, act);
  return tag !== undefined && !tag.includes('disabled');
};

describe('the inspector’s controls', () => {
  it('offers nothing until the daemon has said what is allowed', () => {
    const html = panelHtml(state({ inspected }));
    for (const act of ['send', 'stop', 'retry', 'done']) expect(enabled(html, act)).toBe(false);
    expect(button(html, 'discard')).toBeUndefined();
    expect(html).toContain('Checking what can be done');
  });

  it('disables each as the daemon says, with its reason written out', () => {
    const html = panelHtml(state({ inspected, review: review() }));
    expect(enabled(html, 'send')).toBe(true);
    for (const act of ['stop', 'retry', 'done']) expect(enabled(html, act)).toBe(false);
    expect(html).toContain('Stop: It is not running.');
    expect(html).toContain('Retry: No retries left.');
    expect(html).toContain('Done: its worktree has uncommitted changes');
    expect(enabled(html, 'discard')).toBe(true);
  });

  it('offers no discard where Done is allowed', () => {
    const clean = reviewWorker({ can: { send: yes, stop: yes, retry: yes, done: yes } });
    const html = panelHtml(state({ inspected, review: review(clean) }));
    expect(enabled(html, 'done')).toBe(true);
    expect(button(html, 'discard')).toBeUndefined();
  });

  it('takes no second click while one is on its way, and shows what became of it', () => {
    const waiting = panelHtml(state({ inspected, review: review(), pending: new Map([[actionKey('w1', 'k'), { action: 'send' }]]) }));
    expect(enabled(waiting, 'send')).toBe(false);
    expect(enabled(waiting, 'discard')).toBe(false);
    expect(waiting).toContain('Working…');
    const answered = panelHtml(state({ inspected, review: review(), results: new Map([[actionKey('w1', 'k'), { outcome: 'stale', message: 'The work changed.' }]]) }));
    expect(answered).toContain('Not done: it changed.');
    expect(answered).toContain('The work changed.');
  });

  it('waits for a fresh read before a discard can be confirmed', () => {
    const confirm = { kind: 'discard' as const, ...inspected, ready: false };
    const html = panelHtml(state({ inspected, review: review(), confirm }));
    expect(button(html, 'confirm')).toBeUndefined();
    expect(html).toContain('Reading what would be lost');
  });

  it('names what a discard loses, and what it keeps', () => {
    const html = panelHtml(state({ inspected, review: review(), confirm: { kind: 'discard', ...inspected, ready: true } }));
    expect(html).toContain('25 uncommitted changes');
    expect(html).toContain('src/a.ts');
    expect(html).toContain('and 23 more');
    expect(html).toContain('/Users/test/proj-child-fix-login');
    expect(html).toContain('git ignores');
    expect(html).toContain('child/fix-login and 2 commits are kept');
    expect(html).not.toContain('<x>');
    expect(enabled(html, 'confirm')).toBe(true);
    expect(html).toContain('data-wp="dismiss-confirm"');
  });
});

describe('the review view', () => {
  it('shows the outcome, the checks, what is missing and the branch facts', () => {
    const html = panelHtml(state({ reviewing: 'w1', review: review() }));
    expect(html).toMatch(/Partial<\/dt><dd><span[^>]*>Yes/);
    expect(html).toContain('<dt>Failed</dt><dd>No</dd>');
    expect(html).toContain('typecheck');
    expect(html).toContain('before the latest changes');
    expect(html).toContain('No passing check');
    expect(html).toContain('Not merged into main · 2 commits · 3 files +10 −4');
    expect(html).toContain('25 uncommitted changes');
    expect(html).not.toContain('<b>');
    expect(enabled(html, 'cancel')).toBe(true);
  });

  it('asks before cancelling the item, and says why it cannot', () => {
    const asked = panelHtml(state({ reviewing: 'w1', review: review(), confirm: { kind: 'cancel', workId: 'w1', ready: true } }));
    expect(asked).toContain('No worktree or branch is removed');
    expect(enabled(asked, 'confirm')).toBe(true);
    const closed = panelHtml(state({ reviewing: 'w1', review: review(reviewWorker(), { canCancel: { ok: false, reason: 'The work is closed.' } }) }));
    expect(enabled(closed, 'cancel')).toBe(false);
    expect(closed).toContain('Cancel: The work is closed.');
  });

  it('is opened from the work item', () => {
    expect(panelHtml(state())).toContain('data-wp-review="w1"');
  });
});

describe('freshness', () => {
  it('guards every worker action, and not reading the review', () => {
    for (const action of ['send', 'stop', 'cancel', 'retry', 'done']) {
      expect(guardedScope('dashboard', { type: 'workAction', spec: { action } })).toBe('priority');
    }
    expect(guardedScope('dashboard', { type: 'workReview' })).toBeUndefined();
    expect(GUARDED_CONTROLS.priority).toContain('#wbWork button[data-wp-act]');
  });
});
