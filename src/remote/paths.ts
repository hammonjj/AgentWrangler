/**
 * Where the app keeps the access log.
 *
 * A fixed path under `~/.cache/agent-wrangler/`, deliberately **not**
 * `HostServices.storageDir`: every Agent Wrangler on the machine writes the
 * same log. `~/.cache/agent-wrangler/` is already established — dictation
 * keeps its whisper model there.
 */
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Who did what to the app, through what (#123): the access gate's log, written by
 * `authorize()` for every mutating action from the browser, `aw` and the app itself.
 */
export function accessAuditFile(): string {
  return path.join(os.homedir(), '.cache', 'agent-wrangler', 'access.log');
}
