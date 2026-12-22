/**
 * Stop the background Codex app-server once nothing has used it for a while
 * (#236). It is detached so that conversations outlive a daemon restart, but
 * before this nothing ever stopped it: it held every loaded thread for days.
 *
 * Stopped only when the daemon is connected to it (so the active-turn count
 * is the server's own answer), no turn is running or waiting on an ask, and
 * it has sent nothing for `idleMs`. The connection is parked first so it does
 * not reconnect and start the server again. The next Codex request connects,
 * which starts a server, and every conversation rejoins its thread, as after
 * a restart.
 */
import type { Disposable } from '../core/events';

/** How long the server must be quiet before it is stopped. */
export const CODEX_IDLE_STOP_MS = 3 * 60 * 60 * 1000;
/** How often to check. */
export const CODEX_IDLE_CHECK_MS = 15 * 60 * 1000;

export interface CodexIdleStopDeps {
  /** The background server is running (`CodexHost.running()`). */
  running: () => boolean;
  /** The daemon is connected to it. */
  connected: () => boolean;
  /** Turns running or waiting on an ask (`CodexRunnerService.activeThreads`). */
  activeThreads: () => Promise<number>;
  /** When the server last sent anything. */
  lastActivity: () => number;
  /** Let the connection go without reconnecting (`CodexAppServer.park`). */
  park: () => void;
  stop: () => Promise<boolean>;
  log: (msg: string) => void;
  idleMs?: number;
  now?: () => number;
}

export class CodexIdleStop implements Disposable {
  private timer?: ReturnType<typeof setInterval>;
  private checking = false;

  constructor(private deps: CodexIdleStopDeps) {}

  start(intervalMs = CODEX_IDLE_CHECK_MS): void {
    this.timer = setInterval(() => void this.check(), intervalMs);
    this.timer.unref?.();
  }

  /** True when it stopped the server. */
  async check(): Promise<boolean> {
    if (this.checking) return false;
    this.checking = true;
    try {
      const d = this.deps;
      if (!d.running() || !d.connected()) return false;
      const now = d.now?.() ?? Date.now();
      const idleMs = d.idleMs ?? CODEX_IDLE_STOP_MS;
      if (now - d.lastActivity() < idleMs) return false;
      const active = await d.activeThreads();
      if (active > 0) return false;
      d.log(`codex: the background server has been idle ${Math.round((now - d.lastActivity()) / 60_000)} min; stopping it (the next Codex message starts it again)`);
      d.park();
      return await d.stop();
    } catch (err) {
      this.deps.log(`codex: idle stop failed: ${String(err)}`);
      return false;
    } finally {
      this.checking = false;
    }
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
