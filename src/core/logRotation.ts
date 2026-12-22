/**
 * Size-based rotation for the app's append-only logs (#234): `agent-wrangler.log`,
 * `logs/core-daemon.log` and the Codex host's log.
 *
 * Above `maxBytes` the file is renamed to `<file>.1`, an older `.1` to `.2` and so on, keeping
 * `keep` generations; the oldest falls off. Nothing is compressed or copied, so a rotation is a
 * few renames. A process still writing through an open descriptor keeps writing to the renamed
 * file (the descriptor follows the inode), which is why logs handed to a child as stdout/stderr
 * are rotated when they are opened, before the child gets them.
 */
import * as nodeFs from 'node:fs';

/** Above this a log is rotated. */
export const LOG_MAX_BYTES = 20 * 1024 * 1024;
/** Rotated generations kept beside the live file (`.1` … `.3`). */
export const LOG_KEEP = 3;

export interface RotationFs {
  statSync(file: string): { size: number };
  renameSync(from: string, to: string): void;
}

export interface RotationOptions {
  maxBytes?: number;
  keep?: number;
  fs?: RotationFs;
}

/** Rotate `file` now, whatever its size. A missing generation is skipped. */
export function rotateLog(file: string, opts: Pick<RotationOptions, 'keep' | 'fs'> = {}): void {
  const fs = opts.fs ?? nodeFs;
  const keep = Math.max(1, opts.keep ?? LOG_KEEP);
  // Oldest first, so each rename lands on a name just vacated (or replaces the one dropped).
  for (let i = keep - 1; i >= 1; i--) {
    try {
      fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    } catch {
      // No such generation yet.
    }
  }
  fs.renameSync(file, `${file}.1`);
}

/**
 * Rotate `file` if it is larger than `maxBytes`. True when it was rotated. A missing file, or
 * one that cannot be renamed, is left alone: rotation must never stop a log from opening.
 */
export function rotateLogIfOver(file: string, opts: RotationOptions = {}): boolean {
  const fs = opts.fs ?? nodeFs;
  try {
    if (fs.statSync(file).size <= (opts.maxBytes ?? LOG_MAX_BYTES)) return false;
    rotateLog(file, opts);
    return true;
  } catch {
    return false;
  }
}

/** The size of `file`, or 0 when there is none. */
export function logSize(file: string, fs: Pick<RotationFs, 'statSync'> = nodeFs): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}
