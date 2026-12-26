import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createChildConversations } from '../src/app/childConversations';
import { createWorkService } from '../src/app/workService';
import { DEFAULT_AGENT_POLICY } from '../src/shared/agentPolicy';
import { WorkStore } from '../src/core/workStore';
import { createChildWorktree } from '../src/core/childWorktree';
import { childOrigin } from '../src/shared/childConversations';

/** A real repository in a temp dir: expiry must never lose work, so this runs real git. */
describe('child conversations that never started (#235)', () => {
  let root: string;
  let repo: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe', encoding: 'utf8' });

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'awchild-')));
    repo = path.join(root, 'proj');
    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    git('-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  async function setup(rows: string[] = []) {
    const a = await createChildWorktree(repo, 'never ran');
    const b = await createChildWorktree(repo, 'dirty one');
    fs.writeFileSync(path.join(b.path, 'notes.txt'), 'work in progress');
    const record = (wt: typeof a, sessionId: string) => ({
      sessionId,
      provider: 'claude' as const,
      cwd: wt.path,
      state: 'stopped' as const,
      updatedAt: 1,
      origin: childOrigin({ agentId: 'ag1', childId: wt.slug, parent: { provider: 'claude', sessionId: 'p1' }, worktree: wt.path, branch: wt.branch, repo }),
    });
    const records = [record(a, 's-a'), record(b, 's-b')];
    const children = createChildConversations({
      agents: { get: () => undefined, holderOf: () => undefined } as never,
      store: { sessions: [], get: (key: string) => (rows.includes(key) ? ({ key } as never) : undefined) },
      sessions: { list: () => [], get: () => undefined, launch: async () => { throw new Error('no'); } } as never,
      registry: { all: () => records, get: () => undefined } as never,
      launchDefaults: { request: () => ({}) } as never,
      pathExists: (p) => fs.existsSync(p),
      policy: { get: () => DEFAULT_AGENT_POLICY, admission: () => ({ fleetPaused: false, autoPausePercent: 98 }) },
      work: createWorkService({
        store: new WorkStore({ get: <T>(_k: string, d: T) => d, update: () => undefined }),
        sessions: { list: () => [] },
        registry: { all: () => records } as never,
        rows: { get: () => undefined },
        pathExists: (p) => fs.existsSync(p),
        projectRef: () => ({ kind: 'unknown' }),
        log: () => undefined,
      }),
      stopSession: async () => 'nothing',
      resumeAndSend: async () => undefined,
      log: () => undefined,
    });
    return { a, b, children };
  }

  it('removes a clean, unused worktree and its branch, and keeps a dirty one', async () => {
    const { a, b, children } = await setup();
    expect(await children.expireNeverStarted()).toEqual([a.slug]);
    expect(fs.existsSync(a.path)).toBe(false);
    expect(git('branch', '--list', a.branch).trim()).toBe('');
    expect(fs.existsSync(path.join(b.path, 'notes.txt'))).toBe(true);
  });

  it('leaves a child that has a row: it ran, and finishing it is the agent’s call', async () => {
    const { a, children } = await setup(['claude:s-a']);
    expect(await children.expireNeverStarted()).toEqual([]);
    expect(fs.existsSync(a.path)).toBe(true);
  });
});
