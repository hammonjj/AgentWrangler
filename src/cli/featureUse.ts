/**
 * `aw` subcommand usage (#214; `docs/plans/attention-metrics.md` § Feature usage): one
 * `feature.used` record per command run, so `aw metrics attention` can say which commands get used.
 *
 * Only the command's name is recorded (`cli.job.add`), never an argument, path, id or text. It goes
 * straight into the local attention log, so it works with the daemon stopped, and writes nothing
 * while `telemetry.attention` is off. A failure to write is swallowed: metrics never break a command.
 */
import * as path from 'node:path';
import { JsonSettings } from '../core/jsonStore';
import { ATTENTION_DIR, ATTENTION_SETTING_KEY, AttentionLog } from '../core/telemetry/attentionLog';
import { ATTENTION_VERSION, newReportId } from '../shared/attention';
import type { Command } from './args';

/**
 * The feature name a command is recorded under, or undefined for a command that is not a use of a
 * feature (`help`, `version`, and `metrics`, which would count its own reading).
 */
export function cliFeatureName(cmd: Command): string | undefined {
  switch (cmd.kind) {
    case 'help':
    case 'version':
    case 'metrics':
      return undefined;
    case 'web':
    case 'daemon':
      return `cli.${cmd.kind}.${cmd.action}`;
    case 'missionAct':
      return `cli.mission.${cmd.act}`;
    // Named by the command typed (#203): review, unread or snooze.
    case 'read':
      return `cli.${cmd.read === 'reviewed' ? 'review' : cmd.read === 'unread' ? 'unread' : 'snooze'}`;
    default:
      return `cli.${cmd.kind}`;
  }
}

/** Append the use of `cmd` to the attention log under `userDataDir`. Never throws. */
export function recordCliUse(cmd: Command, userDataDir: string, now: () => number = Date.now): void {
  const feature = cliFeatureName(cmd);
  if (!feature) return;
  try {
    const settings = new JsonSettings(path.join(userDataDir, 'settings.json'));
    const log = new AttentionLog(path.join(userDataDir, ATTENTION_DIR), { enabled: () => settings.get<boolean>(ATTENTION_SETTING_KEY, true) !== false });
    log.append({ v: ATTENTION_VERSION, id: `cli-${newReportId()}`, at: now(), client: 'cli', kind: 'feature.used', feature, via: 'cli' });
  } catch {
    // Metrics are best effort.
  }
}
