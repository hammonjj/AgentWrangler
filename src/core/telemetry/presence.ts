/**
 * The daemon's presence records (#202; `docs/plans/triage-inbox.md` §8.2): is the person at the
 * Mac, on a paired tab, idle, away, or was the Mac asleep. The report uses it to time first
 * looks in active time only, so a session that finished at 2 a.m. does not count as waiting
 * all night.
 *
 * Three inputs: the Mac's HID idle time (`ioreg`, polled once a minute), which browser tabs say
 * they are showing the workbench (their `tab.visibility` reports), and the sleep watcher. The
 * decision is `presenceOf` (pure, `src/shared/presence.ts`); the recorder writes a record only
 * when it changes, and nothing at all while `telemetry.attention` is off (the idle time is not
 * even read then).
 */
import { execFile } from 'node:child_process';
import type { Disposable } from '../events';
import type { AttentionClient, AttentionReport, PresenceState } from '../../shared/attention';
import { parseHidIdleMs, presenceOf, TAB_ACTIVE_MS, type PresenceTab } from '../../shared/presence';
import type { AttentionRecorder } from './attentionRecorder';

export const PRESENCE_POLL_MS = 60_000;

export interface PresenceTrackerOptions {
  recorder: Pick<AttentionRecorder, 'presence'>;
  enabled: () => boolean;
  /** ms since the last input at the Mac, or undefined when it cannot be read. */
  readHidIdleMs: () => Promise<number | undefined>;
  now?: () => number;
  setInterval?: (run: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
}

export class PresenceTracker implements Disposable {
  private readonly now: () => number;
  private tabs = new Map<string, PresenceTab>();
  private hidIdleMs: number | undefined;
  private hidReadAt = -Infinity;
  private timer: unknown;
  private evaluating?: Promise<void>;
  /** The last answer, for the notification policy (#211); undefined until one is known. */
  private last: PresenceState | undefined;

  constructor(private readonly opts: PresenceTrackerOptions) {
    this.now = opts.now ?? (() => Date.now());
  }

  start(): this {
    const set = this.opts.setInterval ?? ((run, ms) => setInterval(run, ms).unref());
    this.timer ??= set(() => void this.poll(), PRESENCE_POLL_MS);
    void this.poll();
    return this;
  }

  dispose(): void {
    if (this.timer !== undefined) (this.opts.clearInterval ?? ((h) => clearInterval(h as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
  }

  /**
   * Is the person around, as last decided (#211): undefined while presence is not measured
   * (`telemetry.attention` off) or not yet known. The notification policy reads it to skip a
   * tab nobody is looking at.
   */
  current(): PresenceState | undefined {
    return this.opts.enabled() ? this.last : undefined;
  }

  /** A browser's attention report: any report is a sign of life, `tab.visibility` says whether it shows. */
  report(r: AttentionReport, client: AttentionClient, connectionId: string | undefined): void {
    if (!connectionId) return;
    const prev = this.tabs.get(connectionId);
    const showing = r.kind === 'tab.visibility' ? r.state === 'visible' || r.state === 'focus' : (prev?.showing ?? true);
    this.tabs.set(connectionId, { client, showing, lastAt: this.now() });
    this.reassess();
  }

  /** A browser connection closed: its tab no longer shows anything. */
  gone(connectionId: string | undefined): void {
    if (connectionId && this.tabs.delete(connectionId)) this.reassess();
  }

  /** The Mac woke after `gapMs` asleep: `asleep` from when it went, then a fresh look. */
  slept(gapMs: number): void {
    if (!this.opts.enabled()) return;
    const at = this.now();
    this.opts.recorder.presence('asleep', at - gapMs);
    this.last = 'asleep';
    // The idle time read before the sleep is stale, and so is what the tabs said.
    this.hidReadAt = -Infinity;
    for (const tab of this.tabs.values()) tab.showing = false;
    void this.poll();
  }

  /** Read the idle time (at most once a poll) and decide. Tests await it. */
  poll(): Promise<void> {
    if (!this.opts.enabled()) return Promise.resolve();
    this.evaluating ??= (async () => {
      try {
        this.hidIdleMs = await this.opts.readHidIdleMs();
      } catch {
        this.hidIdleMs = undefined;
      }
      this.hidReadAt = this.now();
      this.reassess();
    })().finally(() => (this.evaluating = undefined));
    return this.evaluating;
  }

  private reassess(): void {
    if (!this.opts.enabled()) return;
    const now = this.now();
    for (const [id, tab] of this.tabs) if (now - tab.lastAt > 4 * TAB_ACTIVE_MS) this.tabs.delete(id);
    // Not read since the start or a wake: wait for the poll under way.
    if (!Number.isFinite(this.hidReadAt)) return;
    // The idle time keeps growing between reads.
    const hid = this.hidIdleMs === undefined ? undefined : this.hidIdleMs + Math.max(0, now - this.hidReadAt);
    this.last = presenceOf({ now, hidIdleMs: hid, tabs: this.tabs.values() });
    this.opts.recorder.presence(this.last);
  }
}

/**
 * The Mac's HID idle time from `ioreg -c IOHIDSystem`: no special permission, and it works from
 * a LaunchAgent in the user's session. Undefined when it cannot be read (no `ioreg`, not macOS,
 * a timeout); the tracker then decides from the tabs alone. Logs the first failure only.
 */
export function ioregHidIdle(log: (line: string) => void): () => Promise<number | undefined> {
  let warned = false;
  return () =>
    new Promise((resolve) => {
      execFile('/usr/sbin/ioreg', ['-c', 'IOHIDSystem', '-d', '4'], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        const ms = err ? undefined : parseHidIdleMs(String(stdout));
        if (ms === undefined && !warned) {
          warned = true;
          log(`presence: cannot read the HID idle time (${err ? String(err.message ?? err) : 'not in ioreg output'}); deciding from browser tabs only`);
        }
        resolve(ms);
      });
    });
}
