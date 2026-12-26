/**
 * SIMULATED cold-start and resume scenarios (#239). Not measurements of any device.
 *
 * Real code: `createBrowserConnections` (probe reply, table revision, snapshot coalescing),
 * `RelaySocket`, `ResumeRecorder`, the page's `ResumeTrace`, the summariser, and the relay's
 * connection limits and probe rule, and the page's `FreshnessTracker` (#244). Modelled: the network, the page load, the loader's connect
 * steps, the phone freezing and waking, decode, render and the daemon's table build (constants
 * below). The webshim's and loader's event handling is restated here, not executed.
 */
import { vi } from 'vitest';
import { ownerContext } from '../../src/core/access';
import { ClientRegistry } from '../../src/core/clients';
import { createBrowserConnections, type ClientSocket } from '../../src/core/web/browserConnections';
import { ResumeRecorder, type ResumeRecord } from '../../src/core/web/resumeRecorder';
import { noteSnapshotBuild } from '../../src/core/web/snapshotTiming';
import { RELAY_CONNECTION_LIMITS } from '../../src/app/webWorkbench';
import { RelaySocket } from '../../src/remote/relay/virtualSocket';
import { RELAY_BATCH_MS, RELAY_RESUME_PROBE_MS, shouldProbeOnResume } from '../../src/shared/relay';
import { TableReceiver } from '../../src/shared/snapshotDelta';
import { FreshnessTracker, type Receipt } from '../../src/webview/common/freshness';
import { ResumeTrace } from '../../src/webview/common/resumeTrace';
import { PROFILES, sealedBytes, type NetProfile } from './relaySim';

const BUILD_MS = 30;
const RENDER_MS = 16;
const DECODE_MS_PER_KB = 0.35;
/** Navigation start to the workbench's scripts running, LAN page or Netlify loader. */
const PAGE_LOAD_MS = 250;
/** The loader reading its stored session and device key. */
const SESSION_MS = 40;
/** How long after waking the page hears that a LAN socket was closed. */
const CLOSE_EVENT_MS = 20;
const ROWS = 20;
const START = 1_700_000_000_000;

export type Shape =
  | 'cold'
  /** Back after `awayMs`; the socket is alive. */
  | 'healthy'
  | 'healthy-changed'
  /** The daemon dropped the tab while it slept; the tab has not heard. */
  | 'dead-link'
  /** LAN: the socket died, and the page hears so only on waking. */
  | 'socket-closed';

export interface ResumeScenarioSpec {
  transport: 'lan' | 'relay';
  profile: NetProfile;
  shape: Shape;
  awayMs: number;
}

export function resumeMatrix(): ResumeScenarioSpec[] {
  const out: ResumeScenarioSpec[] = [];
  const lan = { transport: 'lan' as const, profile: PROFILES.lan };
  out.push({ ...lan, shape: 'cold', awayMs: 0 });
  out.push({ ...lan, shape: 'healthy', awayMs: 10_000 });
  out.push({ ...lan, shape: 'healthy-changed', awayMs: 60_000 });
  out.push({ ...lan, shape: 'socket-closed', awayMs: 300_000 });
  out.push({ ...lan, shape: 'dead-link', awayMs: 10_000 });
  out.push({ ...lan, shape: 'dead-link', awayMs: 300_000 });
  for (const profile of [PROFILES.relayGood, PROFILES.relayPoor]) {
    const relay = { transport: 'relay' as const, profile };
    out.push({ ...relay, shape: 'cold', awayMs: 0 });
    out.push({ ...relay, shape: 'healthy', awayMs: 10_000 });
    out.push({ ...relay, shape: 'healthy-changed', awayMs: 60_000 });
    out.push({ ...relay, shape: 'dead-link', awayMs: 10_000 });
    out.push({ ...relay, shape: 'dead-link', awayMs: 300_000 });
  }
  return out;
}

/** One trace of one scenario, in virtual time. Loss is not modelled here. */
export async function runResume(spec: ResumeScenarioSpec, seed: number): Promise<ResumeRecord> {
  vi.useFakeTimers({ now: START });
  try {
    return await run(spec, seed);
  } finally {
    vi.useRealTimers();
  }
}

