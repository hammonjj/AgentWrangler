/**
 * What a durable agent may do on its own (#249): whether it may start child
 * conversations, how many may work at once, how often failed work is retried,
 * the plan usage at which it starts nothing new, how a finished branch is to
 * be merged, and whether it may throw work away.
 *
 * Kept under its own key, by agent id (`core/agentPolicyStore.ts`): the agent
 * record's parsers drop unknown fields. Only the owner changes it
 * (`agent.policy`), and the daemon applies it where a child is started or sent
 * new work.
 *
 * What is enforced, and what is not: the daemon refuses `aw child` and
 * `aw work` requests. A conversation also has a shell, so it can merge, push,
 * delete a worktree or start another CLI without asking the daemon. The merge
 * rule is therefore an instruction to the agent, never a gate.
 *
 * Pure: no Node or DOM imports (`src/shared`).
 */
import { admissionRefusal, type AdmissionState } from './scheduledJobs';
import type { Worker } from './workItems';

/** `user`: the agent asks you before anything is merged. `pull-request`: it opens one. `agent`: it merges as the repository says. */
export type MergeRule = 'user' | 'pull-request' | 'agent';
export const MERGE_RULES: readonly MergeRule[] = ['user', 'pull-request', 'agent'];

export interface ModelPreference {
  model?: string;
  effort?: string;
}

export interface AgentPolicyValues {
  /** May start child conversations and give them work. */
  delegate: boolean;
  /** Workers busy at once, across all of the agent's work. An idle child does not count. */
  maxWorkers: number;
  /** Attempts after a first one on the same work item. */
  maxRetries: number;
  /** No new work is started at or above this percent of the provider's plan window. */
  usageLimitPercent: number;
  merge: MergeRule;
  /** May finish or record work as thrown away (`aw child done --discard`, `aw work update --discard`). */
  mayDiscard: boolean;
  /** Model and effort for children it starts, per harness; absent: the app's default. */
  claude?: ModelPreference;
  codex?: ModelPreference;
}

export interface AgentPolicy extends AgentPolicyValues {
  /** Rises by one with each change. 0: never changed, the defaults. */
  revision: number;
  updatedAt?: number;
}

export const DEFAULT_AGENT_POLICY: Readonly<AgentPolicy> = Object.freeze({
  delegate: true,
  maxWorkers: 2,
  maxRetries: 2,
  usageLimitPercent: 90,
  merge: 'user' as MergeRule,
  mayDiscard: false,
  revision: 0,
});

export const MAX_POLICY_WORKERS = 10;
export const MAX_POLICY_RETRIES = 10;
const MAX_MODEL_CHARS = 100;
export const POLICY_EFFORTS = ['', 'low', 'medium', 'high', 'xhigh'] as const;

const intIn = (v: unknown, min: number, max: number): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined);

function preference(v: unknown): ModelPreference | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const p = v as Record<string, unknown>;
  const str = (x: unknown) => (typeof x === 'string' && x.trim() && x.trim().length <= MAX_MODEL_CHARS ? x.trim() : undefined);
  const model = str(p.model);
  const effort = typeof p.effort === 'string' && p.effort && (POLICY_EFFORTS as readonly string[]).includes(p.effort) ? p.effort : undefined;
  return model || effort ? { ...(model ? { model } : {}), ...(effort ? { effort } : {}) } : undefined;
}

/**
 * A stored record. A field that cannot be read takes the default, except the
 * two permissions: a damaged `delegate` or `mayDiscard` reads as no.
 */
