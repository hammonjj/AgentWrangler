/**
 * Work records around child conversations (#242): a real git repository in a
 * temp dir, the real store file, the real control backend and `authorize`.
 * Only the harness is faked: launched sessions are objects, not processes.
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
import { agentShellRefusal, parseArgs } from '../src/cli/args';
import { formatChildList, formatWork } from '../src/cli/format';
import { createAccessGate, type AccessAuditRecord } from '../src/core/access';
import { RPC_UNAUTHORIZED } from '../src/core/control/protocol';
import { ControlError, workUpdateParams } from '../src/core/control/server';
import { JsonStore } from '../src/core/jsonStore';
import { WorkStore } from '../src/core/workStore';
import { childOrigin } from '../src/shared/childConversations';
import { createAgent } from '../src/shared/durableAgents';
import { DEFAULT_AGENT_POLICY } from '../src/shared/agentPolicy';

type Provider = 'claude' | 'codex';
interface Record_ {
  sessionId: string;
  provider: Provider;
  cwd: string;
  origin: unknown;
  updatedAt: number;
}

let root: string;
let repo: string;
let clock: number;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'awwork-')));
  repo = path.join(root, 'proj');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  commit(repo, 'init');
  clock = 1_800_000_000_000;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd, stdio: 'pipe', encoding: 'utf8' });
}
function commit(cwd: string, message: string): void {
  git(cwd, 'commit', '-q', '--allow-empty', '-m', message);
}

const AGENTS = ['agent-a', 'agent-b'].map((id) => createAgent(id, { name: id, role: 'Synthetic', scope: { kind: 'global' }, provider: 'claude' }, 1));
const PARENT = { 'agent-a': { provider: 'claude' as const, sessionId: 'parent-a' }, 'agent-b': { provider: 'claude' as const, sessionId: 'parent-b' } };

/** The machine: what survives a daemon restart (files, records) is outside `daemon()`. */
function world() {
  const records: Record_[] = [];
  /** As the store shows a session: its status, and when it last did anything. */
  const rows = new Map<string, { status: string; at: number }>();
  const launches: { provider: Provider; cwd: string; origin: unknown }[] = [];
  const sent: string[] = [];
  const audit: AccessAuditRecord[] = [];
  const behaviour = { launch: 'ok' as 'ok' | 'fail' | 'crash' };
  /** These tests are about records, so the policy (#249, `agentPolicy.test.ts`) stands out of their way. */
  const policy = { ...DEFAULT_AGENT_POLICY, maxWorkers: 10, mayDiscard: true };

  function daemon() {
    const handles: { provider: Provider; sessionId: string; origin: unknown; lifecycle: string; canSend: boolean; send(text: string): Promise<'applied'>; snapshot(): unknown }[] = [];
    const sessions = {
      list: () => handles,
      get: (id: string) => handles.find((h) => h.sessionId === id),
      launch: async (request: { provider: Provider; cwd: string; origin: unknown }) => {
        launches.push(request);
        if (behaviour.launch === 'fail') throw new Error('synthetic launch failure');
        // The daemon dies here: the call never comes back.
        if (behaviour.launch === 'crash') return new Promise<never>(() => undefined);
        const sessionId = `${request.provider}-session-${launches.length}`;
        records.push({ sessionId, provider: request.provider, cwd: request.cwd, origin: request.origin, updatedAt: ++clock });
        const handle = { provider: request.provider, sessionId, origin: request.origin, lifecycle: 'running', canSend: true, send: async (t: string) => (sent.push(t), 'applied' as const), snapshot: () => ({}) };
        handles.push(handle);
        rows.set(`${request.provider}:${sessionId}`, { status: 'busy', at: ++clock });
        return handle;
      },
    } as never;
    const registry = { all: () => records, get: (id: string) => records.find((r) => r.sessionId === id) } as never;
    const store = new WorkStore(new JsonStore(path.join(root, 'state.json')), () => clock);
    const rowStore = {
      sessions: [],
      get: (key: string) => {
        const r = rows.get(key);
        return r ? ({ key, status: r.status, lastActivityAt: r.at, title: 'Synthetic', cwd: repo } as never) : key.endsWith(':parent-a') || key.endsWith(':parent-b') ? ({ key, cwd: repo, status: 'waiting' } as never) : undefined;
      },
    };
    const work = createWorkService({
      store,
      sessions,
      registry,
      rows: rowStore,
      pathExists: (p) => fs.existsSync(p),
      projectRef: (dir) => projectRefFor(dir, { home: path.join(root, 'home'), globalDir: path.join(root, 'global') }),
      now: () => ++clock,
      mayDiscard: () => policy.mayDiscard,
      log: () => undefined,
    });
    const children = createChildConversations({
      policy: { get: () => policy, admission: () => ({ fleetPaused: false, autoPausePercent: 98 }) },
      agents: { get: (id) => AGENTS.find((a) => a.id === id), holderOf: (_p, s) => (s === 'parent-a' ? { agent: AGENTS[0], current: true } : s === 'parent-b' ? { agent: AGENTS[1], current: true } : undefined) },
      store: rowStore,
      sessions,
      registry,
      launchDefaults: { request: (provider: Provider, cwd: string, extra: object) => ({ provider, cwd, ...extra }) } as never,
      work,
      pathExists: (p) => fs.existsSync(p),
      stopSession: async (key) => (rows.has(key) ? (rows.set(key, { status: 'ended', at: rows.get(key)!.at }), 'stopped') : 'gone'),
      resumeAndSend: async () => undefined,
      log: () => undefined,
    });
    const app = { children, work, agentRecords: { get: (id: string) => AGENTS.find((a) => a.id === id) }, store: rowStore, sessions } as unknown as AgentWranglerApp;
    const backend = createControlBackend(app, { build: 't', appPid: 1, startedAt: 0, gate: createAccessGate({ audit: { write: (r) => audit.push(r) } }) });
    return { backend, children, work, store, handles };
  }
  return { daemon, records, rows, launches, sent, audit, behaviour };
}

