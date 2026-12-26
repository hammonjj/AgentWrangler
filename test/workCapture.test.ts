/**
 * Worker lifecycle capture (#243) for both providers: the real `CodexRunner`
 * fed by app-server notifications, the real `RunnerView` fed by host events,
 * the real store and journal files, and synthetic transcripts and rollouts.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorkCapture, turnOutcome } from '../src/app/workCapture';
import { createWorkService } from '../src/app/workService';
import { claudeTurns } from '../src/claude/turnLog';
import { RunnerView, type ClaudeExecution } from '../src/claude/runner/runnerView';
import { CodexRunner } from '../src/codex/runner';
import { codexTurns } from '../src/codex/turnLog';
import { authorize, workerContext } from '../src/core/access';
import { JsonStore } from '../src/core/jsonStore';
import type { SessionHandle } from '../src/core/session/sessionHandle';
import { readTurnLog, type LoggedTurn } from '../src/core/turnLog';
import { keepCorruptJournal, WorkJournal } from '../src/core/workJournal';
import { WorkStore } from '../src/core/workStore';
import { childOrigin } from '../src/shared/childConversations';
import type { HostEvent, HostSnapshot } from '../src/shared/sessionProtocol';
import type { Worker } from '../src/shared/workItems';

type Provider = 'claude' | 'codex';

let root: string;
let clock: number;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'awcapture-'));
  // The records are stamped by this clock; live events by the service's, which is it.
  clock = 1_800_000_000_000;
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const originFor = (workId: string) =>
  childOrigin({ agentId: 'agent-a', childId: 'kid', parent: { provider: 'claude', sessionId: 'parent-a' }, worktree: '/Users/test/proj-child-kid', branch: 'child/kid', repo: '/Users/test/proj', workItemId: workId, workerId: 'wk-1' });

/** A Codex thread as the daemon runs it; the test is the app server. */
function codex(origin: unknown) {
  let notify!: (e: { method: string; params?: unknown }) => void;
  let ask!: (e: { id: number; method: string; params?: unknown }) => void;
  const server = {
    request: async () => ({ turn: { id: 'turn-sent' } }),
    respond: () => undefined,
    onNotification: (l: typeof notify) => ((notify = l), { dispose() {} }),
    onRequest: (l: typeof ask) => ((ask = l), { dispose() {} }),
  };
  const runner = new CodexRunner(server as never, 'thread-1', '/Users/test/proj-child-kid', undefined, [], undefined, origin);
  let turns = 0;
  return {
    handle: runner as SessionHandle,
    sessionId: 'thread-1',
    start: () => notify({ method: 'turn/started', params: { threadId: 'thread-1', turn: { id: `turn-${++turns}` } } }),
    end: (extra: object = {}) => notify({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: `turn-${turns}`, status: 'completed', ...extra } } }),
    fail: (message: string) => notify({ method: 'turn/completed', params: { threadId: 'thread-1', turn: { id: `turn-${turns}`, status: 'failed', error: { message } } } }),
    prompt: () => ask({ id: 7, method: 'item/commandExecution/requestApproval', params: { threadId: 'thread-1', command: ['ls'] } }),
    answer: (handle: SessionHandle) => handle.decide((handle.blocks.find((b) => b.kind === 'permission') as { requestId: string }).requestId, 'allow'),
    say: (text: string) => notify({ method: 'item/completed', params: { threadId: 'thread-1', turnId: `turn-${turns}`, item: { id: `msg-${turns}`, type: 'agentMessage', text } } }),
    exit: () => runner.shutdown(),
  };
}

