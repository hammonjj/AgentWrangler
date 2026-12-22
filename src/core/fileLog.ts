/**
 * The app's own log: `<dataDir>/agent-wrangler.log`, one timestamped line per
 * message, also echoed to stdout.
 *
 * Rotated by size (#234, `logRotation.ts`): when the file is opened, and again
 * whenever what this process has written takes it past the cap. Bytes are
 * counted as they are written, so there is no `stat` per line; another process
 * appending to the same file (the launcher) is caught at the next open.
 * Written by the plain-Node host (#125) in the core daemon.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LOG_KEEP, LOG_MAX_BYTES, logSize, rotateLog, rotateLogIfOver } from './logRotation';

export const LOG_FILE_NAME = 'agent-wrangler.log';

export interface FileLog {
  (message: string): void;
  /** Close the file. Later messages still reach stdout; they are not written. */
  close(): void;
}

export interface FileLogOptions {
  echo?: boolean;
  /** Rotation cap; `LOG_MAX_BYTES` unless a test sets a small one. */
  maxBytes?: number;
  keep?: number;
}

export function startFileLog(dir: string, options: FileLogOptions = {}): FileLog {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, LOG_FILE_NAME);
  const maxBytes = options.maxBytes ?? LOG_MAX_BYTES;
  const keep = options.keep ?? LOG_KEEP;
  rotateLogIfOver(file, { maxBytes, keep });
  /** Undefined when the file cannot be opened: lines still reach stdout. */
  const openStream = (): fs.WriteStream | undefined => {
    try {
      // Opened synchronously, so the stream is bound to this file before any later rename.
      const s = fs.createWriteStream(file, { fd: fs.openSync(file, 'a'), flags: 'a' });
      // A failed write must not become an uncaught 'error' and take the process with it.
      s.on('error', () => undefined);
      return s;
    } catch {
      return undefined;
    }
  };
  let stream = openStream();
  let written = logSize(file);
  const echo = options.echo ?? true;
  const log = ((message: string) => {
    const line = `[${new Date().toISOString()}] ${message}`;
    if (stream) {
      const text = `${line}\n`;
      stream.write(text);
      written += Buffer.byteLength(text);
      if (written > maxBytes) {
        // The old stream's queued writes still land in the renamed file: its fd follows it.
        stream.end();
        try {
          rotateLog(file, { keep });
        } catch {
          // Could not rename; carry on appending rather than lose lines.
        }
        stream = openStream();
        // From zero even when the rename failed, so a stuck rename is retried once per cap, not per line.
        written = 0;
      }
    }
    // eslint-disable-next-line no-console
    if (echo) console.log(line);
  }) as FileLog;
  log.close = () => {
    stream?.end();
    stream = undefined;
  };
  return log;
}
