/**
 * Agent policy (#249): the pure rules, the store across clients and restarts,
 * who may change it, and enforcement where children are started: a real git
 * repository in a temp dir, the real work store, control backend and
 * `authorize`. Sessions are objects, not processes.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAgentPolicySettings } from '../src/app/agentPolicies';
import { createChildConversations } from '../src/app/childConversations';
import { createControlBackend } from '../src/app/controlBackend';
import type { AgentWranglerApp } from '../src/app/createApp';
import { createWorkService, projectRefFor } from '../src/app/workService';
import { agentContext, authorize, ownerContext, workerContext, createAccessGate, type AccessAuditRecord } from '../src/core/access';
import { AgentPolicyStore } from '../src/core/agentPolicyStore';
import { ControlError } from '../src/core/control/server';
import { JsonStore } from '../src/core/jsonStore';
import { WorkStore } from '../src/core/workStore';
import { checkPolicyValues, DEFAULT_AGENT_POLICY, describePolicy, parseStoredPolicy, policyInstructions, retryRefusal, startRefusal, type AgentPolicyValues } from '../src/shared/agentPolicy';
import { createAgent } from '../src/shared/durableAgents';
import { agentPolicyChange } from '../src/shared/preferences';

const { revision: _r, ...DEFAULTS } = DEFAULT_AGENT_POLICY;
const open = { fleetPaused: false, autoPausePercent: 98 };

describe('the rules', () => {
  it('defaults are conservative', () => {
    expect(DEFAULT_AGENT_POLICY).toMatchObject({ delegate: true, maxWorkers: 2, maxRetries: 2, usageLimitPercent: 90, merge: 'user', mayDiscard: false, revision: 0 });
  });

  it('a damaged record never grants a permission', () => {
    expect(parseStoredPolicy(undefined)).toEqual(DEFAULT_AGENT_POLICY);
    expect(parseStoredPolicy('garbage')).toMatchObject({ delegate: false, mayDiscard: false });
    expect(parseStoredPolicy({ delegate: 'yes', mayDiscard: 1, maxWorkers: 999, merge: 'whatever' })).toMatchObject({ delegate: false, mayDiscard: false, maxWorkers: 2, merge: 'user' });
  });

  it('input is refused, not clamped', () => {
    for (const bad of [{ maxWorkers: 0 }, { maxWorkers: 2.5 }, { maxRetries: -1 }, { usageLimitPercent: 101 }, { merge: 'force' }, { delegate: 'yes' }]) {
      expect(checkPolicyValues({ ...DEFAULTS, ...bad })).toHaveProperty('error');
    }
    expect(checkPolicyValues({ ...DEFAULTS, claude: { model: '  synthetic-model ', effort: 'nope' } })).toEqual({ values: { ...DEFAULTS, claude: { model: 'synthetic-model' } } });
    expect(agentPolicyChange({ type: 'agentPolicy', agentId: 'agent-a', policy: DEFAULTS })).toMatchObject({ agentId: 'agent-a', error: expect.any(String) });
  });

  it('a start is refused for delegation, the cap, a pause and usage, in words', () => {
    const facts = { busy: [] as string[], admission: open, now: 0 };
    expect(startRefusal(DEFAULT_AGENT_POLICY, facts)).toBeUndefined();
    expect(startRefusal({ ...DEFAULT_AGENT_POLICY, delegate: false }, facts, true)).toMatch(/turned off/);
    expect(startRefusal(DEFAULT_AGENT_POLICY, { ...facts, busy: ['one', 'two'] })).toMatch(/2 of its 2 workers.*one, two/);
    expect(startRefusal(DEFAULT_AGENT_POLICY, { ...facts, admission: { ...open, fleetPaused: true } })).toMatch(/paused/);
    expect(startRefusal(DEFAULT_AGENT_POLICY, { ...facts, admission: { ...open, windowPercent: 90 } })).toMatch(/90%/);
    // Unknown usage is not a reading of zero or of full: it is not checked.
    expect(startRefusal(DEFAULT_AGENT_POLICY, { ...facts, admission: open })).toBeUndefined();
    // A message to a worker already working starts nothing.
    expect(startRefusal(DEFAULT_AGENT_POLICY, { ...facts, busy: ['one', 'two'] }, true)).toBeUndefined();
  });

  it('retries are counted along the chain and over failures, not over finished workers', () => {
    const w = (workerId: string, execution: 'failed' | 'stopped', retryOf?: string) => ({ workerId, execution, ...(retryOf ? { retryOf } : {}) });
    const p = { ...DEFAULT_AGENT_POLICY, maxRetries: 1 };
    expect(retryRefusal(p, [w('a', 'failed')], 'a')).toBeUndefined();
    expect(retryRefusal(p, [w('a', 'stopped'), w('b', 'stopped', 'a')], 'b')).toMatch(/2 attempts/);
    expect(retryRefusal(p, [w('a', 'failed'), w('b', 'failed')])).toMatch(/limit is 1/);
    expect(retryRefusal(p, [w('a', 'stopped'), w('b', 'stopped'), w('c', 'stopped')])).toBeUndefined();
  });

  it('the merge rule is said to be an instruction, never a limit', () => {
    expect(describePolicy(DEFAULT_AGENT_POLICY).find((l) => l.text.startsWith('Merging'))!.kind).toBe('guidance');
    expect(policyInstructions(DEFAULT_AGENT_POLICY)).toMatch(/do not merge or push/);
  });
});

describe('who may change it', () => {
  it('the owner only: no agent and no child, whatever a prompt says', () => {
    const own = { kind: 'agent' as const, id: 'agent-a' };
    expect(authorize(ownerContext('browser'), 'agent.policy', own)).toBe('allow');
    expect(authorize(agentContext('agent-a'), 'agent.policy', own)).toBe('deny');
    expect(authorize(agentContext('agent-a'), 'agent.policy', { kind: 'agent', id: 'agent-b' })).toBe('deny');
    expect(authorize(workerContext('wk-1'), 'agent.policy', own)).toBe('deny');
  });

  const memory = () => {
    const data = new Map<string, unknown>();
    return { get: <T>(k: string, d: T) => (data.has(k) ? (data.get(k) as T) : d), update: async (k: string, v: unknown) => void data.set(k, v) };
  };

  it('of two clients editing one revision the first wins; another agent is untouched; a restart reads it back', () => {
    const storage = memory();
    const one = new AgentPolicyStore(storage, () => 5);
    const two = new AgentPolicyStore(storage, () => 6);
    expect(one.set('agent-a', { ...DEFAULTS, maxWorkers: 4 }, 0)).toMatchObject({ policy: { revision: 1, maxWorkers: 4 } });
    expect(two.set('agent-a', { ...DEFAULTS, maxWorkers: 9 }, 0)).toMatchObject({ stale: { revision: 1, maxWorkers: 4 } });
    expect(new AgentPolicyStore(storage).get('agent-a')).toMatchObject({ revision: 1, maxWorkers: 4, updatedAt: 5 });
    expect(two.get('agent-b')).toEqual(DEFAULT_AGENT_POLICY);
  });

  it('Preferences lists what is in force, logs a change and says why a stale one was refused', () => {
    const logs: string[] = [];
    const agent = createAgent('agent-a', { name: 'A', role: 'Synthetic', scope: { kind: 'global' }, provider: 'claude' }, 1);
    const settings = createAgentPolicySettings({
      policies: new AgentPolicyStore(memory()),
      agents: { list: [agent], get: (id) => (id === agent.id ? agent : undefined), onDidChange: () => ({ dispose() {} }) },
      log: (l) => logs.push(l),
    });
    expect(settings.set('agent-a', { ...DEFAULTS, merge: 'agent' }, 0)).toEqual({ ok: true });
    expect(settings.set('agent-a', DEFAULTS, 0)).toMatchObject({ ok: false, error: expect.stringMatching(/somewhere else/) });
    expect(settings.set('nobody', DEFAULTS, 0)).toMatchObject({ ok: false });
    expect(settings.list()).toMatchObject([{ agentId: 'agent-a', policy: { revision: 1, merge: 'agent' } }]);
    expect(logs).toEqual([expect.stringMatching(/agent-a revision 1.*merge agent/)]);
  });
});

// ---- where it is enforced ----

let root: string;
let repo: string;
let clock: number;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'awpolicy-')));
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

type Provider = 'claude' | 'codex';
const parent = { provider: 'claude' as const, sessionId: 'parent-a' };

function world() {
  const values: AgentPolicyValues = { ...DEFAULTS };
  const policy = () => ({ ...values, revision: 1 });
  const admission = { ...open } as { fleetPaused: boolean; autoPausePercent: number; windowPercent?: number };
  const rows = new Map<string, { status: string; at: number }>();
  const logs: string[] = [];
  const audit: AccessAuditRecord[] = [];
  const launches: { provider: Provider; model?: string; effort?: string; origin: unknown }[] = [];
  const stopped: string[] = [];
  const handles: { provider: Provider; sessionId: string; origin: unknown; lifecycle: string; canSend: boolean; send(): Promise<'applied'>; snapshot(): unknown }[] = [];
  const sessions = {
    list: () => handles,
    get: (id: string) => handles.find((h) => h.sessionId === id),
    launch: async (request: { provider: Provider; origin: unknown }) => {
      launches.push(request);
      const sessionId = `${request.provider}-${launches.length}`;
      rows.set(`${request.provider}:${sessionId}`, { status: 'busy', at: ++clock });
      const handle = { provider: request.provider, sessionId, origin: request.origin, lifecycle: 'running', canSend: true, send: async () => 'applied' as const, snapshot: () => ({}) };
      handles.push(handle);
      return handle;
    },
  } as never;
  const registry = { all: () => [], get: () => undefined } as never;
  const store = new WorkStore(new JsonStore(path.join(root, 'state.json')), () => clock);
  const rowStore = {
    sessions: [],
    get: (key: string) => {
      const r = rows.get(key);
      return r ? ({ key, status: r.status, lastActivityAt: r.at, title: 'Synthetic', cwd: repo } as never) : key.endsWith(':parent-a') ? ({ key, cwd: repo, status: 'waiting' } as never) : undefined;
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
    mayDiscard: () => values.mayDiscard,
    log: (l) => logs.push(l),
  });
  const agent = createAgent('agent-a', { name: 'A', role: 'Synthetic', scope: { kind: 'global' }, provider: 'claude' }, 1);
  const children = createChildConversations({
    agents: { get: () => agent, holderOf: () => ({ agent, current: true }) },
    store: rowStore,
    sessions,
    registry,
    launchDefaults: { request: (provider: Provider, cwd: string, extra: object) => ({ provider, cwd, ...extra }) } as never,
    work,
    policy: { get: policy, admission: () => admission },
    pathExists: (p) => fs.existsSync(p),
    stopSession: async (key) => (stopped.push(key), rows.has(key) ? (rows.set(key, { status: 'ended', at: rows.get(key)!.at }), 'stopped') : 'gone'),
    resumeAndSend: async () => undefined,
    log: (l) => logs.push(l),
  });
  const app = { children, work, agentRecords: { get: () => agent }, agentPolicies: { get: policy }, store: rowStore, sessions } as unknown as AgentWranglerApp;
  const backend = createControlBackend(app, { build: 't', appPid: 1, startedAt: 0, gate: createAccessGate({ audit: { write: (r) => audit.push(r) } }) });
  const spawn = (name: string, extra: { provider?: Provider; workId?: string; retryOf?: string; spawnKey?: string } = {}) => backend.childSpawn({ origin: parent, prompt: `do ${name}`, name, ...extra });
  /** Every child's turn ends. */
  const finishTurns = () => rows.forEach((r) => Object.assign(r, { status: 'waiting', at: ++clock }));
  const worktrees = () => git(repo, 'worktree', 'list').trim().split('\n').length - 1;
  return { values, admission, backend, spawn, finishTurns, worktrees, store, launches, stopped, logs, audit };
}

