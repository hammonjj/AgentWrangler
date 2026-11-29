/**
 * Soak test for session-host lifecycle: do idle conversations' hosts pile up
 * while the core stays connected? (The 2026-11-28 memory exhaustion: the core
 * daemon's permanent connection kept the idle-orphan rule from ever firing.)
 *
 * It starts real detached session hosts over real sockets, exactly as the
 * daemon does (`HostSupervisor` + `RunnerService`), each with the scripted
 * fake agent (`AW_SESSION_HOST_FAKE`: a small Node child, no Claude usage).
 * Every `--interval-ms` it starts a conversation, sends one message, and
 * leaves it idle with the core still connected, as a person moving on to the
 * next conversation does. It samples live hosts, live agents, their RSS, this
 * process's heap and fds, and system free memory, then writes CSV + JSON.
 *
 *   npm run soak:hosts -- --sessions 40 --interval-ms 1000 --idle-s 6 --settle-s 20
 *
 * Before/after: run it from a checkout of each build with the same flags.
 * A build that parks idle hosts plateaus near idle-s / interval live hosts and
 * falls to zero after the settle period; one that does not grows linearly.
 *
 * Safety: hard caps on sessions, live hosts, aggregate RSS, duration, and a
 * system free-memory floor, each an automatic abort. Everything it starts is
 * under one temp root and is killed on exit, on SIGINT/SIGTERM, and by an
 * independent detached watchdog (`pkill -f <root>`) if this process dies
 * without cleaning up. Results are kept even after an abort.
 */
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import esbuild from 'esbuild';
import { RunnerService } from '../../src/claude/runner/runnerService';
import { HostSupervisor } from '../../src/core/session/hostSupervisor';
import { readManifests } from '../../src/core/session/manifestFile';

interface Opts {
  sessions: number;
  intervalMs: number;
  idleS: number;
  settleS: number;
  sampleMs: number;
  maxHosts: number;
  maxRssMb: number;
  minFreePct: number;
  maxDurationS: number;
  out: string;
  label: string;
}

function parseArgs(argv: string[]): Opts {
  const get = (name: string, def: string) => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : def;
  };
  const o: Opts = {
    sessions: Number(get('sessions', '40')),
    intervalMs: Number(get('interval-ms', '1000')),
    idleS: Number(get('idle-s', '6')),
    settleS: Number(get('settle-s', '20')),
    sampleMs: Number(get('sample-ms', '500')),
    maxHosts: Number(get('max-hosts', '80')),
    maxRssMb: Number(get('max-rss-mb', '3072')),
    minFreePct: Number(get('min-free-pct', '25')),
    maxDurationS: Number(get('max-duration-s', '300')),
    out: get('out', path.join(os.homedir(), 'Desktop', 'AgentReview', 'AgentWrangler', 'memory-investigation', 'soak')),
    label: get('label', 'run'),
  };
  if (o.sessions > 200 || o.maxHosts > 200) throw new Error('refusing more than 200 sessions/hosts');
  if (o.maxDurationS > 1800) throw new Error('refusing a run longer than 30 minutes');
  return o;
}

