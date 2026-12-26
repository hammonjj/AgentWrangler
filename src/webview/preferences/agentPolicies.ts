/**
 * Preferences → Agents and status → Agent policies (#249): one form per
 * durable agent, under what is in force now. The daemon enforces it; this only
 * shows and sends.
 *
 * A form is left alone while its agent's revision is unchanged, so another
 * agent's change does not wipe what is being typed.
 */
import { MAX_POLICY_RETRIES, MAX_POLICY_WORKERS, POLICY_EFFORTS, type AgentPolicyValues, type AgentPolicyView, type MergeRule, type ModelPreference, type PolicyLine } from '../../shared/agentPolicy';
import type { PreferencesToHost } from '../../shared/preferences';

export const AGENT_POLICIES_GROUP = 'Agents and status';

const MERGE_LABELS: Record<MergeRule, string> = { user: 'Ask me before merging', 'pull-request': 'Open a pull request', agent: 'The agent merges' };
const KIND_LABELS: Record<PolicyLine['kind'], string> = { limit: 'Enforced', estimate: 'Estimate', guidance: 'Told to the agent' };

let agents: AgentPolicyView[] = [];
let error: string | undefined;
let container: HTMLElement | undefined;
let errorLine: HTMLElement | undefined;
let post: ((message: PreferencesToHost) => void) | undefined;
/** Each agent's card, kept while its revision and name stand. */
const cards = new Map<string, { stamp: string; el: HTMLElement }>();
/** Which cards are open: a redraw keeps them so. */
const open = new Set<string>();

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

export function createAgentPoliciesBlock(send: (message: PreferencesToHost) => void): HTMLElement {
  post = send;
  const block = el('div', 'pf-row pf-devices pf-policies');
  const head = el('div', 'pf-head');
  head.append(el('span', 'pf-label', 'Agent policies'));
  const desc = el(
    'p',
    'pf-desc',
    'What each durable agent may do on its own. Agent Wrangler refuses `aw` requests over a limit; it does not queue them, and it does not stop work already running. ' +
      'An agent also has a shell: it can merge, push or start other programs without asking, so the merge rule is an instruction, not a lock.',
  );
  const line = el('p', 'pf-desc pf-grant-error');
  line.setAttribute('role', 'alert');
  line.hidden = true;
  const list = el('div', 'pf-devicelist');
  block.append(head, desc, line, list);
  container = list;
  errorLine = line;
  cards.clear();
  draw();
  return block;
}

export function setAgentPolicies(next: AgentPolicyView[], refused?: string): void {
  agents = next;
  error = refused;
  // A refused change: the forms go back to what is stored.
  if (refused) cards.clear();
  draw();
}

function draw(): void {
  const list = container;
  if (!list) return;
  if (errorLine) {
    errorLine.textContent = error ?? '';
    errorLine.hidden = !error;
  }
  if (agents.length === 0) {
    list.replaceChildren(el('p', 'pf-desc', 'No durable agents yet. Create one under Agents; it starts with the defaults.'));
    return;
  }
  list.replaceChildren(
    ...agents.map((a) => {
      const stamp = `${a.policy.revision}\0${a.name}\0${a.role ?? ''}`;
      let card = cards.get(a.agentId);
      if (card?.stamp !== stamp) {
        card = { stamp, el: cardFor(a) };
        cards.set(a.agentId, card);
      }
      return card.el;
    }),
  );
}

function cardFor(a: AgentPolicyView): HTMLElement {
  const p = a.policy;
  const card = el('details', 'pf-policy-card');
  card.dataset.agent = a.agentId;
  card.open = open.has(a.agentId);
  card.addEventListener('toggle', () => (card.open ? open.add(a.agentId) : open.delete(a.agentId)));
  const summary = el('summary', 'pf-policy-summary');
  summary.append(
    el('span', 'pf-devicename', a.name),
    el('span', 'pf-devicemeta', `${p.revision === 0 ? 'Defaults' : `Changed ${p.updatedAt ? new Date(p.updatedAt).toLocaleDateString() : ''}`}${a.role ? ` · ${a.role}` : ''}`),
  );

  const inForce = el('ul', 'pf-policy-inforce');
  for (const l of a.inForce) {
    const item = el('li');
    item.append(el('span', `pf-policy-kind pf-policy-${l.kind}`, KIND_LABELS[l.kind]), el('span', undefined, l.text));
    inForce.append(item);
  }

  const form = el('form', 'pf-policy-form');
  const field = (label: string, control: HTMLElement): void => {
    const row = el('label', 'pf-policy-field');
    row.append(el('span', undefined, label), control);
    form.append(row);
  };
  const check = (label: string, on: boolean): HTMLInputElement => {
    const box = el('input', 'pf-check');
    box.type = 'checkbox';
    box.checked = on;
    field(label, box);
    return box;
  };
  const number = (label: string, value: number, min: number, max: number): HTMLInputElement => {
    const input = el('input', 'pf-input pf-number');
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    input.required = true;
    input.value = String(value);
    field(label, input);
    return input;
  };
  const select = (label: string, value: string, options: readonly (readonly [string, string])[]): HTMLSelectElement => {
    const s = el('select', 'pf-select');
    for (const [v, text] of options) s.add(new Option(text, v, false, v === value));
    field(label, s);
    return s;
  };
  const model = (name: string, value: ModelPreference | undefined): (() => ModelPreference) => {
    const input = el('input', 'pf-input');
    input.type = 'text';
    input.maxLength = 100;
    input.placeholder = 'App default';
    input.value = value?.model ?? '';
    field(`${name} model for children`, input);
    const effort = select(`${name} effort`, value?.effort ?? '', POLICY_EFFORTS.map((e) => [e, e || 'App default'] as const));
    return () => ({ model: input.value.trim(), effort: effort.value });
  };

  const delegate = check('May start child conversations', p.delegate);
  const maxWorkers = number('Workers busy at once', p.maxWorkers, 1, MAX_POLICY_WORKERS);
  const maxRetries = number('Retries per work item', p.maxRetries, 0, MAX_POLICY_RETRIES);
  const usage = number('Start nothing new at plan usage (%)', p.usageLimitPercent, 1, 100);
  const merge = select('Finished branches', p.merge, (Object.keys(MERGE_LABELS) as MergeRule[]).map((m) => [m, MERGE_LABELS[m]] as const));
  const discard = check('May discard unmerged work', p.mayDiscard);
  const claude = model('Claude', p.claude);
  const codex = model('Codex', p.codex);
  const save = el('button', 'pf-action', 'Save');
  save.type = 'submit';
  save.setAttribute('aria-label', `Save the policy for ${a.name}`);
  form.append(save);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const policy: AgentPolicyValues = {
      delegate: delegate.checked,
      maxWorkers: maxWorkers.valueAsNumber,
      maxRetries: maxRetries.valueAsNumber,
      usageLimitPercent: usage.valueAsNumber,
      merge: merge.value as MergeRule,
      mayDiscard: discard.checked,
      claude: claude(),
      codex: codex(),
    };
    post?.({ type: 'agentPolicy', agentId: a.agentId, policy, revision: p.revision });
  });

  card.append(summary, inForce, form);
  return card;
}
