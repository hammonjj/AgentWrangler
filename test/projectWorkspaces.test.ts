import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProjectWorkspaces, PROJECT_AGENTS_KEY } from '../src/app/projectWorkspaces';
import { DurableAgentStore } from '../src/core/durableAgentStore';
import type { KeyValueStorage } from '../src/core/keyValueStorage';
import type { AgentChildView } from '../src/shared/childConversations';
import { projectId } from '../src/shared/projects';
import { projectsHtml, projectHref } from '../src/webview/dashboard/projects';

let root: string;
let repo: string;
let folder: string;

beforeAll(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'aw-projects-')));
  repo = path.join(root, 'proj');
  folder = path.join(root, 'notes');
  fs.mkdirSync(path.join(repo, '.git', 'worktrees', 'fix'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'packages'), { recursive: true });
  fs.mkdirSync(folder);
  const worktree = path.join(root, 'proj-child-fix');
  fs.mkdirSync(worktree);
  fs.writeFileSync(path.join(worktree, '.git'), `gitdir: ${path.join(repo, '.git', 'worktrees', 'fix')}\n`);
});

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

function memory(): KeyValueStorage {
  const data = new Map<string, unknown>();
  return { get: <T>(k: string, d: T) => (data.has(k) ? (data.get(k) as T) : d), update: (k, v) => void data.set(k, v) };
}

function setup(children: Record<string, AgentChildView[]> = {}) {
  const storage = memory();
  let n = 0;
  const agents = new DurableAgentStore(storage, () => 1, () => `agent-${++n}`);
  const workspaces = createProjectWorkspaces({ agents, storage, statusOf: () => undefined, children: (id) => children[id] ?? [], home: path.join(root, 'home') });
  const add = (name: string, dir?: string) => agents.create({ name, role: 'r', provider: 'claude', scope: dir ? { kind: 'folder', dir } : { kind: 'global' } });
  return { storage, agents, workspaces, add };
}

describe('the daemon’s project list (#240)', () => {
  it('groups agents by repository, subfolders included, with Global last', () => {
    const { workspaces, add } = setup();
    add('Lead', repo);
    add('Second', path.join(repo, 'packages'));
    add('Writer', folder);
    add('Anywhere');
    const views = workspaces.views();
    expect(views.map((p) => [p.label, p.kind, p.agents.length])).toEqual([
      ['notes', 'folder', 1],
      ['proj', 'repo', 2],
      ['Global', 'global', 1],
    ]);
    expect(views[1].id).toBe(projectId({ kind: 'repo', root: repo }));
    // Several agents and no choice: none is picked for the user. One agent: that one.
    expect(views[1].defaultAgentId).toBeUndefined();
    expect(views[0].defaultAgentId).toBeDefined();
  });

  it('stores the chosen default under the contract’s key, and only for an agent of the project', () => {
    const { workspaces, add, storage } = setup();
    const a = add('Lead', repo);
    add('Second', repo);
    const other = add('Writer', folder);
    const id = projectId({ kind: 'repo', root: repo });
    let changes = 0;
    workspaces.onDidChange(() => changes++);
    expect(workspaces.setDefault(id, other.id).error).toBeDefined();
    expect(workspaces.setDefault(id, a.id)).toEqual({});
    expect(storage.get(PROJECT_AGENTS_KEY, {})).toEqual({ [id]: a.id });
    expect(workspaces.views().find((p) => p.id === id)?.defaultAgentId).toBe(a.id);
    expect(changes).toBe(1);
  });

  it('does not list archived agents', () => {
    const { workspaces, agents, add } = setup();
    agents.setFlag(add('Lead', repo).id, 'archived', true);
    expect(workspaces.views()).toEqual([]);
  });

  it('counts an unfiled child in the repository its worktree belongs to', () => {
    const child: AgentChildView = { childId: 'fix', key: 'claude:c', provider: 'claude', branch: 'child/fix', worktree: path.join(root, 'proj-child-fix'), status: 'busy', needsYou: true };
    const children: Record<string, AgentChildView[]> = {};
    const { workspaces, add } = setup(children);
    children[add('Anywhere').id] = [child];
    const views = workspaces.views();
    const proj = views.find((p) => p.label === 'proj');
    expect(proj?.counts).toEqual({ activeWork: 0, runningWorkers: 1, unknownWorkers: 0, needsYou: 1 });
    expect(views.find((p) => p.kind === 'global')?.counts.runningWorkers).toBe(0);
  });

  it('keeps a project whose folder is gone under its old path', () => {
    const { workspaces, add } = setup();
    add('Lead', path.join(root, 'moved-away'));
    expect(workspaces.views().map((p) => p.label)).toEqual(['moved-away']);
  });
});

describe('the rail', () => {
  const view = (agents: number, defaultAgentId?: string) => ({
    id: 'p-1',
    kind: 'repo' as const,
    label: '<proj>',
    agents: Array.from({ length: agents }, (_, i) => ({ id: `a${i}`, name: `A${i}`, role: 'r', provider: 'claude' as const, availability: 'empty' as const })),
    ...(defaultAgentId ? { defaultAgentId } : {}),
    counts: { activeWork: 0, runningWorkers: 0, unknownWorkers: 0, needsYou: 0 },
  });

  it('links stable routes, escapes names and says nothing for zero counts', () => {
    const html = projectsHtml([view(1, 'a0')], {});
    expect(html).toContain('href="#/p/p-1/a/a0"');
    expect(html).toContain('&lt;proj&gt;');
    expect(html).not.toContain('pj-count');
    expect(html).not.toContain('data-pj="default"');
    expect(html).not.toContain('style=');
    expect(projectHref(view(2))).toBe('#/p/p-1');
  });

  it('draws one row for a project with one agent, two levels only for a choice', () => {
    const one = projectsHtml([view(1, 'a0')], {});
    expect(one).not.toContain('pj-name');
    expect(one.match(/<a class="pj-agent /g)).toHaveLength(1);
    expect(projectsHtml([view(1, 'a0')], { projectId: 'p-1' })).toContain('aria-current="page"');
    expect(projectsHtml([view(2)], {})).toContain('pj-name');
  });

  it('asks which agent when there is a choice, and says when there is nothing', () => {
    expect(projectsHtml([view(2)], { projectId: 'p-1' })).toContain('Choose which agent opens here');
    expect(projectsHtml([], {})).toContain('No projects yet');
    expect(projectsHtml(undefined, {})).toContain('Loading');
    expect(projectsHtml([], { projectId: 'p-9' })).toContain('not in the list');
  });
});
