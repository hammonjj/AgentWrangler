/**
 * `aw`'s command line, parsed. Pure.
 */
import { parseSince, parseUntil } from '../core/telemetry/attentionReport';
import { parseSnoozeChoice, type ReadState, type SnoozeChoice } from '../shared/readState';
import type { WorkerActionSpec } from '../shared/workSteering';
import { offerSpecsOf, parseOfferArg, type OfferKind, type OfferSpec } from '../shared/replyShortcuts';

export type Command =
  | { kind: 'help' }
  | { kind: 'version' }
  | { kind: 'status'; json: boolean }
  | { kind: 'sessions'; json: boolean }
  | { kind: 'session'; json: boolean; ref: string }
  | { kind: 'attach'; ref: string }
  /** `text` undefined: read it from stdin (`aw send <id> -`). */
  | { kind: 'send'; ref: string; text: string | undefined }
  | { kind: 'stop'; ref: string; force: boolean }
  /**
   * Set the session's nickname, or clear it (`name` ''). `ref` undefined: the
   * conversation this shell belongs to (`originOf`).
   */
  | { kind: 'rename'; ref: string | undefined; name: string; json: boolean }
  /**
   * `aw offer` (#231): buttons under this conversation's turn, in the order given. Always the
   * conversation this shell belongs to. An empty list (`--clear`) takes them away.
   */
  | { kind: 'offer'; offers: OfferSpec[]; json: boolean }
  /**
   * Triage read state (#203): `aw review <id>`, `aw unread <id>`, `aw snooze <id> [1h|3h|tomorrow]`.
   * `snooze`: how long; the CLI turns it into a time (tomorrow is 9:00 local).
   */
  | { kind: 'read'; ref: string; read: ReadState; snooze?: SnoozeChoice; json: boolean }
  /** Parking (#210): `aw park <id>`, `aw unpark <id>`. */
  | { kind: 'park'; ref: string; park: boolean; json: boolean }
  | { kind: 'projects'; json: boolean }
  /**
   * `delegate` (#82) is the handoff: the planner decides one task or several.
   * `task` is the explicit single-task shortcut (#80). For both: `objective`
   * undefined: read it from stdin (`aw delegate -`). `folder` undefined: the
   * current directory. `harness` undefined: let the resolver choose.
   */
  | { kind: 'delegate' | 'task'; objective: string | undefined; criteria: string[]; folder: string | undefined; harness: 'claude' | 'codex' | undefined; json: boolean }
  | { kind: 'tasks'; json: boolean }
  /**
   * Agent mission control, read-only: missions with their state, task
   * states, checks, branch, diff stat and what each waits on. `all`: finished
   * ones too. `mine`: only the ones this conversation's agent delegated.
   */
  | { kind: 'missions'; json: boolean; all: boolean; mine: boolean }
  | { kind: 'mission'; json: boolean; ref: string }
  /**
   * A durable agent acting on a mission it delegated, under its grant (off by
   * default, set per agent in Preferences). Only from inside the agent's own
   * conversation. `how`: the finish (required for `finish`, optional for
   * `accept`); `merge-local` only ever asks the user.
   */
  /** `aw mission remove <id…>`: delete finished missions' records, from any shell. Irreversible. */
  | { kind: 'missionRemove'; refs: string[]; json: boolean }
  | { kind: 'missionAct'; act: 'accept' | 'finish' | 'cancel'; ref: string; /** More ids after the first: `cancel` only, from the owner's terminal. */ more?: string[]; how?: 'merge-local' | 'pull-request' | 'keep' | 'discard'; task?: string; json: boolean }
  /**
   * A durable agent proposes a memory update for its user to approve (#180):
   * `remember` adds an item (`text` undefined: read stdin), `forget` removes
   * one by id. Only from inside an agent's conversation, which is the origin.
   */
  | { kind: 'remember'; text: string | undefined; memoryKind: string | undefined; json: boolean }
  | { kind: 'forget'; itemId: string; json: boolean }
  /** `open`: sign this Mac's default browser in. `url`: print the single-use link instead (#127). */
  | { kind: 'web'; action: 'open' | 'url' }
  /** Start pairing a device on the home network: a QR code and a code, for five minutes (#137). */
  | { kind: 'webPair' }
  /** The browser devices, or revoke one (`id`: an id or a unique prefix) (#137). */
  | { kind: 'webDevices'; json: boolean }
  | { kind: 'webRevoke'; id: string }
  /**
   * The core daemon (#130). `start` installs or starts it; `stop` signals it
   * (`all`: hosted conversations end too, as ⌥⌘Q); `status` reads its manifest
   * and probes its socket. None of them need the control socket to answer.
   */
  | { kind: 'daemon'; action: 'start' | 'stop' | 'status'; all: boolean; json: boolean }
  /**
   * `aw metrics attention` (#201): the attention records summarised, read straight from the
   * data folder, so it works with the daemon stopped. `sinceMs`: how far back from `untilMs`
   * (default now). `compare` (#202): an earlier `--json` report to compare with, `true` for the
   * default baseline path. `snapshot`: also write the `--json` summary to the snapshots folder.
   */
  | { kind: 'metrics'; what: 'attention' | 'resume'; sinceMs: number; json: boolean; untilMs?: number; compare?: string | true; snapshot?: true }
  /** `aw doctor` (#236): what AW holds and what may have leaked. Read-only, from the data folder. */
  | { kind: 'doctor'; json: boolean }
  /**
   * Child conversations (#198), from inside a durable agent's conversation
   * only, on its own children only (scoped by the core, not here). `prompt` /
   * `text` undefined: read stdin. `provider` undefined: the agent's own.
   * `folder` undefined: the conversation's own folder.
   */
  | { kind: 'childSpawn'; prompt: string | undefined; provider?: 'claude' | 'codex'; folder?: string; name?: string; workId?: string; spawnKey?: string; retryOf?: string; json: boolean }
  | { kind: 'childList'; json: boolean }
  | { kind: 'childSend'; ref: string; text: string | undefined }
  | { kind: 'childRead'; ref: string; last?: number; json: boolean }
  | { kind: 'childStop'; ref: string; force: boolean }
  | { kind: 'childDone'; ref: string; discard: boolean; json: boolean }
  /**
   * Work items (#242): the user from their own terminal, or a durable agent's
   * conversation on its own work (scoped by the core). `folder`: a project.
   */
  | { kind: 'workCreate'; objective: string; title?: string; criteria?: string[]; folder?: string; agent?: string; createKey?: string; json: boolean }
  | { kind: 'workList'; all: boolean; json: boolean }
  | { kind: 'workShow'; ref: string; json: boolean }
  | { kind: 'workUpdate'; ref: string; change: WorkChange; json: boolean }
  | { kind: 'workLink'; ref: string; child: string; json: boolean }
  | { kind: 'workReport'; summary: string; json: boolean }
  | { kind: 'workReview'; ref: string; json: boolean }
  /** #252. `stdin`: the message or retry prompt is read from there. */
  | { kind: 'workAct'; ref: string; spec: WorkerActionSpec; requestId?: string; expectedVersion?: number; stdin?: boolean; json: boolean }
  /**
   * `aw job add`: create a scheduled job. It is created OFF; only the user turns it
   * on, in Jobs. `prompt` undefined: read stdin. `folder` undefined: the current directory.
   * `input` is the job form's shape, checked again by the core (`sanitizeJobInput`).
   */
  | { kind: 'jobAdd'; prompt: string | undefined; folder: string | undefined; input: Record<string, unknown>; json: boolean };

