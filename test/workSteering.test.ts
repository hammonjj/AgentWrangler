/**
 * Scoped steering, cancellation, retries and closeout (#252): a real git
 * repository in a temp dir, the real stores, control backend and `authorize`.
 * Only the harness is faked. Synthetic names only.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createChildConversations } from '../src/app/childConversations';
import { createControlBackend } from '../src/app/controlBackend';
import type { AgentWranglerApp } from '../src/app/createApp';
import { createWorkService, projectRefFor } from '../src/app/workService';
import { createWorkSteering } from '../src/app/workSteering';
import { parseArgs } from '../src/cli/args';
import { formatWorkAct, formatWorkReview } from '../src/cli/format';
import { createAccessGate, type AccessAuditRecord } from '../src/core/access';
import { RPC_UNAUTHORIZED } from '../src/core/control/protocol';
import { ControlError, workActParams } from '../src/core/control/server';
import { JsonStore } from '../src/core/jsonStore';
import { WorkActionStore } from '../src/core/workActions';
import { WorkStore } from '../src/core/workStore';
import { DEFAULT_AGENT_POLICY } from '../src/shared/agentPolicy';
import { createAgent } from '../src/shared/durableAgents';
import { parseWorkerAction } from '../src/shared/workSteering';

let root: string;
let repo: string;
let clock: number;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'awsteer-')));
  repo = path.join(root, 'proj');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  clock = 1_800_000_000_000;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' });
}
function commitFile(cwd: string, name: string): void {
  fs.writeFileSync(path.join(cwd, name), 'synthetic\n');
  git(cwd, 'add', name);
  git(cwd, 'commit', '-q', '-m', name);
}

const AGENTS = ['agent-a', 'agent-b'].map((id) => createAgent(id, { name: id, role: 'Synthetic', scope: { kind: 'global' }, provider: 'claude' }, 1));
const a = { provider: 'claude' as const, sessionId: 'parent-a' };
const b = { provider: 'claude' as const, sessionId: 'parent-b' };

function world() {
  const records: { sessionId: string; provider: 'claude' | 'codex'; cwd: string; origin: unknown; updatedAt: number }[] = [];
  const rows = new Map<string, { status: string; at: number }>();
  const launches: unknown[] = [];
  const sent: string[] = [];
  const audit: AccessAuditRecord[] = [];
  const behaviour = { sendGate: undefined as Promise<void> | undefined, stop: 'stopped' as 'stopped' | 'refused' };
  const policy = { ...DEFAULT_AGENT_POLICY, maxWorkers: 10, maxRetries: 1 };
  const stateFile = path.join(root, 'state.json');

  function daemon() {
    const handles: { provider: 'claude' | 'codex'; sessionId: string; origin: unknown; lifecycle: string; canSend: boolean; send(t: string): Promise<'applied'>; snapshot(): unknown; end(): Promise<void> }[] = [];
    const sessions = {
      list: () => handles,
      get: (id: string) => handles.find((h) => h.sessionId === id),
      launch: async (request: { provider: 'claude' | 'codex'; cwd: string; origin: unknown }) => {
        launches.push(request);
        const sessionId = `session-${launches.length}`;
        records.push({ sessionId, provider: request.provider, cwd: request.cwd, origin: request.origin, updatedAt: ++clock });
        const handle = {
          provider: request.provider,
          sessionId,
          origin: request.origin,
          lifecycle: 'running',
          canSend: true,
          send: async (t: string) => {
            await behaviour.sendGate;
            sent.push(t);
            return 'applied' as const;
          },
          snapshot: () => ({}),
          end: async () => undefined,
        };
        handles.push(handle);
        rows.set(`${request.provider}:${sessionId}`, { status: 'busy', at: ++clock });
        return handle;
      },
    } as never;
    const registry = { all: () => records, get: (id: string) => records.find((r) => r.sessionId === id) } as never;
    const state = new JsonStore(stateFile);
    const rowStore = {
      sessions: [],
      get: (key: string) => {
        const r = rows.get(key);
        return r ? ({ key, status: r.status, lastActivityAt: r.at, title: 'Synthetic', cwd: repo } as never) : key.includes(':parent-') ? ({ key, cwd: repo, status: 'waiting' } as never) : undefined;
      },
    };
    const work = createWorkService({
      store: new WorkStore(state, () => clock),
      sessions,
      registry,
      rows: rowStore,
      pathExists: (p) => fs.existsSync(p),
      projectRef: (dir) => projectRefFor(dir, { home: path.join(root, 'home'), globalDir: path.join(root, 'global') }),
      now: () => ++clock,
      mayDiscard: () => policy.mayDiscard,
      log: () => undefined,
    });
    const agents = { get: (id: string) => AGENTS.find((x) => x.id === id), holderOf: (_p: string, s: string) => (s === 'parent-a' ? { agent: AGENTS[0], current: true } : s === 'parent-b' ? { agent: AGENTS[1], current: true } : undefined) };
    const children = createChildConversations({
      policy: { get: () => policy, admission: () => ({ fleetPaused: false, autoPausePercent: 98 }) },
      agents,
      store: rowStore,
      sessions,
      registry,
      launchDefaults: { request: (provider: 'claude' | 'codex', cwd: string, extra: object) => ({ provider, cwd, ...extra }) } as never,
      work,
      pathExists: (p) => fs.existsSync(p),
      stopSession: async (key) => {
        if (!rows.has(key)) return 'gone';
        if (behaviour.stop === 'refused') return 'refused';
        rows.set(key, { status: 'ended', at: rows.get(key)!.at });
        return 'stopped';
      },
      resumeAndSend: async (_key, text) => void sent.push(text),
      log: () => undefined,
    });
    const actions = new WorkActionStore(state, () => ++clock);
    const steering = createWorkSteering({ work, children, actions, agents, policy: { get: () => policy }, rows: rowStore.get, pathExists: (p) => fs.existsSync(p), log: () => undefined });
    const app = { children, work, steering, agentRecords: agents, store: rowStore, sessions } as unknown as AgentWranglerApp;
    const backend = createControlBackend(app, { build: 't', appPid: 1, startedAt: 0, gate: createAccessGate({ audit: { write: (r) => audit.push(r) } }) });
    return { backend, children, work, steering, actions };
  }
  const idle = () => rows.forEach((r) => Object.assign(r, { status: 'waiting', at: ++clock }));
  return { daemon, rows, launches, sent, audit, behaviour, policy, idle };
}

const user = { actor: { kind: 'user' as const } };

async function twoWorkers(d: ReturnType<ReturnType<typeof world>['daemon']>) {
  const { work } = d.backend.workCreate({ origin: a, objective: 'Synthetic objective', criteria: ['tests pass'] });
  const one = await d.backend.childSpawn({ origin: a, prompt: 'first', name: 'one', workId: work.id });
  const two = await d.backend.childSpawn({ origin: a, prompt: 'second', name: 'two', workId: work.id });
  return { workId: work.id, one, two };
}

const execution = (d: { work: { store: WorkStore } }, workId: string) => d.work.store.get(workId)!.workers.map((w) => w.execution);

describe('steering and stopping one worker', () => {
  it('reaches only that worker, and is on record with no message text', async () => {
    const w = world();
    const d = w.daemon();
    const { workId, one, two } = await twoWorkers(d);
    expect(await d.steering.act(workId, { action: 'send', workerId: one.workerId!, text: 'Secret synthetic steer' }, user)).toMatchObject({ outcome: 'done' });
    expect(w.sent).toEqual(['first', 'second', 'Secret synthetic steer']);
    expect(await d.steering.act(workId, { action: 'stop', workerId: one.workerId! }, user)).toMatchObject({ outcome: 'done' });
    expect(execution(d, workId)).toEqual(['stopped', 'running']);
    expect(fs.existsSync(one.child.worktree) && fs.existsSync(two.child.worktree)).toBe(true);
    expect(d.actions.list({ workId }).map((x) => [x.kind, x.by, x.state])).toEqual([
      ['send', 'user', 'finished'],
      ['stop', 'user', 'finished'],
    ]);
    expect(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).not.toContain('Secret synthetic steer');
  });

  it('the same request id runs once; a cut-off one is never run again', async () => {
    const w = world();
    const d = w.daemon();
    const { workId, one } = await twoWorkers(d);
    const spec = { action: 'send' as const, workerId: one.workerId!, text: 'once' };
    const opts = { ...user, requestId: 'req-1' };
    const both = await Promise.all([d.steering.act(workId, spec, opts), d.steering.act(workId, spec, opts)]);
    expect(both.map((r) => r.outcome)).toEqual(['done', 'done']);
    expect((await d.steering.act(workId, spec, opts)).outcome).toBe('done');
    expect(w.sent.filter((t) => t === 'once')).toHaveLength(1);
    expect((await d.steering.act(workId, { ...spec, text: 'different' }, opts)).outcome).toBe('refused');

    // The daemon dies between recording a request and finishing it.
    w.behaviour.sendGate = new Promise(() => undefined);
    void d.steering.act(workId, { ...spec, text: 'lost' }, { ...user, requestId: 'req-2' });
    await new Promise((r) => setTimeout(r, 20));
    w.behaviour.sendGate = undefined;
    const after = w.daemon();
    expect(await after.steering.act(workId, { ...spec, text: 'lost' }, { ...user, requestId: 'req-2' })).toMatchObject({ outcome: 'unknown' });
    expect(w.sent).not.toContain('lost');
  });
});

describe('cancelling a work item', () => {
  it('stops its workers only, keeps their trees, and takes nothing more', async () => {
    const w = world();
    const d = w.daemon();
    const { workId, one } = await twoWorkers(d);
    const other = await d.backend.childSpawn({ origin: a, prompt: 'elsewhere', name: 'other' });
    fs.writeFileSync(path.join(one.child.worktree, 'dirty.txt'), 'x');
    const r = await d.steering.act(workId, { action: 'cancel' }, user);
    expect(r).toMatchObject({ outcome: 'done', workers: [{ outcome: 'stopped' }, { outcome: 'stopped' }] });
    expect(d.work.store.get(workId)!.state).toBe('cancelled');
    expect(execution(d, other.workId!)).toEqual(['running']);
    expect(fs.existsSync(path.join(one.child.worktree, 'dirty.txt'))).toBe(true);
    expect(await d.backend.childSend({ origin: a, ref: one.child.childId, text: 'go on' })).toMatchObject({ outcome: 'unsupported' });
    await expect(d.backend.childSpawn({ origin: a, prompt: 'late', workId })).rejects.toThrow(/reopen/);
    expect(formatWorkAct(r)).toContain('stopped');
  });

  it('says which could not be stopped', async () => {
    const w = world();
    const d = w.daemon();
    const { workId } = await twoWorkers(d);
    w.behaviour.stop = 'refused';
    expect(await d.steering.act(workId, { action: 'cancel' }, user)).toMatchObject({ outcome: 'partial', workers: [{ outcome: 'failed' }, { outcome: 'failed' }] });
    w.behaviour.stop = 'stopped';
    expect(await d.steering.act(workId, { action: 'cancel' }, user)).toMatchObject({ outcome: 'done' });
  });

  it('a spawn’s own item closes as cancelled once its worker is finished', async () => {
    const w = world();
    const d = w.daemon();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'small', name: 'small' });
    await d.steering.act(r.workId!, { action: 'cancel' }, user);
    expect(await d.backend.childDone({ origin: a, ref: r.child.childId })).toMatchObject({ outcome: 'done' });
    expect(d.work.store.get(r.workId!)).toMatchObject({ state: 'cancelled', closeout: { status: 'closed', disposition: 'abandoned' } });
  });
});

describe('retries', () => {
  it('are accountable attempts, one per attempt, within the limit', async () => {
    const w = world();
    const d = w.daemon();
    const { workId, one } = await twoWorkers(d);
    const spec = { action: 'retry' as const, workerId: one.workerId! };
    expect(await d.steering.act(workId, spec, user)).toMatchObject({ outcome: 'refused', message: expect.stringContaining('stop it') });
    w.idle();
    const launched = w.launches.length;
    const results = await Promise.all(['retry-1', 'retry-1', 'retry-other'].map((requestId) => d.steering.act(workId, spec, { ...user, requestId })));
    // Which request gets there first is git's timing; only one of the two starts anything.
    const won = results[0].outcome === 'done' ? 'retry-1' : 'retry-other';
    const first = won === 'retry-1' ? results[0] : results[2];
    expect(results[1]).toEqual(results[0]);
    expect(first).toMatchObject({ outcome: 'done', childId: 'one-2' });
    expect(won === 'retry-1' ? results[2] : results[0]).toMatchObject({ outcome: 'refused', message: expect.stringContaining('already retried') });
    expect(w.launches.length).toBe(launched + 1);
    expect(d.work.store.get(workId)!.workers[2]).toMatchObject({ attempt: 2, retryOf: one.workerId });

    // After a restart the same request still starts nothing.
    const after = w.daemon();
    expect(await after.steering.act(workId, spec, { ...user, requestId: won })).toEqual(first);
    w.idle();
    expect(await after.steering.act(workId, { action: 'retry', workerId: first.workerId! }, user)).toMatchObject({ outcome: 'refused', message: expect.stringContaining('limit') });
    expect(w.launches.length).toBe(launched + 1);
  });

  it('a retry that starts nothing leaves a cancelled item cancelled', async () => {
    const w = world();
    const d = w.daemon();
    const { workId, one } = await twoWorkers(d);
    await d.steering.act(workId, { action: 'cancel' }, user);
    w.policy.delegate = false;
    expect(await d.steering.act(workId, { action: 'retry', workerId: one.workerId! }, user)).toMatchObject({ outcome: 'refused' });
    expect(d.work.store.get(workId)!.state).toBe('cancelled');
    w.policy.delegate = true;
    expect(await d.steering.act(workId, { action: 'retry', workerId: one.workerId! }, user)).toMatchObject({ outcome: 'done' });
    expect(d.work.store.get(workId)!.state).toBe('active');
  });
});

describe('closeout', () => {
  it('done waits for a message on its way, and a message after done is refused', async () => {
    const w = world();
    const d = w.daemon();
    const { one } = await twoWorkers(d);
    w.idle();
    let release!: () => void;
    w.behaviour.sendGate = new Promise((r) => (release = r));
    const send = d.backend.childSend({ origin: a, ref: one.child.childId, text: 'more' });
    const done = d.backend.childDone({ origin: a, ref: one.child.childId });
    const late = d.backend.childSend({ origin: a, ref: one.child.childId, text: 'too late' });
    await new Promise((r) => setTimeout(r, 100));
    expect(fs.existsSync(one.child.worktree)).toBe(true);
    release();
    expect(await send).toMatchObject({ outcome: 'applied' });
    expect(await done).toMatchObject({ outcome: 'done' });
    expect(await late).toMatchObject({ outcome: 'unsupported', reason: expect.stringContaining('finished') });
  });

  it('dirty work goes only by the user, or an agent its policy lets; unmerged commits are kept', async () => {
    const w = world();
    const d = w.daemon();
    const { workId, one } = await twoWorkers(d);
    w.idle();
    commitFile(one.child.worktree, 'committed.txt');
    fs.writeFileSync(path.join(one.child.worktree, 'dirty.txt'), 'x');
    const spec = { action: 'done' as const, workerId: one.workerId!, discard: true };
    expect(await d.backend.workAct({ origin: a, ref: workId, spec })).toMatchObject({ outcome: 'refused' });
    expect(fs.existsSync(path.join(one.child.worktree, 'dirty.txt'))).toBe(true);
    expect(await d.backend.workAct({ ref: workId, spec })).toMatchObject({ outcome: 'done' });
    expect(fs.existsSync(one.child.worktree)).toBe(false);
    expect(git(repo, 'branch', '--list', one.child.branch)).toContain('child/one');
    expect(d.work.store.get(workId)!.workers[0].integration).toBe('discarded');
  });
});

describe('review', () => {
  it('shows real checks, what is missing, branch facts, and independent outcomes', async () => {
    const w = world();
    const d = w.daemon();
    const { workId, one, two } = await twoWorkers(d);
    commitFile(one.child.worktree, 'a.txt');
    commitFile(two.child.worktree, 'b.txt');
    w.idle();
    d.work.syncSessions();
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', one.child.branch);
    let r = await d.backend.workReview({ ref: workId });
    expect(r.outcome).toEqual({ failed: false, partial: true, verified: false, merged: false });
    expect(r.workers[0].branch).toMatchObject({ merged: true, commits: 1, files: 1, insertions: 1, dirtyCount: 0 });
    expect(r.workers[1].branch).toMatchObject({ merged: false });
    expect(r.workers[1].can.done).toMatchObject({ ok: false });
    expect(r.checks).toEqual([]);
    expect(r.missing).toEqual(expect.arrayContaining([expect.stringContaining('No passing check'), 'Criterion not confirmed: tests pass', 'two’s branch is not merged.']));

    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', two.child.branch);
    await d.steering.act(workId, { action: 'update', evidence: { summary: 'tests ran', result: 'passed' }, verification: 'verified' }, user);
    r = await d.backend.workReview({ ref: workId });
    expect(r.outcome).toEqual({ failed: false, partial: false, verified: true, merged: true });
    expect(r.checks).toMatchObject([{ source: 'user', result: 'passed', outdated: false }]);
    expect(formatWorkReview(r)).toContain('verified, merged');

    // History and its facts stay readable after the worktrees are gone.
    await d.steering.act(workId, { action: 'done', workerId: one.workerId! }, user);
    r = await d.backend.workReview({ ref: workId });
    expect(r.workers[0]).toMatchObject({ integration: 'merged', branch: { worktreeExists: false } });
    expect(d.children.entryFor(workId, one.workerId!)).toMatchObject({ sessionId: 'session-1' });
  });
});

describe('who may, and on what', () => {
  it('another agent is refused and audited', async () => {
    const w = world();
    const d = w.daemon();
    const { workId, one } = await twoWorkers(d);
    const specs = [{ action: 'cancel' as const }, { action: 'stop' as const, workerId: one.workerId! }, { action: 'retry' as const, workerId: one.workerId! }];
    for (const spec of specs) {
      await expect(d.backend.workAct({ origin: b, ref: workId, spec })).rejects.toMatchObject({ code: RPC_UNAUTHORIZED });
    }
    await expect(d.backend.workReview({ origin: b, ref: workId })).rejects.toBeInstanceOf(ControlError);
    expect(await d.steering.act(workId, specs[0], { actor: { kind: 'agent', agentId: 'agent-b' } })).toMatchObject({ outcome: 'refused' });
    expect(execution(d, workId)).toEqual(['running', 'running']);
    expect(w.audit.filter((r) => r.event === 'refused-unauthorised' && r.principal === 'agent:agent-b').length).toBeGreaterThanOrEqual(4);
  });

  it('a request made against an older version does nothing', async () => {
    const w = world();
    const d = w.daemon();
    const { workId } = await twoWorkers(d);
    const { version } = d.work.store.get(workId)!;
    expect(await d.backend.workAct({ ref: workId, spec: { action: 'cancel' }, expectedVersion: version - 1 })).toMatchObject({ outcome: 'stale' });
    expect(d.work.store.get(workId)!.state).toBe('active');
  });
});

describe('what is accepted as a request', () => {
  it('from the wire', () => {
    expect(parseWorkerAction({ action: 'done', workerId: 'wk-1', discard: 'yes' })).toEqual({ action: 'done', workerId: 'wk-1' });
    expect(parseWorkerAction({ action: 'send', workerId: 'wk-1', text: ' ' })).toHaveProperty('error');
    expect(parseWorkerAction({ action: 'update', state: 'finished' })).toHaveProperty('error');
    expect(parseWorkerAction({ action: 'stop' })).toHaveProperty('error');
    expect(() => workActParams({ ref: 'w-1', spec: { action: 'merge' } })).toThrow(ControlError);
  });

  it('from the command line', () => {
    expect(parseArgs(['work', 'cancel', 'w-1'])).toMatchObject({ kind: 'workAct', spec: { action: 'cancel' } });
    expect(parseArgs(['work', 'send', 'w-1', 'wk-1', 'try', 'again', '--key', 'k1'])).toMatchObject({ spec: { action: 'send', text: 'try again' }, requestId: 'k1' });
    expect(parseArgs(['work', 'retry', 'w-1', 'wk-1', '--codex', '--version', '4'])).toMatchObject({ spec: { action: 'retry', provider: 'codex' }, expectedVersion: 4 });
    expect(parseArgs(['work', 'done', 'w-1', 'wk-1', '--discard'])).toMatchObject({ spec: { action: 'done', discard: true } });
    expect(parseArgs(['work', 'review', 'w-1'])).toMatchObject({ kind: 'workReview', ref: 'w-1' });
    expect(parseArgs(['work', 'stop', 'w-1'])).toHaveProperty('error');
    expect(parseArgs(['work', 'cancel', 'w-1', 'wk-1'])).toHaveProperty('error');
  });
});