const a = PARENT['agent-a'];
const b = PARENT['agent-b'];
const code = async (p: Promise<unknown> | (() => unknown)) =>
  Promise.resolve()
    .then(() => (typeof p === 'function' ? p() : p))
    .then(
      () => 'ok',
      (e: unknown) => (e instanceof ControlError ? e.code : String(e)),
    );
const setRows = (w: ReturnType<typeof world>, status: string) => w.rows.forEach((r) => Object.assign(r, { status, at: ++clock }));
const finishTurns = (w: ReturnType<typeof world>) => setRows(w, 'waiting');

describe.each(['claude', 'codex'] as const)('a %s child on a work item', (provider) => {
  it('is recorded before its worktree, grouped by work id, and stays in history after done', async () => {
    const w = world();
    const d = w.daemon();
    const { work } = d.backend.workCreate({ origin: a, objective: 'Fix the synthetic test', criteria: ['tests pass'] });
    const one = await d.backend.childSpawn({ origin: a, prompt: 'first part', provider, workId: work.id });
    const two = await d.backend.childSpawn({ origin: a, prompt: 'second part', provider, workId: work.id.slice(0, 8) });
    expect([one.workId, two.workId]).toEqual([work.id, work.id]);
    expect(w.launches[0].origin).toMatchObject({ kind: 'child', workItemId: work.id, workerId: one.workerId });
    const listed = d.backend.childList({ origin: a }).children;
    expect(listed.map((c) => c.workId)).toEqual([work.id, work.id]);
    expect(d.children.rowInfo(provider, `${provider}-session-1`)).toMatchObject({ workId: work.id });
    let read = await d.backend.workRead({ origin: a, ref: work.id });
    expect(read.work).toMatchObject({ state: 'active', integration: 'none' });
    expect(read.work.workers.map((k) => [k.provider, k.execution, k.key])).toEqual([
      [provider, 'running', `${provider}:${provider}-session-1`],
      [provider, 'running', `${provider}:${provider}-session-2`],
    ]);

    // Completing while a worker is mid-turn is refused and changes nothing.
    expect(await d.backend.workUpdate({ origin: a, ref: work.id, state: 'completed' })).toMatchObject({ outcome: 'refused' });

    commit(one.child.worktree, 'work');
    finishTurns(w);
    // Unmerged: done refuses, and nothing is removed.
    expect(await d.backend.childDone({ origin: a, ref: one.child.childId })).toMatchObject({ outcome: 'refused' });
    expect(fs.existsSync(one.child.worktree)).toBe(true);
    read = await d.backend.workRead({ origin: a, ref: work.id });
    expect(read.work.integration).toBe('pending');
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', one.child.branch);
    expect(await d.backend.childDone({ origin: a, ref: one.child.childId })).toMatchObject({ outcome: 'done' });
    expect(await d.backend.childDone({ origin: a, ref: two.child.childId })).toMatchObject({ outcome: 'done' });

    // A second daemon reads the same file: the history is all there.
    const after = w.daemon();
    const list = after.backend.childList({ origin: a });
    expect(list.children.map((c) => [c.childId, c.finished, c.workId]).sort()).toEqual([
      [one.child.childId, true, work.id],
      [two.child.childId, true, work.id],
    ]);
    expect(formatChildList(list, clock)).toContain('finished');
    read = await after.backend.workRead({ origin: a, ref: work.id });
    expect(read.work.workers.map((k) => k.integration)).toEqual(['merged', 'none']);
    // Explicit work stays the owner's to finish: accepted without verification.
    const closed = await after.backend.workUpdate({ origin: a, ref: work.id, state: 'completed', close: 'accepted' });
    expect(closed).toMatchObject({ outcome: 'applied', work: { disposition: 'accepted', work: { closeout: 'closed', verification: 'unverified' } } });
    expect(formatWork(closed.work)).toContain('unverified');
  });

  it('spawned with no work gets an implicit item, which done completes and closes', async () => {
    const w = world();
    const d = w.daemon();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'small thing', provider, spawnKey: 'key-1' });
    expect(d.backend.workList({ origin: a }).work.map((i) => i.id)).toEqual([r.workId]);
    finishTurns(w);
    expect(await d.backend.childDone({ origin: a, ref: r.child.childId })).toMatchObject({ outcome: 'done' });
    expect(d.backend.workList({ origin: a }).work).toEqual([]);
    expect(await d.backend.workRead({ ref: r.workId! })).toMatchObject({ implicit: true, disposition: 'accepted', work: { state: 'completed', integration: 'none' } });
    // Once the registry forgets the old session the name is free again, and the new child is the one it means.
    const old = w.records.splice(0);
    d.handles.splice(0);
    const again = await d.backend.childSpawn({ origin: a, prompt: 'small thing', provider });
    w.records.push(...old.map((x) => ({ ...x, updatedAt: clock + 1000 })));
    expect(again.child.childId).toBe(r.child.childId);
    expect(again.workId).not.toBe(r.workId);
    const resolved = d.children.resolve(again.child.childId);
    expect('entry' in resolved && resolved.entry?.origin.workerId).toBe(again.workerId);
  });
});