export const USAGE = `aw — Agent Wrangler from a terminal

Usage:
  aw status                 what Agent Wrangler is doing (works with the app quit)
  aw sessions               the sessions in the table (works with the app quit)
  aw session <id>           one session in detail
  aw attach <id>            follow a session Agent Wrangler runs, read-only (Ctrl-C to stop)
  aw send <id> <text…>      send a message to a session Agent Wrangler runs ("-" reads stdin)
  aw stop <id> [--force]    end the process running a session (--force: even mid-turn); also
                            takes a host id or session id that aw doctor lists with no row
  aw doctor [--json]        what Agent Wrangler holds on this Mac and what may have leaked:
                            session hosts with no row, gone hosts' files, runtimes, log sizes,
                            worktrees. Read-only; works with the daemon stopped
  aw rename <name…>         name the conversation this shell belongs to, as Rename… does
      --session <id>        another session instead (not from inside an agent's shell)
      --clear               go back to the session's own title
  aw offer [options]        from inside a conversation, before ending a turn: offer one-click
                            next steps as buttons under it (replaces earlier ones; sending
                            any message clears them). Each option repeats, in order:
      --reply "Label=text"  send this text as the next message
      --url "Label=https://…"  open this link in the browser that clicked
      --run "Label=command" run this shell command on the Mac, in the conversation's folder
                            (shown on the button; nothing runs until it is pressed)
      --clear               take the buttons away
  aw review <id>           mark a session reviewed, as the row menu does: every device sees it
  aw unread <id>            mark it unread again
  aw snooze <id> [1h|3h|tomorrow]  put it off (default 1h; tomorrow is 9:00); it comes back unread
  aw park <id>              put a finished session away in the Inbox's Parked group; nothing
                            stops, and it comes back when it works, asks or finishes a turn
  aw unpark <id>            bring a parked session back to Your turn, unread
  aw projects               the project folders the launcher offers
  aw delegate <objective…>  hand work to Agent Wrangler: a read-only planner decides whether
                            it is one task or several, and it waits for you to approve the
                            proposal or the plan in the app ("-" reads the objective from stdin)
      --criteria "a; b"     acceptance criteria, separated by semicolons
      --folder <dir>        the repository (default: the current directory)
      --claude | --codex    which agent to prefer (default: let routing choose)
  aw task <objective…>      shortcut: always one task, no planner (same options as delegate)
  aw tasks                  tasks that are not finished
  aw missions [--all] [--mine]  missions, read-only: state, each task's state and checks,
                            branch, diff stat, and what each is waiting on
                            (--all: finished ones too; --mine: only this agent's own)
  aw mission <id>           one mission in detail (id: the full id, or 4+ characters of
                            its start or end)
  aw mission accept <id> [--task <key>] [--finish <how>]
  aw mission finish <id> <how>   how: merge-local, pull-request, keep or discard
                            accept and finish: from inside a durable agent's conversation, with its
                            mission grant on (Preferences, off by default), on a mission that agent
                            delegated, once its checks passed. merge-local is never done by an
                            agent: it asks you to confirm in Missions
  aw mission cancel <id…>   cancel missions from any shell, no grant and no dialog (sessions end;
                            worktrees and branches stay)
  aw mission remove <id…>   delete finished (cancelled, completed, failed) missions' records,
                            diffs and logs, from any shell. Irreversible; worktrees and branches stay
  aw remember <text…>       from inside a durable agent's conversation: propose a memory note;
                            stored only once the user approves it in the app ("-" reads stdin)
      --kind <kind>         decision (default), preference, question or work
  aw forget <id>            from inside a durable agent's conversation: propose removing a note
  aw child spawn "<prompt…>"  from inside a durable agent's conversation: start a child
                            conversation in a new worktree and branch (child/<name>) cut from
                            this repository's HEAD ("-" reads the prompt from stdin)
      --claude | --codex    which harness (default: the agent's own)
      --folder <dir>        another repository (default: this conversation's folder)
      --name <name>         a short name for the worktree and branch (default: from the prompt)
  aw child list             your children and their status
  aw child read <id> [--last N]  a child's newest messages (default 20)
  aw child send <id> <text…>     message a child ("-" reads stdin); an idle one resumes
  aw child stop <id> [--force]   stop a child's process (--force: even mid-turn)
  aw child done <id> [--discard] once its branch is merged: remove its worktree and finish
                            it. Refuses while its branch is unmerged or its tree is dirty
                            (--discard: throw that work away; an unmerged branch is kept)
      --work <id>           the work item it is for (default: one of its own)
      --key <key>           reuse a key to retry a spawn without starting a second child
      --retry <workerId>    with --work: another attempt at that worker
  aw work create "<objective>"   record work; from a durable agent's conversation it is that
                            agent's (your own terminal: --agent <id>)
      --title <t> --criteria <c> (repeatable) --folder <dir> --key <key>
  aw work list [--all]      open work (--all: closed too)
  aw work show <id>         one item: workers, evidence, what is verified and merged
  aw work update <id>       --state active|completed|failed|cancelled,
                            --verification verified|rejected|unverified,
                            --evidence <text> [--passed|--failed] [--commit <sha>] [--worker <id>],
                            --criteria <c> (replaces), --discard <workerId>,
                            --close accepted|abandoned, --version <n>,
                            --merged <workerId> --commit <sha> (a merge git cannot see by itself)
  aw work link <id> <child>  put an older child, which has no work record, on a work item
  aw work report "<text>"   from a child conversation: say the work is done, and how it was checked
  aw work review <id>       checks made and missing, each worker's branch, and whether it failed,
                            is partial, verified or merged
  aw work send <id> <workerId> <text…>  message one worker ("-" reads stdin)
  aw work stop <id> <workerId>   stop one worker; its worktree is kept
  aw work cancel <id>       cancel the objective: stop its workers, take no new ones, remove nothing
  aw work retry <id> <workerId> [<prompt…>] [--claude|--codex]   another attempt, in a new worktree
  aw work done <id> <workerId> [--discard]  remove a finished worker's worktree
      --key <key>           send the same key again and nothing runs twice
      --version <n>         refuse if the work changed since version n
  aw job add <name…> --at HH:MM --prompt "<text>"   create a scheduled job. It is created OFF:
                            you review and turn it on in Jobs (#/jobs); nothing runs before
      --days <days>         daily, weekdays (default), weekends, or a list: mon,wed,fri
      --every <30m|2h> --until HH:MM   repeat through the day from --at
      --prompt "<text>"     what the session is told ("-" or omitted: read stdin)
      --folder <dir>        where it works (default: the current directory), or "global"
      --claude | --codex    which agent (default: claude)
      --model <m> --effort <e>   as the launcher's pickers
      --mode <mode>         default, acceptEdits, plan or dontAsk (Claude; default: default)
      --allow "<rule>"      a permission rule approved without asking, e.g. "Bash(gh pr view:*)"; repeatable
      --notify              say when a run finishes its turn
      --overlap             start a slot even while the last run is still working
  aw web open               open the workbench in your default browser, signed in
  aw web url               print a single-use sign-in link instead (good once, for 2 minutes)
  aw web pair               pair a phone or tablet on your home network: shows a QR code to
                            scan and a code to type (good once, for 5 minutes)
  aw web devices            the browsers that can sign in, on this Mac and paired
  aw web devices revoke <id>  sign one out for good; its open tabs disconnect at once
  aw daemon start           start the background service that runs Agent Wrangler, or move it
                            onto this build (opening the app does the same)
  aw daemon stop [--all]    stop it; conversations in session hosts keep running
                            (--all: end them too)
  aw daemon status          whether it is running: pid, build, uptime
  aw metrics attention [--since 7d] [--json]
                            how sessions that need you got noticed and handled: time to first
                            look, unread backlog, decision latency, load, notifications. Read
                            from the local attention records; --json has no session ids.
                            --until 2026-12-04  end the window then (that day included)
                            --compare [file]    each figure next to an earlier --json report
                                                (default: attention/snapshots/baseline.json)
                            --snapshot          also keep the --json summary in
                                                attention/snapshots/YYYY-MM-DD.json (never pruned)
  aw metrics resume [--since 7d] [--json]
                            how long tabs took to show current state after a page load, a return
                            or a dropped link: p50/p95 by scenario with sample counts

<id> is a session id, a unique prefix of one (4+ characters), or a key like claude:<id>.
--json prints the raw result for status, sessions, session, projects, delegate, task, tasks, missions, mission, rename, review, unread, snooze, park, unpark and web devices.
`;

