/**
 * A SYNTHETIC table snapshot for the snapshot measurements (#246): made-up rows, agents, jobs and
 * folders of plausible sizes, from a seeded word list. Nothing is read from a real machine.
 * The sizes it gives are only as good as these guesses, so reports name the fleet used.
 */
import type { HostToDashboard } from '../../src/shared/messages';

export type Snapshot = Extract<HostToDashboard, { type: 'snapshot' }>;

export interface Fleet {
  name: 'small' | 'typical' | 'large';
  live: number;
  ended: number;
  agents: number;
  jobs: number;
  jobRuns: number;
  folders: number;
}

export const FLEETS: Fleet[] = [
  { name: 'small', live: 5, ended: 10, agents: 2, jobs: 1, jobRuns: 10, folders: 10 },
  { name: 'typical', live: 12, ended: 30, agents: 6, jobs: 4, jobRuns: 30, folders: 25 },
  { name: 'large', live: 30, ended: 150, agents: 12, jobs: 8, jobRuns: 100, folders: 60 },
];

const WORDS = 'fix the login test add retry to sync queue review branch merge worker report status table phone relay snapshot agent project build passes fails check update docs plan next step open question before after change small large'.split(' ');
const NOW = 1_800_000_000_000;

export function snapshotFleet(fleet: Fleet, seed = 246): Snapshot {
  let a = seed >>> 0;
  const random = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const text = (chars: number) => {
    let out = '';
    while (out.length < chars) out += `${WORDS[Math.floor(random() * WORDS.length)]} `;
    return out.slice(0, chars);
  };
  const hex = (n: number) => Array.from({ length: n }, () => Math.floor(random() * 16).toString(16)).join('');
  const uuid = () => `${hex(8)}-${hex(4)}-${hex(4)}-${hex(4)}-${hex(12)}`;
  const dir = (i: number) => `/Users/test/proj-${i % fleet.folders}`;
  const item = (chars: number) => ({ id: `m-${hex(8)}`, kind: 'decision' as const, text: text(chars), source: 'user' as const, createdAt: NOW, updatedAt: NOW });

  const sessions = Array.from({ length: fleet.live + fleet.ended }, (_, i) => {
    const live = i < fleet.live;
    const id = uuid();
    const status = live ? (['busy', 'busy', 'waiting', 'done', 'blocked'] as const)[i % 5] : ('ended' as const);
    return {
      provider: i % 4 === 3 ? ('codex' as const) : ('claude' as const),
      sessionId: id,
      key: `claude:${id}`,
      title: text(55),
      subtitle: text(180),
      cwd: dir(i),
      projectName: `proj-${i % fleet.folders}`,
      gitBranch: `feat/${text(14).replace(/ /g, '-')}`,
      model: 'claude-opus-5',
      status,
      lastActivityAt: NOW - i * 60_000,
      conversationStartedAt: NOW - i * 3_600_000,
      transcriptPath: `/Users/test/.claude/projects/-Users-test-proj-${i % fleet.folders}/${id}.jsonl`,
      openTarget: 'here' as const,
      ...(status === 'ended' ? {} : { pid: 1000 + i, client: 'cli', startedAt: NOW - 1000 }),
      // What a finished turn did (#206): most waiting, done and ended rows carry one.
      ...(status === 'busy' || status === 'blocked'
        ? {}
        : { turnDigest: { leadSentence: text(120), lead: text(260), leadMore: true, ask: text(90), files: Array.from({ length: 4 }, (_, f) => `src/core/${text(10).replace(/ /g, '')}${f}.ts`), added: 40, removed: 7, endedAt: NOW - i * 60_000 }, read: 'unread' as const, idleReason: 'question' as const }),
      ...(status === 'blocked' ? { blockedReason: 'needs Bash', blockedAsk: { tool: 'Bash', detail: text(120) }, permissionRequestId: uuid() } : {}),
      ...(live ? { usage: { turns: 12, unknownTurns: 0, tokens: { total: 812345, input: 12345, output: 45678, cacheRead: 700000, cacheWrite: 54322 }, costUsd: 3.21, costBasis: 'api' as const, uncostedTurns: 0, models: ['claude-opus-5'], effort: { requested: 'high', applied: 'high' } } } : {}),
    };
  });

  const agents = Array.from({ length: fleet.agents }, (_, i) => ({
    id: `agent-${hex(8)}`,
    name: text(14),
    role: text(60),
    scope: { kind: 'folder' as const, dir: dir(i) },
    scopeLabel: `proj-${i}`,
    provider: 'claude' as const,
    instructions: text(900),
    currentKey: sessions[i % sessions.length].key,
    currentStatus: sessions[i % sessions.length].status,
    currentTitle: sessions[i % sessions.length].title,
    lastActivityAt: NOW,
    historyCount: 20,
    history: Array.from({ length: 20 }, () => ({ key: `claude:${uuid()}`, provider: 'claude' as const, title: text(55), status: 'ended' as const, lastActivityAt: NOW, linkedAt: NOW })),
    children: [],
    memory: Array.from({ length: 10 }, () => item(220)),
    proposals: [],
    memoryChars: 2200,
    memoryCap: 4000,
  }));

  const jobs = Array.from({ length: fleet.jobs }, (_, i) => ({
    id: `job-${hex(8)}`,
    name: text(24),
    kind: 'prompt' as const,
    enabled: true,
    enabledAt: NOW,
    createdAt: NOW,
    updatedAt: NOW,
    schedule: { kind: 'daily' as const, times: ['07:00'] },
    prompt: text(700),
    provider: 'claude' as const,
    permissionMode: 'default' as const,
    cwd: dir(i),
    history: Array.from({ length: fleet.jobRuns }, () => ({ id: hex(12), slot: NOW, at: NOW, outcome: 'ran' as const, provider: 'claude' as const, sessionId: uuid() })),
    scheduleText: 'Every day at 07:00',
    nextRunAt: NOW + 1000,
    starting: false,
  }));

  const workspaces = Array.from({ length: Math.max(1, Math.ceil(fleet.agents / 2)) }, (_, i) => ({
    id: `p-${hex(16)}`,
    kind: 'repo' as const,
    label: `proj-${i}`,
    agents: agents.filter((_, n) => n % Math.max(1, Math.ceil(fleet.agents / 2)) === i).map((g) => ({ id: g.id, name: g.name, role: g.role, provider: g.provider, availability: 'ready' as const, currentKey: g.currentKey })),
    counts: { activeWork: 1, runningWorkers: 1, unknownWorkers: 0, needsYou: 0 },
  }));

  const window = (label: string) => ({ id: label, label, percent: 41, severity: 'normal', resetsAt: NOW });
  return {
    type: 'snapshot',
    sessions,
    nowMs: NOW,
    hooks: { kind: 'installed', reporting: true },
    usage: { last: { windows: [window('5h'), window('7d'), window('7d opus')], fetchedAt: NOW } },
    codexUsage: { last: { windows: [window('5h'), window('7d')], fetchedAt: NOW } },
    columns: { widths: { model: 110, project: 140 }, hidden: ['worktree'] },
    launcher: {
      models: Array.from({ length: 8 }, (_, i) => ({ provider: 'anthropic' as const, value: `model-${i}`, label: `Model ${i}`, resolved: `claude-model-${i}-20260101`, effortLevels: ['low', 'medium', 'high'], description: text(90) })),
      provider: 'anthropic',
      anthropic: { model: 'model-1', effort: 'high' },
      openai: { model: '', effort: '' },
    },
    projects: Array.from({ length: fleet.folders }, (_, i) => ({ dir: dir(i), name: `proj-${i}`, lastUsedAt: NOW - i })),
    agents,
    workspaces,
    jobs,
    inbox: { enabled: true, parkAfterMinutes: 240 },
  } as unknown as Snapshot;
}
