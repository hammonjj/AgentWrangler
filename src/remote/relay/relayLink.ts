/**
 * The daemon's end of the remote-control relay (#173; `docs/plans/remote-control-supabase.md`).
 *
 * Waits on the lobby topic for a paired device to ask for a channel, checks the request was
 * sealed with that device's key, joins the channel the device named, and hands the tab to
 * `browserConnections` as a `RelaySocket`. From there the tab is an ordinary workbench client:
 * the same pane hosts, the same `authorize()`, the same approval path, with
 * `deviceScope: 'relay'` so nothing host-local is offered to it.
 *
 * Everything on the wire is sealed by `RelayCodec` (`src/shared/relay.ts`); this file never
 * sends a clear-text payload. It also keeps the daemon's heartbeat row current and counts what
 * it sends and receives, so the free-tier budget can be watched.
 */
import { ownerContext, type RequestContext } from '../../core/access';
import { Emitter, type Disposable } from '../../core/events';
import type { ClientSocket } from '../../core/web/browserConnections';
import type { InteractionTracer } from '../../core/web/interactionTrace';
import {
  RELAY_BATCH_MS,
  RELAY_EVENT_CONNECT,
  RELAY_EVENT_ENROLL,
  RELAY_EVENT_ENROLLED,
  RELAY_EVENT_FRAME,
  RELAY_EVENT_PROBE,
  RELAY_PROTOCOL,
  RelayCodec,
  connectionTopic,
  importRelayKey,
  lobbyTopic,
  newRelayId,
  openConnect,
  openEnroll,
  parseConnectRequest,
  parseEnrollRequest,
  parseSealedPart,
  sealEnrollReply,
  type RelayItem,
} from '../../shared/relay';
import type { RelayChannel, RelayNetwork } from './network';
import { RelaySocket, type TracedItem } from './virtualSocket';

/** A workbench file, for the loader (#175). */
export interface RelayAsset {
  name: string;
  type: string;
  text: string;
}

export interface RelayLinkOptions {
  network: RelayNetwork;
  /** A current relay device's key, or undefined (unknown, revoked, expired). */
  keyOf(deviceId: string): string | undefined;
  /** A tab, as a socket, for `browserConnections`. */
  attach(socket: ClientSocket, context: RequestContext): void;
  /** The daemon's build: the `open` item carries it, and the loader fetches assets for it. */
  build(): string;
  /** The workbench's files for a build, or undefined when it is not this daemon's. */
  assets?(build: string): Promise<RelayAsset[] | undefined>;
  /** The VAPID public key a device subscribes to Web Push with (#177), sent with `open`. */
  vapidKey?(): string | undefined;
  /**
   * A device sent its push subscription (unchecked: `sub` is foreign input), or null to stop.
   * `drop`: an endpoint that browser replaced (also unchecked).
   */
  onPush?(deviceId: string, sub: unknown, drop?: string): void;
  /** The heartbeat row's id; kept by the caller so a restart updates the same row. */
  daemonId: string;
  log(line: string): void;
  now?: () => number;
  /** How often the heartbeat is written. Default: six hours (it keeps a free project awake). */
  heartbeatMs?: number;
  /** Open tabs per device. Default 4. */
  maxTabsPerDevice?: number;
  batchMs?: number;
  /** Told how each traced batch went (#190). */
  tracer?: Pick<InteractionTracer, 'relayBatch'>;
  /**
   * The lobby stopped hearing its own probe (#186): a phone's `connect` would go unheard too.
   * The caller rebuilds the link.
   */
  onLobbyLost?(reason: string): void;
  /** How often the lobby is probed. Default: five minutes. */
  probeMs?: number;
  /** How long a probe may take to come back. Default: 15 s. */
  probeTimeoutMs?: number;
  /** After the lobby reports an error, how long supabase-js gets to rejoin before a check. Default: 10 s. */
  lostGraceMs?: number;
  /**
   * A tab dropped because a send failed was not told. Its `close` is tried again this often
   * (default 5 s), up to `tellTries` times (default 24, two minutes), so the tab reconnects as
   * soon as the link is back instead of waiting out its silence timeout.
   */
  tellRetryMs?: number;
  tellTries?: number;
  /** Password enrollment (#187). Absent: `enroll` requests are ignored. */
  enroll?: {
    /** The enrollment key, or undefined while password sign-in is off. */
    key(): string | undefined;
    /** A new relay device for an accepted enrollment, and its key. */
    issue(label: string): { id: string; key: string };
    /** Kept by the caller so a rebuilt link does not reset it. */
    limiter: EnrollLimiter;
  };
}

