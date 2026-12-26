/**
 * Project, work-item, worker and event contracts (#238,
 * `docs/plans/project-workspaces.md`). Synthetic paths only.
 */
import { describe, expect, it } from 'vitest';
import { childOrigin, parseChildOrigin } from '../src/shared/childConversations';
import { dispatchTarget, nextDispatchState, parseStoredDispatches } from '../src/shared/dispatch';
import { createAgent, linkSession, parseStoredAgents } from '../src/shared/durableAgents';
import { conversationAvailability, projectViews, workItemView } from '../src/shared/projectViews';
import { defaultAgentFor, parseProjectDefaults, projectId, projectLabel, projectOfScope, resolveProject } from '../src/shared/projects';
import { stableId } from '../src/shared/stableId';
import { applyWorkEvent, decisionId, workEventId, type ApplyResult, type WorkActor, type WorkEvent, type WorkEventBody } from '../src/shared/workEvents';
import { createWorkItem, integrationOf, parseStoredWorkItems, pruneWorkItems, workerId, workItemId, type WorkItem } from '../src/shared/workItems';

const HOME = '/Users/test';
const REPO = '/Users/test/proj';
const project = resolveProject({ cwd: REPO, repoRoot: REPO, home: HOME });

const USER: WorkActor = { kind: 'user' };
const DAEMON: WorkActor = { kind: 'daemon' };
const OWNER: WorkActor = { kind: 'agent', agentId: 'agent-a' };
const WORK = workItemId('agent-a', 'create-1');
const WK = workerId(WORK, 'spawn-1');
const WORKER: WorkActor = { kind: 'worker', workerId: WK };

function newItem(): WorkItem {
  const made = createWorkItem({ id: WORK, ownerAgentId: 'agent-a', project, objective: 'Fix the login test' }, 1);
  if ('error' in made) throw new Error(made.error);
  return made.value;
}

let n = 0;
function event(body: WorkEventBody, actor: WorkActor, at: number, extra: { id?: string; expectedVersion?: number } = {}): WorkEvent {
  return { ...body, workId: WORK, actor, at, id: extra.id ?? `e-${n++}`, ...(extra.expectedVersion !== undefined ? { expectedVersion: extra.expectedVersion } : {}) };
}

function apply(item: WorkItem, body: WorkEventBody, actor: WorkActor, at: number): WorkItem {
  const r = applyWorkEvent(item, event(body, actor, at));
  if (r.outcome !== 'applied') throw new Error(`${body.type}: ${r.outcome}${'reason' in r ? ` ${r.reason}` : ''}`);
  return r.item;
}

const added: WorkEventBody = {
  type: 'worker-added',
  worker: { workerId: WK, spawnKey: 'spawn-1', childId: 'fix-login', provider: 'claude', branch: 'child/fix-login', worktree: '/Users/test/proj-child-fix-login', repo: REPO, baseCommit: 'abc' },
};
const signal = (s: 'turn-started' | 'turn-ended' | 'failed' | 'stopped', backgroundTasks?: number): WorkEventBody => ({ type: 'execution', workerId: WK, signal: s, ...(backgroundTasks !== undefined ? { backgroundTasks } : {}) });
const running = () => apply(apply(newItem(), added, DAEMON, 2), signal('turn-started'), DAEMON, 3);
const idle = () => apply(running(), signal('turn-ended'), DAEMON, 4);
const check = (result: 'passed' | 'failed'): WorkEventBody => ({ type: 'evidence', kind: 'check', result, summary: 'npm test' });
const outcome = (r: ApplyResult) => r.outcome;