/** A hosted Claude session as the daemon runs it; the test is its host. */
function claude(origin: unknown) {
  let emit!: (e: HostEvent) => void;
  let link!: (s: 'connecting' | 'live' | 'unreachable') => void;
  let state: HostSnapshot['state'] = 'idle';
  let latest: Record<string, unknown> = {};
  let said = '';
  const exec: ClaudeExecution = {
    cwd: '/Users/test/proj-child-kid',
    startedAt: 1,
    snapshot: () => ({ state, latest, pendingAsks: [] }) as never,
    subscribe: (_from, l) => ((emit = l), { dispose() {} }),
    start: () => undefined,
    send: () => ({ accepted: true }) as never,
    respondAsk: () => 'applied' as never,
    control: async () => undefined,
    end: async () => undefined,
    onLink: (l) => ((link = l), { dispose() {} }),
  };
  const view = new RunnerView({ cwd: exec.cwd, sessionId: 'sess-1', origin }, { exec, log: () => undefined });
  emit({ type: 'message', msg: { type: 'system', subtype: 'init', session_id: 'sess-1' } } as never);
  const host = (s: HostSnapshot['state']) => ((state = s), emit({ type: 'state', state: s } as never));
  const result = (extra: object) => emit({ type: 'message', msg: { type: 'result', subtype: 'success', is_error: false, result: 'done', queued_turn_count: 0, ...extra } } as never);
  return {
    handle: view as SessionHandle,
    sessionId: 'sess-1',
    start: () => host('running'),
    end: (extra: object = {}) => result({ ...(said ? { result: said } : {}), ...extra }),
    say: (text: string) => (said = text),
    interrupt: () => view.interrupt(),
    fail: (message: string) => result({ is_error: true, result: message }),
    prompt: () => emit({ type: 'ask', ask: { requestId: 'req-1', toolName: 'Bash', input: { command: 'ls' } } } as never),
    answer: (handle: SessionHandle) => handle.decide('req-1', 'allow'),
    exit: () => emit({ type: 'exit', exit: { reason: 'stopped' } } as never),
    crash: () => emit({ type: 'exit', exit: { reason: 'error', error: 'synthetic crash' } } as never),
    link: (s: 'connecting' | 'live' | 'unreachable') => link(s),
    background: (n: number) => {
      latest = n > 0 ? { 'system/background_tasks_changed': { type: 'system', subtype: 'background_tasks_changed', tasks: Array.from({ length: n }, (_, i) => ({ task_id: `t${i}` })) } } : {};
    },
    host,
  };
}

/** One daemon over the same files; `logs` is what the transcript or rollout holds. */
function daemon(logs: { turns: LoggedTurn[] } = { turns: [] }) {
  const handles: SessionHandle[] = [];
  const sessions = { list: () => handles };
  const journal = new WorkJournal(new JsonStore(path.join(root, 'work-events.json')));
  const store = new WorkStore(new JsonStore(path.join(root, 'state.json')), () => clock, journal.record);
  const rows = new Map<string, unknown>();
  let capture!: ReturnType<typeof createWorkCapture>;
  const work = createWorkService({
    store,
    sessions,
    registry: { all: () => [] },
    rows: { get: (key: string) => rows.get(key) as never },
    pathExists: () => true,
    projectRef: () => ({ kind: 'unknown' }) as never,
    defers: (live) => capture.defers(live),
    now: () => ++clock,
    log: () => undefined,
  });
  capture = createWorkCapture({ work, sessions, turns: async (_w: Worker) => logs.turns, log: (l) => void l });
  return { handles, journal, store, work, capture, rows };
}

function file(d: ReturnType<typeof daemon>, provider: Provider): string {
  const made = d.work.create('agent-a', { objective: 'synthetic', createKey: 'k' });
  if ('error' in made) throw new Error(made.error);
  d.work.record(made.item.id, { type: 'worker-added', worker: { workerId: 'wk-1', spawnKey: 'k', childId: 'kid', provider, repo: '/Users/test/proj', worktree: '/Users/test/proj-child-kid', branch: 'child/kid' } });
  return made.item.id;
}

