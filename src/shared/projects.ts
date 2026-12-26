/**
 * Project identity and which durable agents belong to a project (#238;
 * `docs/plans/project-workspaces.md` §2). A project is derived from a folder,
 * never created by hand: there is no project record, only the user's choice of
 * default agent.
 *
 * The key is the **main** repository's real path. The host resolves it
 * (`core/checkout.ts` `checkoutFor(dir).repoRoot`, then realpath), which gives
 * one answer for the main checkout, a subfolder and every linked worktree. Not
 * `projectNameFor` (a basename: two clones collide), and not
 * `checkoutRootFor` or `childWorktree.repoRootOf` (both stop at the worktree).
 * Nothing here touches the disk.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import type { DurableAgentScope } from './durableAgents';
import { stableId } from './stableId';

export type ProjectRef =
  /** A git repository, by its main checkout's root. */
  | { kind: 'repo'; root: string }
  /** A folder outside git. */
  | { kind: 'folder'; dir: string }
  /** No project: Global agents and the scratch folder global conversations run in. */
  | { kind: 'global' }
  /** The folder is not known (a row with no cwd). */
  | { kind: 'unknown' };

/** What the host read, every path already a real path. */
export interface ProjectFacts {
  cwd?: string;
  /** `checkoutFor(cwd).repoRoot`. */
  repoRoot?: string;
  /**
   * The repository a child's origin names. It wins over `cwd`, whose worktree
   * may be gone. `ChildOrigin.repo` can itself be a linked worktree (`spawn`
   * takes `git rev-parse --show-toplevel`), so the host resolves it too:
   * `repoRoot` is `checkoutFor(dir).repoRoot`, absent only when `dir` is gone.
   */
  recorded?: { dir: string; repoRoot?: string };
  /** The home folder: a repository there (dotfiles) is not a project for everything under it. */
  home?: string;
  /** The scratch folder global conversations run in. */
  globalDir?: string;
}

/** Trailing and doubled slashes and `.` segments gone, so one folder has one spelling. */
export function normalizeDir(dir: string): string {
  const out = dir.split('/').filter((s) => s !== '' && s !== '.');
  return `/${out.join('/')}`;
}

const absolute = (p: unknown): string | undefined => (typeof p === 'string' && p.startsWith('/') ? normalizeDir(p) : undefined);

export function resolveProject(f: ProjectFacts): ProjectRef {
  const recorded = absolute(f.recorded?.repoRoot) ?? absolute(f.recorded?.dir);
  if (recorded) return { kind: 'repo', root: recorded };
  const cwd = absolute(f.cwd);
  if (!cwd) return { kind: 'unknown' };
  const global = absolute(f.globalDir);
  if (global && (cwd === global || cwd.startsWith(`${global}/`))) return { kind: 'global' };
  const repo = absolute(f.repoRoot);
  if (repo && repo !== absolute(f.home)) return { kind: 'repo', root: repo };
  return { kind: 'folder', dir: cwd };
}

export function projectDir(ref: ProjectRef): string | undefined {
  return ref.kind === 'repo' ? ref.root : ref.kind === 'folder' ? ref.dir : undefined;
}

/**
 * The stable id routes, records and wire use. From the path alone, so a folder
 * that becomes a repository (`git init`) keeps its id. A moved or renamed
 * folder is a new project.
 */
export function projectId(ref: ProjectRef): string {
  const dir = projectDir(ref);
  return dir === undefined ? ref.kind : stableId('p', normalizeDir(dir));
}

export function projectLabel(ref: ProjectRef): string {
  if (ref.kind === 'global') return 'Global';
  const name = projectDir(ref)?.split('/').filter(Boolean).pop();
  return name ?? 'Unknown';
}

/**
 * Labels for a list, so two folders with one name can be told apart (#245): `proj (clients)`, taking
 * as many parent folders as it needs. `id → label`; a name used once is left alone.
 */
export function distinctLabels(refs: readonly ProjectRef[]): Map<string, string> {
  const out = new Map<string, string>();
  const byName = new Map<string, ProjectRef[]>();
  for (const ref of refs) byName.set(projectLabel(ref), [...(byName.get(projectLabel(ref)) ?? []), ref]);
  for (const [name, same] of byName) {
    const parents = same.map((ref) => (projectDir(ref)?.split('/').filter(Boolean) ?? []).slice(0, -1));
    same.forEach((ref, i) => {
      if (same.length === 1) return out.set(projectId(ref), name);
      const tail = (p: string[], depth: number) => p.slice(-depth).join('/');
      let depth = 1;
      while (depth < parents[i].length && parents.some((p, j) => j !== i && tail(p, depth) === tail(parents[i], depth))) depth++;
      const above = tail(parents[i], depth);
      return out.set(projectId(ref), above ? `${name} (${above})` : name);
    });
  }
  return out;
}

/** A stored ref, read tolerantly. */
export function parseProjectRef(raw: unknown): ProjectRef | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Record<string, unknown>;
  if (r.kind === 'global' || r.kind === 'unknown') return { kind: r.kind };
  if (r.kind === 'repo') {
    const root = absolute(r.root);
    return root ? { kind: 'repo', root } : undefined;
  }
  if (r.kind === 'folder') {
    const dir = absolute(r.dir);
    return dir ? { kind: 'folder', dir } : undefined;
  }
  return undefined;
}

// ---- which agents are a project's ----

/** An agent with the project its scope resolves to. Archived ones are not offered. */
export interface ProjectAgent {
  id: string;
  projectId: string;
  archived?: boolean;
}

/** The project an agent's scope names. The host passes the main repo root of a folder scope. */
export function projectOfScope(scope: DurableAgentScope, repoRoot?: string, home?: string): ProjectRef {
  return scope.kind === 'global' ? { kind: 'global' } : resolveProject({ cwd: scope.dir, repoRoot, home });
}

/** The user's choices, stored under `agentWrangler.projectAgents`: project id → agent id. */
export type ProjectDefaults = Readonly<Record<string, string>>;

export function parseProjectDefaults(raw: unknown): ProjectDefaults {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string' && e[1].length > 0));
}

/**
 * The agent a project opens: the chosen one while it is still the project's,
 * else the only one there is, else none. With several (also several on one
 * scope folder) and no choice, the user picks: never by recency or name, and
 * agents are never merged.
 */
export function defaultAgentFor(project: string, agents: readonly ProjectAgent[], defaults: ProjectDefaults): string | undefined {
  const mine = agents.filter((a) => a.projectId === project && !a.archived);
  const chosen = defaults[project];
  if (chosen && mine.some((a) => a.id === chosen)) return chosen;
  return mine.length === 1 ? mine[0].id : undefined;
}
