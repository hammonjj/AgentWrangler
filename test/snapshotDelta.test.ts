/**
 * Incremental table snapshots (#246): what the page puts back together is exactly what the
 * daemon built, a gap or a repeat never corrupts it, and the priority part goes first.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RELAY_CONNECTION_LIMITS } from '../src/app/webWorkbench';
import { ownerContext } from '../src/core/access';
import { ClientRegistry } from '../src/core/clients';
import { createBrowserConnections, type ClientSocket, type EnvelopeTransport, type SendMeta } from '../src/core/web/browserConnections';
import { SyncBook } from '../src/core/web/syncBook';
import { RelaySocket } from '../src/remote/relay/virtualSocket';
import { RELAY_BATCH_MS, type RelayItem } from '../src/shared/relay';
import { TableReceiver, TableSender, indexTable, type TableMessage } from '../src/shared/snapshotDelta';
import { FreshnessTracker } from '../src/webview/common/freshness';

type Body = Record<string, unknown>;
type Row = { key: string; status: string; title: string; extra?: string };

const row = (n: number, status = 'busy', title = `session ${n}`): Row => ({ key: `claude:${n}`, status, title });
const snapshot = (sessions: Row[], extra: Body = {}): Body => ({ type: 'snapshot', sessions, nowMs: 1, ...extra });
const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** A sender and a receiver with a wire between them. */
function pair(deferMinChars?: number) {
  const sender = new TableSender(deferMinChars);
  const receiver = new TableReceiver();
  let shown: Body | undefined;
  const send = (body: Body): TableMessage[] => wire(sender.next(body, indexTable(body)));
  const take = (m: TableMessage) => {
    const r = receiver.receive(m.body as { type?: unknown }, m.seq);
    if (r.kind === 'table') shown = r.body;
    return r;
  };
  return { sender, receiver, send, take, push: (body: Body) => send(body).map(take), shown: () => shown };
}

const exact = (got: unknown, want: Body) => expect(wire(got)).toEqual(wire(want));

describe('deltas reproduce the table exactly', () => {
  it('through changes, deletion, reorder, insertion and removed fields and sections', () => {
    const p = pair();
    const steps: Body[] = [
      snapshot([row(1), row(2), row(3)], { agents: [{ id: 'a', name: 'Lead' }], usage: { pct: 1 } }),
      snapshot([row(1), { ...row(2, 'blocked'), extra: 'ask' }, row(3)], { agents: [{ id: 'a', name: 'Lead' }], usage: { pct: 2 } }),
      snapshot([row(3), row(1), row(2)], { agents: [{ id: 'a', name: 'Lead' }], usage: { pct: 2 } }),
      snapshot([row(3), row(2)], { agents: [] }),
      snapshot([row(4), row(2), row(5, 'ended')], { agents: [{ id: 'b', name: 'PO' }], projects: [{ dir: '/Users/test/proj', name: 'proj' }] }),
      snapshot([], { scanning: true }),
      snapshot([row(9)]),
    ];
    for (const step of steps) {
      p.push(step);
      exact(p.shown(), step);
    }
  });

  it('and through many random ones', () => {
    let a = 246;
    const random = (n: number) => {
      a = (a * 1103515245 + 12345) % 2147483648;
      return Math.floor((a / 2147483648) * n);
    };
    for (const deferMin of [undefined, 1]) {
      const p = pair(deferMin);
      let rows = Array.from({ length: 12 }, (_, i) => row(i));
      let next = 100;
      for (let i = 0; i < 300; i++) {
        const at = random(rows.length || 1);
        switch (random(6)) {
          case 0: rows.splice(at, 1); break;
          case 1: rows.splice(at, 0, row(next++, ['busy', 'ended', 'blocked'][random(3)])); break;
          case 2: rows.reverse(); break;
          case 3: if (rows[at]) rows[at] = { ...rows[at], status: rows[at].status === 'ended' ? 'busy' : 'ended' }; break;
          case 4: if (rows[at]) rows[at] = { ...rows[at], extra: random(2) ? `x${i}` : undefined }; break;
          default: rows = [...rows.slice(3), ...rows.slice(0, 3)];
        }
        const body = snapshot(rows.map((r) => ({ ...r })), random(3) ? { usage: { pct: random(5) } } : {});
        for (const r of p.push(body)) expect(r.kind).toBe('table');
        exact(p.shown(), body);
      }
    }
  });

  it('sends only what changed', () => {
    const p = pair();
    const rows = Array.from({ length: 50 }, (_, i) => row(i, 'busy', 'x'.repeat(200)));
    p.push(snapshot(rows));
    const [m] = p.send(snapshot(rows.map((r, i) => (i === 7 ? { ...r, status: 'blocked' } : r))));
    expect(JSON.stringify(m.body).length).toBeLessThan(150);
  });

  it('sends a list whole when its ids cannot be told apart', () => {
    const p = pair();
    p.push(snapshot([row(1)]));
    const twice = snapshot([row(1), row(1)]);
    p.push(twice);
    exact(p.shown(), twice);
  });
});