export function parseStoredPolicy(raw: unknown): AgentPolicy {
  if (raw === undefined) return { ...DEFAULT_AGENT_POLICY };
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_AGENT_POLICY, delegate: false };
  const r = raw as Record<string, unknown>;
  const d = DEFAULT_AGENT_POLICY;
  const claude = preference(r.claude);
  const codex = preference(r.codex);
  const updatedAt = typeof r.updatedAt === 'number' ? r.updatedAt : undefined;
  return {
    delegate: r.delegate === true,
    maxWorkers: intIn(r.maxWorkers, 1, MAX_POLICY_WORKERS) ?? d.maxWorkers,
    maxRetries: intIn(r.maxRetries, 0, MAX_POLICY_RETRIES) ?? d.maxRetries,
    usageLimitPercent: intIn(r.usageLimitPercent, 1, 100) ?? d.usageLimitPercent,
    merge: MERGE_RULES.includes(r.merge as MergeRule) ? (r.merge as MergeRule) : d.merge,
    mayDiscard: r.mayDiscard === true,
    ...(claude ? { claude } : {}),
    ...(codex ? { codex } : {}),
    revision: intIn(r.revision, 0, Number.MAX_SAFE_INTEGER) ?? 0,
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/** What a client sent: all of it valid, or why not. Nothing is clamped. */
export function checkPolicyValues(raw: unknown): { values: AgentPolicyValues } | { error: string } {
  if (!raw || typeof raw !== 'object') return { error: 'That is not a policy.' };
  const r = raw as Record<string, unknown>;
  if (typeof r.delegate !== 'boolean' || typeof r.mayDiscard !== 'boolean') return { error: 'That is not a policy.' };
  const maxWorkers = intIn(r.maxWorkers, 1, MAX_POLICY_WORKERS);
  if (maxWorkers === undefined) return { error: `Workers at once must be a whole number from 1 to ${MAX_POLICY_WORKERS}.` };
  const maxRetries = intIn(r.maxRetries, 0, MAX_POLICY_RETRIES);
  if (maxRetries === undefined) return { error: `Retries must be a whole number from 0 to ${MAX_POLICY_RETRIES}.` };
  const usageLimitPercent = intIn(r.usageLimitPercent, 1, 100);
  if (usageLimitPercent === undefined) return { error: 'The usage limit must be a whole percent from 1 to 100.' };
  if (!MERGE_RULES.includes(r.merge as MergeRule)) return { error: 'Choose how finished branches are merged.' };
  const claude = preference(r.claude);
  const codex = preference(r.codex);
  return {
    values: { delegate: r.delegate, maxWorkers, maxRetries, usageLimitPercent, merge: r.merge as MergeRule, mayDiscard: r.mayDiscard, ...(claude ? { claude } : {}), ...(codex ? { codex } : {}) },
  };
}

// ---- admission ----

export interface StartFacts {
  /** The agent's other workers that are busy now, by child id. */
  busy: readonly string[];
  /** The harness's pause and plan usage, as scheduled jobs are admitted. */
  admission: AdmissionState;
  now: number;
}

const DELEGATION_OFF = 'delegation is turned off for this agent';

/**
 * Why this agent may not start work now, or undefined when it may.
 * `runningTarget`: the message goes to a worker that is already working, which
 * starts nothing, so only delegation is asked.
 */
export function startRefusal(policy: AgentPolicyValues, facts: StartFacts, runningTarget = false): string | undefined {
  if (!policy.delegate) return DELEGATION_OFF;
  if (runningTarget) return undefined;
  if (facts.busy.length >= policy.maxWorkers) {
    return `${facts.busy.length} of its ${policy.maxWorkers} workers are already busy (${facts.busy.join(', ')})`;
  }
  return admissionRefusal({ maxWindowPercent: policy.usageLimitPercent }, facts.admission, facts.now);
}

/** Why another attempt on a work item is over the retry limit, or undefined. */
export function retryRefusal(policy: AgentPolicyValues, workers: readonly Pick<Worker, 'workerId' | 'retryOf' | 'execution'>[], retryOf?: string): string | undefined {
  // Attempts in the chain being retried, the first one included.
  let chain = 0;
  const seen = new Set<string>();
  for (let id = retryOf; id !== undefined && !seen.has(id); chain++) {
    seen.add(id);
    id = workers.find((w) => w.workerId === id)?.retryOf;
  }
  const failed = workers.filter((w) => w.execution === 'failed').length;
  const attempts = Math.max(chain, failed);
  return attempts > policy.maxRetries ? `this work item has had ${attempts} attempts, and the agent's limit is ${policy.maxRetries} retries` : undefined;
}

/** The whole refusal, as the agent reads it. Nothing is queued, so it says so. */
export function refusalMessage(reason: string): string {
  return `Not started, by this agent's policy: ${reason}. Nothing was queued; ask again when that changes, or ask the user to change the policy (Preferences → Agent policies).`;
}

export const DISCARD_REFUSAL = "This agent's policy does not let it discard work. Ask the user; only they can turn that on (Preferences → Agent policies).";

// ---- what is in force ----

const MERGE_TEXT: Record<MergeRule, string> = {
  user: 'do not merge or push a child branch yourself: review it, then ask the user, and run aw child done once they have merged it or told you to merge it',
  'pull-request': 'open a pull request for a finished child branch; do not merge it yourself',
  agent: "merge a reviewed child branch yourself, as the repository's instructions say",
};

/**
 * `limit`: the daemon refuses over it. `estimate`: the daemon refuses on the
 * provider's own reported usage, when it has a reading. `guidance`: told to the
 * agent, not enforced.
 */
export interface PolicyLine {
  kind: 'limit' | 'estimate' | 'guidance';
  text: string;
}

export function describePolicy(p: AgentPolicyValues): PolicyLine[] {
  const model = (name: string, m: ModelPreference | undefined): string => `${name}: ${m ? [m.model ?? 'default model', m.effort].filter(Boolean).join(', ') : 'app default'}`;
  return [
    { kind: 'limit', text: p.delegate ? `Starts child conversations: at most ${p.maxWorkers} working at once.` : 'May not start child conversations or give them work.' },
    { kind: 'limit', text: `Retries on one work item: ${p.maxRetries}.` },
    { kind: 'estimate', text: `Starts nothing new at ${p.usageLimitPercent}% of the plan window, or while agents are paused. Not checked when usage is unknown.` },
    { kind: 'limit', text: p.mayDiscard ? 'May discard unmerged work through aw.' : 'May not discard unmerged work through aw.' },
    { kind: 'limit', text: 'Permission prompts, questions and plans are answered by you only.' },
    { kind: 'guidance', text: `Merging: ${MERGE_TEXT[p.merge]}.` },
    { kind: 'guidance', text: `Children's model: ${model('Claude', p.claude)}; ${model('Codex', p.codex)}.` },
  ];
}

/** Appended to the agent's instructions at launch and resume. */
export function policyInstructions(p: AgentPolicyValues): string {
  return [
    'Your limits, set by the user in Agent Wrangler. Where they differ from the child conversation instructions above, these win:',
    p.delegate ? `- At most ${p.maxWorkers} child conversations may be working at once, and ${p.maxRetries} retries per work item. A refused start is not queued.` : '- You may not start child conversations or send them work.',
    `- Merging: ${MERGE_TEXT[p.merge]}.`,
    p.mayDiscard ? '- You may discard a child\'s unmerged work.' : '- You may not discard unmerged work, in Agent Wrangler or with git.',
    '- `aw child list` shows the limits now in force; they can change during a conversation.',
  ].join('\n');
}

// ---- Preferences ----

export interface AgentPolicyView {
  agentId: string;
  name: string;
  role?: string;
  policy: AgentPolicy;
  inForce: PolicyLine[];
}