describe('project identity', () => {
  it('a subfolder and a linked worktree are the main repository', () => {
    const sub = resolveProject({ cwd: `${REPO}/src`, repoRoot: REPO, home: HOME });
    const tree = resolveProject({ cwd: '/Users/test/proj-feature', repoRoot: `${REPO}/`, home: HOME });
    expect([projectId(sub), projectId(tree)]).toEqual([projectId(project), projectId(project)]);
    expect(projectLabel(tree)).toBe('proj');
  });

  it('a child keeps its project when its worktree is gone, and a worktree recorded as repo resolves to main', () => {
    expect(resolveProject({ cwd: '/Users/test/proj-child-x', recorded: { dir: REPO } })).toEqual(project);
    expect(resolveProject({ recorded: { dir: '/Users/test/proj-feature', repoRoot: REPO } })).toEqual(project);
  });

  it('two clones with one folder name are two projects; a move is a new one', () => {
    const other = resolveProject({ cwd: '/Users/test/other/proj', repoRoot: '/Users/test/other/proj' });
    expect(projectId(other)).not.toBe(projectId(project));
  });

  it('non-git folders, a home repository, global and unknown', () => {
    const plain = resolveProject({ cwd: '/Users/test/notes' });
    expect(plain).toEqual({ kind: 'folder', dir: '/Users/test/notes' });
    expect(projectId(resolveProject({ cwd: '/Users/test/notes', repoRoot: '/Users/test/notes' }))).toBe(projectId(plain));
    expect(resolveProject({ cwd: '/Users/test/x', repoRoot: HOME, home: HOME })).toEqual({ kind: 'folder', dir: '/Users/test/x' });
    expect(projectId(resolveProject({ cwd: '/Users/test/scratch', globalDir: '/Users/test/scratch' }))).toBe('global');
    expect(projectId(resolveProject({}))).toBe('unknown');
    expect(projectOfScope({ kind: 'global' })).toEqual({ kind: 'global' });
    expect(projectOfScope({ kind: 'folder', dir: `${REPO}/web` }, REPO, HOME)).toEqual(project);
  });

  it('ids are stable and parts do not run together', () => {
    expect(stableId('p', REPO)).toMatch(/^p-[0-9a-f]{16}$/);
    expect(stableId('x', 'a', 'bc')).not.toBe(stableId('x', 'ab', 'c'));
  });

  it('several agents on one folder: the choice, else the only one, else none', () => {
    const a = { id: 'a', projectId: 'p' };
    const b = { id: 'b', projectId: 'p' };
    expect(defaultAgentFor('p', [a], {})).toBe('a');
    expect(defaultAgentFor('p', [a, b], {})).toBeUndefined();
    expect(defaultAgentFor('p', [a, b], { p: 'b' })).toBe('b');
    expect(defaultAgentFor('p', [a, { ...b, archived: true }], { p: 'b' })).toBe('a');
    expect(parseProjectDefaults({ p: 'b', q: 3 })).toEqual({ p: 'b' });
  });
});

describe('worker identity', () => {
  it('survives a resume or compaction that changes the session id', () => {
    let item = apply(running(), { type: 'session-linked', workerId: WK, sessionId: 'one' }, DAEMON, 4);
    item = apply(item, { type: 'session-linked', workerId: WK, sessionId: 'two' }, DAEMON, 6);
    expect(item.workers).toHaveLength(1);
    expect(item.workers[0]).toMatchObject({ workerId: WK, sessionId: 'two' });
    const late = applyWorkEvent(item, event({ type: 'session-linked', workerId: WK, sessionId: 'one' }, DAEMON, 5));
    expect(late.outcome).toBe('stale');
  });

  it('one spawn key is one worker, even sent again', () => {
    const item = running();
    expect(outcome(applyWorkEvent(item, event(added, DAEMON, 9)))).toBe('stale');
  });

  it('a retry is a new worker with the next attempt', () => {
    let item = apply(running(), signal('failed'), DAEMON, 4);
    const retry = workerId(WORK, 'spawn-2');
    item = apply(item, { type: 'worker-added', worker: { workerId: retry, spawnKey: 'spawn-2', retryOf: WK, provider: 'codex' } }, DAEMON, 5);
    expect(item.workers.map((w) => w.attempt)).toEqual([1, 2]);
    expect(item.workers[1].integration).toBe('none');
  });

  it('the child origin carries the work link, and older origins still parse', () => {
    const base = { agentId: 'agent-a', childId: 'fix-login', parent: { provider: 'claude' as const, sessionId: 's' }, worktree: '/Users/test/proj-child-fix-login', branch: 'child/fix-login', repo: REPO };
    expect(parseChildOrigin(childOrigin({ ...base, workItemId: WORK, workerId: WK }))).toMatchObject({ workItemId: WORK, workerId: WK });
    expect(parseChildOrigin(childOrigin(base))).toEqual({ kind: 'child', ...base });
  });

  it('an existing durable agent record still parses and follows its id change', () => {
    const agent = createAgent('agent-a', { name: 'PO', role: 'Backlog', scope: { kind: 'folder', dir: REPO }, provider: 'claude' }, 1);
    const linked = linkSession(agent, { provider: 'claude', sessionId: 'one', linkedAt: 2 }, 2);
    const moved = linkSession(linked, { provider: 'claude', sessionId: 'two', linkedAt: 3 }, 3, 'one');
    expect(parseStoredAgents(JSON.parse(JSON.stringify([moved])))).toEqual([moved]);
    expect(moved.history).toEqual([]);
  });
});

