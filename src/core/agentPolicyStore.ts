/**
 * Each durable agent's policy (#249), in Agent Wrangler's own state, by agent
 * id. Read fresh every time, so a change applies to the next request, and a
 * restart reads the same thing. Who may change it is decided by the caller
 * (`agent.policy`, owner only).
 */
import { Emitter, type Disposable, type Listener } from './events';
import type { KeyValueStorage } from './keyValueStorage';
import { parseStoredPolicy, type AgentPolicy, type AgentPolicyValues } from '../shared/agentPolicy';

export const AGENT_POLICIES_KEY = 'agentWrangler.agentPolicies';

export class AgentPolicyStore {
  private readonly emitter = new Emitter<void>();

  constructor(
    private readonly storage: KeyValueStorage,
    private readonly now: () => number = Date.now,
  ) {}

  readonly onDidChange = (listener: Listener<void>): Disposable => this.emitter.event(listener);

  private all(): Record<string, unknown> {
    const raw = this.storage.get<unknown>(AGENT_POLICIES_KEY, {});
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  }

  get(agentId: string): AgentPolicy {
    return parseStoredPolicy(this.all()[agentId]);
  }

  /**
   * Replace an agent's policy, if it is still the revision the writer saw: of
   * two clients editing the same one, the first wins and the second is told.
   */
  set(agentId: string, values: AgentPolicyValues, expectedRevision: number): { policy: AgentPolicy } | { stale: AgentPolicy } {
    const current = this.get(agentId);
    if (current.revision !== expectedRevision) return { stale: current };
    const policy: AgentPolicy = { ...values, revision: current.revision + 1, updatedAt: this.now() };
    void this.storage.update(AGENT_POLICIES_KEY, { ...this.all(), [agentId]: policy });
    this.emitter.fire();
    return { policy };
  }
}
