/**
 * `aw doctor` (#236): a read-only report of what Agent Wrangler holds on this
 * Mac and what may have leaked. Read straight from the data folder and the
 * process table, so it works with the daemon stopped. Nothing is written,
 * removed or signalled: cleanup is the daemon's housekeeping, `aw stop`, or
 * the user's call.
 *
 * Before this, the 2026-12-21 audit took `ps`, the `run/` manifests and the
 * host logs cross-checked by hand to find nine hosts nobody had ever used.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isSameProcessAlive } from '../core/procStart';
import { readManifests } from '../core/session/manifestFile';
import { NEVER_STARTED_MS } from '../sessionHost/idleRule';

export interface DoctorHost {
  hostId: string;
  sessionId?: string;
  startedAt: number;
  /** Why it is listed. */
  issue: 'foreign' | 'neverStarted' | 'noSessionId' | 'noTranscript';
}

export interface DoctorReport {
  hosts: { alive: number; issues: DoctorHost[] };
  /** Manifests of hosts that are gone (exit tombstones and lost hosts). */
  tombstones: number;
  runtimes: { name: string; inUse: boolean }[];
  logs: { name: string; bytes: number }[];
  hostLogs: { count: number; bytes: number };
  worktrees: { repo: string; total: number; prunable: number }[];
}

export interface DoctorInputs {
  userDataDir: string;
  runDir: string;
  /** `~/.claude/projects` (or `$CLAUDE_CONFIG_DIR/projects`): where transcripts are. */
  claudeProjectsDir: string;
  now: number;
  /** Overridden by tests. */
  alive?: (pid: number, startTime?: string) => boolean;
  /** Overridden by tests: `git worktree list --porcelain` in `repo`, or undefined. */
  worktreeList?: (repo: string) => string | undefined;
}

export function gatherDoctor(inp: DoctorInputs): DoctorReport {
  const alive = inp.alive ?? isSameProcessAlive;
  const transcripts = transcriptIds(inp.claudeProjectsDir);
  const issues: DoctorHost[] = [];
  let aliveCount = 0;
  let tombstones = 0;
  const runtimesInUse = new Set<string>();
  for (const { manifest: m, known } of readManifests(inp.runDir, true)) {
    const live = !m.exit && alive(m.hostPid, m.hostStartTime);
    if (!live) {
      tombstones++;
      if (!m.exit && typeof m.runtimeDir === 'string') runtimesInUse.add(path.basename(m.runtimeDir));
      continue;
    }
    aliveCount++;
    if (typeof m.runtimeDir === 'string') runtimesInUse.add(path.basename(m.runtimeDir));
    const base = { hostId: m.hostId, sessionId: m.sessionId, startedAt: m.startedAt };
    if (!known) issues.push({ ...base, issue: 'foreign' });
    else if (!m.sessionId) issues.push({ ...base, issue: 'noSessionId' });
    else if (m.provider === 'claude' && !transcripts.has(m.sessionId.toLowerCase())) {
      // The CLI version arrives with `init`, which comes only after the first message.
      // Hosts of older builds never recorded it, so only together with no transcript.
      const never = !m.cliVersion && inp.now - m.startedAt >= NEVER_STARTED_MS;
      issues.push({ ...base, issue: never ? 'neverStarted' : 'noTranscript' });
    }
  }
  const core = readJson(path.join(inp.runDir, 'core-daemon.json'));
  if (typeof core?.runtimeDir === 'string') runtimesInUse.add(path.basename(core.runtimeDir));
  const runtimes = listDir(path.join(inp.userDataDir, 'runtimes'))
    .filter((n) => !n.startsWith('.'))
    .map((name) => ({ name, inUse: runtimesInUse.has(name) || name.startsWith('codex-') }));
  const logDir = path.join(inp.userDataDir, 'logs');
  const logs = [
    { name: 'agent-wrangler.log', file: path.join(inp.userDataDir, 'agent-wrangler.log') },
    { name: 'logs/core-daemon.log', file: path.join(logDir, 'core-daemon.log') },
  ].map(({ name, file }) => ({ name, bytes: sizeOf(file) }));
  const hostLogNames = listDir(logDir).filter((n) => /^host-[a-z2-7]{8}\.log$/.test(n));
  const hostLogs = { count: hostLogNames.length, bytes: hostLogNames.reduce((n, f) => n + sizeOf(path.join(logDir, f)), 0) };
  const repos = new Set(readRepoRoots(path.join(inp.userDataDir, 'sessions.json')));
  const list = inp.worktreeList ?? gitWorktreeList;
  const worktrees: DoctorReport['worktrees'] = [];
  for (const repo of [...repos].sort()) {
    const out = list(repo);
    if (out === undefined) continue;
    const total = (out.match(/^worktree /gm)?.length ?? 1) - 1;
    const prunable = out.match(/^prunable/gm)?.length ?? 0;
    if (total > 0) worktrees.push({ repo, total, prunable });
  }
  return { hosts: { alive: aliveCount, issues }, tombstones, runtimes, logs, hostLogs, worktrees };
}