describe('a gap, a repeat, a new connection', () => {
  const three = [snapshot([row(1)]), snapshot([row(1), row(2)]), snapshot([row(2)])];

  it('ignores a repeated delta', () => {
    const p = pair();
    p.push(three[0]);
    const [m] = p.send(three[1]);
    expect(p.take(m).kind).toBe('table');
    expect(p.take(m).kind).toBe('repeat');
    exact(p.shown(), three[1]);
    p.push(three[2]);
    exact(p.shown(), three[2]);
  });

  it('asks once for the whole table when one went missing, and recovers from it', () => {
    const p = pair();
    p.push(three[0]);
    p.send(three[1]); // lost
    const [after] = p.send(three[2]);
    expect(p.take(after).kind).toBe('resync');
    const [later] = p.send(three[1]);
    expect(p.take(later).kind).toBe('repeat');
    exact(p.shown(), three[0]);
    p.sender.reset();
    p.push(three[2]);
    exact(p.shown(), three[2]);
    p.push(three[1]);
    exact(p.shown(), three[1]);
  });

  it('asks when a delta does not fit what is held', () => {
    const p = pair();
    p.push(three[0]);
    const r = p.receiver.receive({ type: 'snapshotDelta', lists: { sessions: { patch: [['claude:404', {}]] } } } as never, 2);
    expect(r.kind).toBe('resync');
  });

  it('builds nothing on an earlier connection: after a restart a delta before a whole table asks', () => {
    const p = pair();
    p.push(three[0]);
    p.receiver.connected();
    const daemon = new TableSender();
    daemon.next(three[1], indexTable(three[1]));
    const [delta] = daemon.next(three[2], indexTable(three[2]));
    expect(p.receiver.receive(wire(delta.body) as { type?: unknown }, delta.seq).kind).toBe('resync');
    exact(p.shown(), three[0]);
  });
});