const opts = parseArgs(process.argv.slice(2));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-soak-'));
const runDir = path.join(root, 'run');
const bundle = path.join(root, 'host.js');
const cwd = path.join(root, 'cwd');
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(opts.out, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const csvPath = path.join(opts.out, `${opts.label}-${stamp}.csv`);
const jsonPath = path.join(opts.out, `${opts.label}-${stamp}.json`);
const log = (m: string) => process.stderr.write(`[soak] ${m}\n`);
const quiet = () => undefined;

/** Pids of the hosts this run started, and their agents, alive now. */
function ours(): { hosts: number[]; agents: number[] } {
  const hosts: number[] = [];
  const agents: number[] = [];
  for (const { manifest } of readManifests(runDir, true)) {
    if (alive(manifest.hostPid)) hosts.push(manifest.hostPid);
    if (typeof manifest.agentPid === 'number' && alive(manifest.agentPid)) agents.push(manifest.agentPid);
  }
  return { hosts, agents };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function rssKb(pids: number[]): number {
  if (pids.length === 0) return 0;
  try {
    const out = execFileSync('ps', ['-o', 'rss=', '-p', pids.join(',')], { encoding: 'utf8' });
    return out.split('\n').reduce((n, l) => n + (Number(l.trim()) || 0), 0);
  } catch {
    return 0;
  }
}

/** System-wide free memory percentage, from `memory_pressure -Q` (report only). */
function freePct(): number | undefined {
  try {
    const out = execFileSync('memory_pressure', ['-Q'], { encoding: 'utf8' });
    const m = /free percentage:\s*(\d+)%/.exec(out);
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

function openFds(): number {
  try {
    return fs.readdirSync('/dev/fd').length;
  } catch {
    return -1;
  }
}

let cleaned = false;
function cleanup(): void {
  if (cleaned) return;
  cleaned = true;
  const { hosts, agents } = ours();
  for (const pid of [...hosts, ...agents]) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
  try {
    execFileSync('pkill', ['-9', '-f', root]);
  } catch {
    // nothing left
  }
  fs.rmSync(root, { recursive: true, force: true });
}

async function main(): Promise<void> {
  // An independent watchdog: if this process is killed without cleaning up,
  // it ends everything started under this run's root (and nothing else).
  const watchdog = spawn('/bin/sh', ['-c', `sleep ${opts.maxDurationS + 60}; pkill -9 -f '${root}'; rm -rf '${root}'`], {
    detached: true,
    stdio: 'ignore',
  });
  watchdog.unref();

  await esbuild.build({
    // Run from the checkout under test (npm sets the cwd to it).
    entryPoints: [path.join(process.cwd(), 'src', 'sessionHost', 'main.ts')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node22',
    outfile: bundle,
    define: { 'import.meta.url': '__aw_import_meta_url', AW_SDK_VERSION: '"soak"' },
    banner: { js: "var __aw_import_meta_url = require('url').pathToFileURL(__filename).href;" },
    logLevel: 'silent',
  });

  const sup = new HostSupervisor({
    runDir,
    fallbackRunDir: path.join(root, 'fb'),
    logDir: path.join(root, 'logs'),
    runtime: { buildId: 'soak', prepare: async () => ({ exe: process.execPath, entry: bundle }) },
    log: quiet,
    build: 'soak',
    orphanIdleHours: () => opts.idleS / 3600,
    hostEnv: {
      AW_SESSION_HOST_FAKE: '1',
      AW_FAKE_CLAUDE_SESSIONS_DIR: path.join(root, 'sessions'),
      AW_SESSION_HOST_IDLE_CHECK_MS: '250',
      AW_SESSION_HOST_DRAIN_MS: '500',
    },
  });
  const runners = new RunnerService({
    binary: () => '/fake',
    log: quiet,
    hosts: { supervisor: sup },
    loadHistory: async () => ({ blocks: [], truncated: false }),
  });

  const t0 = Date.now();
  const rows: string[] = ['t_s,phase,started,live_hosts,live_agents,hosts_agents_rss_mb,core_heap_mb,core_rss_mb,core_fds,core_views,sys_free_pct'];
  let started = 0;
  let phase = 'load';
  let abort: string | undefined;
  let peakHosts = 0;
  let peakRss = 0;
  let sample = 0;
  let lastFree: number | undefined;

  const take = () => {
    const { hosts, agents } = ours();
    const rss = rssKb([...hosts, ...agents]) / 1024;
    const mem = process.memoryUsage();
    if (sample++ % 4 === 0) lastFree = freePct();
    peakHosts = Math.max(peakHosts, hosts.length);
    peakRss = Math.max(peakRss, rss);
    rows.push(
      [((Date.now() - t0) / 1000).toFixed(1), phase, started, hosts.length, agents.length, rss.toFixed(1), (mem.heapUsed / 2 ** 20).toFixed(1), (mem.rss / 2 ** 20).toFixed(1), openFds(), runners.list().length, lastFree ?? ''].join(','),
    );
    if (hosts.length > opts.maxHosts) abort = `live hosts ${hosts.length} > ${opts.maxHosts}`;
    else if (rss > opts.maxRssMb) abort = `host+agent RSS ${rss.toFixed(0)} MB > ${opts.maxRssMb}`;
    else if (lastFree !== undefined && lastFree < opts.minFreePct) abort = `system free ${lastFree}% < ${opts.minFreePct}%`;
    else if (Date.now() - t0 > opts.maxDurationS * 1000) abort = `duration > ${opts.maxDurationS} s`;
  };
  const sampler = setInterval(take, opts.sampleMs);

  try {
    for (let i = 0; i < opts.sessions && !abort; i++) {
      const id = `cccccccc-0000-4000-8000-${String(i).padStart(12, '0')}`;
      const view = runners.start({ cwd, sessionId: id });
      void view.send(`message ${i}`).catch(() => undefined);
      started++;
      await new Promise((r) => setTimeout(r, opts.intervalMs));
    }
    phase = 'settle';
    const settleEnd = Date.now() + opts.settleS * 1000;
    while (Date.now() < settleEnd && !abort) await new Promise((r) => setTimeout(r, opts.sampleMs));
    take();
  } finally {
    clearInterval(sampler);
    const final = ours();
    const summary = {
      label: opts.label,
      opts,
      aborted: abort,
      started,
      peakLiveHosts: peakHosts,
      peakHostAgentRssMb: Math.round(peakRss),
      finalLiveHosts: final.hosts.length,
      finalLiveAgents: final.agents.length,
      expectedPlateauIfParking: Math.ceil((opts.idleS * 1000) / opts.intervalMs) + 1,
      csv: csvPath,
    };
    fs.writeFileSync(csvPath, `${rows.join('\n')}\n`);
    fs.writeFileSync(jsonPath, `${JSON.stringify(summary, null, 2)}\n`);
    log(JSON.stringify(summary));
    cleanup();
    try {
      if (watchdog.pid) process.kill(watchdog.pid, 'SIGKILL');
    } catch {
      // gone
    }
  }
}

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    log(`${sig}: cleaning up`);
    cleanup();
    process.exit(130);
  });
}
process.on('exit', cleanup);

main()
  .then(() => process.exit(0))
  .catch((err) => {
    log(`failed: ${String(err)}`);
    cleanup();
    process.exit(1);
  });
