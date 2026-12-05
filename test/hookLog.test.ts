import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HookLog } from '../src/claude/hookLog';

const SID_A = 'aaaaaaaa-2222-3333-4444-555555555555';
const SID_B = 'bbbbbbbb-2222-3333-4444-555555555555';

/** A pid above the OS maximum: process.kill(pid, 0) reports ESRCH, i.e. dead. */
const DEAD_PID = 999_999;

function ev(sessionId: string, name: string, extra: Record<string, unknown> = {}): string {
  return `${JSON.stringify({ hook_event_name: name, session_id: sessionId, cwd: '/proj', ...extra })}\n`;
}

describe('HookLog', () => {
  let dir: string;
  let log: HookLog;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'aw-hooklog-'));
    log = new HookLog(() => undefined, dir);
  });
  afterEach(() => {
    log.dispose();
    return fsp.rm(dir, { recursive: true, force: true });
  });

  const write = (pid: number, body: string) => fsp.writeFile(path.join(dir, `${pid}.jsonl`), body, 'utf8');
  const append = (pid: number, body: string) => fsp.appendFile(path.join(dir, `${pid}.jsonl`), body, 'utf8');

  it('tolerates a missing directory', async () => {
    const missing = new HookLog(() => undefined, path.join(dir, 'nope'));
    await expect(missing.scanAll()).resolves.toBeUndefined();
    expect(missing.hasEverReported).toBe(false);
    missing.dispose();
  });

  it('reads events and reports per-session state', async () => {
    await write(1234, ev(SID_A, 'UserPromptSubmit') + ev(SID_A, 'PermissionRequest', { tool_name: 'Bash' }));
    await log.scanAll();
    expect(log.get(SID_A)).toMatchObject({ status: 'blocked', blockedReason: 'Bash', cwd: '/proj' });
    expect(log.hasEverReported).toBe(true);
  });

  it('is case-insensitive on session id', async () => {
    await write(1234, ev(SID_A.toUpperCase(), 'Stop'));
    await log.scanAll();
    expect(log.get(SID_A)?.status).toBe('waiting');
    expect(log.get(SID_A.toUpperCase())?.status).toBe('waiting');
  });

  it('reads only appended bytes on the next pass', async () => {
    await write(1234, ev(SID_A, 'UserPromptSubmit'));
    await log.scanAll();
    expect(log.get(SID_A)?.status).toBe('busy');

    await append(1234, ev(SID_A, 'Stop'));
    await log.scanAll();
    expect(log.get(SID_A)?.status).toBe('waiting');
  });

  it('skips a file whose size has not changed', async () => {
    await write(1234, ev(SID_A, 'Stop'));
    await log.scanAll();
    const first = log.get(SID_A)?.lastEventAtMs;
    await log.scanAll(); // no writes in between
    expect(log.get(SID_A)?.lastEventAtMs).toBe(first);
  });

  it('picks up a torn trailing line once it is completed', async () => {
    // Mid-write state: the last line has no newline yet.
    const partial = `${JSON.stringify({ hook_event_name: 'PermissionRequest', session_id: SID_A })}`;
    await write(1234, ev(SID_A, 'UserPromptSubmit') + partial.slice(0, 40));
    await log.scanAll();
    expect(log.get(SID_A)?.status).toBe('busy'); // partial line ignored, not misparsed

    // The writer finishes the line.
    await append(1234, `${partial.slice(40)}\n`);
    await log.scanAll();
    expect(log.get(SID_A)?.status).toBe('blocked');
  });

  it('recovers when a log is truncated or rotated', async () => {
    await write(1234, ev(SID_A, 'UserPromptSubmit') + ev(SID_A, 'PreToolUse', { tool_name: 'Bash' }));
    await log.scanAll();
    expect(log.get(SID_A)?.activeTool?.name).toBe('Bash');

    // Same pid, freshly truncated file with new content — offset must reset.
    await write(1234, ev(SID_A, 'Stop'));
    await log.scanAll();
    expect(log.get(SID_A)?.status).toBe('waiting');
  });

  it('keeps concurrent sessions separate across sharded files', async () => {
    // The $PPID sharding claim: two processes, two files, no interference.
    await write(1001, ev(SID_A, 'PermissionRequest', { tool_name: 'Write' }));
    await write(1002, ev(SID_B, 'PreToolUse', { tool_name: 'Bash' }));
    await log.scanAll();
    expect(log.get(SID_A)).toMatchObject({ status: 'blocked', blockedReason: 'Write' });
    expect(log.get(SID_B)?.activeTool?.name).toBe('Bash');
  });

  it('merges events for one session even if they land in different files', async () => {
    // Session identity comes from the payload, so a wrong or reused pid costs
    // file granularity but never correctness.
    await write(1001, ev(SID_A, 'UserPromptSubmit'));
    await write(1002, ev(SID_A, 'Stop'));
    await log.scanAll();
    expect(log.get(SID_A)?.status).toBe('waiting');
  });

  it('ignores files that are not <pid>.jsonl', async () => {
    await fsp.writeFile(path.join(dir, 'notes.txt'), ev(SID_A, 'Stop'), 'utf8');
    await fsp.writeFile(path.join(dir, 'events.jsonl'), ev(SID_A, 'Stop'), 'utf8');
    await log.scanAll();
    expect(log.get(SID_A)).toBeUndefined();
  });

  it('handles a large file by tailing the end without reading it whole', async () => {
    const filler = ev(SID_A, 'PostToolBatch').repeat(4000); // ~400 KB, past the tail chunk
    await write(1234, filler + ev(SID_A, 'PermissionRequest', { tool_name: 'Bash' }));
    await log.scanAll();
    expect(log.get(SID_A)?.status).toBe('blocked');
  });

  it('catches up on a backlog bigger than one read chunk', async () => {
    // The wedge this guards: a read is capped at MAX_CHUNK_BYTES, so a window
    // that falls behind on a busy log used to record the whole file size as
    // "examined" and skip the rest until the file grew again. A log that then
    // went quiet left the session frozen at an old event — which the status
    // rules read as silence, i.e. Possibly stuck, while the window next door
    // showed it busy.
    await write(1234, ev(SID_A, 'UserPromptSubmit'));
    await log.scanAll();
    expect(log.get(SID_A)?.status).toBe('busy');

    // > 1 MB of events arrive between passes, ending in the one that matters.
    await append(1234, ev(SID_A, 'PostToolBatch').repeat(12_000) + ev(SID_A, 'Stop'));
    await log.scanAll(); // one pass, however far behind it was
    expect(log.get(SID_A)?.status).toBe('waiting');

    // And the file is not re-read once it stops growing.
    const settled = log.get(SID_A)?.lastEventAtMs;
    await log.scanAll();
    expect(log.get(SID_A)?.lastEventAtMs).toBe(settled);
  });

  it('skips a single line too large to ever assemble', async () => {
    // A payload bigger than a whole chunk can never be split into lines, so the
    // cursor has to step over it; parking on it would freeze the session's
    // clock for the life of the window.
    const huge = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: SID_A, blob: 'x'.repeat(1_200_000) });
    await write(1234, ev(SID_A, 'UserPromptSubmit') + `${huge}\n` + ev(SID_A, 'Stop'));
    await log.scanAll();
    expect(log.get(SID_A)?.status).toBe('waiting'); // read past the monster to the Stop
  });

  it('prunes logs of dead processes outside the ended window', async () => {
    await write(DEAD_PID, ev(SID_A, 'SessionEnd'));
    const file = path.join(dir, `${DEAD_PID}.jsonl`);
    const old = new Date(Date.now() - 72 * 3_600_000);
    await fsp.utimes(file, old, old);

    await log.prune(48 * 3_600_000);
    await expect(fsp.stat(file)).rejects.toThrow();
  });

  it('keeps a dead process log that is still inside the ended window', async () => {
    await write(DEAD_PID, ev(SID_A, 'SessionEnd'));
    await log.prune(48 * 3_600_000);
    expect((await fsp.stat(path.join(dir, `${DEAD_PID}.jsonl`))).isFile()).toBe(true);
  });

  it('never deletes a live process log, however old', async () => {
    const file = path.join(dir, `${process.pid}.jsonl`);
    await write(process.pid, ev(SID_A, 'Stop'));
    const old = new Date(Date.now() - 500 * 3_600_000);
    await fsp.utimes(file, old, old);

    await log.prune(48 * 3_600_000);
    expect((await fsp.stat(file)).isFile()).toBe(true);
  });

  it('fires a change event when new events arrive', async () => {
    let fired = 0;
    log.onDidChange(() => fired++);
    await write(1234, ev(SID_A, 'Stop'));
    await log.scanAll();
    expect(fired).toBe(1);
    await log.scanAll(); // nothing new
    expect(fired).toBe(1);
  });

  it('flags a turn whose start it only learned from the backlog', async () => {
    // Every line of a first read is stamped with one receipt time, so the turn
    // could be seconds or hours old. Consumers must not render it as elapsed.
    await write(1234, ev(SID_A, 'UserPromptSubmit') + ev(SID_A, 'PreToolUse', { tool_name: 'Bash' }));
    await log.scanAll();
    expect(log.get(SID_A)).toMatchObject({ status: 'busy', turnStartUncertain: true });

    // A prompt we actually watch arrive is trustworthy again.
    await append(1234, ev(SID_A, 'Stop') + ev(SID_A, 'UserPromptSubmit'));
    await log.scanAll();
    expect(log.get(SID_A)?.turnStartUncertain).toBe(false);
  });

  describe('permission decisions', () => {
    const REQ = '1234-999';
    const marker = () => path.join(dir, 'requests', REQ);
    const decisionFile = () => path.join(dir, 'decisions', `${REQ}.json`);

    const openPrompt = async () => {
      await fsp.mkdir(path.join(dir, 'requests'), { recursive: true });
      await fsp.writeFile(marker(), '', 'utf8');
      await write(
        1234,
        ev(SID_A, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'ls' } }) +
          ev(SID_A, 'AgentWranglerPermissionPending', { request_id: REQ }),
      );
      await log.scanAll();
    };

    it('knows whether the hook script is still waiting', async () => {
      await openPrompt();
      expect(log.get(SID_A)?.permissionRequestId).toBe(REQ);
      expect(log.pendingRequestExists(REQ)).toBe(true);
      expect(log.pendingRequestExists('nope')).toBe(false);
      expect(log.pendingRequestExists('../../etc/passwd')).toBe(false); // ids are `<pid>-<pid>` only
    });

    it('writes the decision the script is polling for, then hides the buttons', async () => {
      await openPrompt();
      let fired = 0;
      log.onDidChange(() => fired++);

      expect(await log.decide(SID_A, 'allow')).toBe(true);
      const written = JSON.parse(await fsp.readFile(decisionFile(), 'utf8'));
      expect(written).toEqual({
        hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
      });
      expect(log.get(SID_A)?.permissionRequestId).toBeUndefined();
      // Status is left to the events that follow: the dialog may have won the race.
      expect(log.get(SID_A)?.status).toBe('blocked');
      expect(fired).toBe(1);
    });

    it('hands the suggested rules back for an Always allow', async () => {
      // What Claude Code's own "don't ask again" would have applied, returned
      // verbatim in the allow decision — it applies and persists them itself.
      const suggestion = {
        type: 'addRules',
        destination: 'localSettings',
        behavior: 'allow',
        rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }],
      };
      await fsp.mkdir(path.join(dir, 'requests'), { recursive: true });
      await fsp.writeFile(marker(), '', 'utf8');
      await write(
        1234,
        ev(SID_A, 'PermissionRequest', {
          tool_name: 'Bash',
          tool_input: { command: 'ls' },
          permission_suggestions: [suggestion],
        }) + ev(SID_A, 'AgentWranglerPermissionPending', { request_id: REQ }),
      );
      await log.scanAll();

      expect(await log.decide(SID_A, 'always')).toBe(true);
      const written = JSON.parse(await fsp.readFile(decisionFile(), 'utf8'));
      expect(written.hookSpecificOutput.decision).toEqual({
        behavior: 'allow',
        updatedPermissions: [suggestion],
      });
    });

    it('falls back to a plain allow when the payload suggested no rule', async () => {
      await openPrompt(); // no permission_suggestions on it
      expect(await log.decide(SID_A, 'always')).toBe(true);
      const written = JSON.parse(await fsp.readFile(decisionFile(), 'utf8'));
      expect(written.hookSpecificOutput.decision).toEqual({ behavior: 'allow' });
    });

    it('denies with a message, as Claude Code requires', async () => {
      await openPrompt();
      expect(await log.decide(SID_A, 'deny')).toBe(true);
      const written = JSON.parse(await fsp.readFile(decisionFile(), 'utf8'));
      expect(written.hookSpecificOutput.decision.behavior).toBe('deny');
      expect(typeof written.hookSpecificOutput.decision.message).toBe('string');
    });

    it('answers the prompt the caller named', async () => {
      await openPrompt();
      expect(await log.decide(SID_A, 'allow', REQ)).toBe(true);
      const written = JSON.parse(await fsp.readFile(decisionFile(), 'utf8'));
      expect(written.hookSpecificOutput.decision).toEqual({ behavior: 'allow' });
    });

    it('refuses an answer meant for a prompt the session has moved on from', async () => {
      // The hazard this guards: a card is drawn for one prompt, that prompt is
      // answered elsewhere, a second prompt opens, and the stale button is
      // pressed. Without the check the click would allow the *replacement*.
      await openPrompt();
      const stale = REQ;

      const second = '1234-1000';
      await fsp.writeFile(path.join(dir, 'requests', second), '', 'utf8');
      await append(
        1234,
        ev(SID_A, 'PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'rm -rf build' } }) +
          ev(SID_A, 'AgentWranglerPermissionPending', { request_id: second }),
      );
      await log.scanAll();
      expect(log.get(SID_A)?.permissionRequestId).toBe(second);

      expect(await log.decide(SID_A, 'allow', stale)).toBe(false);
      await expect(fsp.stat(decisionFile())).rejects.toThrow(); // the old prompt
      await expect(fsp.stat(path.join(dir, 'decisions', `${second}.json`))).rejects.toThrow(); // and the new one
      expect(log.get(SID_A)?.permissionRequestId).toBe(second); // still answerable

      // Naming the prompt that is actually open still works.
      expect(await log.decide(SID_A, 'allow', second)).toBe(true);
    });

    it('still answers whatever is open when the caller names nothing', async () => {
      // Callers that genuinely mean "the current prompt" keep the old behaviour.
      await openPrompt();
      expect(await log.decide(SID_A, 'allow')).toBe(true);
    });

    it('leaves no temp file behind, and names it per process', async () => {
      // Two windows answering one prompt would otherwise interleave writes into
      // a single temp path and both rename it, tearing the file the hook reads.
      await openPrompt();
      expect(await log.decide(SID_A, 'allow')).toBe(true);
      const left = await fsp.readdir(path.join(dir, 'decisions'));
      expect(left).toEqual([`${REQ}.json`]);
    });

    it('refuses when there is nothing left to answer', async () => {
      await openPrompt();
      await fsp.unlink(marker()); // the script already exited
      expect(await log.decide(SID_A, 'allow')).toBe(false);
      expect(await log.decide(SID_B, 'allow')).toBe(false); // unknown session
      await expect(fsp.stat(decisionFile())).rejects.toThrow();
    });

    it('releases the script once the log shows the prompt was answered in Claude Code', async () => {
      await openPrompt();
      await append(1234, ev(SID_A, 'PreToolUse', { tool_name: 'Bash' }));
      await log.scanAll();
      expect(log.get(SID_A)?.status).toBe('busy');
      // unlink is fire-and-forget; give it a tick.
      await new Promise((r) => setTimeout(r, 20));
      await expect(fsp.stat(marker())).rejects.toThrow();
    });
  });

  it('reports completed turns, but never ones replayed from the backlog', async () => {
    const durations: number[] = [];
    log.onTurnCompleted((ms) => durations.push(ms));

    // Backlog: a whole turn in one read measures ~0 and is not real data.
    await write(1234, ev(SID_A, 'UserPromptSubmit') + ev(SID_A, 'Stop'));
    await log.scanAll();
    expect(durations).toEqual([]);

    // Live: the prompt and the Stop arrive in separate reads, so the gap is real.
    await append(1234, ev(SID_A, 'UserPromptSubmit'));
    await log.scanAll();
    await new Promise((r) => setTimeout(r, 25));
    await append(1234, ev(SID_A, 'Stop'));
    await log.scanAll();
    expect(durations).toHaveLength(1);
    expect(durations[0]).toBeGreaterThanOrEqual(20);
  });

  it('reports a person typing a prompt (#203), never a backlog replay or a task notification', async () => {
    const prompts: string[] = [];
    log.onPromptSubmitted((e) => prompts.push(e.sessionId));

    await write(1234, ev(SID_A, 'UserPromptSubmit', { prompt: 'synthetic' }) + ev(SID_A, 'Stop'));
    await log.scanAll();
    expect(prompts).toEqual([]);

    await append(1234, ev(SID_A, 'UserPromptSubmit', { prompt: '<task-notification><task-id>x</task-id></task-notification>' }));
    await log.scanAll();
    expect(prompts).toEqual([]);

    await append(1234, ev(SID_A, 'Stop') + ev(SID_A.toUpperCase(), 'UserPromptSubmit', { prompt: 'synthetic follow-up' }));
    await log.scanAll();
    expect(prompts).toEqual([SID_A]);
  });
});