export function parseArgs(argv: readonly string[]): Command | { error: string } {
  // First, because everything after the id is the message, `--help` included.
  if (argv[0] === 'send') return parseSend(argv.slice(1));
  // First too: its options take values, and the objective is free text.
  if (argv[0] === 'task' || argv[0] === 'delegate') return parseHandoff(argv[0], argv.slice(1));
  if (argv[0] === 'remember') return parseRemember(argv.slice(1));
  if (argv[0] === 'job') return parseJob(argv.slice(1));
  if (argv[0] === 'rename') return parseRename(argv.slice(1));
  if (argv[0] === 'offer') return parseOffer(argv.slice(1));
  if (argv[0] === 'review' || argv[0] === 'unread' || argv[0] === 'snooze') return parseRead(argv[0], argv.slice(1));
  if (argv[0] === 'park' || argv[0] === 'unpark') return parsePark(argv[0], argv.slice(1));
  // Its options take values (`--task t1`, `--finish keep`).
  if (argv[0] === 'mission') return parseMission(argv.slice(1));
  // Free text after the id or among options.
  if (argv[0] === 'child') return parseChild(argv.slice(1));
  if (argv[0] === 'work') return parseWork(argv.slice(1));
  // `--since` takes a value.
  if (argv[0] === 'metrics') return parseMetrics(argv.slice(1));
  const flags = new Set(argv.filter((a) => a.startsWith('--')));
  const words = argv.filter((a) => !a.startsWith('--') || a === '--');
  if (flags.has('--help') || argv.includes('-h')) return { kind: 'help' };
  if (flags.has('--version')) return { kind: 'version' };
  const [name, ...rest] = words.filter((w) => w !== '-h');
  const json = flags.has('--json');
  const allowed = (...ok: string[]) => {
    const bad = [...flags].filter((f) => !ok.includes(f));
    return bad.length > 0 ? { error: `aw ${name}: unknown option ${bad[0]}` } : undefined;
  };
  const takesRef = ['session', 'show', 'attach', 'stop'].includes(name ?? '');
  // `aw stop abcd -f` must not quietly stop without force, nor `aw stop a b` stop only one.
  const extra = rest.find((w, i) => w.startsWith('-') || i >= (takesRef ? 1 : 0));
  const checked = ['status', 'sessions', 'ls', 'session', 'show', 'attach', 'stop', 'projects', 'tasks', 'missions'];
  if (extra !== undefined && checked.includes(name ?? '')) {
    return { error: extra.startsWith('-') ? `aw ${name}: unknown option ${extra}` : `aw ${name}: unexpected "${extra}"` };
  }
  const needRef = () => (rest[0] ? undefined : { error: `aw ${name}: which session? Give its id.` });

  switch (name) {
    case undefined:
    case 'help':
      return { kind: 'help' };
    case 'version':
      return { kind: 'version' };
    case 'status':
      return allowed('--json') ?? { kind: 'status', json };
    case 'doctor':
      return allowed('--json') ?? { kind: 'doctor', json };
    case 'sessions':
    case 'ls':
      return allowed('--json') ?? { kind: 'sessions', json };
    case 'session':
    case 'show':
      return allowed('--json') ?? needRef() ?? { kind: 'session', json, ref: rest[0] };
    case 'attach':
      return allowed() ?? needRef() ?? { kind: 'attach', ref: rest[0] };
    case 'send':
      return { error: 'aw send: put send first: aw send <id> <text…>' };
    case 'stop':
      return allowed('--force') ?? needRef() ?? { kind: 'stop', ref: rest[0], force: flags.has('--force') };
    case 'projects':
      return allowed('--json') ?? { kind: 'projects', json };
    case 'tasks':
      return allowed('--json') ?? { kind: 'tasks', json };
    case 'missions':
      return allowed('--json', '--all', '--mine') ?? { kind: 'missions', json, all: flags.has('--all'), mine: flags.has('--mine') };
    case 'forget': {
      const bad = allowed('--json');
      if (bad) return bad;
      if (!rest[0]) return { error: 'aw forget: which note? Give its id, like m-1a2b3c4d.' };
      if (rest.length > 1) return { error: `aw forget: unexpected "${rest[1]}"` };
      return { kind: 'forget', itemId: rest[0], json };
    }
    case 'web': {
      const [action, ...more] = rest;
      if (action === 'devices') {
        const [sub, id, ...extra] = more;
        if (sub === undefined) return allowed('--json') ?? { kind: 'webDevices', json };
        if (sub !== 'revoke') return { error: `aw web devices: unexpected "${sub}" (aw web devices, aw web devices revoke <id>)` };
        const bad = allowed();
        if (bad) return bad;
        if (!id) return { error: 'aw web devices revoke: which device? Give its id (aw web devices lists them).' };
        if (extra.length > 0) return { error: `aw web devices revoke: unexpected "${extra[0]}"` };
        return { kind: 'webRevoke', id };
      }
      const bad = allowed();
      if (bad) return bad;
      if (action !== 'open' && action !== 'url' && action !== 'pair') {
        return { error: 'aw web: open, url, pair or devices? (aw web open, aw web url, aw web pair, aw web devices)' };
      }
      if (more.length > 0) return { error: `aw web ${action}: unexpected "${more[0]}"` };
      return action === 'pair' ? { kind: 'webPair' } : { kind: 'web', action };
    }
    case 'daemon': {
      const [action, ...more] = rest;
      if (action !== 'start' && action !== 'stop' && action !== 'status') {
        return { error: 'aw daemon: start, stop or status? (aw daemon start, aw daemon stop [--all], aw daemon status)' };
      }
      const bad = action === 'stop' ? allowed('--all') : action === 'status' ? allowed('--json') : allowed();
      if (bad) return bad;
      if (more.length > 0) return { error: `aw daemon ${action}: unexpected "${more[0]}"` };
      return { kind: 'daemon', action, all: flags.has('--all'), json };
    }
    default:
      return { error: `aw: no command "${name}". Run aw help.` };
  }
}

function parseSend(tail: readonly string[]): Command | { error: string } {
  const ref = tail[0];
  if (!ref || ref.startsWith('--')) return { error: 'aw send: which session? Give its id, then the message.' };
  const words = tail.slice(1);
  if (words.length === 0) return { error: 'aw send: what should it say? Give the message, or "-" to read it from stdin.' };
  if (words.length === 1 && words[0] === '-') return { kind: 'send', ref, text: undefined };
  const text = words.join(' ');
  if (text.trim().length === 0) return { error: 'aw send: the message is empty.' };
  return { kind: 'send', ref, text };
}

