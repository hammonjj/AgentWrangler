/**
 * What table messages cost (#246): a SYNTHETIC fleet (`snapshotFleet.ts`) pushed through the real
 * connection layer (`createBrowserConnections`, coalescing off), counting what reaches the socket.
 * Byte counts are exact for the synthetic data; times are this machine's, not a phone's.
 */
import { performance } from 'node:perf_hooks';
import { deflateSync } from 'node:zlib';
import { ownerContext } from '../../src/core/access';
import { ClientRegistry } from '../../src/core/clients';
import { createBrowserConnections, type ClientSocket, type EnvelopeTransport } from '../../src/core/web/browserConnections';
import { SyncBook } from '../../src/core/web/syncBook';
import { percentile } from '../../src/shared/trace';
import { snapshotFleet, type Fleet, type Snapshot } from './snapshotFleet';

export type Change = 'connect' | 'activity' | 'status' | 'usage' | 'agentTurn' | 'jobRan';
export const CHANGES: Change[] = ['connect', 'activity', 'status', 'usage', 'agentTurn', 'jobRan'];

export interface Cost {
  fleet: Fleet['name'];
  change: Change;
  messages: number;
  /** JSON characters on the wire, and deflated (level 6, each message on its own). */
  raw: number;
  deflated: number;
  /** The first message: what the page can act on soonest. */
  firstDeflated: number;
  /** The daemon's time from the pane's post to the last socket write. */
  daemonMs: { p50: number; p95: number };
  /** Parsing what arrived (and, with deltas, putting the table back together). */
  clientMs: { p50: number; p95: number };
}

type Apply = (envelope: { body: { type?: string }; seq?: number }) => void;

/** The page's own reassembly, when this checkout has one, so the same file measures the code before it. */
async function receiver(): Promise<() => Apply> {
  const path = '../../src/shared/snapshotDelta';
  const mod = (await import(/* @vite-ignore */ path).catch(() => undefined)) as typeof import('../../src/shared/snapshotDelta') | undefined;
  return () => {
    const table = mod ? new mod.TableReceiver() : undefined;
    return (e) => void table?.receive(e.body, e.seq);
  };
}

function mutate(snapshot: Snapshot, change: Change, n: number): Snapshot {
  const next = structuredClone(snapshot);
  const row = next.sessions[n % 3] as unknown as Record<string, unknown>;
  next.nowMs += n * 1000;
  switch (change) {
    case 'activity':
      row.lastActivityAt = next.nowMs;
      break;
    case 'status':
      row.status = row.status === 'blocked' ? 'busy' : 'blocked';
      row.lastActivityAt = next.nowMs;
      break;
    case 'usage':
      (next.usage!.last as unknown as { fetchedAt: number }).fetchedAt = next.nowMs;
      break;
    case 'agentTurn': {
      // A working agent: its row and its card in the Agents view move together.
      row.lastActivityAt = next.nowMs;
      (next.agents![0] as { lastActivityAt: number }).lastActivityAt = next.nowMs;
      break;
    }
    case 'jobRan':
      next.jobs![0].history = [{ ...next.jobs![0].history[0], id: `run-${n}`, at: next.nowMs }, ...next.jobs![0].history.slice(0, -1)];
      break;
    case 'connect':
      break;
  }
  return next;
}

export async function measureFleet(fleet: Fleet, change: Change, runs = 60): Promise<Cost> {
  const makeApply = await receiver();
  const sent: string[] = [];
  let transport!: EnvelopeTransport;
  const conns = createBrowserConnections({
    clients: new ClientRegistry({ log: () => undefined }),
    log: () => undefined,
    build: () => 'b1',
    isMutating: () => false,
    sync: new SyncBook('bench'),
    limits: { pingIntervalMs: 0, snapshotIntervalMs: 0, hiddenSnapshotIntervalMs: 0, maxBufferedBytes: Number.MAX_SAFE_INTEGER },
    createPanes: (t) => {
      transport = t;
      return { dashboard: { dispose() {} }, conversation: { dispose() {} } as never };
    },
  });
  const listeners: ((data: Buffer, isBinary: boolean) => void)[] = [];
  const socket = {
    OPEN: 1,
    readyState: 1,
    bufferedAmount: 0,
    send: (line: string) => void sent.push(line),
    ping() {},
    close() {},
    terminate() {},
    on: (event: string, listener: never) => void (event === 'message' && listeners.push(listener)),
  } as unknown as ClientSocket;
  const daemon: number[] = [];
  const client: number[] = [];
  let first: string[] = [];
  const base = snapshotFleet(fleet);
  let apply = makeApply();

  const post = async (body: Snapshot): Promise<string[]> => {
    sent.length = 0;
    const started = performance.now();
    await transport.postMessage({ pane: 'dashboard', body });
    daemon.push(performance.now() - started);
    const lines = sent.filter((l) => l.startsWith('{"pane":"dashboard"'));
    const received = performance.now();
    for (const line of lines) apply(JSON.parse(line) as Parameters<Apply>[0]);
    client.push(performance.now() - received);
    return lines;
  };

  conns.attach(socket, ownerContext('browser', { deviceId: 'd', deviceScope: 'lan' }));
  let held = base;
  if (change !== 'connect') await post(base);
  daemon.length = client.length = 0;
  for (let i = 1; i <= runs; i++) {
    if (change === 'connect') {
      // A page with nothing: `ready`, as a new tab says.
      listeners.forEach((l) => l(Buffer.from('{"pane":"dashboard","body":{"type":"ready"}}'), false));
      apply = makeApply();
    } else held = mutate(held, change, i);
    const lines = await post(held);
    if (i === 1) first = lines;
  }
  conns.dispose();
  const bytes = (l: string) => deflateSync(Buffer.from(l)).length;
  const pct = (v: number[]) => ({ p50: percentile(v, 0.5) ?? 0, p95: percentile(v, 0.95) ?? 0 });
  return {
    fleet: fleet.name,
    change,
    messages: first.length,
    raw: first.reduce((n, l) => n + l.length, 0),
    deflated: first.reduce((n, l) => n + bytes(l), 0),
    firstDeflated: first[0] ? bytes(first[0]) : 0,
    daemonMs: pct(daemon),
    clientMs: pct(client),
  };
}
