/**
 * Agent policies (#249) as Preferences lists and changes them: one row per
 * durable agent with what is in force. A change is applied to the revision the
 * page saw, and logged (the access log records who; this line says what).
 */
import type { AgentPolicyStore } from '../core/agentPolicyStore';
import type { DurableAgentStore } from '../core/durableAgentStore';
import { describePolicy, type AgentPolicyValues, type AgentPolicyView } from '../shared/agentPolicy';
import type { AgentWranglerApp } from './createApp';

export function createAgentPolicySettings(deps: {
  policies: AgentPolicyStore;
  agents: Pick<DurableAgentStore, 'list' | 'get' | 'onDidChange'>;
  log: (line: string) => void;
}): AgentWranglerApp['agentPolicySettings'] {
  const { policies, agents, log } = deps;
  return {
    list: () =>
      agents.list
        .filter((a) => !a.archived)
        .map((a): AgentPolicyView => {
          const policy = policies.get(a.id);
          return { agentId: a.id, name: a.name, ...(a.role ? { role: a.role } : {}), policy, inForce: describePolicy(policy) };
        }),
    set(agentId: string, values: AgentPolicyValues, revision: number) {
      if (!agents.get(agentId)) return { ok: false, error: 'No such agent.' };
      const result = policies.set(agentId, values, revision);
      if ('stale' in result) return { ok: false, error: 'That policy was changed somewhere else; the list shows what is in force now. Make your change again.' };
      const p = result.policy;
      log(
        `policy: durable agent ${agentId} revision ${p.revision}: delegate ${p.delegate}, workers ${p.maxWorkers}, retries ${p.maxRetries}, usage ${p.usageLimitPercent}%, merge ${p.merge}, discard ${p.mayDiscard}`,
      );
      return { ok: true };
    },
    onDidChange(listener) {
      const subs = [policies.onDidChange(listener), agents.onDidChange(listener)];
      return { dispose: () => subs.forEach((s) => s.dispose()) };
    },
  };
}