async function running(provider: Provider) {
  const d = daemon();
  const id = file(d, provider);
  const s = provider === 'codex' ? codex(originFor(id)) : claude(originFor(id));
  d.handles.push(s.handle);
  await d.capture.reconcile();
  s.start();
  await d.capture.settled();
  const worker = () => d.store.get(id)!.workers[0];
  const waiting = () => d.journal.pending().map((e) => e.kind);
  return { d, id, s, worker, waiting };
}

describe.each(['claude', 'codex'] as const)('a %s worker, live', (provider) => {
  it('a turn starting and ending is running then idle, never finished work, and asks for nothing', async () => {
    const { d, id, s, worker, waiting } = await running(provider);
    expect(worker()).toMatchObject({ execution: 'running', certainty: 'exact' });
    s.end();
    await d.capture.settled();
    expect(worker().execution).toBe('idle');
    expect(d.store.get(id)).toMatchObject({ state: 'active', verification: { state: 'unverified' } });
    // No report: the agent is still told, without anything being claimed.
    expect(waiting()).toEqual(['turn-ended']);
  });

  it('ending with no report raises the start of its final reply, one waiting at a time', async () => {
    const { d, id, s, worker, waiting } = await running(provider);
    s.say(`Changed the synthetic file. ${'x'.repeat(900)}`);
    s.end();
    await d.capture.settled();
    expect(worker().execution).toBe('idle');
    expect(d.store.get(id)).toMatchObject({ verification: { state: 'unverified' }, evidence: [] });
    const [entry] = d.journal.pending();
    expect(entry).toMatchObject({ kind: 'turn-ended', attention: true });
    expect(entry.summary).toMatch(/^Changed the synthetic file/);
    expect(entry.summary!.length).toBe(600);
    s.start();
    await d.capture.settled();
    expect(waiting()).toEqual([]);
    s.say('Second synthetic reply');
    s.end();
    await d.capture.settled();
    expect(d.journal.pending().map((e) => e.summary)).toEqual(['Second synthetic reply']);
  });

  it('a report mid-turn leaves it busy until the turn ends, then says it is done again', async () => {
    const { d, id, s, worker, waiting } = await running(provider);
    d.work.report(id, 'wk-1', 'Done, says the worker', 'r1');
    expect(worker()).toMatchObject({ execution: 'running', reportedAt: expect.any(Number) });
    const actor = { kind: 'agent' as const, agentId: 'agent-a' };
    expect((await d.work.update(id, { state: 'completed' }, actor))!.outcome).toBe('refused');
    expect((await d.work.update(id, { verification: 'verified' }, actor))!.outcome).toBe('refused');
    d.journal.ack([d.journal.pending()[0].id]);
    s.end();
    await d.capture.settled();
    expect(worker().execution).toBe('reported');
    expect(d.journal.pending()).toMatchObject([{ kind: 'report', summary: 'Done, says the worker' }]);
    expect(waiting()).toEqual(['report']);
  });

  it.each(['failure', 'limit'] as const)('a %s after the report still surfaces', async (what) => {
    const { d, id, s, worker, waiting } = await running(provider);
    d.work.report(id, 'wk-1', 'Done, says the worker', 'r1');
    if (what === 'failure') s.fail('synthetic failure');
    else if (provider === 'codex') s.fail('You have hit your usage limit');
    else s.end({ is_error: true, api_error_status: 429 });
    await d.capture.settled();
    expect(worker().execution).toBe(what === 'failure' ? 'failed' : 'rate-limited');
    expect(waiting()).toContain(what === 'failure' ? 'failed' : 'rate-limit');
    expect(worker().reportedAt === undefined || what === 'limit').toBe(true);
    // The next turn does not inherit the old claim.
    s.start();
    s.end();
    await d.capture.settled();
    expect(worker().execution).toBe('idle');
  });

  it('a report that arrives before the turn is on record does not end it', async () => {
    const d = daemon();
    const id = file(d, provider);
    d.work.record(id, { type: 'execution', workerId: 'wk-1', signal: 'turn-ended' });
    const s = provider === 'codex' ? codex(originFor(id)) : claude(originFor(id));
    d.rows.set(`${provider}:${s.sessionId}`, { status: 'busy' });
    d.handles.push(s.handle);
    await d.capture.reconcile();
    d.work.report(id, 'wk-1', 'Early', 'r1');
    expect(d.store.get(id)!.workers[0].execution).toBe('running');
  });

  it('a prompt blocks it and waits in the journal until it is answered', async () => {
    const { d, id, s, worker, waiting } = await running(provider);
    s.prompt();
    expect(worker().execution).toBe('blocked');
    expect(waiting()).toEqual(['ask']);
    expect(d.store.get(id)!.decisions).toMatchObject([{ state: 'open', kind: 'permission' }]);
    await s.answer(s.handle);
    expect(worker().execution).toBe('running');
    expect(waiting()).toEqual([]);
    expect(d.store.get(id)!.decisions).toMatchObject([{ state: 'answered' }]);
  });

  it("its own report survives the rest of that turn, and is the agent's to read once", async () => {
    const { d, id, s, worker, waiting } = await running(provider);
    expect(d.work.report(id, 'wk-1', 'Did it; tests pass for me', 'r1').outcome).toBe('applied');
    expect(d.work.report(id, 'wk-1', 'Did it; tests pass for me', 'r1').outcome).toBe('unchanged');
    s.end();
    await d.capture.settled();
    expect(worker().execution).toBe('reported');
    expect(d.store.get(id)).toMatchObject({ verification: { state: 'unverified' }, evidence: [{ source: 'worker-report' }] });
    expect(waiting()).toEqual(['report']);
    expect(d.journal.pending({ ownerAgentId: 'agent-a' })[0]).toMatchObject({ summary: 'Did it; tests pass for me', via: 'live', workerId: 'wk-1' });
    expect(d.journal.pending({ ownerAgentId: 'agent-b' })).toEqual([]);
    d.journal.ack([d.journal.pending()[0].id]);
    expect(daemon().journal.pending()).toEqual([]);
    // A new turn is new work: running again, the report kept.
    s.start();
    await d.capture.settled();
    expect(worker().execution).toBe('running');
  });

  it('a failed turn is a failure, a limit is a limit, and carrying on clears the news', async () => {
    const { d, s, worker, waiting } = await running(provider);
    s.fail('synthetic failure');
    await d.capture.settled();
    expect(worker().execution).toBe('failed');
    expect(waiting()).toEqual(['failed']);
    s.start();
    await d.capture.settled();
    expect(worker().execution).toBe('running');
    expect(waiting()).toEqual([]);
    if (provider === 'codex') s.fail('You have hit your usage limit');
    else s.end({ is_error: true, api_error_status: 429 });
    await d.capture.settled();
    expect(worker().execution).toBe('rate-limited');
    expect(waiting()).toEqual(['rate-limit']);
  });

  it('a session that just exits mid-turn is unknown, not failed or finished', async () => {
    const { d, s, worker, waiting } = await running(provider);
    s.exit();
    await d.capture.settled();
    expect(worker()).toMatchObject({ execution: 'running', certainty: 'unknown' });
    expect(waiting()).toEqual([]);
    d.handles.splice(0);
    d.capture.sync();
    expect(d.capture.listening()).toBe(0);
  });

  it('repeated syncs keep one listener and write nothing', async () => {
    const { d, id, capture, s } = await running(provider).then((r) => ({ ...r, capture: r.d.capture }));
    const version = d.store.get(id)!.version;
    for (let i = 0; i < 50; i++) {
      capture.sync();
      d.work.list();
    }
    s.start();
    await capture.settled();
    expect(capture.listening()).toBe(1);
    expect(d.store.get(id)!.version).toBe(version);
  });
});