/** `aw remember [--kind <kind>] [--json] <text…>`. `--` ends the options. */
function parseRemember(tail: readonly string[]): Command | { error: string } {
  const words: string[] = [];
  let memoryKind: string | undefined;
  let json = false;
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i];
    if (a === '--') {
      words.push(...tail.slice(i + 1));
      break;
    }
    if (a === '--kind') {
      const value = tail[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: 'aw remember: --kind needs a value: decision, preference, question or work.' };
      memoryKind = value;
      i++;
      continue;
    }
    if (a === '--json') {
      json = true;
      continue;
    }
    if (a === '--help' || a === '-h') return { kind: 'help' };
    if (a.startsWith('--')) return { error: `aw remember: unknown option ${a}` };
    words.push(a);
  }
  if (words.length === 0) return { error: 'aw remember: what should be remembered? Give one short line, or "-" to read it from stdin.' };
  if (words.length === 1 && words[0] === '-') return { kind: 'remember', text: undefined, memoryKind, json };
  const text = words.join(' ');
  if (text.trim().length === 0) return { error: 'aw remember: the note is empty.' };
  return { kind: 'remember', text, memoryKind, json };
}

const DAY_INDEX: Record<string, number> = { sun: 0, mon: 1, tue: 2, wed: 3, thu: 4, fri: 5, sat: 6 };

/** `--days`: daily, weekdays, weekends, or a comma list of day names. Undefined: not understood. */
export function parseDays(v: string): number[] | undefined {
  const s = v.trim().toLowerCase();
  if (s === 'daily' || s === 'every' || s === 'everyday') return [0, 1, 2, 3, 4, 5, 6];
  if (s === 'weekdays') return [1, 2, 3, 4, 5];
  if (s === 'weekends') return [0, 6];
  const out = new Set<number>();
  for (const part of s.split(',')) {
    const d = DAY_INDEX[part.trim().slice(0, 3)];
    if (d === undefined || part.trim().length < 3) return undefined;
    out.add(d);
  }
  return out.size ? [...out].sort((a, b) => a - b) : undefined;
}

/** `--every`: `30m`, `2h`, or bare minutes. Undefined: not understood. */
export function parseEvery(v: string): number | undefined {
  const m = /^(\d+)\s*(m|min|h|hr)?$/i.exec(v.trim());
  if (!m) return undefined;
  const n = Number(m[1]);
  return m[2] && m[2].toLowerCase().startsWith('h') ? n * 60 : n;
}

/** `aw job add <name…> --at HH:MM [options]`. Values are checked for shape here and again by the core. */
function parseJob(tail: readonly string[]): Command | { error: string } {
  const [action, ...rest] = tail;
  if (action === undefined || action === '--help' || action === '-h' || action === 'help') return action ? { kind: 'help' } : { error: 'aw job: say what to do: aw job add <name…> --at HH:MM --prompt "<text>"' };
  if (action !== 'add') return { error: `aw job: unknown action "${action}". Try aw job add.` };
  const words: string[] = [];
  const allowed: string[] = [];
  const v: Record<string, string> = {};
  let provider: 'claude' | 'codex' = 'claude';
  let notify = false;
  let overlap = false;
  let json = false;
  const valued = new Set(['--at', '--days', '--every', '--until', '--prompt', '--folder', '--model', '--effort', '--mode', '--allow']);
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--') {
      words.push(...rest.slice(i + 1));
      break;
    }
    if (valued.has(a)) {
      const value = rest[i + 1];
      // A prompt or rule may begin with "-" (`-` alone is stdin), so only another long option is refused.
      if (value === undefined || value.startsWith('--')) return { error: `aw job add: ${a} needs a value.` };
      if (a === '--allow') allowed.push(value);
      else v[a] = value;
      i++;
      continue;
    }
    if (a === '--claude') provider = 'claude';
    else if (a === '--codex') provider = 'codex';
    else if (a === '--notify') notify = true;
    else if (a === '--overlap') overlap = true;
    else if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') return { kind: 'help' };
    else if (a.startsWith('--')) return { error: `aw job add: unknown option ${a}` };
    else words.push(a);
  }
  const name = words.join(' ').trim();
  if (!name) return { error: 'aw job add: give the job a name.' };
  if (!v['--at']) return { error: 'aw job add: --at HH:MM is required (24-hour, the Mac\'s local time).' };
  const weekdays = parseDays(v['--days'] ?? 'weekdays');
  if (!weekdays) return { error: 'aw job add: --days is daily, weekdays, weekends, or a list like mon,wed,fri.' };
  if ((v['--every'] === undefined) !== (v['--until'] === undefined)) return { error: 'aw job add: --every and --until go together.' };
  const schedule: Record<string, unknown> = { weekdays, time: v['--at'] };
  if (v['--every'] !== undefined) {
    const minutes = parseEvery(v['--every']);
    if (minutes === undefined) return { error: 'aw job add: --every is a number of minutes, or 30m / 2h.' };
    schedule.every = { minutes, until: v['--until'] };
  }
  const input: Record<string, unknown> = {
    name,
    schedule,
    provider,
    ...(v['--model'] ? { model: v['--model'] } : {}),
    ...(v['--effort'] ? { effort: v['--effort'] } : {}),
    ...(v['--mode'] ? { permissionMode: v['--mode'] } : {}),
    ...(allowed.length ? { allowedTools: allowed } : {}),
    ...(notify ? { notifyOnDone: true } : {}),
    ...(overlap ? { allowOverlap: true } : {}),
  };
  return { kind: 'jobAdd', prompt: v['--prompt'], folder: v['--folder'], input, json };
}

const FINISHES = ['merge-local', 'pull-request', 'keep', 'discard'] as const;
type FinishArg = (typeof FINISHES)[number];
const isFinish = (v: string | undefined): v is FinishArg => v !== undefined && (FINISHES as readonly string[]).includes(v);

/**
 * `aw mission <id> [--json]`, or one of the grant's three acts:
 * `aw mission accept <id> [--task <key>] [--finish <how>] [--json]`,
 * `aw mission finish <id> <how> [--json]`, `aw mission cancel <id> [--json]`.
 */
function parseMission(tail: readonly string[]): Command | { error: string } {
  const words: string[] = [];
  let json = false;
  let task: string | undefined;
  let finish: string | undefined;
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i];
    if (a === '--json') {
      json = true;
      continue;
    }
    if (a === '--task' || a === '--finish') {
      const value = tail[i + 1];
      if (value === undefined || value.startsWith('-')) return { error: `aw mission: ${a} needs a value.` };
      if (a === '--task') task = value;
      else finish = value;
      i++;
      continue;
    }
    if (a === '--help' || a === '-h') return { kind: 'help' };
    if (a.startsWith('-')) return { error: `aw mission: unknown option ${a}` };
    words.push(a);
  }
  const [first, ref, third, ...extra] = words;
  if (first === 'remove') {
    if (ref === undefined) return { error: 'aw mission remove: which missions? Give their ids (aw missions --all lists them).' };
    if (task !== undefined || finish !== undefined) return { error: 'aw mission remove: --task and --finish go with accept.' };
    return { kind: 'missionRemove', refs: words.slice(1), json };
  }
  // The owner's cancel takes any number of ids: one cleanup, not one command per mission.
  if (first === 'cancel' && ref !== undefined && task === undefined && finish === undefined) {
    return { kind: 'missionAct', act: 'cancel', ref, ...(third !== undefined ? { more: [third, ...extra] } : {}), json };
  }
  if (!first) return { error: 'aw mission: which mission? Give its id (aw missions lists them).' };
  if (first !== 'accept' && first !== 'finish' && first !== 'cancel') {
    if (ref !== undefined) return { error: `aw mission: unexpected "${ref}"` };
    if (task !== undefined || finish !== undefined) return { error: 'aw mission: --task and --finish go with accept.' };
    return { kind: 'mission', json, ref: first };
  }
  const act = first;
  if (!ref) return { error: `aw mission ${act}: which mission? Give its id (aw missions lists them).` };
  if (extra.length > 0) return { error: `aw mission ${act}: unexpected "${extra[0]}"` };
  if (act !== 'accept' && (task !== undefined || finish !== undefined)) return { error: `aw mission ${act}: --task and --finish go with accept.` };
  if (act === 'finish') {
    if (!isFinish(third)) return { error: 'aw mission finish: how? merge-local, pull-request, keep or discard.' };
    return { kind: 'missionAct', act, ref, how: third, json };
  }
  if (third !== undefined) return { error: `aw mission ${act}: unexpected "${third}"` };
  if (finish !== undefined && !isFinish(finish)) return { error: 'aw mission accept: --finish is merge-local, pull-request, keep or discard.' };
  return { kind: 'missionAct', act, ref, ...(finish !== undefined ? { how: finish as FinishArg } : {}), ...(task !== undefined ? { task } : {}), json };
}

