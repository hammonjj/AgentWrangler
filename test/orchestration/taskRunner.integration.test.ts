/**
 * The task runner (#33) end to end: real git in a temporary repository, the
 * real worktree manager and repo policy store, and attempts played by the
 * simulated harness through the real launch path (`SessionExecutors` →
 * `RunnerService` → `RunnerView`, with `simulatedQuery` in place of the SDK).
 *
 * A "restart" here is a second `TaskRunner` over the same store, registry and
 * executors: to orchestration that is what an app restart with session hosts
 * looks like (the sessions outlive the core, the core comes back and looks).
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Emitter } from '../../src/core/events';
import { LaunchDefaults } from '../../src/core/launchDefaults';
import { SessionRegistry } from '../../src/core/session/sessionRegistry';
import { TelemetryLog } from '../../src/core/telemetry/telemetryLog';
import { TurnTelemetry } from '../../src/core/telemetry/turnTelemetry';
import type { TurnRecord } from '../../src/shared/orchestration/telemetry';
import { TaskRunner, type NewTask, type TaskRunnerDeps } from '../../src/orchestration/engine/taskRunner';
import { createSimulatedExecutors, SimulatedHarness } from '../../src/orchestration/harness/simulatedHarness';
import type { AgentHarness } from '../../src/orchestration/harness/types';
import { SimulatedCompletion } from '../../src/orchestration/completion/simulatedCompletion';
import { ASSESSOR_VERSION } from '../../src/orchestration/policy/assessment';
import { Assessor } from '../../src/orchestration/policy/assessor';
import { RepoPolicyStore, identityFor, worktreeRootPath } from '../../src/orchestration/policy/repoPolicyStore';
import { MissionStore } from '../../src/orchestration/store/missionStore';
import { Reviewer } from '../../src/orchestration/verify/reviewer';
import { WorktreeManager, canonicalPath } from '../../src/orchestration/worktrees/worktreeManager';
import type { SimAttempt } from '../../src/shared/orchestration/simulation';
import type { AttemptRecord, TelemetryRecord } from '../../src/shared/orchestration/telemetry';
import type { ExecutionPolicy, Mission } from '../../src/shared/orchestration/types';
import { policyContextFor } from '../../src/shared/orchestration/executionPolicy';
import { taskViewOf } from '../../src/orchestration/view/taskViews';
import { catalog, snapshot } from './routingFixtures';

const savedEnv: Record<string, string | undefined> = {};
let gitConfig: string;

beforeAll(() => {
  gitConfig = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'aw-gitcfg-')), 'config');
  fs.writeFileSync(gitConfig, '[user]\n\tname = Test\n\temail = test@example.com\n[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n');
  for (const [k, v] of Object.entries({ GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: '1' })) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});

afterAll(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(path.dirname(gitConfig), { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function memento() {
  const doc: Record<string, unknown> = {};
  return {
    get: <T>(key: string, fallback: T): T => (key in doc ? (doc[key] as T) : fallback),
    update: (key: string, value: unknown) => {
      doc[key] = value;
    },
  };
}

async function until(cond: () => boolean, ms = 8000, what = 'condition'): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

let tmp: string;
let repo: string;
let dataDir: string;
let rigs: Rig[];

beforeEach(() => {
  tmp = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), 'aw-task-')));
  repo = path.join(tmp, 'proj');
  dataDir = path.join(tmp, 'data');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q');
  // No trailing slash, as in this repository: the rule then matches the setup link too,
  // which is the case that once made the finishing commit fail.
  fs.writeFileSync(path.join(repo, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(repo, 'README.md'), 'hello\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'init');
  fs.mkdirSync(path.join(repo, 'node_modules', 'dep'), { recursive: true });
  fs.writeFileSync(path.join(repo, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n');
  // A check the repository actually defines, so every task here is verified
  // for real (#35). A script rather than `npm run typecheck`: these tests run
  // it on every attempt, and twice more against the base commit when it fails.
  // `check.flag` is what a test writes to make it fail.
  fs.writeFileSync(path.join(repo, 'check.sh'), '#!/bin/sh\nif [ -f check.flag ]; then echo " FAIL  test/a.test.ts"; exit 1; fi\nexit 0\n', { mode: 0o755 });
  git(repo, 'add', '.');
  git(repo, 'commit', '-q', '-m', 'check');
  const policies = new RepoPolicyStore(path.join(dataDir, 'repos'));
  const saved = policies.save(identityFor(repo), {
    worktrees: { setup: [{ link: 'node_modules' }] },
    verification: { check: { run: ['/bin/sh', 'check.sh'] } },
  });
  expect(saved.ok).toBe(true);
  rigs = [];
});

afterEach(async () => {
  for (const r of rigs) r.runner.dispose();
  // Worktrees first: git refuses nothing here, it is all ours and all temporary.
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Shared {
  registry: SessionRegistry;
  executors: ReturnType<typeof createSimulatedExecutors>;
  store: MissionStore;
  telemetry: TelemetryRecord[];
  notices: { title: string; body: string }[];
}

interface Rig extends Shared {
  runner: TaskRunner;
  harness: SimulatedHarness;
}

function shared(): Shared {
  const registry = new SessionRegistry(memento());
  return {
    registry,
    executors: createSimulatedExecutors({ registry }),
    store: new MissionStore(path.join(dataDir, 'orchestration', 'missions')),
    telemetry: [],
    notices: [],
  };
}

function rig(attempt: SimAttempt, s: Shared = shared(), overrides: Partial<TaskRunnerDeps> & { harness?: AgentHarness } = {}): Rig {
  const harness = new SimulatedHarness({ scenario: { default: attempt }, sessions: s.executors.sessions });
  const runner = new TaskRunner({
    store: s.store,
    harnesses: new Map([['claude-code', overrides.harness ?? harness]]),
    sessions: s.executors.sessions,
    registry: s.registry,
    repoPolicies: new RepoPolicyStore(path.join(dataDir, 'repos')),
    openWorktrees: (loaded, record) =>
      WorktreeManager.open({ repoRoot: loaded.repo.primaryRoot, root: worktreeRootPath(loaded), setup: loaded.policy.worktrees.setup }, { record }),
    launchDefaults: new LaunchDefaults({ get: <T>(_k: string, f: T) => f }),
    telemetry: { append: (r) => (s.telemetry.push(r), true) },
    notify: (n) => s.notices.push(n),
    diffsDir: path.join(dataDir, 'orchestration', 'diffs'),
    logsDir: path.join(dataDir, 'orchestration', 'logs'),
    settleMs: 30,
    // Escalation's waits, shortened so a retry ladder plays out within a test.
    escalationLimits: { infraBackoffMs: [0], capacityWaitMs: 50 },
    ...overrides,
  });
  const r = { ...s, runner, harness };
  rigs.push(r);
  return r;
}

const TASK: Omit<NewTask, 'folder'> = {
  title: 'Add a constant',
  objective: 'Synthetic objective: add a constant.',
  acceptanceCriteria: ['a.ts exports a'],
  route: { harness: 'claude-code', model: 'claude-simulated', effort: 'low' },
};

const EDIT: SimAttempt = { behaviour: 'edit', files: { 'src/a.ts': 'export const a = 1;\n' } };

function attemptOf(m: Mission | undefined, n = 1) {
  return m?.attempts.find((a) => a.n === n);
}

describe('TaskRunner', () => {
  it('runs a task in its own worktree and branch, with setup applied, and ends with a diff', async () => {
    const r = rig(EDIT);
    const started = await r.runner.start({ ...TASK, folder: path.join(repo) });
    const id = started.id;
    await until(() => attemptOf(r.runner.get(id))?.state === 'succeeded', 8000, 'the attempt to finish');
    const m = r.runner.get(id)!;
    const a = attemptOf(m)!;
    const wt = m.worktrees[0];

    // Its own tree and branch, as §13.2 lays them out, with node_modules linked in.
    expect(wt.path).toBe(path.join(tmp, 'proj.aw', wt.path.split('/').at(-2)!, 't1'));
    expect(wt.branch).toMatch(/^aw\/add-a-constant-[a-z0-9]{6}\/t1$/);
    expect(fs.lstatSync(path.join(wt.path, 'node_modules')).isSymbolicLink()).toBe(true);
    // The primary checkout is untouched.
    expect(git(repo, 'status', '--porcelain')).toBe('');
    expect(git(repo, 'branch', '--show-current')).toBe('main');

    // The core committed what the agent left, and not the setup link.
    expect(git(repo, 'show', '--name-only', '--format=', wt.branch).split('\n')).toEqual(['src/a.ts']);
    expect(a.git).toMatchObject({ baseCommit: m.base.commit, commits: 1, filesChanged: 1, insertions: 1, deletions: 0 });

    // Unverified until #35: the task waits for the user's review.
    expect(m.state).toBe('running');
    expect(m.tasks[0].state).toBe('needs-human');
    expect(a.outcome).toEqual({ status: 'succeeded' });
    expect(r.runner.actions(id)).toEqual(expect.arrayContaining(['open-diff', 'accept', 'retry', 'show-session']));
    const diff = fs.readFileSync(await r.runner.diff(id), 'utf8');
    expect(diff).toContain('+export const a = 1;');

    // The session: pre-assigned id, tagged with its origin, launched on the route and the attempt policy.
    const sid = a.assignment.sessionIds[0];
    const record = r.registry.get(sid)!;
    expect(record.origin).toEqual({ kind: 'orchestration', missionId: id, taskId: m.tasks[0].id, attemptId: a.id });
    expect(record.cwd).toBe(wt.path);
    expect(record.launch).toMatchObject({ model: 'claude-simulated', effort: 'low', permissionMode: 'auto' });
    expect(record.launch.policy?.claude?.allowedTools).toEqual(expect.arrayContaining(['Bash(/bin/sh check.sh:*)', 'Bash(git commit:*)']));
    expect(record.launch.policy?.claude?.disallowedTools).toEqual(
      expect.arrayContaining(['Bash(git push:*)', 'Bash(npm run app:install:*)', `Edit(/${repo}/**)`]),
    );
    // The prompt's own id came back on its turn: not the user's.
    expect(a.flags.userIntervened).toBeUndefined();

    // Telemetry: one attempt record, metadata only.
    const rec = r.telemetry.find((t): t is AttemptRecord => t.type === 'attempt')!;
    expect(rec).toMatchObject({ missionId: id, attemptId: a.id, n: 1, mode: 'manual', outcome: 'succeeded', git: { filesChanged: 1, commits: 1 } });
    expect(rec.target).toMatchObject({ harness: 'claude-code', model: 'claude-simulated', effortNative: 'low' });
    expect(JSON.stringify(rec)).not.toContain('Synthetic objective');

    // Accept: done, to review, session ended.
    await r.runner.accept(id);
    const done = r.runner.get(id)!;
    expect(done.tasks[0]).toMatchObject({ state: 'done', result: { branch: wt.branch, acceptedBy: 'user' } });
    expect(done.state).toBe('review');
    await until(() => r.executors.sessions.get(sid) === undefined, 3000, 'the session to end');
    await expect(r.runner.accept(id)).rejects.toThrow(/no finished attempt/);

    // Everything is on disk: a new store read gives the same mission.
    const reread = new MissionStore(path.join(dataDir, 'orchestration', 'missions')).load(id);
    expect('mission' in reread && reread.mission.tasks[0].state).toBe('done');
  });

  it('the finishing commit runs no hook the agent wrote, and the link setup made is never committed', async () => {
    // A repository whose hooks live in the tree (Husky's relative `core.hooksPath`).
    git(repo, 'config', 'core.hooksPath', '.hooks');
    const marker = path.join(tmp, 'hook-ran');
    const r = rig({ behaviour: 'edit', delayMs: 300, files: { 'src/a.ts': 'export const a = 1;\n' } });
    const started = await r.runner.start({ ...TASK, folder: repo });
    const wt = r.runner.get(started.id)!.worktrees[0];
    // What the agent writes while it works: executable hooks in its own tree.
    fs.mkdirSync(path.join(wt.path, '.hooks'), { recursive: true });
    for (const h of ['post-commit', 'prepare-commit-msg', 'pre-commit']) {
      fs.writeFileSync(path.join(wt.path, '.hooks', h), `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o755 });
    }
    await until(() => attemptOf(r.runner.get(started.id))?.state === 'succeeded', 8000, 'the attempt to finish');
    expect(fs.existsSync(marker)).toBe(false);
    // …and they would have run: a plain commit in that tree fires them.
    fs.writeFileSync(path.join(wt.path, 'probe.txt'), 'x\n');
    git(wt.path, 'add', 'probe.txt');
    git(wt.path, 'commit', '-q', '--no-verify', '-m', 'probe');
    expect(fs.existsSync(marker)).toBe(true);
    expect(git(repo, 'show', '--name-only', '--format=', wt.branch).split('\n')).not.toContain('node_modules');
  });

  it('writes the attempt, its session id and origin to disk before anything is launched', async () => {
    const s = shared();
    let onDisk: Mission | undefined;
    const inner = new SimulatedHarness({ scenario: { default: EDIT }, sessions: s.executors.sessions });
    const spy: AgentHarness = {
      id: 'claude-code',
      capabilities: () => inner.capabilities(),
      models: () => inner.models(),
      launch: async (req) => {
        const loaded = s.store.load(req.origin.missionId);
        onDisk = 'mission' in loaded ? loaded.mission : undefined;
        throw new Error('simulated crash before the session started');
      },
    };
    const r = rig(EDIT, s, { harness: spy });
    await expect(r.runner.start({ ...TASK, folder: repo })).rejects.toThrow(/Could not start the attempt/);
    const a = onDisk!.attempts[0];
    expect(a.state).toBe('launching');
    expect(a.assignment.sessionIds[0]).toMatch(/^[0-9a-f-]{36}$/);
    expect(onDisk!.worktrees[0].state).toBe('in-use');
    expect(onDisk!.tasks[0].state).toBe('running');
    // …and the failure is recorded, so nothing is left unowned.
    const m = r.runner.list()[0];
    expect(attemptOf(m)!.state).toBe('failed');
    expect(m.tasks[0].state).toBe('needs-human');
    expect(s.registry.all()).toEqual([]);
  });

  it('after a crash between "decided" and "started", recovery finds the record: nothing ran, retry only', async () => {
    const s = shared();
    const inner = new SimulatedHarness({ scenario: { default: EDIT }, sessions: s.executors.sessions });
    // A launch that never returns stands for the core dying mid-launch.
    const hang: AgentHarness = { id: 'claude-code', capabilities: () => inner.capabilities(), models: () => inner.models(), launch: () => new Promise(() => undefined) };
    const a = rig(EDIT, s, { harness: hang });
    void a.runner.start({ ...TASK, folder: repo });
    await until(() => attemptOf(a.runner.list()[0])?.state === 'launching', 5000, 'the write-ahead');
    a.runner.dispose();

    const b = rig(EDIT, s);
    await b.runner.recover();
    const m = b.runner.list()[0];
    expect(attemptOf(m)).toMatchObject({ state: 'interrupted', stateReason: 'nothing ran', resumable: false });
    expect(m.tasks[0].state).toBe('needs-human');
    expect(b.runner.actions(m.id)).toContain('retry');
    expect(b.runner.actions(m.id)).not.toContain('resume');
    expect(s.registry.all()).toEqual([]);

    // Retry fresh: a second tree and branch, the first kept.
    await b.runner.retry(m.id);
    await until(() => attemptOf(b.runner.get(m.id), 2)?.state === 'succeeded', 8000, 'the retry to finish');
    const after = b.runner.get(m.id)!;
    expect(after.worktrees.map((w) => [w.branch.split('/').at(-1), w.state])).toEqual([
      ['t1', 'retained'],
      ['t1-a2', 'ready'],
    ]);
  });

  it('reattaches a live attempt after a restart and completes it', async () => {
    const s = shared();
    const a = rig({ ...EDIT, delayMs: 400 }, s);
    const started = await a.runner.start({ ...TASK, folder: repo });
    expect(attemptOf(a.runner.get(started.id))!.state).toBe('running');
    // The core goes away; the session (a host, in the app) keeps working.
    a.runner.dispose();

    const b = rig(EDIT, s);
    await b.runner.recover();
    expect(attemptOf(b.runner.get(started.id))!.state).toBe('running');
    await until(() => attemptOf(b.runner.get(started.id))?.state === 'succeeded', 8000, 'the reattached attempt to finish');
    expect(attemptOf(b.runner.get(started.id))!.git?.filesChanged).toBe(1);
  });

  it('a lost host yields an interrupted attempt; Resume continues the same session id', async () => {
    const s = shared();
    const a = rig({ behaviour: 'timeout' }, s);
    const started = await a.runner.start({ ...TASK, folder: repo });
    const first = attemptOf(a.runner.get(started.id))!;
    const sid = first.assignment.sessionIds[0];
    a.runner.dispose();
    // The host dies while the app is quit: its session is gone, its record says so.
    const view = s.executors.runners.get(sid)!;
    await s.executors.runners.end(view);
    s.registry.setState(sid, 'interrupted', 'host lost');
    // It had written something before it died.
    fs.mkdirSync(path.join(a.runner.get(started.id)!.worktrees[0].path, 'src'), { recursive: true });
    fs.writeFileSync(path.join(a.runner.get(started.id)!.worktrees[0].path, 'src', 'b.ts'), 'export const b = 2;\n');

    const b = rig({ behaviour: 'no-diff' }, s);
    await b.runner.recover();
    const m = b.runner.get(started.id)!;
    expect(attemptOf(m)).toMatchObject({ state: 'interrupted', resumable: true, outcome: { status: 'interrupted', category: 'lost' } });
    expect(m.tasks[0].state).toBe('needs-human');
    expect(b.runner.actions(m.id)).toEqual(expect.arrayContaining(['resume', 'retry']));
    // Never resumed by itself after a host crash.
    expect(b.harness.launches).toHaveLength(0);
    const partial = s.telemetry.find((t): t is AttemptRecord => t.type === 'attempt' && t.outcome === 'interrupted');
    expect(partial?.partial).toBe(true);

    await b.runner.resume(m.id);
    expect(b.harness.launches[0].request.resume).toBe(sid);
    await until(() => attemptOf(b.runner.get(m.id), 2)?.state === 'succeeded', 8000, 'the resumed attempt to finish');
    const second = attemptOf(b.runner.get(m.id), 2)!;
    expect(second).toMatchObject({ resumeOf: first.id, assignment: { mode: 'continue', sessionIds: [sid] }, worktreeId: first.worktreeId });
    expect(second.git?.filesChanged).toBe(1);
    // The resumed session keeps its origin (the new attempt's) and its policy.
    expect(s.registry.get(sid)?.origin).toMatchObject({ attemptId: second.id });
    expect(s.registry.get(sid)?.launch.policy?.claude?.disallowedTools).toContain('Bash(git push:*)');
  });

  it('autoRecover resumes once after an app restart, never after a lost host', async () => {
    const s = shared();
    const a = rig({ behaviour: 'timeout' }, s);
    const started = await a.runner.start({ ...TASK, folder: repo });
    const sid = attemptOf(a.runner.get(started.id))!.assignment.sessionIds[0];
    a.runner.dispose();
    await s.executors.runners.end(s.executors.runners.get(sid)!);
    s.registry.setState(sid, 'interrupted', 'app-restart');
    // Opt in, as a mission's policy would.
    const m0 = s.store.load(started.id);
    s.store.save({ ...(m0 as { mission: Mission }).mission, policy: { autoRecover: true } });

    const b = rig(EDIT, s);
    await b.runner.recover();
    await until(() => attemptOf(b.runner.get(started.id), 2)?.state === 'succeeded', 8000, 'the automatic resume');
    expect(attemptOf(b.runner.get(started.id), 2)).toMatchObject({ autoResumed: true, assignment: { sessionIds: [sid] } });
  });

  it('an ask moves the attempt to waiting-human; answering it counts as the user taking part', async () => {
    const r = rig({ behaviour: 'question', files: { 'src/q.ts': 'export const q = 1;\n' } });
    const started = await r.runner.start({ ...TASK, folder: repo });
    await until(() => attemptOf(r.runner.get(started.id))?.state === 'waiting-human', 5000, 'the question');
    expect(r.notices.some((n) => /needs you/.test(n.title))).toBe(true);
    const handle = r.runner.handleOf(started.id)!;
    const q = handle.pendingQuestion!;
    await handle.answer(q.requestId, { [q.questions[0].question]: 'Yes' });
    await until(() => attemptOf(r.runner.get(started.id))?.state === 'succeeded', 8000, 'the attempt to finish');
    const a = attemptOf(r.runner.get(started.id))!;
    expect(a.flags.userIntervened).toBe(true);
    expect(a.timing?.waitedOnHumanMs).toBeGreaterThanOrEqual(0);
    expect(a.timing?.waitingSince).toBeUndefined();
  });

  it('an attempt that changes nothing fails as empty; one whose turn errors fails with its category', async () => {
    const empty = rig({ behaviour: 'no-diff' });
    const e = await empty.runner.start({ ...TASK, folder: repo });
    await until(() => attemptOf(empty.runner.get(e.id))?.state === 'failed', 8000, 'the empty attempt');
    expect(attemptOf(empty.runner.get(e.id))!.outcome).toMatchObject({ category: 'empty' });

    const limited = rig({ behaviour: 'rate-limit' });
    const l = await limited.runner.start({ ...TASK, title: 'Rate limited', folder: repo });
    await until(() => attemptOf(limited.runner.get(l.id))?.state === 'failed', 8000, 'the rate-limited attempt');
    expect(attemptOf(limited.runner.get(l.id))!.outcome).toMatchObject({ category: 'capacity' });
  });

  it('an agent that crashes fails the attempt as infra; its work stays in the tree; two retries, then the user', async () => {
    const r = rig({ behaviour: 'crash', files: { 'src/half.ts': 'export const half = 1;\n' } });
    const started = await r.runner.start({ ...TASK, folder: repo });
    await until(() => attemptOf(r.runner.get(started.id))?.state === 'failed', 8000, 'the crash');
    expect(attemptOf(r.runner.get(started.id))!.outcome).toMatchObject({ status: 'failed', category: 'infra' });
    expect(fs.existsSync(path.join(r.runner.get(started.id)!.worktrees[0].path, 'src', 'half.ts'))).toBe(true);
    // An infra failure retries the same route, not counted as a try at the work (§15.2), at most twice.
    await until(() => r.runner.get(started.id)!.tasks[0].escalations.at(-1)?.action === 'needs-human', 15000, 'the retries');
    const m = r.runner.get(started.id)!;
    expect(m.attempts).toHaveLength(3);
    expect(m.attempts.map((a) => a.escalation?.action)).toEqual([undefined, 'retry-same', 'retry-same']);
    expect(m.tasks[0].escalations.map((d) => [d.action, d.blockedBy])).toEqual([
      ['retry-same', undefined],
      ['retry-same', undefined],
      ['retry-same', 'limit'],
      // A route picked by hand never changes harness on its own.
      ['switch-harness', 'pin'],
      ['needs-human', undefined],
    ]);
    expect(r.runner.actions(m.id)).toContain('retry');
    expect(r.notices.at(-1)?.body).toMatch(/3 times in a row/);
  });

  it('a worktree deleted while the app was away is reported missing, and can be recreated from its branch', async () => {
    const s = shared();
    const a = rig({ behaviour: 'no-diff' }, s);
    const started = await a.runner.start({ ...TASK, folder: repo });
    // Empty, one explicit retry in the same session (empty again), then the user.
    await until(() => attemptOf(a.runner.get(started.id), 2)?.state === 'failed' && a.runner.get(started.id)!.tasks[0].state === 'needs-human', 8000, 'the attempts to end');
    const wt = a.runner.get(started.id)!.worktrees[0];
    a.runner.dispose();
    fs.rmSync(wt.path, { recursive: true, force: true });

    const b = rig(EDIT, s);
    await b.runner.recover();
    const m = b.runner.get(started.id)!;
    expect(m.worktrees[0].state).toBe('missing');
    expect(m.tasks[0].stateReason).toMatch(/worktree has gone/);
    expect(b.runner.actions(m.id)).toContain('recreate-worktree');
    await b.runner.recreateWorktree(m.id);
    expect(b.runner.get(m.id)!.worktrees[0].state).toBe('ready');
    expect(fs.existsSync(wt.path)).toBe(true);
  });

  it('cancel ends the session and releases its clean worktree; a branch with no work goes too (#235)', async () => {
    const r = rig({ behaviour: 'timeout' });
    const started = await r.runner.start({ ...TASK, folder: repo });
    const sid = attemptOf(r.runner.get(started.id))!.assignment.sessionIds[0];
    const tree = r.runner.get(started.id)!.worktrees[0];
    await r.runner.cancel(started.id);
    const m = r.runner.get(started.id)!;
    expect(m.state).toBe('cancelled');
    expect(m.tasks[0].state).toBe('cancelled');
    expect(attemptOf(m)!.state).toBe('cancelled');
    expect(m.worktrees[0].state).toBe('removed');
    expect(fs.existsSync(tree.path)).toBe(false);
    expect(git(repo, 'worktree', 'list', '--porcelain')).not.toContain(tree.path);
    expect(git(repo, 'branch', '--list', tree.branch)).toBe('');
    expect(git(repo, 'status', '--porcelain')).toBe('');
    await until(() => r.executors.sessions.get(sid) === undefined, 3000, 'the session to end');
  });

  it('cancel after an attempt made commits removes the tree and keeps the branch (#235)', async () => {
    const r = rig(EDIT);
    const started = await r.runner.start({ ...TASK, folder: repo });
    await until(() => r.runner.get(started.id)?.tasks[0].state === 'needs-human', 8000, 'the attempt to finish');
    const tree = r.runner.get(started.id)!.worktrees[0];
    await r.runner.cancel(started.id);
    const m = r.runner.get(started.id)!;
    expect(m.worktrees[0].state).toBe('removed');
    expect(fs.existsSync(tree.path)).toBe(false);
    expect(git(repo, 'branch', '--list', tree.branch)).not.toBe('');
    expect(git(repo, 'show', '--name-only', '--format=', tree.branch).split('\n')).toEqual(['src/a.ts']);
  });

  it('cancel keeps a dirty tree retained; deleting the mission later releases it once clean (#235)', async () => {
    const r = rig(EDIT);
    const started = await r.runner.start({ ...TASK, folder: repo });
    await until(() => r.runner.get(started.id)?.tasks[0].state === 'needs-human', 8000, 'the attempt to finish');
    const tree = r.runner.get(started.id)!.worktrees[0];
    fs.writeFileSync(path.join(tree.path, 'notes.txt'), 'wip\n');
    await r.runner.cancel(started.id);
    expect(r.runner.get(started.id)!.worktrees[0].state).toBe('retained');
    expect(fs.readFileSync(path.join(tree.path, 'notes.txt'), 'utf8')).toBe('wip\n');

    // Still dirty: deleting the record leaves the tree alone.
    await r.runner.remove(started.id);
    expect(fs.existsSync(path.join(tree.path, 'notes.txt'))).toBe(true);

    // Once clean, deleting a finished mission's record lets go of its tree, keeping the branch with its work.
    const r2 = rig(EDIT);
    const again = await r2.runner.start({ ...TASK, title: 'Another constant', folder: repo });
    await until(() => r2.runner.get(again.id)?.tasks[0].state === 'needs-human', 8000, 'the second attempt to finish');
    const tree2 = r2.runner.get(again.id)!.worktrees[0];
    fs.writeFileSync(path.join(tree2.path, 'notes.txt'), 'wip\n');
    await r2.runner.cancel(again.id);
    expect(r2.runner.get(again.id)!.worktrees[0].state).toBe('retained');
    fs.rmSync(path.join(tree2.path, 'notes.txt'));
    await r2.runner.remove(again.id);
    expect(fs.existsSync(tree2.path)).toBe(false);
    expect(git(repo, 'branch', '--list', tree2.branch)).not.toBe('');
  });

  // #37: the assessment is recorded beside the attempt, and never in its way.
  it('assesses the task beside the running attempt, and puts the snapshot on its telemetry', async () => {
    const answer = {
      complexity: { value: 'routine', confidence: 'high', evidence: 'one constant' },
      breadth: { value: 'single-file', confidence: 'high', evidence: 'one file' },
      risk: { value: 'low', confidence: 'high', evidence: 'nothing depends on it' },
      ambiguity: { value: 'clear', confidence: 'high', evidence: 'the criterion is testable' },
      verifiability: { value: 'strong', confidence: 'high', evidence: 'typecheck covers it' },
      kind: { value: 'feature', confidence: 'high', evidence: 'it adds a constant' },
      domains: ['typescript'],
      requires: ['edit'],
    };
    const r = rig(EDIT, shared(), { assessor: new Assessor({ completion: new SimulatedCompletion([{ output: answer }]) }) });
    const started = await r.runner.start({ ...TASK, folder: repo });
    const id = started.id;
    await until(() => (r.runner.get(id)?.assessments.length ?? 0) > 0, 8000, 'the assessment');
    const m = r.runner.get(id)!;
    const a = m.assessments[0];
    expect(m.tasks[0].assessmentIds).toEqual([a.id]);
    expect(a.dimensions.complexity).toMatchObject({ value: 'routine', from: 'model' });
    // The task plans one behavioural check (#35), so the model's `strong` is capped at `partial`.
    expect(a.dimensions.verifiability).toMatchObject({ value: 'partial', from: 'rule' });

    await until(() => attemptOf(r.runner.get(id))?.state === 'succeeded', 8000, 'the attempt to finish');
    const rec = r.telemetry.find((t): t is AttemptRecord => t.type === 'attempt')!;
    expect(rec.assessment).toMatchObject({ assessorVersion: ASSESSOR_VERSION,dimensions: { complexity: { value: 'routine' } } });
    expect(JSON.stringify(rec)).not.toContain('Synthetic objective');
  });

  it('runs the task anyway when the assessment model never answers usably', async () => {
    const r = rig(EDIT, shared(), {
      assessor: new Assessor({ completion: new SimulatedCompletion([{ raw: 'nonsense' }, { raw: 'still nonsense' }]) }),
    });
    const started = await r.runner.start({ ...TASK, folder: repo });
    const id = started.id;
    await until(() => attemptOf(r.runner.get(id))?.state === 'succeeded', 8000, 'the attempt to finish');
    await until(() => (r.runner.get(id)?.assessments.length ?? 0) > 0, 8000, 'the assessment');
    const a = r.runner.get(id)!.assessments[0];
    expect(a.confidence).toBe('low');
    expect(a.llm).toBeUndefined();
    expect(r.runner.get(id)!.tasks[0].state).toBe('needs-human');
  });

  // ---- routing (#38) ----

  describe('routing', () => {
    const ANSWER = {
      complexity: { value: 'routine', confidence: 'high', evidence: 'one constant' },
      breadth: { value: 'single-file', confidence: 'high', evidence: 'one file' },
      risk: { value: 'low', confidence: 'high', evidence: 'nothing depends on it' },
      ambiguity: { value: 'clear', confidence: 'high', evidence: 'the criterion is testable' },
      verifiability: { value: 'strong', confidence: 'high', evidence: 'a check covers it' },
      kind: { value: 'feature', confidence: 'high', evidence: 'it adds a constant' },
      domains: ['typescript'],
      requires: ['edit'],
    };
    const routed = (s: Shared = shared(), over: Partial<TaskRunnerDeps> = {}) =>
      rig(EDIT, s, {
        assessor: new Assessor({ completion: new SimulatedCompletion([{ output: ANSWER }]) }),
        routing: { snapshot: () => snapshot({ catalog: catalog({ openai: false }) }) },
        ...over,
      });
    const DRAFT = { title: TASK.title, objective: TASK.objective, acceptanceCriteria: TASK.acceptanceCriteria, policy: { preferences: { harness: 'claude-code' } } };

    it('manual: every attempt records the router’s shadow beside the route the user picked', async () => {
      const r = routed();
      const id = (await r.runner.start({ ...TASK, folder: repo })).id;
      await until(() => !!r.runner.get(id)?.decisions[0]?.shadow, 8000, 'the shadow');
      const d = r.runner.get(id)!.decisions[0];
      expect(d).toMatchObject({ mode: 'manual', decidedBy: 'user', resolution: { target: { model: 'claude-simulated' } } });
      expect(d.shadow).toMatchObject({ verdict: 'route', requirement: { minTier: 'standard', effort: 'medium' }, resolution: { target: { model: 'sonnet', tier: 'standard' } } });
      expect(d.agreement).toBe('changed-tier');
      expect(d.overrides).toEqual(['model', 'tier', 'effort']);
      const routing = r.telemetry.find((t) => t.type === 'routing');
      expect(routing).toMatchObject({ mode: 'manual', agreement: 'changed-tier', recommended: { model: 'sonnet' }, ran: { model: 'claude-simulated' } });
      expect(JSON.stringify(routing)).not.toContain('Synthetic objective');

      await until(() => attemptOf(r.runner.get(id))?.state === 'succeeded', 8000, 'the attempt to finish');
      const rec = r.telemetry.find((t): t is AttemptRecord => t.type === 'attempt')!;
      expect(rec).toMatchObject({ mode: 'manual', shadow: { tier: 'standard', effort: 'medium', verdict: 'route' }, agreement: 'changed-tier' });

      // A retry is decided with the assessment already in: the shadow is there at launch.
      await r.runner.retry(id);
      const d2 = r.runner.get(id)!.decisions[1];
      expect(d2.shadow?.resolution.target?.model).toBe('sonnet');
    });

    it('assisted: proposes before anything runs, and one click runs the proposal', async () => {
      const r = routed();
      const { mission, recommendation } = await r.runner.propose({ ...DRAFT, folder: repo });
      expect(recommendation.resolution.target).toMatchObject({ model: 'sonnet', effortNative: 'medium' });
      expect(mission.state).toBe('draft');
      expect(mission.tasks[0]).toMatchObject({ state: 'routed', recommendation: { verdict: 'route' } });
      expect(mission.attempts).toEqual([]);
      expect(mission.worktrees).toEqual([]);
      expect(r.runner.actions(mission.id)).toEqual(['edit-policy', 'cancel']);

      await r.runner.startProposed(mission.id);
      const m = r.runner.get(mission.id)!;
      const d = m.decisions[0];
      expect(d).toMatchObject({ mode: 'assisted', decidedBy: 'router', agreement: 'accepted', overrides: [], policyVersion: 'rtr-2' });
      expect(d.resolution.target).toMatchObject({ model: 'sonnet', tier: 'standard' });
      expect(d.reasons.map((x) => x.ruleId)).toEqual(expect.arrayContaining(['tier.band', 'effort.complexity', 'assisted.accepted']));
      expect(r.registry.get(attemptOf(m)!.assignment.sessionIds[0])?.launch).toMatchObject({ model: 'sonnet', effort: 'medium', permissionMode: 'auto' });
      expect(r.telemetry.find((t) => t.type === 'routing')).toMatchObject({ mode: 'assisted', decidedBy: 'router', agreement: 'accepted' });
      await expect(r.runner.startProposed(mission.id)).rejects.toThrow(/no proposal waiting/);

      // The why-panel names the rules, the inputs' levels and the models passed over.
      const view = taskViewOf(r.runner.get(mission.id)!, [])!;
      expect(view.routing).toMatchObject({ decided: 'Recommended and accepted', headline: 'Sonnet 5 · medium (standard)' });
      expect(view.routing!.rules.map((x) => x.ruleId)).toContain('tier.band');
      expect(view.routing!.rejected).toEqual(expect.arrayContaining(['Haiku 4.5: basic is below the required standard']));
      expect(view.route?.why).toMatch(/Standard because Score 1 from complexity routine/);
    });

    // ---- the approval gate (#100): no harness session before a recorded approval ----

    it('approval gate: a proposal waiting for a route cannot be retried into running; its start is recorded first', async () => {
      const r = routed(shared(), {
        assessor: new Assessor({ completion: new SimulatedCompletion([{ output: { ...ANSWER, kind: { value: 'architecture', confidence: 'high', evidence: 'a redesign' } } }]) }),
      });
      // `needs-human` with no attempt: the state `retry` accepts.
      const { mission } = await r.runner.propose({ ...DRAFT, folder: repo, policy: { caps: { maxTier: 'standard' } } });
      expect(mission.tasks[0].state).toBe('needs-human');
      expect(mission.startApproval).toBeUndefined();
      await expect(r.runner.retry(mission.id)).rejects.toThrow(/proposal is started/);
      await expect(r.runner.resume(mission.id)).rejects.toThrow(/no interrupted attempt/);
      const after = r.runner.get(mission.id)!;
      expect(r.harness.launches).toHaveLength(0);
      expect(after).toMatchObject({ state: 'draft', attempts: [], worktrees: [] });
      expect(after.tasks[0].state).toBe('needs-human');

      // Started from its card: recorded as the user's, before the session.
      await r.runner.startProposed(mission.id, { route: { harness: 'claude-code', model: 'sonnet', effort: 'medium' } });
      const started = r.runner.get(mission.id)!;
      expect(r.harness.launches).toHaveLength(1);
      expect(started.startApproval).toMatchObject({ by: 'user' });
      expect(started.startApproval!.at).toBeLessThanOrEqual(attemptOf(started)!.launchedAt!);
    });

    it('approval gate: a restart launches no proposal nobody started', async () => {
      const s = shared();
      const r = routed(s);
      const { mission } = await r.runner.propose({ ...DRAFT, folder: repo });
      r.runner.dispose();
      const b = routed(s);
      await b.runner.recover();
      await new Promise((res) => setTimeout(res, 50));
      expect(b.harness.launches).toHaveLength(0);
      expect(b.runner.get(mission.id)).toMatchObject({ state: 'draft', attempts: [] });
      expect(b.runner.get(mission.id)!.startApproval).toBeUndefined();
    });

    it('approval gate: auto routing records its own start; a direct start records the user’s', async () => {
      const r = routed();
      const auto = await r.runner.startAuto({ ...DRAFT, folder: repo });
      expect(auto.started).toBe(true);
      expect(r.runner.get(auto.mission.id)!.startApproval).toMatchObject({ by: 'auto' });
      const direct = await r.runner.start({ ...TASK, folder: repo });
      expect(r.runner.get(direct.id)!.startApproval).toMatchObject({ by: 'user' });
    });

    it('assisted: a change is recorded as a labelled disagreement, naming what changed', async () => {
      const r = routed();
      const { mission } = await r.runner.propose({ ...DRAFT, folder: repo });
      await r.runner.startProposed(mission.id, { route: { harness: 'claude-code', model: 'sonnet', effort: 'high' } });
      const d = r.runner.get(mission.id)!.decisions[0];
      expect(d).toMatchObject({ mode: 'assisted', decidedBy: 'user', agreement: 'changed-effort', overrides: ['effort'] });
      expect(d.shadow?.resolution.target?.effortNative).toBe('medium');
      expect(d.reasons[0]).toMatchObject({ ruleId: 'assisted.changed', text: 'Changed from the recommendation: effort.' });
      const view = taskViewOf(r.runner.get(mission.id)!, [])!;
      expect(view.routing?.decided).toBe('Changed from the recommendation (effort)');
      expect(view.routing?.comparison).toMatch(/would have picked Sonnet 5 · medium \(standard\): this is a different effort/);
    });

    it('assisted: a change may not break the mission’s tier cap', async () => {
      const r = routed();
      const { mission } = await r.runner.propose({ ...DRAFT, folder: repo, policy: { caps: { maxTier: 'standard' } } });
      await expect(r.runner.startProposed(mission.id, { route: { harness: 'claude-code', model: 'opus' } })).rejects.toThrow(
        'This task pins Opus 5.5 (expert); the mission is capped at standard.',
      );
      expect(r.runner.get(mission.id)!.attempts).toEqual([]);
    });

    it('assisted: work above the cap waits for a person, with both reasons, and runs nothing', async () => {
      const r = routed(shared(), {
        assessor: new Assessor({ completion: new SimulatedCompletion([{ output: { ...ANSWER, kind: { value: 'architecture', confidence: 'high', evidence: 'a redesign' } } }]) }),
      });
      const { mission, recommendation } = await r.runner.propose({ ...DRAFT, folder: repo, policy: { caps: { maxTier: 'standard' } } });
      expect(recommendation.verdict).toBe('needs-human');
      expect(recommendation.note).toMatch(/needs expert but the mission is capped at standard/);
      expect(mission.tasks[0].state).toBe('needs-human');
      await expect(r.runner.startProposed(mission.id)).rejects.toThrow(/capped at standard/);
      // The user can still pick a route within the cap.
      await r.runner.startProposed(mission.id, { route: { harness: 'claude-code', model: 'sonnet', effort: 'medium' } });
      expect(r.runner.get(mission.id)!.decisions[0]).toMatchObject({ decidedBy: 'user', agreement: 'no-recommendation' });
    });

    // ---- pins and caps (#40) ----

    const SONNET: NewTask['route'] = { harness: 'claude-code', model: 'sonnet', effort: 'low' };

    it('a task pin above a mission cap is refused when it is set, naming both, and records nothing', async () => {
      const r = routed();
      await expect(r.runner.start({ ...TASK, folder: repo, route: { harness: 'claude-code', model: 'opus', effort: 'low' }, policy: { caps: { maxTier: 'standard' } } })).rejects.toThrow(
        'This task pins Opus 5.5 (expert); the mission is capped at standard.',
      );
      expect(r.runner.list()).toEqual([]);
    });

    it('freezes the global and repository layers into the mission when it is recorded', async () => {
      let global: ExecutionPolicy = { caps: { maxEffort: 'high', maxAttempts: 4 } };
      new RepoPolicyStore(path.join(dataDir, 'repos')).save(identityFor(repo), {
        worktrees: { setup: [{ link: 'node_modules' }] },
        verification: { check: { run: ['/bin/sh', 'check.sh'] } },
        routing: { caps: { maxAttempts: 2 } },
      });
      const r = routed(shared(), { globalPolicy: () => global });
      const id = (await r.runner.start({ ...TASK, folder: repo, route: SONNET })).id;
      const m = r.runner.get(id)!;
      expect(m.policyLayers).toMatchObject({ global: { caps: { maxEffort: 'high', maxAttempts: 4 } }, repo: { caps: { maxAttempts: 2 } }, mission: { mode: 'manual' } });
      expect(m.policy.caps).toEqual({ maxEffort: 'high', maxAttempts: 2 });
      expect(r.runner.effectivePolicy(id)!.from['caps.maxAttempts']).toBe('repo');
      // A later global change does not reach a mission that has started.
      global = { caps: { maxEffort: 'low' } };
      expect(r.runner.effectivePolicy(id)!.policy.caps?.maxEffort).toBe('high');
    });

    it('a mid-mission change applies only to attempts not yet started, is logged, and is shown in the header', async () => {
      const r = routed();
      const id = (await r.runner.start({ ...TASK, folder: repo, route: SONNET })).id;
      // Changed while attempt 1 is under way: it keeps what it started with.
      await r.runner.setPolicy(id, 'task', { pins: { harness: 'claude-code', model: 'sonnet', effort: 'high' } });
      let m = r.runner.get(id)!;
      expect(m.policyChanges).toHaveLength(1);
      expect(m.policyChanges[0]).toMatchObject({ scope: 'task', fields: ['pins.effort'], appliesFromAttempt: 2, before: { pins: { effort: 'low' } }, changed: { pins: { effort: 'high' } } });
      expect(m.decisions[0]).toMatchObject({ policyRevision: 0, resolution: { target: { effortNative: 'low' } } });
      let view = taskViewOf(m, [], undefined, policyContextFor(catalog({ openai: false })))!;
      expect(view.policy?.changes).toEqual([expect.objectContaining({ scope: 'task', text: 'pinned effort low → high', appliesFromAttempt: 2, pending: true })]);
      expect(view.policy?.frozen).toEqual(['harness', 'model', 'tier', 'effort']);

      // Telemetry: who changed what, from what, at which scope; and the policy change.
      const override = r.telemetry.find((t) => t.type === 'override');
      expect(override).toMatchObject({ missionId: id, scope: 'task', via: 'editor', changes: [{ field: 'pins.effort', from: 'low', to: 'high' }] });
      expect(r.telemetry.find((t) => t.type === 'policy-change')).toMatchObject({ missionId: id, scope: 'task', fields: ['pins.effort'], revision: 1, appliesFromAttempt: 2 });
      expect(JSON.stringify(r.telemetry.filter((t) => t.type === 'override' || t.type === 'policy-change'))).not.toContain('Synthetic objective');

      await until(() => attemptOf(r.runner.get(id))?.state === 'succeeded', 8000, 'the attempt to finish');
      expect(r.registry.get(attemptOf(r.runner.get(id))!.assignment.sessionIds[0])?.launch).toMatchObject({ effort: 'low' });
      await r.runner.retry(id);
      m = r.runner.get(id)!;
      expect(m.decisions[1]).toMatchObject({ policyRevision: 1, resolution: { target: { model: 'sonnet', effortNative: 'high' } } });
      expect(r.registry.get(attemptOf(m, 2)!.assignment.sessionIds[0])?.launch).toMatchObject({ model: 'sonnet', effort: 'high' });
      view = taskViewOf(m, [])!;
      expect(view.policy?.changes[0].pending).toBe(false);
    });

    it('a mission cap that would strand the task’s pin is refused, naming both, and changes nothing', async () => {
      const r = routed();
      const id = (await r.runner.start({ ...TASK, folder: repo, route: SONNET })).id;
      await expect(r.runner.setPolicy(id, 'mission', { mode: 'manual', caps: { maxTier: 'basic' } })).rejects.toThrow(
        'This task pins Sonnet 5 (standard); the mission is capped at basic.',
      );
      expect(r.runner.get(id)!.policyChanges).toEqual([]);
      expect(r.telemetry.some((t) => t.type === 'override')).toBe(false);
    });

    it('an attempts cap set mid-mission stops the next attempt, and says which scope set it', async () => {
      const r = routed();
      const id = (await r.runner.start({ ...TASK, folder: repo, route: SONNET })).id;
      await r.runner.setPolicy(id, 'mission', { mode: 'manual', caps: { maxAttempts: 1 } });
      await until(() => attemptOf(r.runner.get(id))?.state === 'succeeded', 8000, 'the attempt to finish');
      await expect(r.runner.retry(id)).rejects.toThrow('This would be attempt 2; the mission caps attempts at 1.');
      const m = r.runner.get(id)!;
      expect(m.attempts).toHaveLength(1);
      expect(m.tasks[0]).toMatchObject({ state: 'needs-human', stateReason: 'This would be attempt 2; the mission caps attempts at 1.' });
    });

    it('assisted: a pinned effort is honoured by the proposal, and a cap edit before start re-proposes', async () => {
      const r = routed();
      const { mission } = await r.runner.propose({ ...DRAFT, folder: repo, policy: { preferences: { harness: 'claude-code' }, pins: { effort: 'high' } } });
      const rec = r.runner.get(mission.id)!.tasks[0].recommendation!;
      expect(rec.requirement.effort).toBe('high');
      expect(rec.reasons.map((x) => x.ruleId)).toContain('pin.effort');
      expect(rec.resolution.target).toMatchObject({ model: 'sonnet', effortNative: 'high' });
      // Not started: no policy change is logged, but the override is, and the proposal follows the new cap.
      await r.runner.setPolicy(mission.id, 'mission', { mode: 'assisted', preferences: { harness: 'claude-code' }, pins: { effort: 'high' }, caps: { maxTier: 'basic' } });
      const m = r.runner.get(mission.id)!;
      expect(m.policyChanges).toEqual([]);
      expect(m.tasks[0]).toMatchObject({ state: 'needs-human', recommendation: { verdict: 'needs-human' } });
      expect(r.telemetry.find((t) => t.type === 'override')).toMatchObject({ scope: 'mission', missionState: 'draft' });
    });

    it('assisted: changing the proposal’s route records an override from the recommendation', async () => {
      const r = routed();
      const { mission } = await r.runner.propose({ ...DRAFT, folder: repo });
      await r.runner.startProposed(mission.id, { route: { harness: 'claude-code', model: 'sonnet', effort: 'high' } });
      expect(r.telemetry.find((t) => t.type === 'override')).toMatchObject({ scope: 'task', via: 'proposal', changes: [{ field: 'pins.effort', from: 'medium', to: 'high' }] });
    });

    // ---- automatic routing (#42) ----

    it('auto: routes and launches without a click, and the decision still carries every reason', async () => {
      const r = routed();
      const { mission, recommendation, started } = await r.runner.startAuto({ ...DRAFT, folder: repo });
      expect(started).toBe(true);
      expect(recommendation.resolution.target).toMatchObject({ model: 'sonnet', effortNative: 'medium' });
      const m = r.runner.get(mission.id)!;
      expect(m.policy.mode).toBe('auto');
      const d = m.decisions[0];
      expect(d).toMatchObject({ mode: 'auto', decidedBy: 'router', agreement: 'matched', overrides: [], policyVersion: 'rtr-2' });
      expect(d.reasons.map((x) => x.ruleId)).toEqual(expect.arrayContaining(['tier.band', 'effort.complexity', 'auto.routed']));
      expect(d.reasons.map((x) => x.ruleId)).not.toContain('assisted.accepted');
      // The router's choice pins nothing, so escalation may still move it within the caps.
      expect(m.tasks[0].overrides?.pins).toBeUndefined();
      expect(r.registry.get(attemptOf(m)!.assignment.sessionIds[0])?.launch).toMatchObject({ model: 'sonnet', effort: 'medium' });
      expect(r.telemetry.find((t) => t.type === 'routing')).toMatchObject({ mode: 'auto', decidedBy: 'router', agreement: 'matched', ranEffort: 'medium' });
      const view = taskViewOf(m, [])!;
      expect(view.routing).toMatchObject({ decided: 'Routed automatically' });
      expect(view.routing!.summary).toMatch(/Mode: auto, automatic/);
      expect(view.routing!.rules.map((x) => x.ruleId)).toContain('tier.band');
      expect(view.route?.mode).toBe('auto');
    });

    it('auto: work the router cannot route within the caps waits as a proposal, and runs nothing', async () => {
      const r = routed(shared(), {
        assessor: new Assessor({ completion: new SimulatedCompletion([{ output: { ...ANSWER, kind: { value: 'architecture', confidence: 'high', evidence: 'a redesign' } } }]) }),
      });
      const { mission, recommendation, started } = await r.runner.startAuto({ ...DRAFT, folder: repo, policy: { caps: { maxTier: 'standard' } } });
      expect(started).toBe(false);
      expect(recommendation.verdict).toBe('needs-human');
      const m = r.runner.get(mission.id)!;
      expect(m.tasks[0].state).toBe('needs-human');
      expect(m.attempts).toEqual([]);
      // The person picks within the cap; it is theirs, not the router's.
      await r.runner.startProposed(mission.id, { route: { harness: 'claude-code', model: 'sonnet', effort: 'medium' } });
      expect(r.runner.get(mission.id)!.decisions[0]).toMatchObject({ mode: 'auto', decidedBy: 'user' });
    });

    it('mode switching: each mission keeps the mode it was recorded with', async () => {
      const r = routed(shared(), {
        assessor: new Assessor({ completion: new SimulatedCompletion([{ output: ANSWER }, { output: ANSWER }, { output: ANSWER }]) }),
      });
      const manual = (await r.runner.start({ ...TASK, folder: repo })).id;
      const assisted = (await r.runner.propose({ ...DRAFT, folder: repo })).mission.id;
      const auto = (await r.runner.startAuto({ ...DRAFT, folder: repo })).mission.id;
      await r.runner.startProposed(assisted);
      expect(r.runner.get(manual)!.decisions[0]).toMatchObject({ mode: 'manual', decidedBy: 'user' });
      expect(r.runner.get(assisted)!.decisions[0]).toMatchObject({ mode: 'assisted', decidedBy: 'router', agreement: 'accepted' });
      expect(r.runner.get(auto)!.decisions[0]).toMatchObject({ mode: 'auto', decidedBy: 'router', agreement: 'matched' });
      // `mode` is a mission's own: a task-scope edit may not set it.
      await expect(r.runner.setPolicy(auto, 'task', { mode: 'manual' } as ExecutionPolicy)).rejects.toThrow();
    });

    it('propose refuses without a catalog, and records nothing it cannot finish', async () => {
      const r = rig(EDIT, shared(), { assessor: new Assessor({ completion: new SimulatedCompletion([{ output: ANSWER }]) }) });
      await expect(r.runner.propose({ ...DRAFT, folder: repo })).rejects.toThrow(/model catalog/);
      expect(r.runner.list()).toEqual([]);
    });
  });

  it('refuses a folder outside git, and records nothing', async () => {
    const r = rig(EDIT);
    const outside = path.join(tmp, 'not-a-repo');
    fs.mkdirSync(outside);
    await expect(r.runner.start({ ...TASK, folder: outside })).rejects.toThrow(/not in a git repository/);
    expect(r.runner.list()).toEqual([]);
  });

  // ---- verification (#35) ----

  describe('verification', () => {
    /** Run a task to its terminal state and hand back the mission. */
    async function runToEnd(r: Rig): Promise<Mission> {
      const started = await r.runner.start({ ...TASK, folder: repo });
      await until(
        () => ['succeeded', 'failed'].includes(attemptOf(r.runner.get(started.id))?.state ?? ''),
        20_000,
        'the attempt to finish',
      );
      return r.runner.get(started.id)!;
    }

    it('passes a result that passes the repository’s checks, and records the stages', async () => {
      const m = await runToEnd(rig(EDIT));
      const a = attemptOf(m)!;

      expect(a.state).toBe('succeeded');
      expect(a.verification.map((v) => [v.strategy, v.outcome])).toEqual([
        ['diff-sanity', 'passed'],
        ['command:check', 'passed'],
        // The advisory review: planned, but this rig has no reviewer, and it says so.
        ['review', 'unavailable'],
      ]);
      expect(m.tasks[0].state).toBe('needs-human');
      expect(m.tasks[0].stateReason).toContain('passed');
    });

    it('fails the attempt when a required check fails, and says which test', async () => {
      // The agent's edit trips the repository's own check.
      const r = rig({ behaviour: 'edit', files: { 'src/a.ts': 'export const a = 1;\n', 'check.flag': 'x\n' } });
      const m = await runToEnd(r);
      const a = attemptOf(m)!;

      expect(a.state).toBe('failed');
      expect(a.outcome).toMatchObject({ status: 'failed', category: 'quality-new' });
      expect(a.outcome?.signature).toBeDefined();
      const check = a.verification.find((v) => v.strategy === 'command:check')!;
      expect(check.outcome).toBe('failed');
      expect(check.evidence?.failing).toEqual(['test/a.test.ts']);
      // The log is on disk for the user to open.
      expect(fs.readFileSync(check.evidence!.logPath!, 'utf8')).toContain('FAIL');

      // Escalation (§15.2): a new failure goes back to the same session as its
      // next message; the same failure again moves along the ladder, and a route
      // picked by hand is all pins, so the ladder ends with the user.
      await until(() => r.runner.get(m.id)!.tasks[0].escalations.at(-1)?.action === 'needs-human', 15_000, 'the ladder to end');
      const after = r.runner.get(m.id)!;
      const second = attemptOf(after, 2)!;
      expect(second).toMatchObject({
        continues: a.id,
        assignment: { mode: 'continue', sessionIds: a.assignment.sessionIds },
        worktreeId: a.worktreeId,
        escalation: { action: 'continue-with-feedback', step: 1 },
        outcome: { status: 'failed', category: 'quality-repeat', signature: a.outcome!.signature },
      });
      // No second launch: the message went to the live session.
      expect(r.harness.launches).toHaveLength(1);
      const sent = r.runner.handleOf(m.id)!.blocks.filter((b) => b.kind === 'user').map((b) => JSON.stringify(b));
      expect(sent.some((t) => t.includes('test/a.test.ts') && t.includes('checks'))).toBe(true);
      expect(after.tasks[0].escalations.map((d) => [d.action, d.blockedBy ?? null])).toEqual([
        ['continue-with-feedback', null],
        ['raise-effort', 'pin'],
        ['raise-tier', 'pin'],
        ['switch-harness', 'pin'],
        ['needs-human', null],
      ]);
      expect(after.tasks[0].stateReason).toMatch(/Failed the same way 2 times.*Effort is pinned by this task/);
      expect(r.notices.some((n) => n.title.includes('failed verification'))).toBe(true);
      // Every step is an event, blocked ones included.
      const events = r.telemetry.filter((t) => t.type === 'escalation');
      expect(events).toHaveLength(5);
      expect(JSON.stringify(events)).not.toContain('Synthetic objective');
      const rec2 = r.telemetry.find((t): t is AttemptRecord => t.type === 'attempt' && t.attemptId === second.id)!;
      expect(rec2).toMatchObject({ escalationStep: 1, escalationAction: 'continue-with-feedback', category: 'quality-repeat' });
    });

    it('carries the stage results into the attempt’s telemetry record', async () => {
      const r = rig(EDIT);
      await runToEnd(r);
      const rec = r.telemetry.find((t): t is AttemptRecord => t.type === 'attempt')!;

      expect(rec.verification).toEqual([
        { strategy: 'diff-sanity', outcome: 'passed', durationMs: expect.any(Number) },
        { strategy: 'command:check', outcome: 'passed', durationMs: expect.any(Number) },
        { strategy: 'review', outcome: 'unavailable', durationMs: expect.any(Number) },
      ]);
    });

    it('a repository with no checks produces a result nothing vouched for', async () => {
      // Replace the policy with one that defines no commands at all.
      const policies = new RepoPolicyStore(path.join(dataDir, 'repos'));
      expect(policies.save(identityFor(repo), { worktrees: { setup: [{ link: 'node_modules' }] } }).ok).toBe(true);

      const m = await runToEnd(rig(EDIT));
      const a = attemptOf(m)!;

      // It still succeeds — nothing said it was wrong — but it is explicitly
      // unverified, and only the user can turn that into `done`.
      expect(a.state).toBe('succeeded');
      expect(m.tasks[0].state).toBe('needs-human');
      expect(m.tasks[0].stateReason).toContain('unverified');
      expect(a.verification.map((v) => v.strategy)).toEqual(['diff-sanity', 'review']);
    });

    // ---- the review verifier (#36) ----

    const reviewAnswer = (verdict: 'met' | 'unmet' | 'unclear') => ({
      output: { criteria: [{ id: 'c1', verdict, why: 'src/a.ts line 1.' }], concerns: verdict === 'met' ? [] : ['No test covers the new constant.'] },
      costUsd: 0.02,
    });

    it('records an advisory review verdict per criterion, read-only in the worktree, and its cost in telemetry', async () => {
      const completion = new SimulatedCompletion([reviewAnswer('unmet')]);
      const r = rig(EDIT, shared(), { reviewer: new Reviewer({ completion }) });
      const m = await runToEnd(r);
      const a = attemptOf(m)!;
      const review = a.verification.find((v) => v.strategy === 'review')!;

      expect(review.outcome).toBe('failed');
      expect(review.review?.criteria).toEqual([{ id: 'c1', verdict: 'unmet', why: 'src/a.ts line 1.' }]);
      expect(review.review?.concerns).toEqual(['No test covers the new constant.']);
      // Advisory: an unmet criterion is a warning on a passing result, not a failure.
      expect(a.state).toBe('succeeded');
      expect(m.tasks[0].stateReason).toContain('advisory');
      // It ran where the result is, with nothing but read-only tools, in plan mode.
      const call = completion.calls[0];
      expect(call.options.cwd).toBe(m.worktrees[0].path);
      expect(call.options.tools).toEqual(['Read', 'Grep', 'Glob']);
      expect(call.options.permissionMode).toBe('plan');
      expect(call.prompt).toContain('c1: a.ts exports a');
      expect(call.prompt).toContain('+export const a = 1;');

      const rec = r.telemetry.find((t): t is AttemptRecord => t.type === 'attempt')!;
      const entry = rec.verification.find((v) => v.strategy === 'review')!;
      expect(entry.review).toMatchObject({ met: 0, unmet: 1, unclear: 0, concerns: 1, costUsd: 0.02 });
      // Counts, never the reviewer's words.
      expect(JSON.stringify(rec)).not.toContain('src/a.ts line 1.');
    });

    it('a required review whose verdict is unclear is inconclusive, not passed', async () => {
      const policies = new RepoPolicyStore(path.join(dataDir, 'repos'));
      const saved = policies.save(identityFor(repo), {
        worktrees: { setup: [{ link: 'node_modules' }] },
        verification: { check: { run: ['/bin/sh', 'check.sh'] } },
        review: { requiredFor: ['feature'] },
      });
      expect(saved.ok).toBe(true);

      const r = rig(EDIT, shared(), { reviewer: new Reviewer({ completion: new SimulatedCompletion([reviewAnswer('unclear')]) }) });
      const m = await runToEnd(r);
      const a = attemptOf(m)!;

      expect(m.tasks[0].verification.stages.find((s) => s.strategy === 'review')).toMatchObject({ required: true });
      expect(a.verification.find((v) => v.strategy === 'review')?.outcome).toBe('inconclusive');
      expect(a.state).toBe('succeeded');
      expect(m.tasks[0].stateReason).toMatch(/^inconclusive:/);
    });

    it('a review that met every criterion still leaves a repository with no checks unverified', async () => {
      const policies = new RepoPolicyStore(path.join(dataDir, 'repos'));
      expect(policies.save(identityFor(repo), { worktrees: { setup: [{ link: 'node_modules' }] } }).ok).toBe(true);

      const r = rig(EDIT, shared(), { reviewer: new Reviewer({ completion: new SimulatedCompletion([reviewAnswer('met')]) }) });
      const m = await runToEnd(r);

      expect(attemptOf(m)!.verification.find((v) => v.strategy === 'review')?.outcome).toBe('passed');
      expect(m.tasks[0].stateReason).toMatch(/^unverified:/);
    });

    it('does not fail an attempt for a check that was already failing on the base commit', async () => {
      // The check is red at the base commit: the flag is committed before the task starts.
      fs.writeFileSync(path.join(repo, 'check.flag'), 'x\n');
      git(repo, 'add', '.');
      git(repo, 'commit', '-q', '-m', 'break the check');

      const m = await runToEnd(rig(EDIT));
      const a = attemptOf(m)!;
      const check = a.verification.find((v) => v.strategy === 'command:check')!;

      expect(check).toMatchObject({ outcome: 'inconclusive', preExisting: true });
      expect(a.state).toBe('succeeded');
      expect(a.outcome?.category).toBeUndefined();
      expect(m.tasks[0].stateReason).toContain('base commit');
    });

    it('fails an attempt whose diff would not survive review, before running any command', async () => {
      const r = rig({ behaviour: 'edit', files: { 'src/a.ts': '<<<<<<< HEAD\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> other\n' } });
      const m = await runToEnd(r);
      const a = attemptOf(m)!;

      expect(a.state).toBe('failed');
      expect(a.verification.map((v) => v.strategy)).toEqual(['diff-sanity']);
      expect(a.outcome?.signature).toBe('diff-sanity:conflict-markers');
    });
  });
});

