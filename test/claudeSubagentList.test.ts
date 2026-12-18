import { describe, expect, it } from 'vitest';
import { mergeSummaries, parseSummaryLines, type TranscriptSummary } from '../src/claude/transcriptTail';

// Test data structure: matches Claude Code transcript format
const line = (type: string, message: unknown) => JSON.stringify({ type, message, timestamp: '2024-01-01T12:00:00Z' });
const taskNotif = (taskId: string) => JSON.stringify({ type: 'task-notification', task_id: taskId, timestamp: '2024-01-01T12:00:00Z' });
const use = (name: string, id: string | undefined, input: Record<string, unknown>) => ({ type: 'tool_use', name, id, input });
const launchedAtMs = Date.parse('2024-01-01T12:00:00Z');

describe('Claude transcript subagent extraction', () => {
  it('extracts Agent tool_use launches under the tool-use id', () => {
    const lines = [line('assistant', { content: [use('Agent', 'toolu_1', { description: 'Code reviewer', subagent_type: 'reviewer' })] })];
    const partial = parseSummaryLines(lines);
    expect(partial.subagentListOpened).toEqual([
      { id: 'toolu_1', label: 'Code reviewer', agentType: 'reviewer', background: false, launchedAtMs },
    ]);
  });

  it('extracts Task tool_use launches and flags background ones', () => {
    const lines = [line('assistant', { content: [use('Task', 'toolu_2', { description: 'Run tests', run_in_background: true })] })];
    const partial = parseSummaryLines(lines);
    expect(partial.subagentListOpened).toEqual([
      { id: 'toolu_2', label: 'Run tests', agentType: undefined, background: true, launchedAtMs },
    ]);
  });

  it('ignores non-Agent/Task tool uses', () => {
    const lines = [line('assistant', { content: [use('Bash', 'toolu_3', { command: 'ls' })] })];
    const partial = parseSummaryLines(lines);
    expect(partial.subagentListOpened).toBeUndefined();
  });

  it('extracts tool_result completions', () => {
    const lines = [line('user', { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Done' }] })];
    const partial = parseSummaryLines(lines);
    expect(partial.subagentListClosed).toEqual(['toolu_1']);
  });

  it('extracts task-notification completions', () => {
    const partial = parseSummaryLines([taskNotif('task-456')]);
    expect(partial.subagentListClosed).toEqual(['task-456']);
  });

  it('tracks both opens and closes in one chunk', () => {
    const lines = [
      line('assistant', { content: [use('Agent', 'toolu_new', { description: 'New agent' })] }),
      line('user', { content: [{ type: 'tool_result', tool_use_id: 'toolu_old', content: 'Completed' }] }),
    ];
    const partial = parseSummaryLines(lines);
    expect(partial.subagentListOpened).toEqual([
      { id: 'toolu_new', label: 'New agent', agentType: undefined, background: false, launchedAtMs },
    ]);
    expect(partial.subagentListClosed).toEqual(['toolu_old']);
  });

  it('handles multiple tool uses in one message', () => {
    const lines = [
      line('assistant', {
        content: [use('Agent', 'toolu_a', { description: 'First' }), use('Task', 'toolu_b', { description: 'Second' })],
      }),
    ];
    const partial = parseSummaryLines(lines);
    expect(partial.subagentListOpened?.length).toBe(2);
    expect(partial.subagentListOpened).toContainEqual({ id: 'toolu_a', label: 'First', agentType: undefined, background: false, launchedAtMs });
    expect(partial.subagentListOpened).toContainEqual({ id: 'toolu_b', label: 'Second', agentType: undefined, background: false, launchedAtMs });
  });

  it('ignores a launch with no tool-use id', () => {
    const lines = [line('assistant', { content: [use('Agent', undefined, { description: 'No ID' })] })];
    const partial = parseSummaryLines(lines);
    expect(partial.subagentListOpened).toBeUndefined();
  });

  it('defaults to a short id when description is missing', () => {
    const lines = [line('assistant', { content: [use('Agent', 'toolu_abcdefgh1234', {})] })];
    const partial = parseSummaryLines(lines);
    expect(partial.subagentListOpened).toEqual([
      { id: 'toolu_abcdefgh1234', label: 'toolu_ab', agentType: undefined, background: false, launchedAtMs },
    ]);
  });

  describe('a SendMessage to a finished subagent', () => {
    const stat = { sizeBytes: 1, mtimeMs: 0, byteOffset: 1 };
    const launch = [
      line('assistant', { content: [use('Agent', 'toolu_1', { description: 'Lane B', run_in_background: true })] }),
      JSON.stringify({
        type: 'user',
        timestamp: '2024-01-01T12:00:01Z',
        message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'started' }] },
        toolUseResult: { isAsync: true, agentId: 'agent_b', status: 'async_launched' },
      }),
    ];
    const finish = [
      JSON.stringify({
        type: 'queue-operation',
        operation: 'enqueue',
        timestamp: '2024-01-01T12:05:00Z',
        content: '<task-notification><task-id>agent_b</task-id><status>completed</status></task-notification>',
      }),
    ];
    const message = (to: string) => [line('assistant', { content: [use('SendMessage', 'toolu_2', { to, message: 'fix it' })] })];
    const run = (...chunks: string[][]): TranscriptSummary => {
      let s: TranscriptSummary | undefined;
      for (const c of chunks) s = mergeSummaries(s, parseSummaryLines(c), stat);
      return s!;
    };

    it('puts it back to working and counts it as background work', () => {
      const s = run(launch, finish, message('agent_b'));
      expect(s.subagentList?.[0].status).toBe('working');
      expect(s.backgroundTasks?.map((t) => t.id)).toEqual(['agent_b']);
    });

    it('is done again when its next task notification arrives', () => {
      const s = run(launch, finish, message('agent_b'), finish);
      expect(s.subagentList?.[0].status).toBe('done');
      expect(s.backgroundTasks ?? []).toEqual([]);
    });

    it('ignores a message to a name that is not a tracked agent id, or to one still working', () => {
      expect(run(launch, finish, message('lane-a')).subagentList?.[0].status).toBe('done');
      const s = run(launch, message('agent_b'));
      expect(s.subagentList?.[0].status).toBe('working');
      expect(s.backgroundTasks?.map((t) => t.id)).toEqual(['agent_b']);
    });
  });
});