describe('spawn idempotency', () => {
  it('the same key twice, together or later or after a restart, is one child', async () => {
    const w = world();
    const d = w.daemon();
    const params = { origin: a, prompt: 'once', spawnKey: 'key-1' };
    const [x, y] = await Promise.all([d.backend.childSpawn(params), d.backend.childSpawn(params)]);
    const z = await d.backend.childSpawn(params);
    const after = await w.daemon().backend.childSpawn(params);
    expect(new Set([x, y, z, after].map((r) => r.workerId)).size).toBe(1);
    expect(w.launches).toHaveLength(1);
    expect(w.sent).toEqual(['once']);
    expect(git(repo, 'worktree', 'list').trim().split('\n')).toHaveLength(2);
  });

  it('two different spawns with one name, at once, get two worktrees', async () => {
    const w = world();
    const d = w.daemon();
    const [x, y] = await Promise.all([d.backend.childSpawn({ origin: a, prompt: 'same' }), d.backend.childSpawn({ origin: b, prompt: 'same' })]);
    expect(x.child.childId).not.toBe(y.child.childId);
  });

  it('a launch that fails leaves a closed, failed record and no worktree', async () => {
    const w = world();
    const d = w.daemon();
    w.behaviour.launch = 'fail';
    await expect(d.backend.childSpawn({ origin: a, prompt: 'doomed', spawnKey: 'key-1' })).rejects.toThrow('synthetic launch failure');
    const [item] = d.store.list;
    expect(item).toMatchObject({ state: 'failed', closeout: { status: 'closed', disposition: 'abandoned' }, workers: [{ execution: 'failed', integration: 'none' }] });
    expect(fs.existsSync(item.workers[0].worktree!)).toBe(false);
    await expect(d.backend.childSpawn({ origin: a, prompt: 'doomed', spawnKey: 'key-1' })).rejects.toThrow('already failed');
    expect(w.launches).toHaveLength(1);
  });
});