describe('a claude worker only', () => {
  it('a lost link is unknown until it is back, never a failure', async () => {
    const d = daemon();
    const id = file(d, 'claude');
    const s = claude(originFor(id));
    d.handles.push(s.handle);
    await d.capture.reconcile();
    s.start();
    s.link('unreachable');
    expect(d.store.get(id)!.workers[0]).toMatchObject({ execution: 'running', certainty: 'unknown' });
    s.link('live');
    await d.capture.settled();
    expect(d.store.get(id)!.workers[0]).toMatchObject({ execution: 'running', certainty: 'exact' });
    expect(d.journal.list().map((e) => e.kind)).toEqual(['lost', 'recovered']);
  });

  it('idle with a background task is still running, until the task ends', async () => {
    const d = daemon();
    const id = file(d, 'claude');
    const s = claude(originFor(id));
    d.handles.push(s.handle);
    await d.capture.reconcile();
    s.start();
    s.background(1);
    s.end();
    await d.capture.settled();
    d.work.list();
    expect(d.store.get(id)!.workers[0].execution).toBe('running');
    s.background(0);
    d.capture.sync();
    expect(d.store.get(id)!.workers[0].execution).toBe('idle');
  });

  it('a launched session that is merely up has ended no turn', async () => {
    const d = daemon();
    const id = file(d, 'claude');
    const s = claude(originFor(id));
    d.handles.push(s.handle);
    await d.capture.reconcile();
    s.host('running');
    s.host('idle');
    await d.capture.settled();
    expect(d.store.get(id)!.workers[0].execution).toBe('idle');
    const other = daemon();
    const second = other.work.create('agent-a', { objective: 'second', createKey: 'k2' });
    if ('error' in second) throw new Error(second.error);
    other.work.record(second.item.id, { type: 'worker-added', worker: { workerId: 'wk-1', spawnKey: 'k2', childId: 'kid', provider: 'claude', worktree: '/Users/test/proj-child-kid' } });
    const fresh = claude(originFor(second.item.id));
    other.handles.push(fresh.handle);
    await other.capture.reconcile();
    fresh.host('idle');
    await other.capture.settled();
    expect(other.store.get(second.item.id)!.workers[0].execution).toBe('launching');
  });

  it('a crash mid-turn is a failure; an exit after the turn is nothing', async () => {
    const d = daemon();
    const id = file(d, 'claude');
    const s = claude(originFor(id));
    d.handles.push(s.handle);
    await d.capture.reconcile();
    s.start();
    s.crash();
    expect(d.store.get(id)!.workers[0].execution).toBe('failed');
  });
});