describe('escalation (#41): simulated failures through the real launch path', () => {
  const done = (r: Rig, id: string) => ['needs-human', 'stop', 'split-task'].includes(r.runner.get(id)!.tasks[0].escalations.at(-1)?.action ?? '');

  it('a 429 waits for capacity, then carries on the same session on the same route', async () => {
    const r = rig({ behaviour: 'rate-limit', followUps: [{ behaviour: 'edit', files: { 'src/a.ts': 'export const a = 1;\n' } }] });
    const started = await r.runner.start({ ...TASK, folder: repo });
    await until(() => r.runner.get(started.id)!.tasks[0].state === 'blocked', 8000, 'the wait');
    expect(r.runner.get(started.id)!.tasks[0].stateReason).toMatch(/^Waiting for capacity/);
    await until(() => attemptOf(r.runner.get(started.id), 2)?.state === 'succeeded', 8000, 'the attempt after the wait');
    const m = r.runner.get(started.id)!;
    expect(m.tasks[0].escalations.map((d) => d.action)).toEqual(['wait']);
    const [d1, d2] = m.attempts.map((a) => m.decisions.find((d) => d.id === a.routingDecisionId)!.resolution.target);
    // Never a bigger model: the same route, the same session.
    expect(d2).toEqual(d1);
    expect(attemptOf(m, 2)).toMatchObject({ continues: attemptOf(m, 1)!.id, escalation: { action: 'wait', step: 1 } });
    expect(r.harness.launches).toHaveLength(1);
  });

  it('an attempt past its wall clock is stopped as stuck, tried once more fresh, then handed over', async () => {
    const r = rig({ behaviour: 'timeout' }, shared(), { escalationLimits: { wallClockMs: 300 } });
    const started = await r.runner.start({ ...TASK, folder: repo });
    await until(() => done(r, started.id), 10_000, 'the ladder to end');
    const m = r.runner.get(started.id)!;
    expect(m.attempts.map((a) => [a.outcome?.category, a.outcome?.signature])).toEqual([
      ['stuck', 'wall-clock'],
      ['stuck', 'wall-clock'],
    ]);
    expect(m.tasks[0].escalations.map((d) => d.action)).toEqual(['retry-same', 'needs-human']);
    // Fresh: its own session and worktree; the first is kept.
    expect(attemptOf(m, 2)!.assignment.sessionIds[0]).not.toBe(attemptOf(m, 1)!.assignment.sessionIds[0]);
    expect(m.worktrees.map((w) => w.state)).toEqual(['retained', 'ready']);
  });

  it('a pending step survives a restart and runs when it is due', async () => {
    const s = shared();
    const a = rig({ behaviour: 'fail', followUps: [{ behaviour: 'edit', files: { 'src/a.ts': 'export const a = 1;\n' } }] }, s, { escalationLimits: { infraBackoffMs: [400] } });
    const started = await a.runner.start({ ...TASK, folder: repo });
    await until(() => a.runner.get(started.id)!.tasks[0].state === 'queued', 8000, 'the pending retry');
    a.runner.dispose();

    const b = rig(EDIT, s, { escalationLimits: { infraBackoffMs: [400] } });
    await b.runner.recover();
    expect(b.runner.get(started.id)!.tasks[0].state).toBe('queued');
    await until(() => attemptOf(b.runner.get(started.id), 2)?.state === 'succeeded', 8000, 'the retry after the restart');
    expect(attemptOf(b.runner.get(started.id), 2)).toMatchObject({ escalation: { action: 'retry-same' }, assignment: { mode: 'continue' } });
  });

  it('a session carried on twice credits its turns to the attempt now running it, so spend is counted', async () => {
    const s = shared();
    const turns = new Emitter<TurnRecord>();
    const turnTelemetry = new TurnTelemetry({ sessions: s.executors.sessions, log: new TelemetryLog(path.join(dataDir, 'telemetry')), enabled: () => true, registry: s.registry, onRecord: (t) => turns.fire(t) });
    const r = rig(
      {
        behaviour: 'fail-verification',
        files: { 'src/a.ts': 'x\n', 'check.flag': '1\n' },
        costUsd: 0.01,
        followUps: [
          // Carried on once (new failure) … then an API error, carried on again.
          { behaviour: 'fail', costUsd: 0.02 },
          { behaviour: 'edit', files: { 'check.flag': null, 'src/a.ts': 'export const a = 1;\n' }, costUsd: 0.5 },
        ],
      },
      s,
      { onTurnRecord: (l) => turns.event(l) },
    );
    try {
      const started = await r.runner.start({ ...TASK, folder: repo });
      await until(() => attemptOf(r.runner.get(started.id), 3)?.state === 'succeeded', 15_000, 'the third attempt');
      const m = r.runner.get(started.id)!;
      expect(m.attempts.map((a) => a.escalation?.action)).toEqual([undefined, 'continue-with-feedback', 'retry-same']);
      expect(attemptOf(m, 3)!.continues).toBe(attemptOf(m, 2)!.id);
      // Every attempt's own turn, credited to it: the third names the first attempt's origin.
      expect(m.attempts.map((a) => a.usage?.costUsd)).toEqual([0.01, 0.02, 0.5]);
    } finally {
      turnTelemetry.dispose();
    }
  });

  it('cancelling drops a pending step', async () => {
    const r = rig({ behaviour: 'fail' }, shared(), { escalationLimits: { infraBackoffMs: [300] } });
    const started = await r.runner.start({ ...TASK, folder: repo });
    await until(() => r.runner.get(started.id)!.tasks[0].state === 'queued', 8000, 'the pending retry');
    await r.runner.cancel(started.id);
    await new Promise((res) => setTimeout(res, 500));
    expect(r.runner.get(started.id)!.attempts).toHaveLength(1);
    expect(r.runner.get(started.id)!.tasks[0].state).toBe('cancelled');
  });

  it('a cap tightened while a step waits stops it at launch, saying which', async () => {
    const r = rig({ behaviour: 'fail' }, shared(), { escalationLimits: { infraBackoffMs: [300] } });
    const started = await r.runner.start({ ...TASK, folder: repo });
    await until(() => r.runner.get(started.id)!.tasks[0].state === 'queued', 8000, 'the pending retry');
    await r.runner.setPolicy(started.id, 'mission', { caps: { maxAttempts: 1 } });
    await until(() => r.runner.get(started.id)!.tasks[0].state === 'needs-human', 8000, 'the stop');
    const m = r.runner.get(started.id)!;
    expect(m.attempts).toHaveLength(1);
    expect(m.tasks[0].escalations.at(-1)).toMatchObject({ action: 'stop', blockedBy: 'cap' });
    expect(m.tasks[0].stateReason).toMatch(/caps attempts at 1/);
  });

  // Every failure type the simulated harness can inject, repeated on every attempt:
  // the ladder always ends with a person, within its limits, every step an event.
  const behaviours: [SimAttempt['behaviour'], number, string][] = [
    ['fail', 3, 'needs-human'],
    ['crash', 3, 'needs-human'],
    ['rate-limit', 4, 'needs-human'],
    ['context-overflow', 1, 'split-task'],
    ['fail-verification', 2, 'needs-human'],
    ['no-diff', 2, 'needs-human'],
  ];
  for (const [behaviour, attempts, last] of behaviours) {
    it(`${behaviour}, every time: ${attempts} attempt(s), then ${last}`, async () => {
      const files = behaviour === 'fail-verification' ? { 'src/a.ts': 'x\n', 'check.flag': '1\n' } : undefined;
      const r = rig({ behaviour, ...(files ? { files } : {}), followUps: Array(4).fill({ behaviour, ...(files ? { files } : {}) }) });
      const started = await r.runner.start({ ...TASK, folder: repo });
      await until(() => done(r, started.id), 15_000, 'the ladder to end');
      await new Promise((res) => setTimeout(res, 150));
      const m = r.runner.get(started.id)!;
      expect(m.attempts).toHaveLength(attempts);
      expect(m.tasks[0].escalations.at(-1)?.action).toBe(last);
      expect(m.tasks[0].state).toBe('needs-human');
      // The route the user picked is the route every attempt ran on.
      const targets = new Set(m.attempts.map((a) => JSON.stringify(m.decisions.find((d) => d.id === a.routingDecisionId)!.resolution.target)));
      expect(targets.size).toBe(1);
      // Every attempt after the first was started by a recorded step, and every step is an event.
      for (const a of m.attempts.slice(1)) expect(m.tasks[0].escalations.some((d) => d.id === a.escalation?.decisionId)).toBe(true);
      expect(r.telemetry.filter((t) => t.type === 'escalation')).toHaveLength(m.tasks[0].escalations.length);
    });
  }
});