/**
 * `aw child spawn|list|read|send|stop|done …` (#198). `send` takes everything
 * after the id as the message, as `aw send` does; `spawn` takes options
 * anywhere and the other words as the prompt, `--` ending the options.
 */
export function parseChild(tail: readonly string[]): Command | { error: string } {
  const [action, ...rest] = tail;
  const usage = 'aw child: spawn, list, read, send, stop or done? (aw help)';
  if (action === undefined || action === '--help' || action === '-h' || action === 'help') return action ? { kind: 'help' } : { error: usage };
  if (action === 'send') {
    const ref = rest[0];
    if (!ref || ref.startsWith('-')) return { error: 'aw child send: which child? Give its id, then the message.' };
    const words = rest.slice(1);
    if (words.length === 0) return { error: 'aw child send: what should it say? Give the message, or "-" to read it from stdin.' };
    if (words.length === 1 && words[0] === '-') return { kind: 'childSend', ref, text: undefined };
    const text = words.join(' ');
    if (text.trim().length === 0) return { error: 'aw child send: the message is empty.' };
    return { kind: 'childSend', ref, text };
  }
  if (action === 'spawn') {
    const words: string[] = [];
    let provider: 'claude' | 'codex' | undefined;
    let folder: string | undefined;
    let name: string | undefined;
    let json = false;
    const ids: { workId?: string; spawnKey?: string; retryOf?: string } = {};
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--') {
        words.push(...rest.slice(i + 1));
        break;
      }
      if (a === '--folder' || a === '--name' || a === '--work' || a === '--key' || a === '--retry') {
        const value = rest[i + 1];
        if (value === undefined || value.startsWith('--')) return { error: `aw child spawn: ${a} needs a value.` };
        if (a === '--folder') folder = value;
        else if (a === '--name') name = value;
        else if (a === '--work') ids.workId = value;
        else if (a === '--key') ids.spawnKey = value;
        else ids.retryOf = value;
        i++;
        continue;
      }
      if (a === '--claude' || a === '--codex') {
        const wanted = a === '--claude' ? 'claude' : 'codex';
        if (provider && provider !== wanted) return { error: 'aw child spawn: give --claude or --codex, not both.' };
        provider = wanted;
        continue;
      }
      if (a === '--json') {
        json = true;
        continue;
      }
      if (a === '--help' || a === '-h') return { kind: 'help' };
      if (a.startsWith('--')) return { error: `aw child spawn: unknown option ${a}` };
      words.push(a);
    }
    if (words.length === 0) return { error: 'aw child spawn: what should the child do? Give a self-contained prompt, or "-" to read it from stdin.' };
    const base = { kind: 'childSpawn' as const, ...(provider ? { provider } : {}), ...(folder !== undefined ? { folder } : {}), ...(name !== undefined ? { name } : {}), ...ids, json };
    if (words.length === 1 && words[0] === '-') return { ...base, prompt: undefined };
    const prompt = words.join(' ');
    if (prompt.trim().length === 0) return { error: 'aw child spawn: the prompt is empty.' };
    return { ...base, prompt };
  }
  // list, read, stop, done: an id (not for list) and flags.
  const words: string[] = [];
  const flags = new Set<string>();
  let last: number | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--last') {
      const value = rest[i + 1];
      const n = value === undefined ? NaN : Number(value);
      if (!Number.isInteger(n) || n < 1) return { error: 'aw child read: --last needs a positive whole number.' };
      last = n;
      i++;
      continue;
    }
    if (a === '--help' || a === '-h') return { kind: 'help' };
    if (a.startsWith('-')) flags.add(a);
    else words.push(a);
  }
  const allowed: Record<string, string[]> = { list: ['--json'], read: ['--json'], stop: ['--force'], done: ['--discard', '--json'] };
  const ok = allowed[action];
  if (!ok) return { error: `aw child: no command "${action}". ${usage.slice('aw child: '.length)}` };
  const bad = [...flags].find((f) => !ok.includes(f));
  if (bad) return { error: `aw child ${action}: unknown option ${bad}` };
  if (last !== undefined && action !== 'read') return { error: `aw child ${action}: unknown option --last` };
  const json = flags.has('--json');
  if (action === 'list') {
    if (words.length > 0) return { error: `aw child list: unexpected "${words[0]}"` };
    return { kind: 'childList', json };
  }
  const [ref, extra] = words;
  if (!ref) return { error: `aw child ${action}: which child? Give its id (aw child list shows them).` };
  if (extra !== undefined) return { error: `aw child ${action}: unexpected "${extra}"` };
  if (action === 'read') return { kind: 'childRead', ref, ...(last !== undefined ? { last } : {}), json };
  if (action === 'stop') return { kind: 'childStop', ref, force: flags.has('--force') };
  return { kind: 'childDone', ref, discard: flags.has('--discard'), json };
}

/** What `aw work update` changes. Everything given applies, or none. */
export interface WorkChange {
  state?: 'active' | 'completed' | 'failed' | 'cancelled';
  verification?: 'unverified' | 'verified' | 'rejected';
  close?: 'accepted' | 'abandoned';
  criteria?: string[];
  evidence?: { summary: string; result: 'passed' | 'failed' | 'none'; commit?: string; workerId?: string };
  discard?: string;
  merged?: { workerId: string; commit: string };
  expectedVersion?: number;
}

/** The options each `aw work` action takes; `true`: it has a value. */
const WORK_OPTIONS: Record<string, Record<string, boolean>> = {
  create: { '--title': true, '--criteria': true, '--folder': true, '--agent': true, '--key': true, '--json': false },
  list: { '--all': false, '--json': false },
  show: { '--json': false },
  update: { '--state': true, '--verification': true, '--close': true, '--criteria': true, '--evidence': true, '--passed': false, '--failed': false, '--commit': true, '--worker': true, '--discard': true, '--merged': true, '--version': true, '--json': false },
  link: { '--json': false },
  report: { '--json': false },
  review: { '--json': false },
  cancel: { '--key': true, '--version': true, '--json': false },
  stop: { '--key': true, '--version': true, '--json': false },
  send: { '--key': true, '--version': true, '--json': false },
  retry: { '--claude': false, '--codex': false, '--key': true, '--version': true, '--json': false },
  done: { '--discard': false,'--key': true, '--version': true, '--json': false },
};