describe('restart', () => {
  it('an interrupted launch is an orphan: failed, shown, kept, and removable only by done', async () => {
    const w = world();
    const d = w.daemon();
    w.behaviour.launch = 'crash';
    void d.backend.childSpawn({ origin: a, prompt: 'interrupted' });
    await expect.poll(() => w.launches.length, { timeout: 10_000 }).toBe(1);
    // The intent was on disk before the launch.
    expect(d.store.list[0].workers[0]).toMatchObject({ execution: 'launching' });
    const worktree = d.store.list[0].workers[0].worktree!;
    fs.writeFileSync(path.join(worktree, 'half.txt'), 'half done');

    const next = w.daemon();
    next.children.reconcile();
    expect(next.store.list[0]).toMatchObject({ state: 'active', workers: [{ execution: 'failed', integration: 'pending' }] });
    expect(await next.children.expireNeverStarted()).toEqual([]);
    const [child] = next.backend.childList({ origin: a }).children;
    expect(child).toMatchObject({ execution: 'failed', workId: next.store.list[0].id });
    expect(await next.backend.childDone({ origin: a, ref: child.childId })).toMatchObject({ outcome: 'refused' });
    expect(fs.existsSync(path.join(worktree, 'half.txt'))).toBe(true);
    expect(await next.backend.childDone({ origin: a, ref: child.childId, discard: true })).toMatchObject({ outcome: 'done' });
    expect(next.store.list[0]).toMatchObject({ state: 'failed', closeout: { disposition: 'abandoned' }, workers: [{ integration: 'discarded' }] });
  });

  it('interrupted before the worktree existed: failed, nothing to merge', () => {
    const w = world();
    const d = w.daemon();
    const made = d.work.create('agent-a', { objective: 'x', createKey: 'k', folder: repo, implicit: true });
    if ('error' in made) throw new Error(made.error);
    d.work.record(made.item.id, { type: 'worker-added', worker: { workerId: 'wk-1', spawnKey: 'k', childId: 'x', provider: 'claude', repo, worktree: path.join(root, 'proj-child-x'), branch: 'child/x', baseCommit: 'abc' } });
    const next = w.daemon();
    next.children.reconcile();
    expect(next.store.list[0]).toMatchObject({ state: 'failed', workers: [{ execution: 'failed', integration: 'none' }], closeout: { status: 'closed' } });
  });

  it('a session that launched but was not linked is linked, not failed; a new session id follows the worker', async () => {
    const w = world();
    const d = w.daemon();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'survives' });
    // A resume or compaction: the same origin under a new id.
    w.records.push({ ...w.records[0], sessionId: 'claude-session-resumed', updatedAt: ++clock });
    const next = w.daemon();
    next.children.reconcile();
    next.work.syncSessions();
    expect(next.store.list[0].workers).toHaveLength(1);
    expect(next.store.list[0].workers[0]).toMatchObject({ workerId: r.workerId, sessionId: 'claude-session-resumed' });
    expect(next.store.list[0].workers[0].execution).not.toBe('failed');
    expect(next.backend.childList({ origin: a }).children[0]).toMatchObject({ key: 'claude:claude-session-resumed', workerId: r.workerId });
  });
});

