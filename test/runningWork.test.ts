import { describe, expect, it } from 'vitest';
import type { SessionDTO } from '../src/shared/model';
import { runningCounts, runningWork } from '../src/shared/runningWork';

const row = (key: string, over: Partial<SessionDTO> = {}) => ({ key, title: key, status: 'busy', provider: 'claude', projectName: 'proj', ...over }) as SessionDTO;

describe('everything running', () => {
  it('lists every project, the selected one first, and leaves finished conversations out', () => {
    const groups = runningWork([row('a', { projectName: 'alpha' }), row('z', { projectName: 'zed', status: 'blocked' }), row('d', { status: 'done' }), row('e', { status: 'ended' })], 'zed');
    expect(groups.map((g) => [g.project, g.conversations.map((c) => c.row.key)])).toEqual([
      ['zed', ['z']],
      ['alpha', ['a']],
    ]);
  });

  it('nests live subagents and running children, keeping an idle parent for them', () => {
    const sub = (id: string, status: 'working' | 'done') => ({ id, label: id, status });
    const groups = runningWork([row('parent', { status: 'done' }), row('child', { childOf: { agentId: 'a', agentName: 'A', childId: 'c', parentKey: 'parent' }, subagentList: [sub('s1', 'working'), sub('s2', 'done')] })]);
    const [top] = groups[0].conversations;
    expect(top.row.key).toBe('parent');
    expect(top.children[0].row.key).toBe('child');
    expect(top.children[0].subagents.map((s) => s.id)).toEqual(['s1']);
    expect(runningCounts(groups)).toEqual({ conversations: 2, subagents: 1 });
  });
});