/** `aw work cancel|stop|send|retry|done` (#252): the arguments after the work id. */
function parseWorkAct(action: 'cancel' | 'stop' | 'send' | 'retry' | 'done', ref: string, words: readonly string[], values: ReadonlyMap<string, string>, flags: ReadonlySet<string>): Command | { error: string } {
  const version = values.get('--version');
  if (version !== undefined && !/^\d+$/.test(version)) return { error: `aw work ${action}: --version is a whole number.` };
  const key = values.get('--key');
  const json = flags.has('--json');
  const make = (spec: WorkerActionSpec, stdin = false): Command => ({
    kind: 'workAct',
    ref,
    spec,
    ...(key !== undefined ? { requestId: key } : {}),
    ...(version !== undefined ? { expectedVersion: Number(version) } : {}),
    ...(stdin ? { stdin: true } : {}),
    json,
  });
  const [workerId, ...rest] = words;
  if (action === 'cancel') return workerId === undefined ? make({ action }) : { error: `aw work cancel: unexpected "${workerId}" (aw work stop stops one worker).` };
  if (!workerId) return { error: `aw work ${action}: which worker? Give its id (aw work review ${ref} shows them).` };
  const text = rest.join(' ');
  if (action === 'send') {
    if (rest.length === 0) return { error: 'aw work send: what should it say? Give the message, or "-" to read it from stdin.' };
    return text === '-' ? make({ action, workerId, text: '' }, true) : make({ action, workerId, text });
  }
  if (action === 'retry') {
    if (flags.has('--claude') && flags.has('--codex')) return { error: 'aw work retry: give --claude or --codex, not both.' };
    const provider = flags.has('--claude') ? ('claude' as const) : flags.has('--codex') ? ('codex' as const) : undefined;
    const spec = { action, workerId, ...(provider ? { provider } : {}) };
    if (rest.length === 0) return make(spec);
    return text === '-' ? make(spec, true) : make({ ...spec, prompt: text });
  }
  if (rest.length > 0) return { error: `aw work ${action}: unexpected "${rest[0]}"` };
  if (action === 'stop') return make({ action, workerId });
  return make({ action, workerId, ...(flags.has('--discard') ? { discard: true } : {}) });
}

/** `aw work create|list|show|update|link …` (#242). `--` ends the options. */
export function parseWork(tail: readonly string[]): Command | { error: string } {
  const [action, ...rest] = tail;
  const usage = 'aw work: create, list, show, update, link, report, review, cancel, stop, send, retry or done? (aw help)';
  if (action === '--help' || action === '-h' || action === 'help') return { kind: 'help' };
  if (action === undefined || !Object.hasOwn(WORK_OPTIONS, action)) return { error: usage };
  const words: string[] = [];
  const values = new Map<string, string>();
  const criteria: string[] = [];
  const flags = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') {
      words.push(...rest.slice(i + 1));
      break;
    }
    if (a === '--help' || a === '-h') return { kind: 'help' };
    if (!a.startsWith('--')) {
      words.push(a);
      continue;
    }
    const takesValue = WORK_OPTIONS[action][a];
    if (takesValue === undefined) return { error: `aw work ${action}: unknown option ${a}` };
    if (!takesValue) {
      flags.add(a);
      continue;
    }
    const value = rest[++i];
    if (value === undefined || value.startsWith('--')) return { error: `aw work ${action}: ${a} needs a value.` };
    if (a === '--criteria') criteria.push(value);
    else values.set(a, value);
  }
  const json = flags.has('--json');
  const opt = <K extends string>(key: K, flag: string) => {
    const v = values.get(flag);
    return (v === undefined ? {} : { [key]: v }) as Partial<Record<K, string>>;
  };
  if (action === 'create') {
    const objective = words.join(' ').trim();
    if (!objective) return { error: 'aw work create: say what the work is.' };
    return { kind: 'workCreate', objective, ...opt('title', '--title'), ...opt('folder', '--folder'), ...opt('agent', '--agent'), ...opt('createKey', '--key'), ...(criteria.length ? { criteria } : {}), json };
  }
  if (action === 'list') {
    if (words.length > 0) return { error: `aw work list: unexpected "${words[0]}"` };
    return { kind: 'workList', all: flags.has('--all'), json };
  }
  if (action === 'report') {
    const summary = words.join(' ').trim();
    return summary ? { kind: 'workReport', summary, json } : { error: 'aw work report: say what you did and how you checked it.' };
  }
  const [ref, second, extra] = words;
  if (!ref) return { error: `aw work ${action}: which work? Give its id (aw work list shows them).` };
  if (action === 'link') {
    if (!second) return { error: 'aw work link: which child? Give its id after the work id.' };
    if (extra !== undefined) return { error: `aw work link: unexpected "${extra}"` };
    return { kind: 'workLink', ref, child: second, json };
  }
  if (action === 'cancel' || action === 'stop' || action === 'send' || action === 'retry' || action === 'done') return parseWorkAct(action, ref, words.slice(1), values, flags);
  if (second !== undefined) return { error: `aw work ${action}: unexpected "${second}"` };
  if (action === 'show') return { kind: 'workShow', ref, json };
  if (action === 'review') return { kind: 'workReview', ref, json };

  const one = <T extends string>(flag: string, list: readonly T[]): { v?: T; error?: string } => {
    const v = values.get(flag);
    if (v === undefined) return {};
    return list.includes(v as T) ? { v: v as T } : { error: `aw work update: ${flag} is ${list.join(', ')}.` };
  };
  const state = one('--state', ['active', 'completed', 'failed', 'cancelled'] as const);
  const verification = one('--verification', ['unverified', 'verified', 'rejected'] as const);
  const close = one('--close', ['accepted', 'abandoned'] as const);
  const bad = state.error ?? verification.error ?? close.error;
  if (bad) return { error: bad };
  if (flags.has('--passed') && flags.has('--failed')) return { error: 'aw work update: give --passed or --failed, not both.' };
  const summary = values.get('--evidence');
  const merged = values.get('--merged');
  if (merged !== undefined && (!values.has('--commit') || summary !== undefined)) {
    return { error: 'aw work update: --merged <workerId> takes --commit <sha>, and not --evidence.' };
  }
  if (summary === undefined && (flags.has('--passed') || flags.has('--failed') || values.has('--worker') || (values.has('--commit') && merged === undefined))) {
    return { error: 'aw work update: --passed, --failed, --commit and --worker go with --evidence.' };
  }
  const version = values.get('--version');
  if (version !== undefined && !/^\d+$/.test(version)) return { error: 'aw work update: --version is a whole number.' };
  const change: WorkChange = {
    ...(state.v ? { state: state.v } : {}),
    ...(verification.v ? { verification: verification.v } : {}),
    ...(close.v ? { close: close.v } : {}),
    ...(criteria.length ? { criteria } : {}),
    ...(summary !== undefined ? { evidence: { summary, result: flags.has('--passed') ? 'passed' : flags.has('--failed') ? 'failed' : 'none', ...opt('commit', '--commit'), ...opt('workerId', '--worker') } } : {}),
    ...opt('discard', '--discard'),
    ...(merged !== undefined ? { merged: { workerId: merged, commit: values.get('--commit')! } } : {}),
  };
  if (Object.keys(change).length === 0) return { error: 'aw work update: nothing to change.' };
  return { kind: 'workUpdate', ref, change: { ...change, ...(version !== undefined ? { expectedVersion: Number(version) } : {}) }, json };
}

