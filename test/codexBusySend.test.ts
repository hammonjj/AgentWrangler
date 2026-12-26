import { describe, expect, it } from 'vitest';
import { Emitter } from '../src/core/events';
import { CodexRunner } from '../src/codex/runner';

/** The queue as app-server 0.169 behaves, as far as the runner sees it (#258). */
class FakeServer {
  notifications = new Emitter<any>();
  requests = new Emitter<any>();
  calls: { method: string; params: any }[] = [];
  queue: any[] = [];
  fail: Record<string, string> = {};
  onNotification = this.notifications.event;
  onRequest = this.requests.event;
  turns = 0;
  async request(method: string, params: any): Promise<any> {
    this.calls.push({ method, params });
    if (this.fail[method]) throw new Error(this.fail[method]);
    if (method === 'turn/start') return { turn: { id: `turn-${++this.turns}` } };
    if (method === 'thread/queue/add') this.queue.push(params);
    if (method === 'thread/queue/list') return { data: [...this.queue] };
    return {};
  }
  respond(): void {}
  notify(method: string, params: any = {}): void {
    this.notifications.fire({ method, params: { threadId: 'thread-1', ...params } });
  }
  of(method: string) {
    return this.calls.filter((c) => c.method === method).map((c) => c.params);
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

function setup() {
  const server = new FakeServer();
  const runner = new CodexRunner(server as any, 'thread-1', '/Users/test/proj');
  const users = () => runner.blocks.flatMap((b) => (b.kind === 'user' ? [b.text] : []));
  return { server, runner, users };
}

describe('CodexRunner send while busy', () => {
  it('has Codex hold it, and shows it as sent only when its turn takes it up', async () => {
    const { server, runner, users } = setup();
    await runner.send('first');
    expect(await runner.send('second', [], { clientMessageId: 'mine' })).toBe('applied');

    expect(server.of('turn/start')).toHaveLength(1);
    expect(server.of('thread/queue/add')).toMatchObject([{ threadId: 'thread-1', clientUserMessageId: 'mine' }]);
    expect(runner.composer.queued).toBe(1);
    expect(users()).toEqual(['first']);
    expect(runner.blocks.at(-1)).toMatchObject({ kind: 'note', text: 'Queued in Codex, not sent yet: second' });

    server.notify('turn/completed', { turn: { id: 'turn-1', status: 'completed' } });
    server.queue = [];
    server.notify('thread/queue/changed');
    server.notify('turn/started', { turn: { id: 'turn-2' } });
    const item = { id: 'i', type: 'userMessage', clientId: 'mine', content: [{ type: 'text', text: 'second' }] };
    server.notify('item/started', { item });
    server.notify('item/started', { item });
    await tick();
    expect(users()).toEqual(['first', 'second']);
    expect(runner.composer.queued).toBe(0);
  });

  it('does not repeat its own turn/start message when the item comes back', async () => {
    const { server, runner, users } = setup();
    await runner.send('first', [], { clientMessageId: 'mine' });
    server.notify('item/started', { item: { id: 'i', type: 'userMessage', clientId: 'mine', content: [] } });
    expect(users()).toEqual(['first']);
  });

  it('holds the second of two sends made at once, so neither steers', async () => {
    const { server, runner } = setup();
    await Promise.all([runner.send('one'), runner.send('two')]);
    expect(server.of('turn/start')).toHaveLength(1);
    expect(server.of('thread/queue/add')).toHaveLength(1);
  });

  it('keeps order after an interrupt: the next send joins the held queue and starts it', async () => {
    const { server, runner } = setup();
    await runner.send('first');
    await runner.send('held');
    server.notify('turn/completed', { turn: { id: 'turn-1', status: 'interrupted' } });
    expect(runner.blocks.at(-1)).toMatchObject({ kind: 'note', tone: 'warn' });

    await runner.send('third');
    expect(server.of('turn/start')).toHaveLength(1);
    expect(server.of('thread/queue/add')).toHaveLength(2);
    expect(server.of('thread/queue/start')).toHaveLength(1);
  });

  it('refuses visibly when Codex will not hold it', async () => {
    const { server, runner, users } = setup();
    await runner.send('first');
    server.fail['thread/queue/add'] = 'unknown method';
    await expect(runner.send('second')).rejects.toThrow(/draft is preserved/);
    expect(users()).toEqual(['first']);
    expect(runner.composer.queued).toBe(0);
  });
});

describe('CodexRunner rejected turn/start', () => {
  it('shows nothing as sent, stays idle, and takes the next send', async () => {
    const { server, runner, users } = setup();
    server.fail['turn/start'] = 'thread not found';
    await expect(runner.send('hello')).rejects.toThrow(/thread not found.*draft is preserved/);
    expect(users()).toEqual([]);
    expect(runner.composer.busy).toBe(false);
    expect(runner.session.turnStartedAt).toBeUndefined();

    delete server.fail['turn/start'];
    await runner.send('again');
    expect(users()).toEqual(['again']);
  });

  it('holds it when the running turn cannot be steered', async () => {
    const { server, runner, users } = setup();
    server.fail['turn/start'] = 'failed to submit turn input: ActiveTurnNotSteerable { turn_kind: Compact }';
    expect(await runner.send('hello')).toBe('applied');
    expect(server.of('thread/queue/add')).toHaveLength(1);
    expect(users()).toEqual([]);
  });

  it('is not left busy by a turn that ended before the reply was handled', async () => {
    const { server, runner } = setup();
    const request = server.request.bind(server);
    server.request = async (method, params) => {
      const result = await request(method, params);
      if (method === 'turn/start') server.notify('turn/completed', { turn: { id: result.turn.id, status: 'failed' } });
      return result;
    };
    await runner.send('hello');
    expect(runner.composer.busy).toBe(false);
  });
});