describe('the axes move only on their own events', () => {
  it('an idle worker completes nothing', () => {
    const item = idle();
    expect(item).toMatchObject({ state: 'active', verification: { state: 'unverified' } });
    expect(item.workers[0]).toMatchObject({ execution: 'idle', integration: 'pending' });
  });

  it('a turn ending with background tasks is still running', () => {
    expect(apply(running(), signal('turn-ended', 2), DAEMON, 4).workers[0].execution).toBe('running');
  });

  it('a report is a claim: no work state, no verification', () => {
    const midTurn = apply(running(), { type: 'report', workerId: WK, summary: 'All tests pass' }, WORKER, 4);
    // Made mid-turn, it does not end the turn: still busy.
    expect(midTurn.workers[0]).toMatchObject({ execution: 'running', reportedAt: 4 });
    expect(outcome(applyWorkEvent(midTurn, event({ type: 'work-state', state: 'completed' }, OWNER, 5)))).toBe('refused');
    const item = apply(midTurn, signal('turn-ended'), DAEMON, 5);
    expect(item.workers[0].execution).toBe('reported');
    expect(item.state).toBe('active');
    // The process going afterwards does not erase what it claimed.
    expect(outcome(applyWorkEvent(item, event(signal('stopped'), DAEMON, 6)))).toBe('stale');
    expect(outcome(applyWorkEvent(item, event({ type: 'verification', verdict: 'verified' }, OWNER, 7)))).toBe('refused');
    // A failure mid-turn after the report is a failure.
    expect(apply(midTurn, signal('failed'), DAEMON, 6).workers[0]).toMatchObject({ execution: 'failed', reportedAt: undefined });
  });

  it('verification needs a passing non-worker check of the current work', () => {
    const claimed = apply(idle(), { ...check('passed'), workerId: WK } as WorkEventBody, WORKER, 5);
    expect(claimed.evidence[0].source).toBe('worker-report');
    expect(outcome(applyWorkEvent(claimed, event({ type: 'verification', verdict: 'verified' }, OWNER, 6)))).toBe('refused');
    let item = apply(claimed, check('passed'), OWNER, 7);
    item = apply(item, { type: 'verification', verdict: 'verified' }, OWNER, 8);
    expect(item.verification.state).toBe('verified');
    // More work after it: the verdict no longer applies, and the old check no longer counts.
    item = apply(apply(item, signal('turn-started'), DAEMON, 9), signal('turn-ended'), DAEMON, 10);
    expect(item.verification.state).toBe('unverified');
    expect(outcome(applyWorkEvent(item, event({ type: 'verification', verdict: 'verified' }, OWNER, 11)))).toBe('refused');
  });

  it('a failing check blocks verification', () => {
    const item = apply(apply(idle(), check('passed'), OWNER, 5), check('failed'), DAEMON, 6);
    expect(outcome(applyWorkEvent(item, event({ type: 'verification', verdict: 'verified' }, USER, 7)))).toBe('refused');
  });

  it.each([
    ['worker sets work state', { type: 'work-state', state: 'completed' } as WorkEventBody, WORKER],
    ['worker verifies', { type: 'verification', verdict: 'verified' } as WorkEventBody, WORKER],
    ['daemon completes work', { type: 'work-state', state: 'completed' } as WorkEventBody, DAEMON],
    ['user fakes execution', signal('turn-ended'), USER],
    ['another agent writes', { type: 'work-state', state: 'cancelled' } as WorkEventBody, { kind: 'agent', agentId: 'agent-b' } as WorkActor],
    ['agent claims merged', { type: 'integration', workerId: WK, integration: 'merged' } as WorkEventBody, OWNER],
    ['daemon discards', { type: 'integration', workerId: WK, integration: 'discarded' } as WorkEventBody, DAEMON],
    ['completing with a busy worker', { type: 'work-state', state: 'completed' } as WorkEventBody, OWNER],
  ])('refused: %s', (_name, body, actor) => {
    const item = running();
    const r = applyWorkEvent(item, event(body, actor, 9));
    expect(r.outcome).toBe('refused');
    expect(r.item).toBe(item);
  });

  it('closing needs finished work with nothing unmerged', () => {
    const accept: WorkEventBody = { type: 'close', disposition: 'accepted' };
    let item = apply(idle(), { type: 'work-state', state: 'completed' }, OWNER, 5);
    expect(outcome(applyWorkEvent(item, event(accept, USER, 6)))).toBe('refused');
    item = apply(item, { type: 'integration', workerId: WK, integration: 'merged' }, DAEMON, 7);
    expect(integrationOf(item)).toBe('merged');
    item = apply(item, accept, USER, 8);
    expect(item.closeout).toEqual({ status: 'closed', disposition: 'accepted', at: 8 });
    expect(item.verification.state).toBe('unverified');
    expect(outcome(applyWorkEvent(item, event({ type: 'work-state', state: 'active' }, USER, 9)))).toBe('refused');
  });

  it('abandoning needs the unmerged work discarded explicitly', () => {
    let item = apply(idle(), { type: 'work-state', state: 'cancelled' }, USER, 5);
    expect(outcome(applyWorkEvent(item, event({ type: 'close', disposition: 'abandoned' }, USER, 6)))).toBe('refused');
    item = apply(item, { type: 'integration', workerId: WK, integration: 'discarded' }, USER, 7);
    expect(apply(item, { type: 'close', disposition: 'abandoned' }, USER, 8).closeout.status).toBe('closed');
  });

  it('losing sight of a worker is not a failure', () => {
    const item = apply(running(), { type: 'certainty', workerId: WK, certainty: 'unknown' }, DAEMON, 4);
    expect(item.workers[0]).toMatchObject({ execution: 'running', certainty: 'unknown' });
  });

  it('an owner command against an old version is stale', () => {
    const item = idle();
    expect(outcome(applyWorkEvent(item, event({ type: 'work-state', state: 'cancelled' }, OWNER, 9, { expectedVersion: item.version - 1 })))).toBe('stale');
  });
});