describe('ownership', () => {
  it("another agent's work and children are refused and audited; a child is nobody", async () => {
    const w = world();
    const d = w.daemon();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'mine' });
    const ref = r.workId!;
    w.audit.length = 0;
    expect(await code(d.backend.workRead({ origin: b, ref }))).toBe(RPC_UNAUTHORIZED);
    expect(await code(d.backend.workUpdate({ origin: b, ref, state: 'cancelled' }))).toBe(RPC_UNAUTHORIZED);
    expect(await code(d.backend.workLink({ origin: b, ref, child: r.child.childId }))).toBe(RPC_UNAUTHORIZED);
    expect(await code(d.backend.childSpawn({ origin: b, prompt: 'intrude', workId: ref }))).toBe(RPC_UNAUTHORIZED);
    expect(await code(d.backend.childDone({ origin: b, ref: r.child.childId, discard: true }))).toBe(RPC_UNAUTHORIZED);
    expect(await code(() => d.backend.workCreate({ origin: b, agent: 'agent-a', objective: 'x' }))).toBe(RPC_UNAUTHORIZED);
    d.backend.workCreate({ origin: b, objective: 'its own' });
    expect(d.store.list.filter((i) => i.ownerAgentId === 'agent-a')).toHaveLength(1);
    expect(d.backend.workList({ origin: b }).work.map((i) => i.ownerAgentId)).toEqual(['agent-b']);
    expect(w.audit.filter((l) => l.event === 'refused-unauthorised').map((l) => [l.action, l.principal])).toEqual([
      ['work.read', 'agent:agent-b'],
      ['work.write', 'agent:agent-b'],
      ['work.write', 'agent:agent-b'],
      ['work.write', 'agent:agent-b'],
      ['child.done', 'agent:agent-b'],
      ['work.write', 'agent:agent-b'],
    ]);
    expect(w.launches).toHaveLength(1);
    const child = { provider: 'claude' as const, sessionId: 'claude-session-1' };
    expect(await code(() => d.backend.workList({ origin: child }))).toBe(RPC_UNAUTHORIZED);
    expect(await code(d.backend.workUpdate({ origin: child, ref, state: 'completed' }))).toBe(RPC_UNAUTHORIZED);
  });

  it('the user may act from their own terminal; a stale version and a repeated command change nothing', async () => {
    const w = world();
    const d = w.daemon();
    const { work } = d.backend.workCreate({ agent: 'agent-a', objective: 'by hand', folder: repo, createKey: 'c1' });
    expect(d.backend.workCreate({ agent: 'agent-a', objective: 'by hand', folder: repo, createKey: 'c1' }).work.id).toBe(work.id);
    expect(await d.backend.workUpdate({ ref: work.id, state: 'completed', expectedVersion: 7 })).toMatchObject({ outcome: 'stale' });
    const update = { ref: work.id, evidence: { summary: 'checked', result: 'passed' as const }, state: 'completed' as const, verification: 'verified' as const, requestId: 'req-1' };
    expect(await d.backend.workUpdate(update)).toMatchObject({ outcome: 'applied', work: { work: { verification: 'verified' } } });
    expect(await d.backend.workUpdate(update)).toMatchObject({ outcome: 'unchanged' });
    expect(d.store.get(work.id)!.evidence).toHaveLength(1);
  });
});

/** One child of one explicit work item, its turn over, checked and verified. */
async function verifiedWork(provider: Provider = 'claude') {
  const w = world();
  const d = w.daemon();
  const id = d.backend.workCreate({ origin: a, objective: 'checked work' }).work.id;
  const spawned = await d.backend.childSpawn({ origin: a, prompt: 'do it', provider, workId: id });
  finishTurns(w);
  const check = () => d.backend.workUpdate({ origin: a, ref: id, evidence: { summary: 'ran it', result: 'passed' } });
  const verify = () => d.backend.workUpdate({ origin: a, ref: id, verification: 'verified' });
  await check();
  expect(await verify()).toMatchObject({ outcome: 'applied', work: { work: { verification: 'verified' } } });
  return { w, d, id, spawned, check, verify };
}

describe('verification never survives newer work', () => {
  it.each(['claude', 'codex'] as const)('a message sent to a %s child ends it, even if nobody looks before the turn is over', async (provider) => {
    const { w, d, id, spawned, verify } = await verifiedWork(provider);
    await d.backend.childSend({ origin: a, ref: spawned.child.childId, text: 'one more thing' });
    expect(d.store.get(id)).toMatchObject({ verification: { state: 'unverified' }, workers: [{ execution: 'running' }] });
    // The row has not caught up with the send: still busy as far as the record goes.
    expect((await d.backend.workRead({ origin: a, ref: id })).work.workers[0].execution).toBe('running');
    finishTurns(w);
    expect(await verify()).toMatchObject({ outcome: 'refused', work: { work: { verification: 'unverified' } } });
  });

  it('a turn typed in the UI, begun and over unseen, ends it', async () => {
    const { w, d, id, check, verify } = await verifiedWork();
    finishTurns(w); // Newer activity, the same status.
    expect(await verify()).toMatchObject({ outcome: 'refused' });
    expect(d.store.get(id)!.verification.state).toBe('unverified');
    await check();
    expect(await verify()).toMatchObject({ outcome: 'applied' });
  });

  it('a session change brings the stored record up to date without anyone reading', async () => {
    const { w, d, id } = await verifiedWork();
    setRows(w, 'busy');
    d.work.syncSessions();
    expect(d.store.get(id)).toMatchObject({ verification: { state: 'unverified' }, workers: [{ execution: 'running' }] });
  });
});

