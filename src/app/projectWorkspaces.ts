/**
 * The project list as the daemon hands it to a browser (#240): which projects the durable agents
 * (and their work) belong to, and the user's choice of default agent. Every count comes from
 * `projectViews`; a page draws them and adds nothing.
 *
 * Contract: `docs/plans/project-workspaces.md` §2 and §10.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import { checkoutFor } from '../core/checkout';
import type { DurableAgentStore } from '../core/durableAgentStore';
import { Emitter, type Disposable } from '../core/events';
import type { KeyValueStorage } from '../core/keyValueStorage';
import type { AgentChildView } from '../shared/childConversations';
import type { SessionStatus } from '../shared/model';
import { distinctLabels, parseProjectDefaults, projectDir,projectId, projectOfScope, resolveProject, type ProjectRef } from '../shared/projects';
import { projectViews, type ProjectView, type UnfiledChild } from '../shared/projectViews';
import type { WorkItem } from '../shared/workItems';
import type { PanelUnfiled } from '../shared/workPanel';

export const PROJECT_AGENTS_KEY = 'agentWrangler.projectAgents';

export interface ProjectWorkspaceDeps {
  agents: DurableAgentStore;
  storage: KeyValueStorage;
  statusOf(key: string): SessionStatus | undefined;
  /** An agent's unfinished child conversations (#198). */
  children(agentId: string): readonly AgentChildView[];
  /** Work records, once something persists them (#242). */
  work?(): readonly WorkItem[];
  home?: string;
}

export interface ProjectWorkspaces {
  views(): ProjectView[];
  /** The children no open work record names, with the project each is in, for the work panel (#248). */
  unfiled(): PanelUnfiled[];
  /** Store which agent a project opens. Refused unless the agent is one of the project's. */
  setDefault(project: string, agentId: string): { error?: string };
  /** The stored choice changed. */
  onDidChange(listener: () => void): Disposable;
}

function realDir(dir: string): string {
  try {
    return fs.realpathSync(dir);
  } catch {
    return dir; // gone (moved or renamed): the recorded path is all there is
  }
}

export function createProjectWorkspaces(deps: ProjectWorkspaceDeps): ProjectWorkspaces {
  const home = realDir(deps.home ?? os.homedir());
  const changed = new Emitter<void>();
  // Asked for on every table snapshot; a folder's repository does not move under it (compare `checkoutRootFor`).
  const roots = new Map<string, { dir: string; repoRoot?: string }>();
  const place = (dir: string): { dir: string; repoRoot?: string } => {
    let hit = roots.get(dir);
    if (!hit) {
      const real = realDir(dir);
      const root = checkoutFor(real).repoRoot;
      hit = { dir: real, ...(root ? { repoRoot: realDir(root) } : {}) };
      // A folder that is not there yet is looked for again next time.
      if (fs.existsSync(dir)) roots.set(dir, hit);
    }
    return hit;
  };

  const refOfAgent = (scope: { kind: 'global' } | { kind: 'folder'; dir: string }): ProjectRef => {
    if (scope.kind === 'global') return { kind: 'global' };
    const at = place(scope.dir);
    return projectOfScope({ kind: 'folder', dir: at.dir }, at.repoRoot, home);
  };

  const agentsWithProjects = () => deps.agents.list.map((a) => ({ agent: a, ref: refOfAgent(a.scope) }));

  /** A child with an open work record is counted through it, never twice. */
  const unfiledOf = (mine: ReturnType<typeof agentsWithProjects>, work: readonly WorkItem[]) => {
    const filed = new Set(work.filter((w) => w.closeout.status === 'open').flatMap((w) => w.workers.map((k) => k.childId)));
    return mine.flatMap(({ agent, ref }) =>
      deps
        .children(agent.id)
        .filter((child) => !filed.has(child.childId))
        .map((child) => {
          // The child's worktree names its repository, which need not be the agent's (a Global agent's).
          const at = fs.existsSync(child.worktree) ? place(child.worktree) : undefined;
          return { agentId: agent.id, child, where: at ? resolveProject({ cwd: at.dir, repoRoot: at.repoRoot, home }) : ref };
        }),
    );
  };
  const running = (c: AgentChildView) => c.status === 'busy' || c.status === 'stuck';

  return {
    unfiled: () =>
      unfiledOf(agentsWithProjects(), deps.work?.() ?? []).map(({ agentId, child, where }) => ({
        projectId: projectId(where),
        agentId,
        childId: child.childId,
        key: child.key,
        provider: child.provider,
        branch: child.branch,
        running: running(child),
        needsYou: child.needsYou === true,
      })),
    views() {
      const mine = agentsWithProjects();
      const work = deps.work?.() ?? [];
      const projects = new Map<string, ProjectRef>();
      const add = (ref: ProjectRef) => {
        const id = projectId(ref);
        if (!projects.has(id)) projects.set(id, ref);
        return id;
      };
      for (const { agent, ref } of mine) if (!agent.archived) add(ref);
      const unfiled: UnfiledChild[] = unfiledOf(mine, work).map(({ child, where }) => ({ projectId: add(where), running: running(child), needsYou: child.needsYou === true }));
      for (const w of work) {
        if (w.closeout.status !== 'open' || projects.has(w.projectId)) continue;
        // Work keeps the project it was made in, though no agent is there any more.
        const at = mine.find((m) => m.agent.id === w.ownerAgentId);
        if (at && projectId(at.ref) === w.projectId) add(at.ref);
      }
      const views = projectViews({
        projects: [...projects.values()],
        agents: mine.map(({ agent, ref }) => ({ ...agent, projectId: projectId(ref) })),
        work,
        unfiled,
        defaults: parseProjectDefaults(deps.storage.get<unknown>(PROJECT_AGENTS_KEY, {})),
        statusOf: deps.statusOf,
      });
      const labels = distinctLabels([...projects.values()]);
      for (const view of views) view.label = labels.get(view.id) ?? view.label;
      // By name, Global last; a stable order, so a status change never moves a row under the pointer.
      const dirOf = (id: string) => (projects.get(id) ? (projectDir(projects.get(id)!) ?? '') : '');
      return views.sort((a, b) => Number(a.kind === 'global') - Number(b.kind === 'global') || a.label.localeCompare(b.label) || dirOf(a.id).localeCompare(dirOf(b.id)));
    },
    setDefault(project, agentId) {
      const agent = agentsWithProjects().find((a) => a.agent.id === agentId && !a.agent.archived);
      if (!agent || projectId(agent.ref) !== project) return { error: 'That agent is not in this project.' };
      // Read fresh, as `DurableAgentStore` does: another writer's choices are kept.
      const stored = parseProjectDefaults(deps.storage.get<unknown>(PROJECT_AGENTS_KEY, {}));
      if (stored[project] !== agentId) {
        void deps.storage.update(PROJECT_AGENTS_KEY, { ...stored, [project]: agentId });
        changed.fire();
      }
      return {};
    },
    onDidChange: (listener) => changed.event(listener),
  };
}