describe('the priority part first', () => {
  const live = [row(1, 'blocked'), row(2)];
  const ended = Array.from({ length: 40 }, (_, i) => row(10 + i, 'ended', 'y'.repeat(300)));
  const full = (rows: Row[] = [...live, ...ended]) =>
    snapshot(rows, { workspaces: [{ id: 'p', label: 'proj' }], agents: [{ id: 'a', memory: 'm'.repeat(2000) }], jobs: [], launcher: { models: [] } });

  it('splits a new connection into attention and projects, then everything', () => {
    const p = pair();
    const [first, rest] = p.send(full());
    expect(first.part).toBe('first');
    expect(rest.part).toBe('rest');
    expect(first.body).toMatchObject({ type: 'snapshot', partial: true, workspaces: [{ id: 'p' }] });
    expect((first.body as Body).sessions).toEqual(live);
    for (const heavy of ['agents', 'jobs', 'launcher']) expect(first.body).not.toHaveProperty(heavy);
    expect(p.take(first)).toMatchObject({ partial: true, incomplete: true });
    expect(p.take(rest)).toMatchObject({ partial: false, incomplete: false });
    exact(p.shown(), full());
  });

  it('on reconnect keeps what was on screen until the rest arrives, then is exact', () => {
    const p = pair();
    p.push(full());
    p.receiver.connected();
    p.sender.reset();
    // While away: a live row ended, an ended one and the usage-like sections went.
    const now = snapshot([row(2), row(1, 'ended'), ...ended.slice(1)], { workspaces: [{ id: 'q' }], agents: [{ id: 'a', memory: 'n'.repeat(9000) }] });
    const [first, rest] = p.send(now);
    expect(p.take(first)).toMatchObject({ partial: true, incomplete: false });
    const shown = p.shown()!;
    expect(shown.workspaces).toEqual([{ id: 'q' }]);
    expect(shown.jobs).toEqual([]);
    expect((shown.sessions as Row[]).map((r) => r.key)).toEqual(['claude:2', ...ended.map((r) => r.key)]);
    p.take(rest);
    exact(p.shown(), now);
  });

  it('puts a change to a live row ahead of a large change elsewhere', () => {
    const p = pair();
    p.push(full());
    const next = full([row(1, 'busy'), live[1], ...ended.map((r) => ({ ...r, title: 'z'.repeat(300) }))]);
    const [first, rest] = p.send(next);
    expect(first.part).toBe('first');
    expect(JSON.stringify(first.body).length).toBeLessThan(200);
    expect(p.take(first)).toMatchObject({ partial: true, incomplete: false });
    expect((p.shown()!.sessions as Row[])[0].status).toBe('busy');
    p.take(rest);
    exact(p.shown(), next);
  });

  it('sends one message when only the rest changed', () => {
    const p = pair();
    p.push(full());
    const out = p.send(full([...live, ...ended.map((r) => ({ ...r, title: 'z'.repeat(300) }))]));
    expect(out.map((m) => m.part)).toEqual(['rest']);
  });
});

describe('over a connection', () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  const ended = Array.from({ length: 40 }, (_, i) => row(10 + i, 'ended', 'y'.repeat(300)));
  const msg = (rows: Row[]) => ({ pane: 'dashboard', body: snapshot(rows) });

  function connect(socket: ClientSocket, sync = new SyncBook('e1')) {
    let transport!: EnvelopeTransport;
    const conns = createBrowserConnections({
      clients: new ClientRegistry({ log: () => undefined }),
      log: () => undefined,
      build: () => 'b1',
      isMutating: () => false,
      sync,
      limits: { ...RELAY_CONNECTION_LIMITS, pingIntervalMs: 0 },
      createPanes: (t) => {
        transport = t;
        return { dashboard: { dispose() {} }, conversation: { dispose() {} } as never };
      },
    });
    conns.attach(socket, ownerContext('browser', { deviceId: 'd', deviceScope: 'relay' }));
    return transport;
  }

  type Sent = { pane: string; rev?: number; seq?: number; body: { type: string; partial?: boolean; sessions?: Row[] } };

  function plain() {
    const listeners: ((d: Buffer, bin: boolean) => void)[] = [];
    const out: { line: Sent; meta: SendMeta }[] = [];
    const socket = {
      OPEN: 1,
      readyState: 1,
      bufferedAmount: 0,
      send: () => undefined,
      sendWith: (line: string, meta: SendMeta) => void out.push({ line: JSON.parse(line) as Sent, meta }),
      ping() {},
      close() {},
      terminate() {},
      on(event: string, l: unknown) {
        if (event === 'message') listeners.push(l as (d: Buffer, bin: boolean) => void);
        return this;
      },
    } as unknown as ClientSocket;
    const say = (m: unknown) => listeners.forEach((l) => l(Buffer.from(JSON.stringify(m)), false));
    const tables = () => out.filter((o) => o.line.pane === 'dashboard');
    return { socket, say, tables };
  }

  it('stamps both parts with the table revision, and lets the second yield', async () => {
    const t = plain();
    const transport = connect(t.socket);
    await transport.postMessage(msg([row(1), ...ended]));
    expect(t.tables().map((o) => [o.line.seq, o.line.rev, o.meta.lane])).toEqual([
      [1, 1, 'interactive'],
      [2, 1, 'bulk'],
    ]);
  });

  it('a slow client is owed one delta to the latest state, not the ones in between', async () => {
    const t = plain();
    const transport = connect(t.socket);
    await transport.postMessage(msg([row(1)]));
    for (let i = 0; i < 20; i++) await transport.postMessage(msg([row(1, 'busy', `turn ${i}`), row(2)]));
    await vi.advanceTimersByTimeAsync(RELAY_CONNECTION_LIMITS.snapshotIntervalMs!);
    expect(t.tables()).toHaveLength(2);
    const receiver = new TableReceiver();
    const results = t.tables().map((o) => receiver.receive(o.line.body, o.line.seq));
    expect(results.at(-1)).toMatchObject({ kind: 'table', body: { sessions: [row(1, 'busy', 'turn 19'), row(2)] } });
  });

  it('sends the whole table when the page asks', async () => {
    const t = plain();
    const transport = connect(t.socket);
    await transport.postMessage(msg([row(1)]));
    t.say({ pane: 'shell', body: { type: 'resync' } });
    await vi.advanceTimersByTimeAsync(RELAY_CONNECTION_LIMITS.snapshotIntervalMs!);
    expect(t.tables().map((o) => o.line.body.type)).toEqual(['snapshot', 'snapshot']);
    expect(t.tables()[1].line.seq).toBe(2);
  });

  it('over the relay the priority part passes a conversation already queued', async () => {
    const batches: RelayItem[][] = [];
    const relay = new RelaySocket({ batchMs: RELAY_BATCH_MS, send: async (items) => void batches.push(items), onEnd: () => undefined });
    const transport = connect(relay);
    await vi.advanceTimersByTimeAsync(1_000);
    batches.length = 0;
    await transport.postMessage({ pane: 'conversation', body: { type: 'init', blocks: ['c'.repeat(250_000)] } });
    await transport.postMessage(msg([row(1), ...ended]));
    await vi.advanceTimersByTimeAsync(1_000);
    const order = batches.flatMap((b, i) =>
      b.flatMap((item) => {
        if (item.k !== 'data') return [];
        const e = JSON.parse(item.line) as Sent;
        return [`${i}:${e.pane}:${e.body.type}${e.body.partial ? ':first' : ''}`];
      }),
    );
    expect(order).toEqual(['0:dashboard:snapshot:first', '1:conversation:init', '2:dashboard:snapshotDelta']);
  });
});

