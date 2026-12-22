/**
 * Session host housekeeping while the core daemon runs (#232, #233).
 *
 * Startup collects once (`HostSupervisor.collect`), but the daemon stays up for
 * days, and three things piled up in between:
 *
 * - Hosts that never got a first message. They sit in `starting` holding a
 *   `claude` and its MCP servers, with no transcript, so they never show in
 *   the table. A host of this build ends itself (the idle rule); hosts of
 *   older builds, adopted after an install, do not, so the daemon ends them.
 * - Live hosts with no session id, which startup cannot adopt and nothing else
 *   would ever stop.
 * - Exit tombstones, tokens, stray logs and old runtimes of hosts that have
 *   gone. Collected after a host exits and on a timer, sparing any whose
 *   session the registry still has as live (the next startup classifies it).
 */
import type { Disposable } from '../events';
import type { HostManifest } from '../../shared/sessionProtocol';
import { NEVER_STARTED_MS } from '../../sessionHost/idleRule';
import type { HostSupervisor } from './hostSupervisor';

/** How often the sweep runs on its own. */
export const HOUSEKEEPING_INTERVAL_MS = 60 * 60 * 1000;
/** After a change (a host exiting), how long to wait so a burst runs one sweep. */
export const HOUSEKEEPING_DEBOUNCE_MS = 60 * 1000;
/** Past the host's own rule, so a host of this build always ends itself first. */
export const DAEMON_NEVER_STARTED_MS = NEVER_STARTED_MS + 30 * 60 * 1000;
/** A live host with no session id gets this long to report one before it is stopped. */
export const UNADOPTABLE_GRACE_MS = 60 * 60 * 1000;

export interface HostHousekeepingDeps {
  supervisor: Pick<HostSupervisor, 'scan' | 'collect' | 'stopHost'>;
  /** `RunnerService.reapNeverStarted`. */
  reapNeverStarted: (olderThanMs: number) => Promise<unknown>;
  /** The registry still has this session as live: its dead host's files stay. */
  isLiveSession: (sessionId: string) => boolean;
  log: (msg: string) => void;
  now?: () => number;
}

export class HostHousekeeping implements Disposable {
  private timer?: ReturnType<typeof setInterval>;
  private pending?: ReturnType<typeof setTimeout>;
  private running?: Promise<void>;
  private disposed = false;

  constructor(private deps: HostHousekeepingDeps) {}

  start(): void {
    this.timer = setInterval(() => void this.run(), HOUSEKEEPING_INTERVAL_MS);
    this.timer.unref?.();
  }

  /** Something changed (a host may have exited): sweep in a minute, once. */
  soon(): void {
    if (this.disposed || this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = undefined;
      void this.run();
    }, HOUSEKEEPING_DEBOUNCE_MS);
    this.pending.unref?.();
  }

  /** One sweep. A sweep already in flight is shared, never run twice at once. */
  run(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.running ??= this.sweep().finally(() => (this.running = undefined));
    return this.running;
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearInterval(this.timer);
    if (this.pending) clearTimeout(this.pending);
  }

  private async sweep(): Promise<void> {
    const { supervisor, log } = this.deps;
    const now = this.deps.now?.() ?? Date.now();
    try {
      await this.deps.reapNeverStarted(DAEMON_NEVER_STARTED_MS);
    } catch (err) {
      log(`housekeeping: ending never-started sessions failed: ${String(err)}`);
    }
    try {
      const scan = supervisor.scan();
      for (const m of unadoptable(scan.alive, now)) {
        log(`host ${m.hostId}: running ${Math.round((now - m.startedAt) / 60_000)} min with no session id; stopping it`);
        await supervisor.stopHost(m);
      }
      supervisor.collect(scan, now, (m) => typeof m.sessionId === 'string' && this.deps.isLiveSession(m.sessionId));
    } catch (err) {
      log(`housekeeping failed: ${String(err)}`);
    }
  }
}

/** Live hosts that never reported a session id, past the grace period. */
export function unadoptable(alive: HostManifest[], now: number): HostManifest[] {
  return alive.filter((m) => !m.sessionId && now - m.startedAt >= UNADOPTABLE_GRACE_MS);
}