const ISSUE_TEXT: Record<DoctorHost['issue'], string> = {
  foreign: 'from a build this one does not know; never adopted',
  neverStarted: 'never sent a message; ends on its own',
  noSessionId: 'never reported a session id; the daemon stops it',
  noTranscript: 'no transcript, so no row in the table',
};

/** What ends it by hand, where `aw stop` can. */
function stopHint(h: DoctorHost): string {
  if (h.issue === 'foreign') return `  (aw stop ${h.hostId})`;
  if (h.issue === 'neverStarted' && h.sessionId) return `  (aw stop ${h.sessionId.slice(0, 8)})`;
  return '';
}

const WORKTREES_WORTH_A_LOOK = 20;

export function formatDoctor(r: DoctorReport, now: number): string {
  const out: string[] = [];
  out.push(`Session hosts: ${r.hosts.alive} running${r.hosts.issues.length ? `, ${r.hosts.issues.length} worth a look` : ', all accounted for'}.`);
  for (const h of r.hosts.issues) {
    const age = Math.max(0, Math.round((now - h.startedAt) / 3_600_000));
    out.push(`  ${h.hostId}  session ${h.sessionId?.slice(0, 8) ?? '—'}  up ${age} h  ${ISSUE_TEXT[h.issue]}${stopHint(h)}`);
  }
  out.push(`Gone hosts' files: ${r.tombstones}${r.tombstones ? ' (the daemon collects them hourly and at start)' : ''}.`);
  const unused = r.runtimes.filter((x) => !x.inUse);
  out.push(`Runtimes: ${r.runtimes.length}${unused.length ? `, ${unused.length} unused: ${unused.map((x) => x.name).join(', ')}` : ''}.`);
  out.push(`Logs: ${r.logs.map((l) => `${l.name} ${mb(l.bytes)}`).join(', ')}; ${r.hostLogs.count} host logs ${mb(r.hostLogs.bytes)}.`);
  if (r.worktrees.length === 0) out.push('Worktrees: none besides the main trees.');
  else {
    out.push('Worktrees:');
    for (const w of r.worktrees) {
      const notes = [w.prunable ? `${w.prunable} prunable (git worktree prune)` : '', w.total >= WORKTREES_WORTH_A_LOOK ? 'worth a clean-up' : ''].filter(Boolean);
      out.push(`  ${w.repo}  ${w.total}${notes.length ? `  ${notes.join('; ')}` : ''}`);
    }
  }
  return out.join('\n');
}

function mb(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(bytes < 10 * 1_048_576 ? 1 : 0)} MB`;
}

function transcriptIds(projectsDir: string): Set<string> {
  const out = new Set<string>();
  for (const dir of listDir(projectsDir)) {
    for (const f of listDir(path.join(projectsDir, dir))) {
      if (f.endsWith('.jsonl')) out.add(f.slice(0, -'.jsonl'.length).toLowerCase());
    }
  }
  return out;
}

/** `repoRoot` of every registry record: `readRecords` keeps only what `aw status` needs. */
function readRepoRoots(file: string): string[] {
  const raw = readJson(file)?.['agentWrangler.sessions'];
  if (!Array.isArray(raw)) return [];
  return raw.map((r) => (r && typeof r === 'object' ? (r as { repoRoot?: unknown }).repoRoot : undefined)).filter((r): r is string => typeof r === 'string');
}

function gitWorktreeList(repo: string): string | undefined {
  try {
    return execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
}

function listDir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function readJson(file: string): Record<string, unknown> | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}
