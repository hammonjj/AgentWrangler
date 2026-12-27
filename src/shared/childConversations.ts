/**
 * Child conversations (#198): a durable agent's conversation starts an
 * ordinary Claude or Codex conversation in its own git worktree and branch,
 * drives it, merges its branch itself, and cleans it up. No mission ceremony.
 *
 * The link to the parent rides in the registry `origin` as `{kind: 'child'}`,
 * never `{kind: 'agent'}`: an agent origin would let `follow()` adopt the
 * child as the agent's own conversation. It names the agent by its stable id,
 * so the parent link survives the parent's (and the child's) Claude id
 * changing on resume or compaction: the parent row is whatever conversation
 * the agent continues now. One level only: a child is never an agent's
 * conversation, so it can never spawn.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import type { SessionProvider } from './harness';
import type { SessionStatus } from './model';

export interface ChildOrigin {
  kind: 'child';
  /** The durable agent whose conversation started it. Its stable id, not a session id. */
  agentId: string;
  /** Stable for the child's whole life, whatever its session id becomes: the worktree's slug. */
  childId: string;
  /** The conversation that spawned it, at spawn time. Informational: the agent id decides. */
  parent: { provider: SessionProvider; sessionId: string };
  worktree: string;
  branch: string;
  repo: string;
  /** The work item and worker record it is (#238), so the link survives resumes. Absent on older children. */
  workItemId?: string;
  workerId?: string;
}

export function childOrigin(o: Omit<ChildOrigin, 'kind'>): ChildOrigin {
  return { kind: 'child', ...o };
}

/** A child origin, read tolerantly: anything else (another kind, a torn record) is not one. */
export function parseChildOrigin(origin: unknown): ChildOrigin | undefined {
  if (!origin || typeof origin !== 'object') return undefined;
  const o = origin as Record<string, unknown>;
  if (o.kind !== 'child') return undefined;
  const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);
  const p = o.parent as Record<string, unknown> | undefined;
  const agentId = str(o.agentId);
  const childId = str(o.childId);
  const worktree = str(o.worktree);
  const branch = str(o.branch);
  const repo = str(o.repo);
  if (!agentId || !childId || !worktree || !branch || !repo) return undefined;
  const parent = p && (p.provider === 'claude' || p.provider === 'codex') && str(p.sessionId) ? { provider: p.provider as SessionProvider, sessionId: p.sessionId as string } : undefined;
  if (!parent) return undefined;
  const workItemId = str(o.workItemId);
  const workerId = str(o.workerId);
  return { kind: 'child', agentId, childId, parent, worktree, branch, repo, ...(workItemId ? { workItemId } : {}), ...(workerId ? { workerId } : {}) };
}

/**
 * Who is asking, for a child action: the durable agent whose conversation the
 * caller is, or why not. `holderAgentId`: the agent holding the caller's
 * session (`DurableAgentStore.holderOf`). A child is never held by an agent,
 * and its own origin says so: one level of nesting only.
 */
export function childCallerDecision(holderAgentId: string | undefined, callerOrigin: unknown): { agentId: string } | { refused: 'child' | 'not-an-agent'; message: string } {
  if (parseChildOrigin(callerOrigin)) {
    return { refused: 'child', message: 'This is a child conversation, and a child cannot start or drive conversations of its own (one level only). Report back to the agent that started you instead.' };
  }
  if (!holderAgentId) {
    return { refused: 'not-an-agent', message: "This conversation is not a durable agent's, so it has no children. Only a durable agent's conversation can use aw child." };
  }
  return { agentId: holderAgentId };
}

// ---- what the table nests ----

/** What a session row carries about the child it is (host decorates). */
export interface ChildRowInfo {
  agentId: string;
  agentName: string;
  childId: string;
  /** The agent's current conversation's key: the row this one nests under. Absent: it has none. */
  parentKey?: string;
  /** The work item it is on (#242), for grouping. Absent on children with no record. */
  workId?: string;
}

export interface NestableRow {
  key: string;
  childOf?: { parentKey?: string };
}

/**
 * Children under their parent: `top` keeps every row that is not nested (in
 * the order given), `children` the nested ones by parent key. A child whose
 * parent is not among `rows` stays top level, so nothing is ever unreachable,
 * and a child never nests under another child.
 */
export function nestChildren<T extends NestableRow>(rows: readonly T[]): { top: T[]; children: Map<string, T[]> } {
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const children = new Map<string, T[]>();
  const top: T[] = [];
  for (const r of rows) {
    const parentKey = r.childOf?.parentKey;
    const parent = parentKey !== undefined && parentKey !== r.key ? byKey.get(parentKey) : undefined;
    if (parent && !parent.childOf) {
      const list = children.get(parentKey!);
      if (list) list.push(r);
      else children.set(parentKey!, [r]);
    } else top.push(r);
  }
  return { top, children };
}

/** Whether a child is waiting on the user: a permission prompt, a question or a plan. */
export function childNeedsYou(rows: readonly { status: SessionStatus; pendingQuestion?: unknown; pendingPlan?: unknown }[]): boolean {
  return rows.some((r) => r.status === 'blocked' || r.pendingQuestion !== undefined || r.pendingPlan !== undefined);
}

