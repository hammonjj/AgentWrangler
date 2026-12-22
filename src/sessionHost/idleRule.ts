/**
 * The idle-orphan rule (playbook §7.5), as the host applies it.
 *
 * A host whose session has not been used for `orphanIdleHours` (the
 * Preferences setting "End idle conversations after") ends it gracefully and
 * exits. That is parking, not loss: the conversation is its transcript, and
 * it resumes with the same id on the next message.
 *
 * "Used" means: a message sent or an ask answered (`touch`), the agent
 * working, an ask waiting, background tasks running, or a client connected
 * that is not passive. The core daemon connects to every host for as long as
 * it runs, so it says `passive` (#130 made it permanent): before that, its
 * connection alone held every host open forever, each with its `claude` and
 * that CLI's MCP servers, and they piled up until the Mac ran out of memory.
 *
 * Never a busy session, never one waiting on a question or a permission (a
 * pending ask is held indefinitely, because an auto-deny derails the agent),
 * never one with background tasks (ending the CLI kills them). The clock is
 * monotonic (`process.hrtime`, which on macOS does not advance while the
 * machine sleeps), so a laptop left shut overnight does not trip it.
 *
 * A session that has never been sent a message is the exception (#232). The
 * CLI reports `init`, which is what moves it from `starting` to `idle`, only
 * once the first message arrives, so a host whose first send failed or never
 * came sat in `starting` forever and counted as busy. Such a host has no
 * conversation to lose: `starting` with no send counts as idle, and the host
 * ends after `NEVER_STARTED_MS` even when the setting is off.
 *
 * Pure: time and the session's state are handed in.
 */
import type { HostState } from '../shared/sessionProtocol';

export interface IdleInputs {
  /** Authenticated clients connected right now that are not passive. */
  clients: number;
  state: HostState;
  pendingAsks: number;
  backgroundTasks: number;
}

const HOUR_MS = 60 * 60 * 1000;

/** How long a host that was never sent a message waits before it ends (#232). */
export const NEVER_STARTED_MS = 2 * HOUR_MS;

export class IdleRule {
  private lastUsedMs: number;
  private fired = false;
  /** A message was sent or an ask answered at least once. */
  private everUsed = false;
  /** Why the last `check` that returned true fired. */
  private firedFor: 'idle' | 'neverStarted' | undefined;

  constructor(
    private hours: number,
    nowMs: number,
    private neverStartedMs = NEVER_STARTED_MS,
  ) {
    this.lastUsedMs = nowMs;
  }

  /** Why the rule fired: the ordinary idle stretch, or a session never sent anything. */
  get reason(): 'idle' | 'neverStarted' | undefined {
    return this.firedFor;
  }

  /** From `configure`. Non-numbers and negatives mean never. */
  setHours(hours: unknown): void {
    this.hours = typeof hours === 'number' && Number.isFinite(hours) && hours > 0 ? hours : 0;
  }

  get currentHours(): number {
    return this.hours;
  }

  /** The session was used (a send, an answer): the clock starts again from now. */
  touch(nowMs: number): void {
    this.lastUsedMs = nowMs;
    this.everUsed = true;
  }

  /** True, once, when the session should be parked now. */
  check(nowMs: number, s: IdleInputs): boolean {
    if (this.fired) return false;
    // Never sent anything and still waiting for its first message: nothing is going on.
    const neverStarted = !this.everUsed && s.state === 'starting';
    // Anything going on is use, and the idle stretch is counted from its end:
    // a turn that ran for three hours does not leave the session due at once.
    const quiet = s.state === 'idle' || neverStarted;
    if (s.clients > 0 || !quiet || s.pendingAsks > 0 || s.backgroundTasks > 0) {
      this.lastUsedMs = nowMs;
      return false;
    }
    const waited = nowMs - this.lastUsedMs;
    if (neverStarted && waited >= this.neverStartedMs) return this.fire('neverStarted');
    if (!(this.hours > 0)) return false;
    if (waited < this.hours * HOUR_MS) return false;
    return this.fire(neverStarted ? 'neverStarted' : 'idle');
  }

  private fire(reason: 'idle' | 'neverStarted'): true {
    this.fired = true;
    this.firedFor = reason;
    return true;
  }
}

/** Milliseconds on a monotonic clock that stands still while the machine sleeps. */
export function monotonicMs(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}