describe('a prompt waiting is a turn still going', () => {
  it('an idle worker stopped at a permission prompt cannot be completed, verified, discarded or closed', async () => {
    const { w, d, id, spawned, check, verify } = await verifiedWork();
    setRows(w, 'blocked');
    await check();
    expect(await verify()).toMatchObject({ outcome: 'refused' });
    for (const change of [{ state: 'completed' as const }, { discard: spawned.workerId }, { state: 'cancelled' as const, close: 'abandoned' as const }]) {
      expect(await d.backend.workUpdate({ origin: a, ref: id, ...change })).toMatchObject({ outcome: 'refused' });
    }
    expect(d.store.get(id)).toMatchObject({ state: 'active', workers: [{ execution: 'running' }] });
  });
});

describe('merged work whose branch was removed by hand', () => {
  const removeByHand = (worktree: string, branch: string) => {
    git(repo, 'worktree', 'remove', worktree);
    git(repo, 'branch', '-d', branch);
  };

  it('stays pending until a commit git confirms is named, and is then merged, never discarded', async () => {
    const w = world();
    const d = w.daemon();
    const base = git(repo, 'rev-parse', 'HEAD').trim();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'by hand' });
    commit(r.child.worktree, 'work');
    finishTurns(w);
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', r.child.branch);
    removeByHand(r.child.worktree, r.child.branch);
    const done = await d.backend.childDone({ origin: a, ref: r.child.childId });
    expect(done).toMatchObject({ outcome: 'done' });
    expect(done.message).toContain('--merged');
    expect(d.store.get(r.workId!)).toMatchObject({ closeout: { status: 'open' }, workers: [{ integration: 'pending' }] });

    git(repo, 'branch', 'elsewhere', base);
    git(repo, 'switch', '-q', 'elsewhere');
    commit(repo, 'never merged');
    const stray = git(repo, 'rev-parse', 'HEAD').trim();
    git(repo, 'switch', '-q', 'main');
    for (const sha of [base, stray, 'abcdef0']) {
      expect(await d.backend.workUpdate({ origin: a, ref: r.workId!, merged: { workerId: r.workerId!, commit: sha } })).toMatchObject({ outcome: 'refused' });
    }
    const head = git(repo, 'rev-parse', 'main').trim();
    const out = await d.backend.workUpdate({ origin: a, ref: r.workId!, merged: { workerId: r.workerId!, commit: head } });
    expect(out).toMatchObject({ outcome: 'applied', work: { disposition: 'accepted', work: { integration: 'merged', closeout: 'closed' } } });
    expect(out.work.evidence).toMatchObject([{ kind: 'note', source: 'agent-review', commit: head }]);
  });

  it('a branch still holding commits the named one lacks is not merged', async () => {
    const w = world();
    const d = w.daemon();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'still there' });
    commit(r.child.worktree, 'unmerged work');
    commit(repo, 'something else on main');
    finishTurns(w);
    const main = git(repo, 'rev-parse', 'main').trim();
    expect(await d.backend.workUpdate({ origin: a, ref: r.workId!, merged: { workerId: r.workerId!, commit: main } })).toMatchObject({ outcome: 'refused' });
    expect(d.store.get(r.workId!)!.workers[0].integration).toBe('pending');
  });

  it('a linked child with no known base can be resolved the same way', async () => {
    const w = world();
    const worktree = path.join(root, 'proj-child-old');
    git(repo, 'worktree', 'add', '-q', '-b', 'child/old', worktree);
    w.records.push({ sessionId: 'old-session', provider: 'claude', cwd: worktree, updatedAt: 1, origin: childOrigin({ agentId: 'agent-a', childId: 'old', parent: a, worktree, branch: 'child/old', repo }) });
    commit(worktree, 'old work');
    git(repo, 'reflog', 'expire', '--expire=all', '--all');
    const d = w.daemon();
    const id = d.backend.workCreate({ origin: a, objective: 'adopt it' }).work.id;
    await d.backend.workLink({ origin: a, ref: id, child: 'old' });
    const [worker] = d.store.get(id)!.workers;
    expect(worker.baseCommit).toBeUndefined();
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'child/old');
    expect((await d.backend.workRead({ origin: a, ref: id })).work.integration).toBe('pending');
    const head = git(repo, 'rev-parse', 'main').trim();
    expect(await d.backend.workUpdate({ origin: a, ref: id, merged: { workerId: worker.workerId, commit: head } })).toMatchObject({ outcome: 'applied', work: { work: { integration: 'merged' } } });
  });
});