/** Failed enrollments allowed in an hour before enrollment pauses for an hour. */
export const ENROLL_FAILURES_PER_HOUR = 5;
const HOUR_MS = 60 * 60 * 1000;

/** Refused enrollments: after `ENROLL_FAILURES_PER_HOUR` in an hour, none is tried for an hour. */
export class EnrollLimiter {
  private failures: number[] = [];
  private pausedUntil = 0;

  /** Whether an enrollment may be tried now. */
  open(at: number): boolean {
    return at >= this.pausedUntil;
  }

  /** Count a failure; true when it starts a pause. */
  fail(at: number): boolean {
    this.failures = [...this.failures.filter((t) => at - t < HOUR_MS), at];
    if (this.failures.length < ENROLL_FAILURES_PER_HOUR) return false;
    this.failures = [];
    this.pausedUntil = at + HOUR_MS;
    return true;
  }

  /** When enrollment resumes, if it is paused. */
  pausedUntilAt(at: number): number | undefined {
    return at < this.pausedUntil ? this.pausedUntil : undefined;
  }
}

/** The lobby's last self-check. */
export interface RelayHealth {
  /** When a probe last came back. */
  lastOkAt?: number;
  /** When the last check started, and whether it is still running. */
  lastCheckAt?: number;
  checking: boolean;
  /** Probes in a row that did not come back. */
  misses: number;
}

/** What the relay sent and received since the counters last reset (the daemon's day). */
export interface RelayCounts {
  sentMessages: number;
  sentBytes: number;
  receivedMessages: number;
  receivedBytes: number;
  /** Batches sent, and the time spent sealing them and handing them to Supabase (#190). */
  batches: number;
  sealMs: number;
  sendMs: number;
  /** Tabs opened: a tab that reconnects opens a new one, so this is the reconnect count too. */
  tabsOpened: number;
  since: number;
}

export interface RelayLink extends Disposable {
  /** Open remote tabs. */
  readonly tabs: number;
  readonly counts: RelayCounts;
  readonly health: RelayHealth;
  readonly onDidChange: (listener: () => void) => Disposable;
  /** Probe the lobby now (woke from sleep, say); `onLobbyLost` hears when it fails. */
  check(reason: string): void;
  /** Close every tab of a device now (it was revoked). */
  closeDevice(deviceId: string): number;
}

interface Tab {
  deviceId: string;
  channel: RelayChannel;
  socket: RelaySocket;
}

/** Connection ids accepted lately, so a replayed `connect` cannot open a second channel. */
const SEEN_TTL_MS = 10 * 60 * 1000;
/** A batch whose parts took this long for Supabase to acknowledge is logged. */
const SLOW_SEND_MS = 1_500;
/** Probes that must go unanswered in a row, within one check, before the lobby counts as lost. */
const PROBE_TRIES = 2;