describe('event identity, duplicates and order', () => {
  it('the same occurrence has one id, without the session id', () => {
    expect(workEventId(WORK, 'execution', WK, 'turn-7')).toBe(workEventId(WORK, 'execution', WK, 'turn-7'));
    expect(workEventId(WORK, 'execution', WK, 'turn-8')).not.toBe(workEventId(WORK, 'execution', WK, 'turn-7'));
  });

  it('a duplicate applies once, also after a reload', () => {
    const e = event(signal('turn-ended'), DAEMON, 4, { id: 'same' });
    const once = applyWorkEvent(running(), e).item;
    const [reloaded] = parseStoredWorkItems(JSON.parse(JSON.stringify([once])));
    expect(reloaded).toEqual(once);
    expect(outcome(applyWorkEvent(reloaded, e))).toBe('duplicate');
  });

  it('a late turn end does not undo a newer turn or a report', () => {
    const newer = apply(idle(), signal('turn-started'), DAEMON, 10);
    expect(outcome(applyWorkEvent(newer, event(signal('turn-ended'), DAEMON, 9)))).toBe('stale');
    const reported = apply(idle(), { type: 'report', workerId: WK, summary: 'done' }, WORKER, 5);
    expect(outcome(applyWorkEvent(reported, event(signal('turn-ended'), DAEMON, 6)))).toBe('stale');
  });

  it('a report older than the newest turn is kept but changes no state', () => {
    const item = apply(apply(idle(), signal('turn-started'), DAEMON, 10), { type: 'report', workerId: WK, summary: 'old' }, WORKER, 5);
    expect(item.workers[0].execution).toBe('running');
    expect(item.evidence).toHaveLength(1);
  });

  it('asks: raised, resolved, and resolved before raised', () => {
    const raise: WorkEventBody = { type: 'ask-raised', workerId: WK, requestId: 'r1', ask: 'permission' };
    const resolve: WorkEventBody = { type: 'ask-resolved', workerId: WK, requestId: 'r1', ask: 'permission', outcome: 'answered' };
    const blocked = apply(running(), raise, DAEMON, 4);
    expect(blocked.workers[0].execution).toBe('blocked');
    const answer = event({ type: 'decision-answered', decisionId: decisionId(WK, 'permission', 'r1') }, USER, 5);
    expect(outcome(applyWorkEvent(blocked, answer))).toBe('refused');
    expect(apply(blocked, resolve, DAEMON, 5).workers[0].execution).toBe('running');
    const early = apply(running(), resolve, DAEMON, 5);
    expect(outcome(applyWorkEvent(early, event(raise, DAEMON, 4)))).toBe('stale');
  });

  it('a stopped worker takes its open asks with it', () => {
    const blocked = apply(running(), { type: 'ask-raised', workerId: WK, requestId: 'r1', ask: 'question' }, DAEMON, 4);
    expect(apply(blocked, signal('stopped'), DAEMON, 5).decisions[0].state).toBe('withdrawn');
  });
});