describe.each(['claude', 'codex'] as const)('after a restart, a %s worker', (provider) => {
  /** A daemon that saw a turn start and then went away. */
  async function left() {
    const before = await running(provider);
    before.d.capture.dispose();
    return before;
  }
  const at = () => clock + 10;

  it('that finished meanwhile is idle from its file, once however often it is read', async () => {
    const { id } = await left();
    const logs = { turns: [{ id: 'turn-1', startedAt: clock - 1, endedAt: at(), outcome: 'completed' as const }] };
    clock += 100;
    const next = daemon(logs);
    await next.capture.reconcile();
    expect(next.store.get(id)!.workers[0]).toMatchObject({ execution: 'idle', watermark: 'turn-1' });
    const version = next.store.get(id)!.version;
    await daemon(logs).capture.reconcile();
    expect(daemon().store.get(id)!.version).toBe(version);
    expect(next.journal.list().filter((e) => e.kind === 'turn-ended')).toHaveLength(1);
  });

  it('that had a whole turn nobody saw loses its verification, and its failure is news', async () => {
    const { id } = await left();
    const logs = {
      turns: [
        { id: 'turn-1', startedAt: clock - 1, endedAt: at(), outcome: 'completed' as const },
        { id: 'turn-2', startedAt: clock + 20, endedAt: clock + 30, outcome: 'failed' as const },
      ],
    };
    clock += 100;
    const next = daemon(logs);
    await next.capture.reconcile();
    expect(next.store.get(id)!.workers[0]).toMatchObject({ execution: 'failed', watermark: 'turn-2' });
    expect(next.journal.pending()).toMatchObject([{ kind: 'failed', via: 'log' }]);
  });

  it('still mid-turn with no session is unknown, and an old turn in the file changes nothing', async () => {
    const { id } = await left();
    const next = daemon({ turns: [{ id: 'old', startedAt: 1, endedAt: 2, outcome: 'completed' }] });
    await next.capture.reconcile();
    clock += 60_000;
    next.work.reconcile();
    expect(next.store.get(id)).toMatchObject({ state: 'active', workers: [{ execution: 'running', certainty: 'unknown' }] });
    expect(next.journal.pending()).toEqual([]);
  });

  it('with a live idle session and no file is idle, and its open prompt is withdrawn', async () => {
    const { id, s } = await (async () => {
      const b = await running(provider);
      b.s.prompt();
      b.d.capture.dispose();
      return b;
    })();
    const next = daemon();
    const fresh = provider === 'codex' ? codex(originFor(id)) : claude(originFor(id));
    void s;
    next.handles.push(fresh.handle);
    if (provider === 'claude') (fresh as ReturnType<typeof claude>).host('idle');
    await next.capture.reconcile();
    expect(next.store.get(id)).toMatchObject({ workers: [{ execution: 'idle' }], decisions: [{ state: 'withdrawn' }] });
    expect(next.journal.pending()).toMatchObject([{ kind: 'turn-ended' }]);
  });
});