export async function startRelayLink(opts: RelayLinkOptions): Promise<RelayLink> {
  const { network, log } = opts;
  const now = opts.now ?? (() => Date.now());
  const maxTabs = opts.maxTabsPerDevice ?? 4;
  const batchMs = opts.batchMs ?? RELAY_BATCH_MS;
  const uid = network.uid;
  const tabs = new Map<string, Tab>();
  const seen = new Map<string, number>();
  const changed = new Emitter<void>();
  let disposed = false;
  const fresh = (): RelayCounts => ({
    sentMessages: 0, sentBytes: 0, receivedMessages: 0, receivedBytes: 0, batches: 0, sealMs: 0, sendMs: 0, tabsOpened: 0, since: now(),
  });
  const counts: RelayCounts = fresh();

  /** Count one payload and say how many bytes it was. */
  const count = (dir: 'sent' | 'received', payload: unknown): number => {
    const bytes = JSON.stringify(payload).length;
    if (dir === 'sent') {
      counts.sentMessages++;
      counts.sentBytes += bytes;
    } else {
      counts.receivedMessages++;
      counts.receivedBytes += bytes;
    }
    return bytes;
  };

  let lostTimer: ReturnType<typeof setTimeout> | undefined;
  const lobby = await network.join(lobbyTopic(uid), {
    presence: { role: 'daemon', build: opts.build() },
    // supabase-js usually rejoins after a socket drop, so give it a moment, then check.
    onLost: (reason) => {
      if (disposed || lostTimer) return;
      log(`relay: lobby ${reason}; checking it in a moment`);
      lostTimer = setTimeout(() => {
        lostTimer = undefined;
        check(`lobby ${reason}`);
      }, opts.lostGraceMs ?? 10_000);
      lostTimer.unref?.();
    },
  });

  // ---- the lobby's self-check (#186) ----
  // A REST broadcast to the lobby, as a phone posts its `connect`. It does not come from the
  // lobby's own socket, so the lobby hears it while that socket works, and not once it is dead.
  const health: RelayHealth = { checking: false, misses: 0 };
  const probes = new Map<string, () => void>();
  lobby.on(RELAY_EVENT_PROBE, (payload) => {
    count('received', payload);
    const n = (payload as { n?: unknown } | null)?.n;
    if (typeof n === 'string') probes.get(n)?.();
  });
  const probeOnce = async (): Promise<boolean> => {
    const nonce = newRelayId();
    const heard = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), opts.probeTimeoutMs ?? 15_000);
      timer.unref?.();
      probes.set(nonce, () => {
        clearTimeout(timer);
        resolve(true);
      });
    });
    try {
      count('sent', { n: nonce });
      await lobby.httpSend(RELAY_EVENT_PROBE, { n: nonce });
      return await heard;
    } catch (e) {
      log(`relay: probe send failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    } finally {
      probes.delete(nonce);
    }
  };
  function check(reason: string): void {
    if (disposed || health.checking) return;
    health.checking = true;
    health.lastCheckAt = now();
    void (async () => {
      let ok = false;
      for (let i = 0; i < PROBE_TRIES && !ok && !disposed; i++) {
        ok = await probeOnce();
        if (!ok) health.misses++;
        changed.fire();
      }
      health.checking = false;
      if (disposed) return;
      if (ok) {
        health.misses = 0;
        health.lastOkAt = now();
      } else {
        log(`relay: the lobby did not hear its own probe (${reason})`);
        opts.onLobbyLost?.(`${reason}: probe unanswered`);
      }
      changed.fire();
    })();
  }
  const probeTimer = setInterval(() => check('scheduled check'), opts.probeMs ?? 5 * 60 * 1000);
  probeTimer.unref?.();
  check('first check');

  lobby.on(RELAY_EVENT_CONNECT, (payload) => {
    count('received', payload);
    void accept(payload).catch((e) => log(`relay: connect failed: ${e instanceof Error ? e.message : String(e)}`));
  });

  async function accept(payload: unknown): Promise<void> {
    if (disposed) return;
    const req = parseConnectRequest(payload);
    if (!req) return;
    const keyText = opts.keyOf(req.d);
    // Ids only in the log: a device id is not a secret, and nothing else is in clear.
    if (!keyText) return log(`relay: connect from unknown or revoked device ${req.d.slice(0, 8)}`);
    const key = await importRelayKey(keyText);
    const at = now();
    for (const [id, t] of seen) if (at - t > SEEN_TTL_MS) seen.delete(id);
    if (seen.has(req.t) || tabs.has(req.t)) return log('relay: refused a repeated connect');
    if (!(await openConnect(key, req, uid, at))) return log(`relay: refused a connect that did not authenticate (device ${req.d.slice(0, 8)})`);
    seen.set(req.t, at);
    // A device at its cap opens a new tab by closing its oldest: a phone that reloaded or lost
    // its network cannot always say goodbye, and its old tab would otherwise hold a place until
    // the next missed ping.
    const theirs = [...tabs.values()].filter((t) => t.deviceId === req.d);
    if (theirs.length >= maxTabs) {
      log(`relay: device ${req.d.slice(0, 8)} has ${maxTabs} tabs open; closing its oldest`);
      theirs[0].socket.close(1001, 'replaced');
    }

    const topic = connectionTopic(uid, req.t);
    const channel = await network.join(topic);
    const codec = new RelayCodec(key, req.d, topic, 'd2b');
    let ended = false;
    /** Batches being handed to Supabase: the channel is not left under one. */
    let inFlight = 0;
    /** Telling a dropped tab it is gone (`tellGone`): the channel is kept until that is done. */
    let telling = false;
    let left = false;
    const leaveIfIdle = () => {
      if (left || telling || inFlight > 0) return;
      left = true;
      void channel.leave().catch(() => undefined);
    };
    // After the close item has gone: leaving drops anything still queued on the channel.
    const leaveSoon = () => setTimeout(leaveIfIdle, 1_000).unref?.();
    /**
     * A send failed, so the tab was dropped without a word and only its silence check would find
     * out. Keep trying its `close` while the link recovers. If the failed batch never arrived the
     * tab refuses this one as out of sequence, which ends it just the same.
     */
    const tellGone = async () => {
      if (telling || left || disposed) return;
      telling = true;
      const tries = opts.tellTries ?? 24;
      let told = 0;
      for (let i = 1; i <= tries && !disposed; i++) {
        try {
          for (const part of await codec.seal([{ k: 'close', code: 4408, reason: 'dropped' }])) {
            count('sent', part);
            await channel.send(RELAY_EVENT_FRAME, part);
          }
          told = i;
          break;
        } catch {
          await new Promise<void>((r) => setTimeout(r, opts.tellRetryMs ?? 5_000).unref?.());
        }
      }
      log(told ? `relay: told a dropped tab to reconnect (try ${told})` : 'relay: could not tell a dropped tab to reconnect');
      telling = false;
      leaveIfIdle();
    };
    const socket = new RelaySocket({
      batchMs,
      send: async (items, traced) => {
        inFlight++;
        try {
          await sendBatch(items, traced);
        } finally {
          inFlight--;
          if (ended) leaveSoon();
        }
      },
      onEnd: (why) => {
        if (ended) return;
        ended = true;
        tabs.delete(req.t);
        if (why === 'send-failed') void tellGone();
        else leaveSoon();
        log(`relay: tab closed${why === 'send-failed' ? ' (a send failed)' : ''} (${tabs.size} open)`);
        changed.fire();
      },
      onUndelivered: () => void tellGone(),
    });
    async function sendBatch(items: RelayItem[], traced: TracedItem[]): Promise<void> {
      const started = now();
      const parts = await codec.seal(items);
      const sealed = now();
      let bytes = 0;
      for (const part of parts) {
        bytes += count('sent', part);
        await channel.send(RELAY_EVENT_FRAME, part);
      }
      const finished = now();
      // Everything behind this batch waited as long: the clue when a remote tab feels slow.
      const took = finished - started;
      if (took >= SLOW_SEND_MS) log(`relay: a batch of ${items.length} items in ${parts.length} parts took ${took} ms to send`);
      counts.batches++;
      counts.sealMs += sealed - started;
      counts.sendMs += finished - sealed;
      for (const t of traced) {
        opts.tracer?.relayBatch(t.cid, {
          items: items.length,
          queueDepth: t.queueDepth,
          behindBatch: t.behindBatch,
          queuedMs: t.queuedMs,
          sealMs: sealed - started,
          sendMs: finished - sealed,
          parts: parts.length,
          bytes,
        });
      }
    }

    // In order, one part at a time: the codec refuses anything out of sequence.
    let inbound = Promise.resolve();
    channel.on(RELAY_EVENT_FRAME, (raw) => {
      count('received', raw);
      inbound = inbound.then(async () => {
        if (ended) return;
        const part = parseSealedPart(raw);
        const items = part ? await codec.open(part) : undefined;
        if (!items) {
          log('relay: dropped a tab whose frame did not authenticate or arrived out of order');
          socket.terminate();
          return;
        }
        const assets = items.filter((i): i is Extract<RelayItem, { k: 'assets' }> => i.k === 'assets');
        for (const i of items) if (i.k === 'push') opts.onPush?.(req.d, i.sub, i.drop);
        socket.receive(items.filter((i) => i.k !== 'assets' && i.k !== 'push'));
        for (const a of assets) await sendAssets(socket, a.build);
      });
    });

    tabs.set(req.t, { deviceId: req.d, channel, socket });
    // First on the wire: the build, so the loader knows which assets it needs.
    const vapid = opts.vapidKey?.();
    socket.sendFirst({ k: 'open', build: opts.build(), protocol: RELAY_PROTOCOL, ...(vapid ? { vapid } : {}) });
    opts.attach(socket, ownerContext('browser', { deviceId: req.d, deviceScope: 'relay' }));
    counts.tabsOpened++;
    log(`relay: tab opened for device ${req.d.slice(0, 8)} (${tabs.size} open)`);
    changed.fire();
  }

  // ---- password enrollment (#187; plan §3.1) ----

  lobby.on(RELAY_EVENT_ENROLL, (payload) => {
    count('received', payload);
    void enroll(payload).catch((e) => log(`relay: enrollment failed: ${e instanceof Error ? e.message : String(e)}`));
  });

  async function enroll(payload: unknown): Promise<void> {
    const e = opts.enroll;
    if (disposed || !e) return;
    const req = parseEnrollRequest(payload);
    if (!req) return;
    const enrollKey = e.key();
    if (!enrollKey) return log('relay: refused an enrollment: password sign-in is off');
    const at = now();
    if (!e.limiter.open(at)) return log('relay: refused an enrollment: paused after too many failures');
    for (const [id, t] of seen) if (at - t > SEEN_TTL_MS) seen.delete(id);
    if (seen.has(req.t) || tabs.has(req.t)) return log('relay: refused a repeated enrollment');
    seen.set(req.t, at);
    const body = await openEnroll(enrollKey, req, uid, at);
    if (!body) {
      const paused = e.limiter.fail(at);
      return log(`relay: refused an enrollment that did not authenticate${paused ? '; pausing enrollment for an hour' : ''}`);
    }
    const device = e.issue(body.label);
    const reply = await sealEnrollReply(enrollKey, uid, req.t, body.pub, device.id, device.key);
    const channel = await network.join(connectionTopic(uid, req.t));
    try {
      count('sent', reply);
      await channel.send(RELAY_EVENT_ENROLLED, reply);
    } finally {
      setTimeout(() => void channel.leave().catch(() => undefined), 1_000).unref?.();
    }
    log(`relay: enrolled device ${device.id.slice(0, 8)} with the remote password`);
  }

  async function sendAssets(socket: RelaySocket, build: string): Promise<void> {
    const files = build === opts.build() ? await opts.assets?.(build) : undefined;
    if (!files || files.length === 0) {
      socket.sendItems([{ k: 'close', code: 4404, reason: 'assets unavailable' }], 32);
      return;
    }
    const items: RelayItem[] = files.map((f, i) => ({ k: 'asset', build, name: f.name, type: f.type, text: f.text, ...(i === files.length - 1 ? { last: true } : {}) }));
    socket.sendItems(items, files.reduce((n, f) => n + f.text.length, 0));
  }

  const beat = () =>
    network.heartbeat(opts.daemonId, opts.build()).catch((e) => log(`relay: heartbeat failed: ${e instanceof Error ? e.message : String(e)}`));
  void beat();
  const heartbeat = setInterval(beat, opts.heartbeatMs ?? 6 * 60 * 60 * 1000);
  heartbeat.unref?.();

  // A daily line, so drift toward the free tier's quota shows in the log first.
  const daily = setInterval(() => {
    log(
      `relay: last 24 h sent ${counts.sentMessages} messages (${Math.round(counts.sentBytes / 1024)} KB) in ${counts.batches} batches ` +
        `(seal ${counts.sealMs} ms, send+ack ${counts.sendMs} ms), received ${counts.receivedMessages} (${Math.round(counts.receivedBytes / 1024)} KB), ` +
        `${counts.tabsOpened} tabs opened`,
    );
    Object.assign(counts, fresh());
  }, 24 * 60 * 60 * 1000);
  daily.unref?.();

  return {
    get tabs() {
      return tabs.size;
    },
    counts,
    health,
    onDidChange: (listener) => changed.event(listener),
    check,
    closeDevice(deviceId) {
      const mine = [...tabs.values()].filter((t) => t.deviceId === deviceId);
      for (const t of mine) t.socket.close(4401, 'revoked');
      return mine.length;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearInterval(heartbeat);
      clearInterval(daily);
      clearInterval(probeTimer);
      if (lostTimer) clearTimeout(lostTimer);
      for (const t of [...tabs.values()]) t.socket.close(1001, 'going away');
      void lobby.leave().catch(() => undefined);
      changed.dispose();
    },
  };
}