describe('stored records', () => {
  it('drops invalid and repeated records, and reads bad parts as less certain', () => {
    const good = running();
    const raw = [
      null,
      'x',
      { id: 'w-bad' },
      { ...good, state: 'from-the-future', workers: [{ ...good.workers[0], execution: 'dancing' }, { workerId: 'no-provider' }] },
      good,
    ];
    const out = parseStoredWorkItems(raw);
    expect(out).toHaveLength(1);
    expect(out[0].state).toBe('active');
    expect(out[0].workers).toHaveLength(1);
    expect(out[0].workers[0]).toMatchObject({ execution: 'idle', certainty: 'unknown' });
    expect(parseStoredWorkItems(undefined)).toEqual([]);
  });

  it('does not keep a verified that only the worker backs', () => {
    const forged = { ...idle(), verification: { state: 'verified', evidenceIds: ['nothing'] } };
    expect(parseStoredWorkItems([forged])[0].verification.state).toBe('unverified');
  });

  it('prunes only closed items', () => {
    const open = newItem();
    const closed = { ...newItem(), id: 'w-old', closeout: { status: 'closed' as const, disposition: 'abandoned' as const, at: 1 } };
    expect(pruneWorkItems([open, closed], 0)).toEqual([open]);
  });
});

describe('dispatch', () => {
  it('accepted is not received, and unknown is never resent without proof', () => {
    expect(nextDispatchState('pending', 'send-started')).toBe('sending');
    expect(nextDispatchState('sending', 'send-applied')).toBe('accepted');
    expect(nextDispatchState('sending', 'send-ambiguous')).toBe('unknown');
    expect(nextDispatchState('unknown', 'send-started')).toBeUndefined();
    expect(nextDispatchState('unknown', 'seen-in-transcript')).toBe('received');
    expect(nextDispatchState('unknown', 'proven-absent')).toBe('pending');
    expect(nextDispatchState('consumed', 'seen-in-transcript')).toBeUndefined();
  });

  it('follows the agent to its current conversation, and waits when it has none or is archived', () => {
    const current = { provider: 'codex' as const, sessionId: 'new', linkedAt: 1 };
    expect(dispatchTarget({ current })).toEqual({ ref: { provider: 'codex', sessionId: 'new' } });
    expect(dispatchTarget({})).toEqual({ hold: 'no-conversation' });
    expect(dispatchTarget({ current, archived: true })).toEqual({ hold: 'archived' });
    expect(dispatchTarget(undefined)).toEqual({ drop: true });
  });

  it('reads an unreadable state as unknown', () => {
    expect(parseStoredDispatches([{ id: 'd', agentId: 'a', messageId: 'm', state: '??' }, {}])).toMatchObject([{ state: 'unknown' }]);
  });
});

describe('projections', () => {
  it('worker activity never makes the agent busy, and counts come from the records', () => {
    expect(conversationAvailability(undefined, () => undefined)).toBe('empty');
    expect(conversationAvailability({ provider: 'claude', sessionId: 's', linkedAt: 0 }, () => undefined)).toBe('missing');
    const blocked = apply(running(), { type: 'ask-raised', workerId: WK, requestId: 'r1', ask: 'plan' }, DAEMON, 4);
    const [view] = projectViews({
      projects: [project, project],
      agents: [{ id: 'agent-a', name: 'PO', role: 'Backlog', provider: 'claude', projectId: projectId(project), current: { provider: 'claude', sessionId: 'S', linkedAt: 0 } }],
      work: [blocked],
      defaults: {},
      statusOf: () => 'done',
    });
    expect(view.agents[0]).toMatchObject({ availability: 'ready', currentKey: 'claude:s' });
    expect(view.defaultAgentId).toBe('agent-a');
    expect(view.counts).toEqual({ activeWork: 1, runningWorkers: 1, unknownWorkers: 0, needsYou: 1 });
    expect(workItemView(blocked)).toMatchObject({ title: 'Fix the login test', integration: 'pending', openDecisions: [{ kind: 'plan' }] });
  });
});