describe('turns in the files', () => {
  const line = (o: object) => JSON.stringify(o);
  const ts = (n: number) => new Date(1_800_000_000_000 + n).toISOString();

  it('claude: prompts, final stops, interrupts and limits; tool results and subagents are not turns', async () => {
    const user = (uuid: string, n: number, content: unknown) => line({ type: 'user', uuid, timestamp: ts(n), message: { content } });
    const reply = (uuid: string, n: number, stop: string | null, extra: object = {}) => line({ type: 'assistant', uuid, timestamp: ts(n), message: { stop_reason: stop, content: [{ type: 'text', text: 'ok' }] }, ...extra });
    const turns = claudeTurns([
      user('u1', 1, 'go'),
      reply('a1', 2, 'tool_use'),
      user('u1r', 3, [{ type: 'tool_result', tool_use_id: 't' }]),
      reply('side', 4, 'end_turn', { isSidechain: true }),
      reply('a2', 5, 'end_turn'),
      user('u2', 6, 'more'),
      user('u2i', 7, [{ type: 'text', text: '[Request interrupted by user]' }]),
      user('u3', 8, 'again'),
      reply('a3', 9, 'stop_sequence', { isApiErrorMessage: true, apiErrorStatus: 429 }),
      user('u4', 10, 'last'),
    ]);
    expect(turns.map((t) => [t.id, t.outcome])).toEqual([['u1', 'completed'], ['u2', 'interrupted'], ['u3', 'rate-limited'], ['u4', undefined]]);
    expect(await readTurnLog(path.join(root, 'absent.jsonl'), claudeTurns)).toEqual([]);
  });

  it('codex: task_started and task_complete by turn id', async () => {
    const event = (n: number, payload: object) => line({ type: 'event_msg', timestamp: ts(n), payload });
    const at = path.join(root, 'rollout.jsonl');
    fs.writeFileSync(
      at,
      [
        event(1, { type: 'task_started', turn_id: 't1' }),
        event(2, { type: 'task_complete', turn_id: 't1' }),
        event(3, { type: 'task_started', turn_id: 't2' }),
        event(4, { type: 'turn_aborted', turn_id: 't2' }),
        event(5, { type: 'task_started', turn_id: 't3' }),
        event(6, { type: 'task_complete', turn_id: 't3', error: { message: 'boom' } }),
        event(7, { type: 'task_started', turn_id: 't4' }),
      ].join('\n') + '\n',
    );
    expect((await readTurnLog(at, codexTurns)).map((t) => [t.id, t.outcome])).toEqual([['t1', 'completed'], ['t2', 'interrupted'], ['t3', 'failed'], ['t4', undefined]]);
  });

  it('an interrupted turn is not a failed one, and an error during execution alone is a failure', () => {
    const broke = { subtype: 'error_during_execution', is_error: true };
    expect(turnOutcome('claude', broke).outcome).toBe('failed');
    expect(turnOutcome('claude', { ...broke, terminal_reason: 'aborted_streaming' }).outcome).toBe('interrupted');
    expect(turnOutcome('claude', { ...broke, aw_interrupted: true }).outcome).toBe('interrupted');
    expect(turnOutcome('codex', { turn: { status: 'interrupted' } }).outcome).toBe('interrupted');
  });

  it("claude: the CLI's own commands are not turns; a custom command the model answers is", () => {
    const user = (uuid: string, n: number, content: string) => line({ type: 'user', uuid, timestamp: ts(n), message: { content } });
    const reply = (uuid: string, n: number, text: string) => line({ type: 'assistant', uuid, timestamp: ts(n), message: { stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
    const turns = claudeTurns([
      user('u1', 1, 'go'),
      reply('a1', 2, 'first reply'),
      user('c1', 3, '<command-name>/model</command-name>\n<command-message>model</command-message>'),
      user('o1', 4, '<local-command-stdout>Set model</local-command-stdout>'),
      user('b1', 5, '<bash-input>ls</bash-input>'),
      user('b2', 6, '<bash-stdout>x</bash-stdout>'),
      user('c2', 7, '<command-message>ship</command-message>\n<command-name>/ship</command-name>'),
      reply('a2', 8, 'shipped'),
    ]);
    expect(turns.map((t) => [t.id, t.reply])).toEqual([['u1', 'first reply'], ['c2', 'shipped']]);
  });
});

describe('an interrupted claude worker', () => {
  it('is idle when we interrupted it, whatever the result calls itself', async () => {
    const { d, s, worker } = await running('claude');
    await (s as ReturnType<typeof claude>).interrupt();
    s.end({ subtype: 'error_during_execution', is_error: true });
    await d.capture.settled();
    expect(worker().execution).toBe('idle');
    // The mark does not carry to the next turn.
    s.start();
    s.end({ subtype: 'error_during_execution', is_error: true });
    await d.capture.settled();
    expect(worker().execution).toBe('failed');
  });
});

describe.each(['claude', 'codex'] as const)('a %s worker that died mid-turn over a restart', (provider) => {
  it('is unknown with a reattached idle session whose file shows the turn open', async () => {
    const before = await running(provider);
    before.d.capture.dispose();
    const next = daemon({ turns: [{ id: 'turn-1', startedAt: clock - 1 }] });
    const fresh = provider === 'codex' ? codex(originFor(before.id)) : claude(originFor(before.id));
    next.handles.push(fresh.handle);
    if (provider === 'claude') (fresh as ReturnType<typeof claude>).host('idle');
    await next.capture.reconcile();
    next.work.list();
    expect(next.store.get(before.id)!.workers[0]).toMatchObject({ execution: 'running', certainty: 'unknown' });
  });

  it('is unknown, not idle, when only an old waiting row is left', async () => {
    const before = await running(provider);
    before.d.capture.dispose();
    clock += 60_000;
    const next = daemon();
    next.rows.set(`${provider}:${before.s.sessionId}`, { status: 'waiting', lastActivityAt: clock - 60_000 });
    await next.capture.reconcile();
    next.work.reconcile();
    next.work.list();
    expect(next.store.get(before.id)!.workers[0]).toMatchObject({ execution: 'running', certainty: 'unknown' });
  });
});

describe('saving and telling', () => {
  it('a subscriber that writes cannot be overwritten by what told it', () => {
    const d = daemon();
    const id = file(d, 'claude');
    let once = true;
    d.journal.onDidChange(() => {
      if (!once) return;
      once = false;
      d.work.record(id, { type: 'session-linked', workerId: 'wk-1', sessionId: 'from-subscriber' });
    });
    d.work.record(id, { type: 'execution', workerId: 'wk-1', signal: 'failed' });
    expect(once).toBe(false);
    expect(daemon().store.get(id)!.workers[0]).toMatchObject({ execution: 'failed', sessionId: 'from-subscriber' });
  });

  it('a journal that cannot be read is kept aside, never overwritten', () => {
    const at = path.join(root, 'work-events.json');
    for (const bad of ['{ not json', JSON.stringify({ 'agentWrangler.workJournal': { entries: [{ junk: true }] } })]) {
      fs.writeFileSync(at, bad);
      const logged: string[] = [];
      keepCorruptJournal(at, (l) => logged.push(l), () => bad.length);
      expect(fs.readFileSync(`${at}.corrupt-${bad.length}`, 'utf8')).toBe(bad);
      expect(fs.existsSync(at)).toBe(false);
      expect(logged).toHaveLength(1);
    }
    daemon().journal.ack([]);
    const d = daemon();
    d.work.record(file(d, 'claude'), { type: 'execution', workerId: 'wk-1', signal: 'failed' });
    keepCorruptJournal(at, () => expect.unreachable());
    expect(daemon().journal.pending()).toHaveLength(1);
  });
});

describe('the journal is bounded', () => {
  it('drops context and handled entries before anything waiting, and counts what it could not keep', () => {
    let stored: unknown;
    const journal = new WorkJournal({ get: <T>(_k: string, d: T) => (stored as T) ?? d, update: (_k, v) => void (stored = v) }, 3);
    const held = new WorkStore(new JsonStore(path.join(root, 'b.json')), () => ++clock, journal.record);
    const made = held.create({ id: 'w-1', ownerAgentId: 'agent-a', project: { kind: 'unknown' } as never, objective: 'x' });
    if ('error' in made) throw new Error(made.error);
    let n = 0;
    const apply = (body: object, actor: object = { kind: 'daemon' }) => held.apply('w-1', [{ ...body, id: `e${++n}`, workId: 'w-1', at: ++clock, actor } as never]);
    apply({ type: 'worker-added', worker: { workerId: 'wk-1', spawnKey: 'k', provider: 'claude' } });
    apply({ type: 'execution', workerId: 'wk-1', signal: 'turn-ended' });
    for (let i = 0; i < 8; i++) apply({ type: 'report', workerId: 'wk-1', summary: `r${i}` }, { kind: 'worker', workerId: 'wk-1' });
    expect(journal.list().map((e) => e.summary)).toEqual(['r5', 'r6', 'r7']);
    // Context went first; only then waiting reports, each counted.
    expect(journal.dropped).toBe(5);
    apply({ type: 'ask-raised', workerId: 'wk-1', requestId: 'req-1', ask: 'question' });
    // Three reports and a prompt all wait: over the cap, the oldest goes and is counted.
    expect(journal.pending().map((e) => e.kind)).toEqual(['report', 'report', 'ask']);
    expect(journal.dropped).toBe(6);
  });
});

describe('who may report', () => {
  it('a worker, about itself, and nothing else', () => {
    const me = workerContext('wk-1');
    expect(authorize(me, 'work.report', { kind: 'work', id: 'wk-1' })).toBe('allow');
    expect(authorize(me, 'work.report', { kind: 'work', id: 'wk-2' })).toBe('deny');
    expect(authorize(me, 'work.write', { kind: 'work', id: 'wk-1' })).toBe('deny');
    expect(authorize(me, 'view.read')).toBe('deny');
  });
});
