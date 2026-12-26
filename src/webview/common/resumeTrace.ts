/**
 * How long this tab takes to show current state after a page load or a return (#239), on this
 * tab's clock. Definitions are in `docs/mobile-latency-baseline.md`.
 *
 * Measurement only: it changes nothing about when data is sent or the link is checked. The one
 * thing it adds to the wire is a small `freshnessProbe` per trace, because a daemon with nothing
 * new to say sends no snapshot, and without a reply the page could not tell "current" from
 * "not arrived yet".
 *
 * The clocks, the paint and the timer are injected so this is tested without a browser.
 */
import { newTraceId } from '../../shared/trace';
import { RESUME_MAX_MS, type ResumeKind, type ResumeOutcome, type ResumeReport, type ResumeStage, type ResumeSurface, type ResumeTrigger } from '../../shared/resumeTrace';
import type { BootMark } from './bootMark';

export interface ResumeTraceEnv {
  /** Monotonic, from navigation start (`performance.now()`). */
  now(): number;
  /** Wall clock: what still counts while a phone sleeps. */
  wall(): number;
  afterPaint(run: () => void): void;
  /** Returns how to cancel it. */
  later(run: () => void, ms: number): () => void;
  /** Ask the daemon what it still owes this tab; false when there is no live socket. */
  probe(cid: string): boolean;
  report(report: ResumeReport): void;
  surface(): ResumeSurface;
  form(): 'phone' | 'desktop';
  standalone(): boolean;
  /** For ids a test can repeat. */
  random?: () => number;
}

/** A trace with no fresh state by now is reported as it stands. */
export const RESUME_TIMEOUT_MS = 60_000;

interface Open {
  cid: string;
  kind: ResumeKind;
  path: ResumeReport['path'];
  startedAt: number;
  state: ResumeReport['state'];
  triggers: Set<ResumeTrigger>;
  stages: Partial<Record<ResumeStage, number>>;
  build?: ResumeReport['build'];
  assets?: ResumeReport['assets'];
  awayMs?: number;
  ageMs?: number;
  decodeMs?: number;
  /** What the daemon said it owed, on the current socket. */
  reply?: { rev: number; pending: boolean };
  /** A snapshot or conversation `init` has arrived on the current socket. */
  dataOnSocket: boolean;
  /** Fresh; only the paint is left. */
  settling: boolean;
  cancel: () => void;
}

export class ResumeTrace {
  private open: Open | undefined;
  private awaySince: number | undefined;
  /** Wall time of the last thing the daemon sent. */
  private heardAt: number | undefined;
  /** The newest table revision received on the current socket. */
  private rev = 0;

  constructor(private readonly env: ResumeTraceEnv) {}

  /**
   * The page is loading: the trace starts at navigation, not at this call. `assets` is left out
   * over the relay, where the loader's mark says it (and an older loader says nothing).
   */
  cold(build: NonNullable<ResumeReport['build']>, assets?: NonNullable<ResumeReport['assets']>): void {
    this.begin('cold', 'connect', 0, 'empty', 'load');
    if (this.open) {
      this.open.build = build;
      this.open.assets = assets;
    }
  }

  /** The workbench's panes have asked for their data: the shell is there to be painted. */
  shellReady(): void {
    const t = this.open;
    if (t && t.stages.shellPaint === undefined) this.env.afterPaint(() => this.mark('shellPaint'));
  }

  /** Hidden, frozen, gone or offline. */
  away(): void {
    if (this.open) this.finish('abandoned');
    this.awaySince ??= this.env.wall();
  }

  /** One of the events that says the user may be back. Only counts after `away`. */
  back(trigger: ResumeTrigger, live: boolean): void {
    if (this.open) {
      this.open.triggers.add(trigger);
      return;
    }
    if (this.awaySince === undefined) return;
    const awayMs = this.env.wall() - this.awaySince;
    this.awaySince = undefined;
    this.begin('resume', live ? 'healthy' : 'reconnect', this.env.now(), this.heardAt === undefined ? 'empty' : 'stale', trigger);
    const t = this.open as Open | undefined;
    if (!t) return;
    t.awayMs = awayMs;
    this.env.afterPaint(() => {
      if (this.open === t) this.mark('shellPaint');
    });
    // After whatever else this event makes the tab say, so the daemon has heard it is visible.
    if (live) this.env.later(() => this.sync(t), 0);
  }

  socketStart(): void {
    this.mark('ws.start');
  }

  socketOpen(): void {
    this.mark('ws.open');
  }

  /** The socket closed. `visible`: with the user looking, which is a trace of its own. */
  socketClosed(visible: boolean): void {
    this.rev = 0;
    if (!this.open) {
      if (!visible || this.awaySince !== undefined || this.heardAt === undefined) return;
      this.begin('drop', 'reconnect', this.env.now(), 'stale', 'closed');
    }
    const t = this.open;
    if (!t) return;
    if (t.kind !== 'cold') t.path = 'reconnect';
    t.reply = undefined;
    t.dataOnSocket = false;
    t.settling = false;
    // A retried socket overwrites the stages of the attempt that failed.
    for (const s of ['ws.start', 'relay.joined', 'relay.connectSent', 'relay.open', 'ws.open', 'hello', 'sync.sent', 'sync.reply', 'data.recv'] as const) {
      delete t.stages[s];
    }
    this.mark('socket.closed');
  }