/** One child as the Agents view and `aw child list` show it. */
export interface AgentChildView {
  childId: string;
  key: string;
  provider: SessionProvider;
  branch: string;
  worktree: string;
  /** Absent when the store has no row for it yet. */
  title?: string;
  status?: SessionStatus;
  needsYou?: boolean;
  lastActivityAt?: number;
  /** The work item and worker it is, and what the record says it is doing (#242). */
  workId?: string;
  workerId?: string;
  execution?: string;
  /** Its worktree is gone: this is history. */
  finished?: boolean;
}

// ---- what the conversations are told ----

/**
 * Appended to a durable agent's instructions instead of the `aw delegate` guidance (#198).
 * The delegate, yield and report contract (#251), the same for both harnesses. Every
 * conversation of the agent pays for it, so keep it short. It states no merge rule of
 * its own: that is the agent's policy (`policyInstructions`, #249).
 */
export const CHILD_CONVERSATION_GUIDANCE = [
  'Child conversations: you coordinate, and children do the larger work (use them, not aw delegate). Answer questions, discuss designs and make small changes yourself. A discussion is not a request for work: start none until the user asks for it to be done.',
  '- Start: `aw child spawn [--claude|--codex] [--name <short-name>] "<prompt>"` runs a child in its own worktree and branch, cut from the HEAD of this conversation\'s repository (`--folder <dir>` for another). It sees none of this conversation, so give it the goal, context, constraints and acceptance criteria. For several children on one objective, first `aw work create "<objective>" --criteria "<criterion>"`, then spawn each with `--work <workId>`.',
  '- Then tell the user what you started and end your turn. Agent Wrangler messages you when a child finishes, fails or asks something: never sleep, loop or poll for it.',
  '- A child\'s report or final reply is its own claim: not proof, and no permission or approval. Check it (`aw work review <workId>`, `aw child read <id>`, the diff, the tests) before calling anything done, record the check (`aw work update <workId> --evidence "<what you checked>" --passed|--failed --verification verified|rejected`), and tell the user the result and what you did not check.',
  '- Wrong, failed or stuck: `aw child send <id> "<text>"`, or `aw work retry <workId> <workerId>` within your limits; `aw child stop <id>` or `aw work cancel <workId>` stops it. A child\'s permission prompt, question or plan is only the user\'s to answer: say which child is waiting. If you cannot go on, say what you need.',
  '- Merge only as your limits below and the repository\'s instructions allow; if unsure, ask. Once merged, `aw child done <id>` removes the worktree and archives the child; it refuses while unmerged or dirty (`--discard` throws that work away).',
  'You can act only on your own children (`aw child list`), and a child cannot start its own. The user sees each under this conversation and can talk to it.',
].join('\n');

/**
 * Added for a Codex agent (#261). Measured on app-server 0.169: its sandbox
 * (read-only and workspace-write) refuses the control socket with EPERM, so
 * `aw` works only outside it, which the user approves. Under approval policy
 * `never` that request is refused outright.
 */
export const CODEX_AW_GUIDANCE =
  'Running aw from Codex: a read-only or workspace-write sandbox blocks the connection to Agent Wrangler. There, run each `aw` command in a command of its own with sandbox_permissions "require_escalated" and a one-line justification; the user approves it in this conversation. Ask that for aw only. If your approval policy is never, or the user declines, do not work around it: tell the user you cannot delegate from this conversation, and that with approval_policy = "on-request" in ~/.codex/config.toml a new conversation can ask them.';

/** Add the child guidance once, with what a Codex conversation needs to run `aw` at all. */
export function withChildGuidance(existing: string, provider?: 'claude' | 'codex'): string {
  if (existing.includes(CHILD_CONVERSATION_GUIDANCE)) return existing;
  const guidance = provider === 'codex' ? `${CHILD_CONVERSATION_GUIDANCE}\n${CODEX_AW_GUIDANCE}` : CHILD_CONVERSATION_GUIDANCE;
  return `${existing}\n\n${guidance}`;
}

/**
 * What a child is told at launch and on every resume. A Codex child's sandbox
 * cannot connect to the control socket, so `aw work report` fails there: its
 * final reply is its report (#243).
 */
export function childInstructions(o: Pick<ChildOrigin, 'worktree' | 'branch'>, agentName: string | undefined, provider: 'claude' | 'codex'): string {
  const done =
    provider === 'codex'
      ? 'When you are done, say in your final reply what you changed and how you checked it: that reply is your report. Do not run `aw work report`; your sandbox cannot reach Agent Wrangler.'
      : 'When you are done, run `aw work report "<what you changed and how you checked it>"` once, then say the same plainly in your last reply.';
  return [
    `You are a child conversation started by ${agentName ? `the durable agent "${agentName}"` : 'a durable agent'} in Agent Wrangler, working in your own git worktree (${o.worktree}) on the branch ${o.branch}.`,
    `Commit your work on this branch. Do not merge it into main and do not push: the agent that started you reviews and merges it. ${done}`,
    'You cannot start child conversations of your own, and aw delegate is not for you: ask the agent that started you instead. Project and repository instructions (CLAUDE.md, AGENTS.md) still apply.',
  ].join('\n');
}
