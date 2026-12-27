import { describe, expect, it } from 'vitest';
import {
  NEEDS_TABLE_CLASS,
  backRoute,
  formatRoute,
  initialRouterState,
  parseRoute,
  routerStep,
  surfaceFor,
  tableShownForClasses,
  workspaceCover,
  type AppRoute,
  type RouterInput,
  type RouterState,
} from '../src/shared/appRoutes';
import { currentPhoneTab, PHONE_TABS } from '../src/shared/phoneShell';
import type { ProjectAgentView, ProjectView } from '../src/shared/projectViews';

function run(inputs: RouterInput[], from: RouterState = initialRouterState()) {
  let state = from;
  const effects = inputs.flatMap((input) => {
    const step = routerStep(state, input);
    state = step.state;
    return step.effects;
  });
  return { state, effects };
}

const agent = (id: string, currentKey?: string): ProjectAgentView => ({
  id,
  name: id.toUpperCase(),
  role: 'r',
  provider: 'claude',
  availability: currentKey ? 'ready' : 'empty',
  ...(currentKey ? { currentKey } : {}),
});

const project = (id: string, agents: ProjectAgentView[], defaultAgentId?: string): ProjectView => ({
  id,
  kind: 'repo',
  label: 'proj',
  agents,
  ...(defaultAgentId ? { defaultAgentId } : {}),
  counts: { activeWork: 0, runningWorkers: 0, unknownWorkers: 0, needsYou: 0 },
});

const at = (projectId?: string, agentId?: string): AppRoute => ({ kind: 'projects', ...(projectId ? { projectId } : {}), ...(agentId ? { agentId } : {}) });
const opens = (effects: ReturnType<typeof run>['effects']) => effects.filter((e) => e.type === 'openAgent');

describe('project routes in the URL (#240)', () => {
  it.each<[string, AppRoute]>([
    ['#/p', at()],
    ['#/p/p-1', at('p-1')],
    ['#/p/p-1/a/agent-a', at('p-1', 'agent-a')],
    ['#/p/global/a/a%2Fb', at('global', 'a/b')],
  ])('%s round-trips', (hash, route) => {
    expect(parseRoute(hash)).toEqual(route);
    expect(formatRoute(route)).toBe(hash);
  });

  it('reads a torn link as far as it can', () => {
    expect(parseRoute('#/p/%E0%A4%A')).toEqual(at());
    expect(parseRoute('#/p/p-1/a/')).toEqual(at('p-1'));
    expect(parseRoute('#/p/p-1/x/agent')).toEqual(at('p-1'));
  });

  it('keeps the older routes', () => {
    expect(parseRoute('#/c/claude%3Aabc')).toEqual({ kind: 'conversation', key: 'claude:abc' });
    expect(parseRoute('#/inbox')).toEqual({ kind: 'inbox' });
    expect(parseRoute('#/sessions')).toEqual({ kind: 'sessions' });
  });

  it('shows the rail on one pane until an agent is chosen, then the conversation', () => {
    expect(surfaceFor(at('p-1'), 'single')).toBe('table');
    expect(surfaceFor(at('p-1', 'a'), 'single')).toBe('conversation');
    expect(surfaceFor(at('p-1', 'a'), 'split')).toBe('split');
    expect(backRoute(at('p-1', 'a'), 'projects')).toEqual(at());
    expect(backRoute({ kind: 'conversation', key: 'k' }, 'projects')).toEqual(at());
  });

  it('asks for snapshots while an agent route is still covered', () => {
    const classes = (...names: string[]) => ({ contains: (n: string) => names.includes(n) });
    expect(tableShownForClasses(classes('aw-surface-conversation'))).toBe(false);
    expect(tableShownForClasses(classes('aw-surface-conversation', NEEDS_TABLE_CLASS))).toBe(true);
  });

  it('has a phone tab of its own, and its chat is under Chat (#254)', () => {
    expect(PHONE_TABS).toContain('projects');
    expect(currentPhoneTab(at('p-1'), false)).toBe('projects');
    expect(currentPhoneTab(at('p-1', 'a'), false)).toBe('chat');
  });

  it('does not reopen the agent whose conversation the pane still shows (#254)', () => {
    const list: RouterInput = { type: 'projects', projects: [project('p-1', [agent('a', 'claude:1')], 'a')] };
    const shown = run([
      { type: 'start', route: at('p-1', 'a') },
      list,
      { type: 'conversationShown', key: 'claude:1', agentId: 'a' },
      { type: 'go', route: { kind: 'inbox' } },
    ]);
    expect(opens(run([{ type: 'go', route: at('p-1', 'a') }], shown.state).effects)).toEqual([]);
    // The agent continues another conversation now: it is asked for.
    const moved = run([{ type: 'projects', projects: [project('p-1', [agent('a', 'claude:2')], 'a')] }, { type: 'go', route: at('p-1', 'a') }], shown.state);
    expect(opens(moved.effects)).toEqual([{ type: 'openAgent', id: 'a' }]);
    // The pane was pointed at something else meanwhile: it is asked for.
    const elsewhere = run([{ type: 'conversationShown', key: 'claude:other' }, { type: 'go', route: at('p-1', 'a') }], shown.state);
    expect(opens(elsewhere.effects)).toEqual([{ type: 'openAgent', id: 'a' }]);
  });
});