async function run(spec: ResumeScenarioSpec, seed: number): Promise<ResumeRecord> {
  let a = seed >>> 0;
  const random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const lan = spec.transport === 'lan';
  const p = spec.profile;
  /** Page to daemon, or back, one way. */
  const oneWay = () => Math.max(0.1, (lan ? p.toSupabaseMs : 2 * p.toSupabaseMs) + (random() * 2 - 1) * p.jitterMs);
  const after = (ms: number, run: () => void) => void setTimeout(run, ms);

  const records: ResumeRecord[] = [];
  const recorder = new ResumeRecorder({ write: (r) => records.push(r), log: () => undefined });

  // ---- the daemon ----
  let version = 0;
  let publish: () => void = () => undefined;
  const conns = createBrowserConnections({
    clients: new ClientRegistry({ log: () => undefined }),
    log: () => undefined,
    build: () => 'b1',
    isMutating: () => false,
    resume: recorder,
    limits: lan ? { pingIntervalMs: 0 } : { ...RELAY_CONNECTION_LIMITS, pingIntervalMs: 0 },
    createPanes: (transport) => {
      publish = () =>
        after(BUILD_MS, () => {
          const body = { type: 'snapshot', sessions: Array.from({ length: ROWS }, (_, i) => ({ key: `claude:s${i}`, version })), nowMs: Date.now() };
          noteSnapshotBuild(body, BUILD_MS);
          void transport.postMessage({ pane: 'dashboard', body });
        });
      transport.onDidReceiveMessage((m) => {
        if ((m as { body?: { type?: string } }).body?.type === 'ready') publish();
      });
      return { dashboard: { dispose() {} }, conversation: { dispose() {} } as never };
    },
  });

  // ---- the page ----
  let pageStart = Date.now();
  let live = false;
  let socket: { toDaemon(line: string): void; die(): void } | undefined;
  let lastHeard = Date.now();
  const table = new TableReceiver();
  const trace = new ResumeTrace({
    now: () => Date.now() - pageStart,
    wall: () => Date.now(),
    afterPaint: (run) => after(RENDER_MS, run),
    later: (run, ms) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
    probe: (cid) => {
      sendProbe(cid, false);
      return live;
    },
    report: (report) => {
      // As the webshim does: only a fresh one goes at once; the rest are kept for a later link.
      if (report.outcome !== 'fresh') return void recorder.complete(spec.transport, report);
      socket?.toDaemon(JSON.stringify({ pane: 'shell', body: { type: 'resumeReport', report } }));
    },
    surface: () => 'table',
    form: () => 'phone',
    standalone: () => true,
    random,
  });

  const sendProbe = (cid: string, quiet: boolean) => {
    if (!live) return;
    socket?.toDaemon(JSON.stringify({ pane: 'shell', body: { type: 'freshnessProbe', cid, ...(quiet ? { quiet } : {}) } }));
    freshness.probeSent(cid);
  };
  let probes = 0;
  /** The page's freshness tracker, as the webshim wires it (#244). */
  const freshness: FreshnessTracker = new FreshnessTracker({
    wall: () => Date.now(),
    later: (run, ms) => after(ms, run),
    newCid: () => `freshness-${seed}-${probes++}`,
    probe: (cid) => sendProbe(cid, true),
    changed: () => undefined,
    ttlMs: lan ? 30_000 : 90_000,
    returnProbeMs: lan ? 1_500 : 2_000,
    reconnect: () => {
      socket?.die();
      socket = undefined;
      drop(0);
    },
  });
  /** Set once `connect` exists: the socket is gone, try again after `delay`. */
  let drop: (delay: number) => void = () => undefined;

  const mark = (name: 'relay.session' | 'relay.joined' | 'relay.connectSent' | 'relay.open' | 'assets.cached' | 'probe.sent' | 'probe.dead') =>
    trace.external({ name, at: Date.now() - pageStart });

  const pageReceives = (line: string) => {
    lastHeard = Date.now();
    freshness.frame();
    let envelope = JSON.parse(line) as { pane?: string; rev?: number; seq?: number; body?: { type?: string; partial?: boolean; cid?: string; rev?: number; pending?: boolean; epoch?: string } };
    // The table is put back together first, as the web shim does (#246).
    if (envelope.pane === 'dashboard' && (envelope.body?.type === 'snapshot' || envelope.body?.type === 'snapshotDelta')) {
      const r = table.receive(envelope.body, envelope.seq);
      if (r.kind !== 'table') return;
      envelope = { ...envelope, body: { ...r.body, type: 'snapshot' } };
      if (r.partial) return void freshness.priority(envelope.rev);
      freshness.snapshot(envelope.rev);
    }
    if (envelope.pane === 'shell' && envelope.body?.type === 'hello') {
      live = true;
      table.connected();
      freshness.connected(envelope.body.epoch);
      trace.live();
      socket?.toDaemon(JSON.stringify({ pane: 'dashboard', commandId: `r${Date.now()}`, body: { type: 'ready' } }));
      // Over the relay the workbench's scripts only run once the loader is connected.
      if (!lan) {
        if (spec.shape === 'cold') mark('assets.cached');
        trace.shellReady();
      }
      return;
    }
    if (envelope.pane === 'shell' && envelope.body?.type === 'freshness') {
      trace.freshness(envelope.body.cid!, envelope.body.rev!, envelope.body.pending!);
      return freshness.receipt(envelope.body as unknown as Receipt);
    }
    trace.received(envelope);
  };

  const attach = () => {
    let dead = false;
    let daemonSide: ClientSocket;
    let deliver: (line: string) => void;
    if (lan) {
      let onMessage: (d: Buffer, bin: boolean) => void = () => undefined;
      daemonSide = {
        OPEN: 1,
        readyState: 1,
        bufferedAmount: 0,
        send: (line: string) => after(oneWay(), () => !dead && pageReceives(line)),
        ping() {},
        close() {},
        terminate() {},
        on: (event: string, l: unknown) => {
          if (event === 'message') onMessage = l as typeof onMessage;
          return daemonSide;
        },
      } as unknown as ClientSocket;
      deliver = (line) => onMessage(Buffer.from(line), false);
    } else {
      const relay = new RelaySocket({
        batchMs: RELAY_BATCH_MS,
        send: async (items, traced) => {
          const started = Date.now();
          const sealed = sealedBytes(items);
          await new Promise((r) => setTimeout(r, oneWay() * sealed.parts));
          for (const t of traced) {
            recorder.relayBatch(t.cid, { items: items.length, queueDepth: t.queueDepth, behindBatch: t.behindBatch, queuedMs: t.queuedMs, sealMs: 0, sendMs: Date.now() - started, parts: sealed.parts, bytes: sealed.bytes });
          }
          const decode = (sealed.bytes / 1024) * DECODE_MS_PER_KB;
          if (!dead) for (const i of items) if (i.k === 'data') after(decode, () => pageReceives(i.line));
        },
        onEnd: () => undefined,
      });
      daemonSide = relay;
      deliver = (line) => relay.receive([{ k: 'data', line }]);
    }
    socket = {
      toDaemon: (line) => after(oneWay(), () => !dead && deliver(line)),
      die: () => void (dead = true),
    };
    conns.attach(daemonSide, ownerContext('browser', { deviceId: 'dev', deviceScope: lan ? 'lan' : 'relay' }));
  };

  /** The steps before the daemon hears of the tab, then the socket. */
  const connect = () => {
    trace.socketStart();
    if (lan) {
      // TCP, TLS and the upgrade: two round trips.
      after(oneWay() + oneWay() + oneWay() + oneWay(), () => {
        trace.socketOpen();
        attach();
      });
      return;
    }
    const supabaseRoundTrip = () => 2 * p.toSupabaseMs + random() * p.jitterMs;
    after(supabaseRoundTrip(), () => {
      mark('relay.joined');
      after(supabaseRoundTrip(), () => {
        mark('relay.connectSent');
        // The daemon joins the tab's channel, then sends `open` and `hello`.
        after(supabaseRoundTrip(), () => {
          attach();
          after(oneWay(), () => {
            mark('relay.open');
            trace.socketOpen();
          });
        });
      });
    });
  };

  // ---- the scenario ----
  setInterval(() => freshness.tick(), 1_000);
  drop = (delay) => {
    live = false;
    freshness.disconnected();
    trace.socketClosed(true);
    after(delay, connect);
  };
  if (spec.shape === 'cold') {
    trace.cold('same', lan ? 'http' : undefined);
    after(PAGE_LOAD_MS, () => {
      if (lan) {
        trace.shellReady();
        return connect();
      }
      after(SESSION_MS, () => {
        mark('relay.session');
        connect();
      });
    });
  } else {
    // A page that is up and current, then away.
    connect();
    await vi.advanceTimersByTimeAsync(20_000);
    // The load's own trace is not in progress: no `cold` was started.
    trace.away();
    freshness.away();
    socket?.toDaemon(JSON.stringify({ pane: 'shell', body: { type: 'visibility', hidden: true, table: true } }));
    await vi.advanceTimersByTimeAsync(1_000);
    if (spec.shape === 'dead-link' || spec.shape === 'socket-closed') socket?.die();
    if (spec.shape === 'healthy-changed') {
      version++;
      publish();
    }
    await vi.advanceTimersByTimeAsync(spec.awayMs - 1_000);
    pageStart = Date.now() - 30_000;
    if (spec.shape !== 'healthy' && spec.shape !== 'healthy-changed') lastHeard = Date.now() - spec.awayMs;
    trace.back('visibilitychange', live);
    freshness.back();
    socket?.toDaemon(JSON.stringify({ pane: 'shell', body: { type: 'visibility', hidden: false, table: true } }));
    if (!lan && spec.shape === 'dead-link' && shouldProbeOnResume(Date.now(), lastHeard, undefined)) {
      // The loader's own check, which the page's shorter one now usually beats.
      const probed = socket;
      mark('probe.sent');
      after(RELAY_RESUME_PROBE_MS + 50, () => {
        if (socket !== probed) return;
        mark('probe.dead');
        // First retry: 250 to 500 ms (`scheduleReconnect`).
        drop(250 + random() * 250);
      });
    }
    if (spec.shape === 'socket-closed') after(CLOSE_EVENT_MS, () => drop(250 + random() * 250));
  }

  await vi.advanceTimersByTimeAsync(90_000);
  conns.dispose();
  const record = records.at(-1);
  if (record) return record;
  throw new Error(`no record for ${spec.shape} over ${p.name}`);
}