/** `aw rename [--session <id>] [--json] <name…>` or `aw rename [--session <id>] --clear`. `--` ends the options. */
const DEFAULT_METRICS_SINCE = '7d';

function parseMetrics(tail: readonly string[]): Command | { error: string } {
  if (tail.includes('--help') || tail.includes('-h')) return { kind: 'help' };
  const [what, ...rest] = tail;
  if (what === 'resume') {
    const parsed = parseMetrics(['attention', ...rest]);
    if ('error' in parsed) return { error: parsed.error.replace('aw metrics attention', 'aw metrics resume') };
    if (parsed.kind !== 'metrics') return parsed;
    if (parsed.untilMs !== undefined || parsed.compare !== undefined || parsed.snapshot) {
      return { error: 'aw metrics resume takes only --since and --json' };
    }
    return { ...parsed, what: 'resume' };
  }
  if (what !== 'attention') return { error: 'aw metrics: which? (aw metrics attention|resume [--since 7d] [--json])' };
  let since = DEFAULT_METRICS_SINCE;
  let json = false;
  let untilMs: number | undefined;
  let compare: string | true | undefined;
  let snapshot = false;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a === '--json') json = true;
    else if (a === '--snapshot') snapshot = true;
    else if (a === '--since' || a.startsWith('--since=')) {
      const value = a === '--since' ? rest[++i] : a.slice('--since='.length);
      if (!value) return { error: 'aw metrics attention: --since needs a value, like 7d, 12h or 2w' };
      since = value;
    } else if (a === '--until' || a.startsWith('--until=')) {
      const value = a === '--until' ? rest[++i] : a.slice('--until='.length);
      if (!value) return { error: 'aw metrics attention: --until needs a date, like 2026-12-04' };
      untilMs = parseUntil(value);
      if (untilMs === undefined) return { error: `aw metrics attention: --until ${value} is not a date (try 2026-12-04 or 2026-12-04T18:00)` };
    } else if (a === '--compare') {
      // The file is optional: without one, the baseline in the snapshots folder.
      const next = rest[i + 1];
      compare = next !== undefined && !next.startsWith('-') ? (i++, next) : true;
    } else if (a.startsWith('--compare=')) {
      const value = a.slice('--compare='.length);
      if (!value) return { error: 'aw metrics attention: --compare= needs a file' };
      compare = value;
    } else return { error: `aw metrics attention: ${a.startsWith('-') ? 'unknown option' : 'unexpected'} ${a}` };
  }
  const sinceMs = parseSince(since);
  if (sinceMs === undefined) return { error: `aw metrics attention: --since ${since} is not a duration (try 7d, 12h, 30m or 2w)` };
  return {
    kind: 'metrics',
    what: 'attention',
    sinceMs,
    json,
    ...(untilMs !== undefined ? { untilMs } : {}),
    ...(compare !== undefined ? { compare } : {}),
    ...(snapshot ? { snapshot: true as const } : {}),
  };
}

/** `aw park|unpark <id> [--json]` (#210). */
function parsePark(name: 'park' | 'unpark', tail: readonly string[]): Command | { error: string } {
  if (tail.includes('--help') || tail.includes('-h')) return { kind: 'help' };
  const bad = tail.find((a) => a.startsWith('-') && a !== '--json');
  if (bad) return { error: `aw ${name}: unknown option ${bad}` };
  const json = tail.includes('--json');
  const [ref, extra] = tail.filter((a) => a !== '--json');
  if (!ref) return { error: `aw ${name}: which session? Give its id.` };
  if (extra !== undefined) return { error: `aw ${name}: unexpected "${extra}"` };
  return { kind: 'park', ref, park: name === 'park', json };
}

/** `aw review|unread <id> [--json]`, `aw snooze <id> [1h|3h|tomorrow] [--json]` (#203). */
function parseRead(name: 'review' | 'unread' | 'snooze', tail: readonly string[]): Command | { error: string } {
  if (tail.includes('--help') || tail.includes('-h')) return { kind: 'help' };
  const bad = tail.find((a) => a.startsWith('-') && a !== '--json');
  if (bad) return { error: `aw ${name}: unknown option ${bad}` };
  const json = tail.includes('--json');
  const [ref, choice, ...extra] = tail.filter((a) => a !== '--json');
  if (!ref) return { error: `aw ${name}: which session? Give its id.` };
  if (name !== 'snooze') {
    if (choice !== undefined) return { error: `aw ${name}: unexpected "${choice}"` };
    return { kind: 'read', ref, read: name === 'review' ? 'reviewed' : 'unread', json };
  }
  if (extra.length > 0) return { error: `aw snooze: unexpected "${extra[0]}"` };
  const snooze = parseSnoozeChoice(choice);
  if (!snooze) return { error: `aw snooze: how long? 1h, 3h or tomorrow (not "${choice}")` };
  return { kind: 'read', ref, read: 'snoozed', snooze, json };
}

function parseRename(tail: readonly string[]): Command | { error: string } {
  const words: string[] = [];
  let ref: string | undefined;
  let clear = false;
  let json = false;
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i];
    if (a === '--') {
      words.push(...tail.slice(i + 1));
      break;
    }
    if (a === '--session') {
      const value = tail[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: 'aw rename: --session needs a session id.' };
      ref = value;
      i++;
      continue;
    }
    if (a === '--clear') {
      clear = true;
      continue;
    }
    if (a === '--json') {
      json = true;
      continue;
    }
    if (a === '--help' || a === '-h') return { kind: 'help' };
    if (a.startsWith('--')) return { error: `aw rename: unknown option ${a}` };
    words.push(a);
  }
  const name = words.join(' ').trim();
  if (clear && name) return { error: 'aw rename: give a name or --clear, not both.' };
  if (!clear && !name) return { error: 'aw rename: what should it be called? Give a name, or --clear to go back to its own title.' };
  return { kind: 'rename', ref, name, json };
}

/** `aw offer [--reply|--url|--run "Label=value"]… [--clear] [--json]`. Each value is checked again by the core. */
export function parseOffer(tail: readonly string[]): Command | { error: string } {
  const offers: OfferSpec[] = [];
  let clear = false;
  let json = false;
  const kinds: Record<string, OfferKind> = { '--reply': 'reply', '--url': 'url', '--run': 'run' };
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i];
    const kind = kinds[a];
    if (kind) {
      const value = tail[i + 1];
      if (value === undefined) return { error: `aw offer: ${a} needs "Label=value".` };
      const parsed = parseOfferArg(value);
      if (!parsed) return { error: `aw offer: ${a} needs "Label=value" (got "${value.slice(0, 40)}").` };
      offers.push({ kind, ...parsed });
      i++;
      continue;
    }
    if (a === '--clear') {
      clear = true;
      continue;
    }
    if (a === '--json') {
      json = true;
      continue;
    }
    if (a === '--help' || a === '-h') return { kind: 'help' };
    return { error: `aw offer: unexpected "${a.slice(0, 40)}". Use --reply, --url or --run "Label=value", or --clear.` };
  }
  if (clear && offers.length > 0) return { error: 'aw offer: give offers or --clear, not both.' };
  if (!clear && offers.length === 0) return { error: 'aw offer: nothing to offer. Give --reply, --url or --run "Label=value", or --clear.' };
  const checked = offerSpecsOf(offers);
  if (!checked.ok) return { error: `aw offer: ${checked.error}.` };
  return { kind: 'offer', offers: checked.offers, json };
}

/**
 * `aw delegate|task <objective…> [--criteria "a; b"] [--folder <dir>] [--claude|--codex] [--json]`.
 * Options may come anywhere; every other word is the objective. `--` ends the
 * options, so an objective may itself contain `--criteria`.
 */