describe('a worker nothing can see, and stopping one', () => {
  it('a vanished row leaves it unknown, not running for sure, and stop settles it', async () => {
    const w = world();
    const d = w.daemon();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'vanishes' });
    d.handles.splice(0);
    w.rows.clear();
    clock += 60_000;
    expect((await d.backend.workRead({ origin: a, ref: r.workId! })).work.workers[0]).toMatchObject({ execution: 'running', certainty: 'unknown' });
    expect(await d.backend.childStop({ origin: a, ref: r.child.childId })).toEqual('nothing');
    expect(d.store.get(r.workId!)!.workers[0].execution).toBe('stopped');
    expect(await d.backend.workUpdate({ origin: a, ref: r.workId!, state: 'completed' })).toMatchObject({ outcome: 'applied' });
  });

  it('stopping a running worker records it', async () => {
    const w = world();
    const d = w.daemon();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'stop me' });
    await d.backend.childStop({ origin: a, ref: r.child.childId, force: true });
    expect(d.store.get(r.workId!)!.workers[0].execution).toBe('stopped');
  });

  it('after a restart, a saved session nothing has reattached yet is unknown, never failed', async () => {
    const w = world();
    const d = w.daemon();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'not back yet' });
    w.records.splice(0);
    w.rows.clear();
    const next = w.daemon();
    next.children.reconcile();
    expect(next.store.get(r.workId!)).toMatchObject({ closeout: { status: 'open' }, workers: [{ execution: 'running', certainty: 'unknown' }] });
  });
});

describe('writes are checked and made together', () => {
  it('two commands against one version: one applies, one is stale', async () => {
    const w = world();
    const d = w.daemon();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'raced' });
    finishTurns(w);
    const { version } = (await d.backend.workRead({ origin: a, ref: r.workId! })).work;
    const both = await Promise.all(['one', 'two'].map((summary) => d.backend.workUpdate({ origin: a, ref: r.workId!, evidence: { summary, result: 'passed' }, expectedVersion: version })));
    expect(both.map((o) => o.outcome).sort()).toEqual(['applied', 'stale']);
    expect(d.store.get(r.workId!)!.evidence).toHaveLength(1);
  });

  it('nothing is recorded as discarded until the removal succeeds', async () => {
    const w = world();
    const d = w.daemon();
    const r = await d.backend.childSpawn({ origin: a, prompt: 'locked' });
    commit(r.child.worktree, 'unmerged');
    finishTurns(w);
    git(repo, 'worktree', 'lock', r.child.worktree);
    await expect(d.backend.childDone({ origin: a, ref: r.child.childId, discard: true })).rejects.toThrow('refused');
    expect(d.store.get(r.workId!)).toMatchObject({ closeout: { status: 'open' }, workers: [{ integration: 'pending' }] });
    git(repo, 'worktree', 'unlock', r.child.worktree);
    expect(await d.backend.childDone({ origin: a, ref: r.child.childId, discard: true })).toMatchObject({ outcome: 'done' });
    expect(d.store.get(r.workId!)).toMatchObject({ state: 'cancelled', closeout: { disposition: 'abandoned' }, workers: [{ integration: 'discarded' }] });
  });
});

