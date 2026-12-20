/**
 * The buttons agents offer with `aw offer` (#231), kept per session in memory.
 *
 * An agent sets them before it ends a turn; the next `aw offer` replaces them,
 * and a message sent to the session through Agent Wrangler clears them (the
 * offer was for the turn that message answers). They do not survive a daemon
 * restart, which is fine: an offer is only worth anything right after its turn.
 *
 * A `run` offer's command is stored here and only here. A browser presses it by
 * id, so no client can name a command to run; the agent that wrote it could
 * already run anything in its own shell.
 */
import { spawn } from 'node:child_process';
import { Emitter, type Disposable } from './events';
import type { OfferSpec, OfferView } from '../shared/replyShortcuts';

/** Sessions with offers held at once; the oldest is dropped past this. */
const MAX_SESSIONS = 200;

export class OfferStore implements Disposable {
  private readonly byKey = new Map<string, OfferView[]>();
  private readonly changed = new Emitter<string>();
  private seq = 0;
  /** Fires with the session key whose offers changed. */
  readonly onDidChange = this.changed.event;

  /** Replace a session's offers. An empty list clears them. */
  set(key: string, offers: readonly OfferSpec[]): OfferView[] {
    if (offers.length === 0) {
      this.clear(key);
      return [];
    }
    const views = offers.map((o) => ({ ...o, id: `o${++this.seq}` }));
    this.byKey.delete(key);
    this.byKey.set(key, views);
    while (this.byKey.size > MAX_SESSIONS) {
      const oldest = this.byKey.keys().next().value as string;
      this.byKey.delete(oldest);
    }
    this.changed.fire(key);
    return views;
  }

  clear(key: string): void {
    if (this.byKey.delete(key)) this.changed.fire(key);
  }

  /** The offers under the first of `keys` that has any: a conversation can be known by several keys. */
  get(keys: readonly string[]): OfferView[] {
    for (const k of keys) {
      const v = this.byKey.get(k);
      if (v) return v;
    }
    return [];
  }

  /** One offer by id, under any of `keys`. */
  find(keys: readonly string[], id: string): OfferView | undefined {
    for (const k of keys) {
      const hit = this.byKey.get(k)?.find((o) => o.id === id);
      if (hit) return hit;
    }
    return undefined;
  }

  dispose(): void {
    this.byKey.clear();
    this.changed.dispose();
  }
}

export interface OfferRunResult {
  ok: boolean;
  /** One line for the pane: started, finished, or why it failed. Never the command's output beyond a short error tail. */
  message: string;
}

/** How long a run is waited on before it is reported as started and left to carry on. */
const SETTLE_MS = 8000;
const ERROR_TAIL = 300;

/**
 * Run a `run` offer's command in a login shell, in `cwd`, detached so it
 * outlives the daemon (a launched editor must not die with it). Resolves with
 * the exit when it ends within a few seconds, or "started" when it is still
 * going; either way it keeps running.
 */
export function runOfferCommand(command: string, cwd: string): Promise<OfferRunResult> {
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    const done = (r: OfferRunResult) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };
    let child;
    try {
      child = spawn('/bin/zsh', ['-lc', command], { cwd, detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      done({ ok: false, message: `Could not start: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-ERROR_TAIL);
    });
    child.on('error', (err) => done({ ok: false, message: `Could not start: ${err.message}` }));
    child.on('exit', (code, signal) => {
      if (code === 0) done({ ok: true, message: 'Done.' });
      else done({ ok: false, message: `Failed (${signal ?? `exit ${code}`})${stderr.trim() ? `: ${stderr.trim()}` : '.'}` });
    });
    const timer = setTimeout(() => {
      child.stderr?.destroy();
      child.unref();
      done({ ok: true, message: 'Started.' });
    }, SETTLE_MS);
    timer.unref?.();
  });
}