  /** The daemon's `hello` matched: the socket is live. */
  live(): void {
    const t = this.open;
    if (!t) return;
    this.mark('hello');
    this.sync(t);
  }

  /** An envelope from the daemon, about to be handed to the panes. */
  received(envelope: unknown): void {
    this.heardAt = this.env.wall();
    const m = envelope as { pane?: unknown; rev?: unknown; body?: { type?: unknown; scanning?: unknown } } | null;
    const snapshot = m?.pane === 'dashboard' && m.body?.type === 'snapshot';
    if (snapshot && typeof m.rev === 'number') this.rev = m.rev;
    const t = this.open;
    if (!t) return;
    const surface = this.env.surface();
    const wanted = surface === 'table' ? snapshot : surface === 'conversation' && m?.pane === 'conversation' && m.body?.type === 'init';
    // A table built before the daemon's first scan finished is not yet current state.
    if (!wanted || m?.body?.scanning === true) return;
    t.dataOnSocket = true;
    if (t.stages['data.recv'] === undefined) this.mark('data.recv');
    this.settle(t);
  }

  /** The daemon's answer to `probe`. */
  freshness(cid: string, rev: number, pending: boolean): void {
    const t = this.open;
    if (!t || t.cid !== cid) return;
    this.heardAt = this.env.wall();
    t.reply = { rev, pending };
    this.mark('sync.reply');
    this.settle(t);
  }

  /** A mark from the relay loader or its connection. */
  external(mark: BootMark): void {
    const t = this.open;
    if (!t) return;
    if (mark.name === 'decode') {
      t.decodeMs = (t.decodeMs ?? 0) + (mark.ms ?? 0);
      return;
    }
    if (mark.name === 'assets.cached' || mark.name === 'assets.fetched') {
      if (t.kind === 'cold') t.assets = mark.name === 'assets.cached' ? 'cached' : 'fetched';
      t.stages.assets ??= this.offset(t, mark.at);
      return;
    }
    // A mark from before this trace is another trace's.
    if (mark.at < t.startedAt) return;
    t.stages[mark.name] ??= this.offset(t, mark.at);
  }

  private begin(kind: ResumeKind, path: ResumeReport['path'], startedAt: number, state: ResumeReport['state'], trigger: ResumeTrigger): void {
    const ageMs = this.heardAt === undefined ? undefined : this.env.wall() - this.heardAt;
    const t: Open = {
      cid: newTraceId(this.env.random),
      kind,
      path,
      startedAt,
      state,
      triggers: new Set([trigger]),
      stages: {},
      dataOnSocket: false,
      settling: false,
      cancel: () => undefined,
      ...(ageMs !== undefined ? { ageMs } : {}),
    };
    t.cancel = this.env.later(() => {
      if (this.open === t) this.finish('timeout');
    }, RESUME_TIMEOUT_MS);
    this.open = t;
  }

  private sync(t: Open): void {
    if (this.open !== t || t.stages['sync.sent'] !== undefined) return;
    if (this.env.probe(t.cid)) this.mark('sync.sent');
  }

  private settle(t: Open): void {
    if (t.settling) return;
    const surface = this.env.surface();
    let fresh: boolean;
    if (t.path === 'healthy') {
      // Nothing owed, and the table has reached the revision the daemon had sent; or what was
      // owed has since arrived.
      if (!t.reply) fresh = false;
      else if (surface !== 'table') fresh = true;
      else fresh = t.reply.pending ? this.rev > t.reply.rev : this.rev >= t.reply.rev;
    } else {
      // A new socket holds nothing until its data arrives.
      fresh = surface === 'other' ? t.reply !== undefined : t.dataOnSocket;
    }
    if (!fresh) return;
    t.settling = true;
    this.env.afterPaint(() => {
      if (this.open !== t || !t.settling) return;
      this.mark('fresh');
      this.finish('fresh');
    });
  }

  private offset(t: Open, at: number): number {
    return Math.min(RESUME_MAX_MS, Math.max(0, Math.round(at - t.startedAt)));
  }

  private mark(stage: ResumeStage): void {
    const t = this.open;
    if (t) t.stages[stage] ??= this.offset(t, this.env.now());
  }

  private finish(outcome: ResumeOutcome): void {
    const t = this.open;
    if (!t) return;
    this.open = undefined;
    t.cancel();
    this.env.report({
      cid: t.cid,
      kind: t.kind,
      path: t.path,
      surface: this.env.surface(),
      form: this.env.form(),
      standalone: this.env.standalone(),
      state: t.state,
      outcome,
      triggers: [...t.triggers],
      ...(t.build ? { build: t.build } : {}),
      ...(t.assets ? { assets: t.assets } : {}),
      ...(t.awayMs !== undefined ? { awayMs: Math.max(0, Math.round(t.awayMs)) } : {}),
      ...(t.ageMs !== undefined ? { ageMs: Math.max(0, Math.round(t.ageMs)) } : {}),
      ...(this.rev > 0 ? { rev: this.rev } : {}),
      ...(t.decodeMs !== undefined ? { decodeMs: Math.round(t.decodeMs) } : {}),
      stages: t.stages,
    });
  }
}
