import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatDoctor, gatherDoctor } from '../src/cli/doctor';
import { matchStray, strayHostsLine, type StrayHost } from '../src/core/session/strayHosts';
import { NEVER_STARTED_MS } from '../src/sessionHost/idleRule';

const NOW = 2_000_000_000_000;
const HOUR = 3_600_000;

describe('aw doctor (#236)', () => {
  let root: string;
  let runDir: string;
  let projects: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'awdoc-'));
    runDir = path.join(root, 'run');
    projects = path.join(root, 'claude', 'projects');
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(path.join(projects, '-Users-test-proj'), { recursive: true });
    fs.mkdirSync(path.join(root, 'logs'), { recursive: true });
    fs.mkdirSync(path.join(root, 'runtimes', 'oldbuild'), { recursive: true });
    fs.mkdirSync(path.join(root, 'runtimes', 'curbuild'), { recursive: true });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  const host = (hostId: string, over: Record<string, unknown>) =>
    fs.writeFileSync(
      path.join(runDir, `${hostId}.json`),
      JSON.stringify({ v: 1, hostId, provider: 'claude', cwd: '/Users/test/proj', hostPid: 1, socketPath: '/tmp/x.sock', startedAt: NOW - HOUR, ...over }),
    );
  const transcript = (id: string) => fs.writeFileSync(path.join(projects, '-Users-test-proj', `${id}.jsonl`), '{}\n');
  const gather = () =>
    gatherDoctor({
      userDataDir: root,
      runDir,
      claudeProjectsDir: projects,
      now: NOW,
      alive: (pid) => pid === 1,
      worktreeList: () => 'worktree /a\n\nworktree /b\nprunable gitdir file points to non-existent location\n\nworktree /c\n',
    });

  it('lists hosts with no row, and leaves the healthy ones out', () => {
    host('healthya', { sessionId: 'aaaa1111', cliVersion: '2.1.0', runtimeDir: path.join(root, 'runtimes', 'curbuild') });
    transcript('aaaa1111');
    // An older build's host: no CLI version recorded, but it has a transcript, so it is fine.
    host('oldhosta', { sessionId: 'bbbb2222', startedAt: NOW - 100 * HOUR });
    transcript('bbbb2222');
    host('stuckhst', { sessionId: 'cccc3333', startedAt: NOW - NEVER_STARTED_MS });
    host('youngstk', { sessionId: 'dddd4444', startedAt: NOW - 1000 });
    host('noidhost', {});
    host('deadhost', { sessionId: 'eeee5555', hostPid: 2, exit: { reason: 'ended', at: NOW, lastSeq: 1 } });
    const r = gather();
    expect(r.hosts.alive).toBe(5);
    expect(r.hosts.issues.map((h) => [h.hostId, h.issue])).toEqual([
      ['noidhost', 'noSessionId'],
      ['stuckhst', 'neverStarted'],
      ['youngstk', 'noTranscript'],
    ]);
    expect(r.tombstones).toBe(1);
    expect(r.runtimes).toEqual([
      { name: 'curbuild', inUse: true },
      { name: 'oldbuild', inUse: false },
    ]);
    const text = formatDoctor(r, NOW);
    expect(text).toContain('stuckhst  session cccc3333  up 2 h  never sent a message; ends on its own  (aw stop cccc3333)');
    expect(text).toContain('Runtimes: 2, 1 unused: oldbuild.');
  });

  it('counts worktrees of the repos the registry knows', () => {
    fs.writeFileSync(
      path.join(root, 'sessions.json'),
      JSON.stringify({ 'agentWrangler.sessions': [{ sessionId: 's', cwd: '/Users/test/proj', repoRoot: '/Users/test/proj', state: 'ended', lastShownAt: 1 }] }),
    );
    const r = gather();
    expect(r.worktrees).toEqual([{ repo: '/Users/test/proj', total: 2, prunable: 1 }]);
    expect(formatDoctor(r, NOW)).toContain('/Users/test/proj  2  1 prunable (git worktree prune)');
  });
});

describe('stray hosts (#236)', () => {
  const strays: StrayHost[] = [
    { kind: 'foreign', hostId: 'abcdefgh', sessionId: '11112222-aaaa', startedAt: 0 },
    { kind: 'neverStarted', sessionId: '11113333-bbbb', startedAt: 0 },
  ];

  it('matches a host id, a session id or a unique prefix, and refuses an ambiguous one', () => {
    expect(matchStray('abcdefgh', strays)).toBe(strays[0]);
    expect(matchStray('11113333', strays)).toBe(strays[1]);
    expect(matchStray('1111', strays)).toBe('ambiguous');
    expect(matchStray('abc', strays)).toBeUndefined();
    expect(matchStray('zzzz', strays)).toBeUndefined();
  });

  it('says nothing in aw status when there are none', () => {
    expect(strayHostsLine(undefined)).toBeUndefined();
    expect(strayHostsLine({ foreign: 0, neverStarted: 0 })).toBeUndefined();
    expect(strayHostsLine({ foreign: 1, neverStarted: 2 })).toBe(
      'Session hosts holding resources for nothing: 1 from a build this one does not know, 2 never sent a message. aw stop <host or session id> ends one; aw doctor lists them.',
    );
  });
});
