/**
 * An agent's own conversation for both providers: the real `CodexRunner` and
 * `RunnerView`, with the test as the provider behind them. `line` writes to the
 * synthetic transcript or rollout.
 */
import { RunnerView, type ClaudeExecution } from '../../src/claude/runner/runnerView';
import { CodexRunner } from '../../src/codex/runner';
import type { SessionHandle } from '../../src/core/session/sessionHandle';
import type { HostEvent, HostSnapshot } from '../../src/shared/sessionProtocol';

type Line = (o: unknown) => void;

export interface Sent {
  text: string;
  id: string;
}

/** The agent's own conversation; the test is the provider behind it. */
export interface Parent {
  handle: SessionHandle;
  sessionId: string;
  sent: Sent[];
  /** How the next send goes. */
  mode: 'ok' | 'lost' | 'refused';
  start(): void;
  end(): void;
  prompt(): void;
  answer(): Promise<unknown>;
  /** The provider writes the message and its turn's end to disk. */
  record(sent: Sent, ended?: boolean): void;
  queue: unknown[];
  onSend?: () => void;
}

export function codexParent(line: Line): Parent {
  let notify!: (e: { method: string; params?: unknown }) => void;
  let ask!: (e: { id: number; method: string; params?: unknown }) => void;
  let turns = 0;
  const p = { sent: [] as Sent[], mode: 'ok', queue: [] as unknown[] } as unknown as Parent;
  const server = {
    request: async (method: string, params: any) => {
      if (method === 'thread/queue/list') return { data: p.queue };
      if (method === 'turn/start') {
        p.onSend?.();
        if (p.mode === 'lost') throw new Error('connection closed');
        p.sent.push({ text: params.input[0].text, id: params.clientUserMessageId });
        return { turn: { id: `turn-${++turns}` } };
      }
      return {};
    },
    respond: () => undefined,
    onNotification: (l: typeof notify) => ((notify = l), { dispose() {} }),
    onRequest: (l: typeof ask) => ((ask = l), { dispose() {} }),
  };
  const runner = new CodexRunner(server as never, 'thread-1', '/Users/test/proj', undefined, []);
  const event = (method: string, params: object) => notify({ method, params: { threadId: 'thread-1', ...params } });
  return Object.assign(p, {
    handle: runner as SessionHandle,
    sessionId: 'thread-1',
    start: () => event('turn/started', { turn: { id: `turn-${++turns}` } }),
    end: () => event('turn/completed', { turn: { id: `turn-${turns}`, status: 'completed' } }),
    prompt: () => ask({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', command: ['ls'] } }),
    answer: () => runner.decide((runner.blocks.find((b) => b.kind === 'permission') as { requestId: string }).requestId, 'allow'),
    record: (sent: Sent, ended = true) => {
      line({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } });
      line({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'userMessage', client_id: sent.id } } });
      if (ended) line({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } });
    },
  });
}

export function claudeParent(line: Line): Parent {
  let emit!: (e: HostEvent) => void;
  let state: HostSnapshot['state'] = 'idle';
  const p = { sent: [] as Sent[], mode: 'ok', queue: [] as unknown[] } as unknown as Parent;
  const exec: ClaudeExecution = {
    cwd: '/Users/test/proj',
    startedAt: 1,
    snapshot: () => ({ state, latest: {}, pendingAsks: [] }) as never,
    subscribe: (_from, l) => ((emit = l), { dispose() {} }),
    start: () => undefined,
    send: (m: any) => {
      p.onSend?.();
      if (p.mode === 'lost') throw new Error('host unreachable');
      if (p.mode === 'ok') p.sent.push({ text: m.message.content, id: m.uuid });
      return { accepted: p.mode === 'ok', duplicate: false } as never;
    },
    respondAsk: () => 'applied' as never,
    control: async () => undefined,
    end: async () => undefined,
    onLink: () => ({ dispose() {} }),
  };
  const view = new RunnerView({ cwd: exec.cwd, sessionId: 'sess-1' }, { exec, log: () => undefined });
  emit({ type: 'message', msg: { type: 'system', subtype: 'init', session_id: 'sess-1' } } as never);
  const host = (s: HostSnapshot['state']) => ((state = s), emit({ type: 'state', state: s } as never));
  host('idle');
  return Object.assign(p, {
    handle: view as SessionHandle,
    sessionId: 'sess-1',
    start: () => host('running'),
    end: () => {
      emit({ type: 'message', msg: { type: 'result', subtype: 'success', is_error: false, result: 'ok', queued_turn_count: 0 } } as never);
      host('idle');
    },
    prompt: () => emit({ type: 'ask', ask: { requestId: 'req-1', toolName: 'Bash', input: { command: 'ls' } } } as never),
    answer: () => view.decide('req-1', 'allow'),
    record: (sent: Sent, ended = true) => {
      line({ type: 'user', uuid: sent.id, message: { role: 'user', content: sent.text } });
      if (ended) line({ type: 'assistant', uuid: 'a-1', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } });
    },
  });
}