function parseHandoff(kind: 'delegate' | 'task', tail: readonly string[]): Command | { error: string } {
  const words: string[] = [];
  let criteria: string[] = [];
  let folder: string | undefined;
  let harness: 'claude' | 'codex' | undefined;
  let json = false;
  for (let i = 0; i < tail.length; i++) {
    const a = tail[i];
    if (a === '--') {
      words.push(...tail.slice(i + 1));
      break;
    }
    if (a === '--criteria' || a === '--folder') {
      const value = tail[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `aw ${kind}: ${a} needs a value.` };
      i++;
      if (a === '--criteria') criteria = [...criteria, ...value.split(';').map((c) => c.trim()).filter(Boolean)];
      else folder = value;
      continue;
    }
    if (a === '--claude' || a === '--codex') {
      const wanted = a === '--claude' ? 'claude' : 'codex';
      if (harness && harness !== wanted) return { error: `aw ${kind}: give --claude or --codex, not both.` };
      harness = wanted;
      continue;
    }
    if (a === '--json') {
      json = true;
      continue;
    }
    if (a === '--help' || a === '-h') return { kind: 'help' };
    if (a.startsWith('--')) return { error: `aw ${kind}: unknown option ${a}` };
    words.push(a);
  }
  if (words.length === 0) {
    return { error: `aw ${kind}: what should ${kind === 'task' ? 'the task do' : 'be done'}? Give the objective, or "-" to read it from stdin.` };
  }
  const base = { criteria, folder, harness, json } as const;
  if (words.length === 1 && words[0] === '-') return { kind, objective: undefined, ...base };
  const objective = words.join(' ');
  if (objective.trim().length === 0) return { error: `aw ${kind}: the objective is empty.` };
  return { kind, objective, ...base };
}

/**
 * Why a command will not run in this shell, or undefined (`inside` is
 * `agentEnvironment(process.env)`). The one list of agent-shell refusals:
 * `send` and `stop` (one agent must not drive another), `rename --session`
 * (an agent names only its own conversation), `web url`, and `webRefusal`'s
 * pairing and revoking. Agent mission control adds nothing here and removes
 * nothing: `aw missions` and `aw mission` only read, and `aw mission
 * accept|finish|cancel` acts as the agent, under its own grant, never as you.
 * `aw child …` (#198) is not refused here either: it is meant for an agent's
 * shell, runs as that agent, and the core scopes it to its own children.
 */
export function agentShellRefusal(cmd: Command, inside: string | undefined): string | undefined {
  if (!inside) return undefined;
  if (cmd.kind === 'send' || cmd.kind === 'stop') {
    return `aw ${cmd.kind}: refused, because this shell looks like ${inside}. One agent must not drive another through aw; run it from your own terminal.`;
  }
  // An agent must not mark its own (or another's) work reviewed for the person (#203).
  if (cmd.kind === 'read') {
    const verb = cmd.read === 'reviewed' ? 'review' : cmd.read === 'unread' ? 'unread' : 'snooze';
    return `aw ${verb}: refused, because this shell looks like ${inside}. Reviewing is the person's call; run it from your own terminal.`;
  }
  // Parking is triage too (#210): the person's call, not an agent's.
  if (cmd.kind === 'park') {
    return `aw ${cmd.park ? 'park' : 'unpark'}: refused, because this shell looks like ${inside}. Triage is the person's call; run it from your own terminal.`;
  }
  if (cmd.kind === 'rename' && cmd.ref !== undefined) {
    return `aw rename: refused, because this shell looks like ${inside}. Drop --session to name this conversation, or run it from your own terminal.`;
  }
  if (cmd.kind === 'web' && cmd.action === 'url') {
    return `aw web url: refused, because this shell looks like ${inside}. Run it from your own terminal, or use aw web open.`;
  }
  return webRefusal(cmd, inside);
}

/**
 * Why `aw web pair` or `aw web devices revoke` will not run in this shell, or
 * undefined (#137). `inside` is `agentEnvironment(process.env)`. The same
 * speed bump as `send`, `stop` and `web url`: a pairing code is the whole
 * workbench for whoever reads it, and revoking signs a device of yours out.
 */
export function webRefusal(cmd: Command, inside: string | undefined): string | undefined {
  if (!inside) return undefined;
  if (cmd.kind === 'webPair') {
    return `aw web pair: refused, because this shell looks like ${inside}. Pairing lets a device in as you; run it from your own terminal.`;
  }
  if (cmd.kind === 'webRevoke') {
    return `aw web devices revoke: refused, because this shell looks like ${inside}. Run it from your own terminal, or use Preferences → Browser.`;
  }
  return undefined;
}

/** The agent a shell belongs to, for `aw delegate`'s and `aw task`'s default harness preference. */
export function harnessOf(env: Record<string, string | undefined>): 'claude' | 'codex' | undefined {
  if (env.CODEX_SANDBOX || env.CODEX_SANDBOX_NETWORK_DISABLED || env.CODEX_THREAD_ID) return 'codex';
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude';
  return undefined;
}

/** The conversation this shell belongs to, from its agent's environment (#81), for the card `aw delegate` or `aw task` leaves there. */
export function originOf(env: Record<string, string | undefined>): { provider: 'claude' | 'codex'; sessionId: string } | undefined {
  if (env.CODEX_THREAD_ID) return { provider: 'codex', sessionId: env.CODEX_THREAD_ID };
  if (env.CLAUDE_CODE_SESSION_ID) return { provider: 'claude', sessionId: env.CLAUDE_CODE_SESSION_ID };
  return undefined;
}

/**
 * What to say when Codex's sandbox refused the control socket (#261): it does,
 * read-only and workspace-write alike, unless the command is approved to run
 * outside it. `undefined`: not that, so the error stands as it is.
 */
export function codexSandboxRefusal(cmd: Command, env: Record<string, string | undefined>, errorCode: string | undefined): string | undefined {
  if (errorCode !== 'EPERM' || !env.CODEX_SANDBOX) return undefined;
  const blocked = "aw: Codex's sandbox blocks the connection to Agent Wrangler.";
  // A Codex child's report is its final reply (#243): nothing to approve.
  if (cmd.kind === 'workReport') return `${blocked} Do not send this report: say what you did and how you checked it in your final reply, which is your report.`;
  return `${blocked} Run this aw command again, in a command of its own, with sandbox_permissions "require_escalated" and a justification; the user then approves it. If your approval policy is never, or the user declines, do not work around it: tell them you cannot reach Agent Wrangler from this conversation, and that with approval_policy = "on-request" in ~/.codex/config.toml a new conversation can ask them.`;
}

/**
 * Whether this looks like a shell an agent is running, and which one.
 *
 * `send` and `stop` refuse there. A prompt injected into one agent should not
 * be one `aw send` away from every other session, least of all one with more
 * permissions (playbook §12). This is a speed bump, not a wall: a same-user
 * process can read the token and speak to the socket itself, or scrub its
 * environment, and §12 says plainly that AW cannot stop that. What it stops is
 * the over-eager or injected agent that reaches for the obvious command.
 */
export function agentEnvironment(env: Record<string, string | undefined>): string | undefined {
  if (env.AGENTWRANGLER_HOSTED) return 'a session Agent Wrangler hosts';
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'a Claude Code session';
  if (env.CODEX_SANDBOX || env.CODEX_SANDBOX_NETWORK_DISABLED || env.CODEX_THREAD_ID) return 'a Codex session';
  return undefined;
}