describe('older children', () => {
  it('cannot be linked to work of another project', async () => {
    const w = world();
    const other = path.join(root, 'other');
    fs.mkdirSync(other);
    git(other, 'init', '-q', '-b', 'main');
    commit(other, 'init');
    const worktree = path.join(root, 'proj-child-old');
    git(repo, 'worktree', 'add', '-q', '-b', 'child/old', worktree);
    w.records.push({ sessionId: 'old-session', provider: 'claude', cwd: worktree, updatedAt: 1, origin: childOrigin({ agentId: 'agent-a', childId: 'old', parent: a, worktree, branch: 'child/old', repo }) });
    const d = w.daemon();
    const id = d.backend.workCreate({ origin: a, objective: 'elsewhere', folder: other }).work.id;
    expect(await d.backend.workLink({ origin: a, ref: id, child: 'old' })).toMatchObject({ outcome: 'refused' });
    expect(d.store.get(id)!.workers).toEqual([]);
  });

  async function legacy(w: ReturnType<typeof world>) {
    const worktree = path.join(root, 'proj-child-old');
    git(repo, 'worktree', 'add', '-q', '-b', 'child/old', worktree);
    w.records.push({ sessionId: 'old-session', provider: 'claude', cwd: worktree, updatedAt: 1, origin: childOrigin({ agentId: 'agent-a', childId: 'old', parent: a, worktree, branch: 'child/old', repo }) });
    return worktree;
  }

  it('with no record it lists, is driven and finishes as before', async () => {
    const w = world();
    const worktree = await legacy(w);
    const d = w.daemon();
    expect(d.backend.childList({ origin: a }).children).toMatchObject([{ childId: 'old' }]);
    expect(await d.backend.childSend({ origin: a, ref: 'old', text: 'go' })).toEqual({ outcome: 'applied' });
    expect(await d.backend.childDone({ origin: a, ref: 'old' })).toMatchObject({ outcome: 'done' });
    expect(fs.existsSync(worktree)).toBe(false);
    expect(d.store.list).toEqual([]);
  });

  it('can be linked to work, once, and its merge is read from where its branch began', async () => {
    const w = world();
    const worktree = await legacy(w);
    commit(worktree, 'old work');
    const d = w.daemon();
    const { work } = d.backend.workCreate({ origin: a, objective: 'adopt it' });
    expect(await d.backend.workLink({ origin: a, ref: work.id, child: 'old' })).toMatchObject({ outcome: 'linked' });
    expect(await d.backend.workLink({ origin: a, ref: work.id, child: 'old' })).toMatchObject({ outcome: 'linked' });
    expect(d.store.get(work.id)!.workers).toMatchObject([{ childId: 'old', sessionId: 'old-session', integration: 'pending', certainty: 'unknown' }]);
    git(repo, 'merge', '-q', '--no-ff', '-m', 'merge', 'child/old');
    expect((await d.backend.workRead({ origin: a, ref: work.id })).work.integration).toBe('merged');
    const other = d.backend.workCreate({ origin: a, objective: 'another' }).work.id;
    expect(await d.backend.workLink({ origin: a, ref: other, child: 'old' })).toMatchObject({ outcome: 'refused' });
  });
});

describe('aw work and aw child spawn: the command line', () => {
  it('parses', () => {
    expect(parseArgs(['child', 'spawn', '--work', 'w-1', '--key', 'k', '--retry', 'wk-1', 'do', 'it'])).toMatchObject({ kind: 'childSpawn', prompt: 'do it', workId: 'w-1', spawnKey: 'k', retryOf: 'wk-1' });
    expect(parseArgs(['work', 'create', 'Fix', 'it', '--criteria', 'a', '--criteria', 'b'])).toEqual({ kind: 'workCreate', objective: 'Fix it', criteria: ['a', 'b'], json: false });
    expect(parseArgs(['work', 'list', '--all'])).toEqual({ kind: 'workList', all: true, json: false });
    expect(parseArgs(['work', 'show', 'w-1'])).toEqual({ kind: 'workShow', ref: 'w-1', json: false });
    expect(parseArgs(['work', 'update', 'w-1', '--state', 'completed', '--evidence', 'ran it', '--passed', '--version', '3'])).toEqual({
      kind: 'workUpdate',
      ref: 'w-1',
      change: { state: 'completed', evidence: { summary: 'ran it', result: 'passed' }, expectedVersion: 3 },
      json: false,
    });
    expect(parseArgs(['work', 'link', 'w-1', 'kid'])).toEqual({ kind: 'workLink', ref: 'w-1', child: 'kid', json: false });
    expect(parseArgs(['work', 'update', 'w-1', '--merged', 'wk-1', '--commit', 'abc1234'])).toMatchObject({ change: { merged: { workerId: 'wk-1', commit: 'abc1234' } } });
    expect(workUpdateParams({ ref: 'w-1', merged: { workerId: 'wk-1', commit: 'abc1234' } })).toMatchObject({ merged: { commit: 'abc1234' } });
    expect(() => workUpdateParams({ ref: 'w-1', merged: { workerId: 'wk-1', commit: '--output' } })).toThrow(ControlError);
    expect(parseArgs(['work', 'update', 'w-1', '--merged', 'wk-1'])).toHaveProperty('error');
    for (const bad of [['work'],['work', 'update', 'w-1'], ['work', 'update', 'w-1', '--state', 'done'], ['work', 'update', 'w-1', '--passed'], ['work', 'link', 'w-1'], ['work', 'show', 'w-1', '--all']]) {
      expect(parseArgs(bad)).toHaveProperty('error');
    }
    const cmd = parseArgs(['work', 'list']);
    if ('error' in cmd) throw new Error(cmd.error);
    expect(agentShellRefusal(cmd, 'a Claude Code session')).toBeUndefined();
  });
});