const reason = (p: Promise<unknown>) => p.then(() => 'ok', (e: unknown) => (e instanceof ControlError ? e.message : String(e)));

describe.each(['claude', 'codex'] as const)('admission of %s children', (provider) => {
  it('refuses over the cap before anything exists, frees the slot when a turn ends, and stops nothing', async () => {
    const w = world();
    await w.spawn('one', { provider });
    await w.spawn('two', { provider });
    expect(await reason(w.spawn('three', { provider }))).toMatch(/2 of its 2 workers.*Nothing was queued/);
    expect([w.launches.length, w.worktrees(), w.store.list.length]).toEqual([2, 2, 2]);
    expect(w.logs.join('\n')).toMatch(/policy: refused a .* child start/);
    w.finishTurns();
    await w.spawn('three', { provider });
    // Lowering the cap under what is running refuses new work and ends none of it.
    w.values.maxWorkers = 1;
    w.values.delegate = false;
    expect(await reason(w.spawn('four', { provider }))).toMatch(/turned off/);
    expect(w.stopped).toEqual([]);
  });

  it('holds two spawns at once to the cap', async () => {
    const w = world();
    w.values.maxWorkers = 1;
    const got = await Promise.all([reason(w.spawn('one', { provider })), reason(w.spawn('two', { provider }))]);
    expect(got.filter((r) => r === 'ok')).toHaveLength(1);
    expect(w.worktrees()).toBe(1);
  });

  it('a message that would start an idle child is admitted like a start', async () => {
    const w = world();
    w.values.maxWorkers = 1;
    const one = await w.spawn('one', { provider });
    const send = () => w.backend.childSend({ origin: parent, ref: one.child.childId, text: 'more' });
    // Already working: a message starts nothing.
    expect(await send()).toMatchObject({ outcome: 'applied' });
    w.finishTurns();
    await w.spawn('two', { provider });
    expect(await send()).toMatchObject({ outcome: 'unsupported', reason: expect.stringMatching(/1 of its 1 workers/) });
    w.finishTurns();
    w.admission.windowPercent = 95;
    expect(await send()).toMatchObject({ outcome: 'unsupported', reason: expect.stringMatching(/95%/) });
    w.admission.windowPercent = 10;
    w.admission.fleetPaused = true;
    expect(await send()).toMatchObject({ outcome: 'unsupported', reason: expect.stringMatching(/paused/) });
    w.admission.fleetPaused = false;
    expect(await send()).toMatchObject({ outcome: 'applied' });
  });

  it('a retried spawn key returns the child it made, even at the cap', async () => {
    const w = world();
    w.values.maxWorkers = 1;
    const one = await w.spawn('one', { provider, spawnKey: 'k1' });
    expect((await w.spawn('one', { provider, spawnKey: 'k1' })).workerId).toBe(one.workerId);
    expect(w.launches).toHaveLength(1);
  });

  it('limits retries on one work item', async () => {
    const w = world();
    w.values.maxRetries = 1;
    const one = await w.spawn('one', { provider });
    w.finishTurns();
    const two = await w.spawn('two', { provider, workId: one.workId, retryOf: one.workerId });
    w.finishTurns();
    expect(await reason(w.spawn('three', { provider, workId: one.workId, retryOf: two.workerId }))).toMatch(/2 attempts/);
  });

  it('gives children the model and effort the policy prefers for that harness', async () => {
    const w = world();
    w.values[provider] = { model: 'synthetic-model', effort: 'low' };
    await w.spawn('one', { provider });
    expect(w.launches[0]).toMatchObject({ model: 'synthetic-model', effort: 'low' });
  });

  it('will not discard unmerged work without the permission, by done or by work update', async () => {
    const w = world();
    const one = await w.spawn('one', { provider });
    fs.writeFileSync(path.join(one.child.worktree, 'notes.txt'), 'in progress');
    w.finishTurns();
    const done = () => w.backend.childDone({ origin: parent, ref: one.child.childId, discard: true });
    expect(await done()).toMatchObject({ outcome: 'refused', message: expect.stringMatching(/does not let it discard/) });
    expect(await w.backend.workUpdate({ origin: parent, ref: one.workId!, discard: one.workerId })).toMatchObject({ outcome: 'refused' });
    expect(fs.existsSync(path.join(one.child.worktree, 'notes.txt'))).toBe(true);
    expect(w.stopped).toEqual([]);
    w.values.mayDiscard = true;
    expect(await done()).toMatchObject({ outcome: 'done' });
  });

  it('--discard with nothing to lose is a plain done', async () => {
    const w = world();
    const one = await w.spawn('one', { provider });
    w.finishTurns();
    expect(await w.backend.childDone({ origin: parent, ref: one.child.childId, discard: true })).toMatchObject({ outcome: 'done' });
  });

  it('aw child list shows the limits in force', async () => {
    const w = world();
    expect((await w.backend.childList({ origin: parent })).policy).toEqual(expect.arrayContaining([expect.stringMatching(/not enforced/)]));
  });
});