describe('the router on a project route', () => {
  const start = (route: AppRoute) => run([{ type: 'start', route }]);

  it('opens the agent a link names, once per navigation and not on repaints', () => {
    const a = start(at('p-1', 'a'));
    expect(opens(a.effects)).toEqual([{ type: 'openAgent', id: 'a' }]);
    expect(a.effects).toContainEqual({ type: 'tableView', view: 'projects' });
    const b = run([{ type: 'projects', projects: [project('p-1', [agent('a')], 'a')] }, { type: 'tableViewShown', view: 'projects', user: false, settled: true }], a.state);
    expect(b.effects).toEqual([]);
    expect(b.state.route).toEqual(at('p-1', 'a'));
  });

  it('sends a project link to its default agent without a history entry', () => {
    const r = run([{ type: 'projects', projects: [project('p-1', [agent('a'), agent('b')], 'b')] }], start(at('p-1')).state);
    expect(r.state.route).toEqual(at('p-1', 'b'));
    expect(r.effects.filter((e) => e.type !== 'tableView')).toEqual([{ type: 'openAgent', id: 'b' }, { type: 'history', mode: 'replace', route: at('p-1', 'b') }]);
  });

  it('resolves a project link typed after the list arrived, with no new snapshot', () => {
    const listed = run([{ type: 'projects', projects: [project('p-1', [agent('a')], 'a')] }], start(at()).state);
    const r = run([{ type: 'hash', route: at('p-1') }], listed.state);
    expect(r.state.route).toEqual(at('p-1', 'a'));
    expect(opens(r.effects)).toEqual([{ type: 'openAgent', id: 'a' }]);
  });

  it('asks which agent when there is no default, and says when there is none', () => {
    const choose = run([{ type: 'projects', projects: [project('p-1', [agent('a'), agent('b')])] }], start(at('p-1')).state);
    expect(choose.effects).toEqual([]);
    expect(workspaceCover(choose.state)).toEqual({ kind: 'choose-agent', label: 'proj' });
    const none = run([{ type: 'projects', projects: [project('p-1', [])] }], start(at('p-1')).state);
    expect(workspaceCover(none.state)).toEqual({ kind: 'no-agents', label: 'proj' });
    expect(workspaceCover(run([{ type: 'projects', projects: [] }], none.state).state)).toEqual({ kind: 'unknown-project' });
  });

  it('stays covered until the pane shows that agent, whatever else it re-announces', () => {
    const a = run([{ type: 'conversationShown', key: 'claude:other' }], start(at('p-1', 'a')).state);
    expect(a.state.route).toEqual(at('p-1', 'a'));
    expect(workspaceCover(a.state)?.kind).toBe('loading');
    const b = run([{ type: 'navigate', target: 'conversation', key: 'claude:mine' }, { type: 'conversationShown', key: 'claude:mine', agentId: 'a' }], a.state);
    expect(b.effects).toEqual([]);
    expect(b.state.route).toEqual(at('p-1', 'a'));
    expect(workspaceCover(b.state)).toBeUndefined();
  });

  it('takes an empty draft as the agent’s own, and a switch away from one agent covers until the next arrives', () => {
    const draft = run([{ type: 'conversationShown', key: 'agent:a' }], start(at('p-1', 'a')).state);
    expect(workspaceCover(draft.state)).toBeUndefined();
    const other = run([{ type: 'hash', route: at('p-2', 'b') }], draft.state);
    expect(opens(other.effects)).toEqual([{ type: 'openAgent', id: 'b' }]);
    expect(workspaceCover(other.state)?.kind).toBe('loading');
  });

  it('keeps the route when the conversation changes id (resume, compaction)', () => {
    const shown = run([{ type: 'conversationShown', key: 'claude:1', agentId: 'a' }], start(at('p-1', 'a')).state);
    const rekeyed = run([{ type: 'conversationShown', key: 'claude:2', previous: 'claude:1' }], shown.state);
    expect(rekeyed.effects).toEqual([]);
    expect(rekeyed.state.route).toEqual(at('p-1', 'a'));
    expect(workspaceCover(rekeyed.state)).toBeUndefined();
  });

  it('follows the pane to the conversation route when it is deliberately pointed elsewhere', () => {
    const shown = run([{ type: 'conversationShown', key: 'claude:1', agentId: 'a' }], start(at('p-1', 'a')).state);
    const away = run([{ type: 'navigate', target: 'conversation' }, { type: 'conversationShown', key: 'claude:new' }], shown.state);
    expect(away.state.route).toEqual({ kind: 'conversation', key: 'claude:new' });
    expect(away.effects).toEqual([{ type: 'history', mode: 'push', route: { kind: 'conversation', key: 'claude:new' } }]);
  });

  it('shows what the agent continues now when that changes under the page', () => {
    const list = (key?: string) => ({ type: 'projects' as const, projects: [project('p-1', [agent('a', key)], 'a')] });
    const shown = run([list('claude:1'), { type: 'conversationShown', key: 'claude:1', agentId: 'a' }], start(at('p-1', 'a')).state);
    expect(opens(run([list('claude:1')], shown.state).effects)).toEqual([]);
    // "New conversation": nothing current any more.
    expect(opens(run([list(undefined)], shown.state).effects)).toEqual([{ type: 'openAgent', id: 'a' }]);
  });

  it('follows an agent moved to another folder, and says when one is gone', () => {
    const moved = run([{ type: 'projects', projects: [project('p-1', []), project('p-2', [agent('a')], 'a')] }], start(at('p-1', 'a')).state);
    expect(moved.state.route).toEqual(at('p-2', 'a'));
    const gone = run([{ type: 'projects', projects: [project('p-1', [])] }], start(at('p-1', 'a')).state);
    expect(workspaceCover(gone.state)).toEqual({ kind: 'unknown-agent' });
  });

  it('leaves a notification tap on the list to go to its conversation', () => {
    const r = run([{ type: 'navigate', target: 'conversation', key: 'claude:9' }], start(at()).state);
    expect(r.state.route).toEqual({ kind: 'conversation', key: 'claude:9' });
  });
});