describe('freshness of the two parts', () => {
  function page() {
    const later: (() => void)[] = [];
    const tracker: FreshnessTracker = new FreshnessTracker({
      wall: () => 1_000,
      later: (run) => void later.push(run),
      newCid: () => 'c1',
      probe: (cid) => tracker.probeSent(cid),
      changed: () => undefined,
      ttlMs: 30_000,
      returnProbeMs: 1_500,
      reconnect: () => undefined,
    });
    tracker.connected('e1');
    tracker.surface(true, false);
    return tracker;
  }

  it('the whole table is not Live, nor its ended rows actionable, on the priority part alone', () => {
    const t = page();
    t.priority(3);
    expect(t.current('priority')).toBe(true);
    expect(t.current('sessions')).toBe(false);
    expect(t.view().state).not.toBe('live');
    t.snapshot(3);
    expect(t.current('sessions')).toBe(true);
    expect(t.view().state).toBe('live');
  });

  it('the project view is Live on the priority part', () => {
    const t = page();
    t.tableView(true);
    expect(t.view().state).not.toBe('live');
    t.priority(3);
    expect(t.view().state).toBe('live');
    t.tableView(false);
    expect(t.view().state).not.toBe('live');
  });

  it('a missed delta stops the table reading Live until the whole one arrives', () => {
    const t = page();
    t.snapshot(1);
    t.tableMissed();
    expect(t.view().state).not.toBe('live');
    t.snapshot(2);
    expect(t.view().state).toBe('live');
  });

  it('a partial scan confirms neither', () => {
    const t = page();
    t.priority(3, true);
    expect(t.current('priority')).toBe(false);
  });

  it('a receipt that overtakes the rest leaves the whole table unconfirmed until it lands', () => {
    const t = page();
    t.snapshot(1);
    t.request();
    t.priority(2);
    t.receipt({ cid: 'c1', epoch: 'e1', rev: 2, pending: false });
    expect(t.current('priority')).toBe(true);
    expect(t.current('sessions')).toBe(false);
    t.snapshot(2);
    expect(t.current('sessions')).toBe(true);
  });
});
