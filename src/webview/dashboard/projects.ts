/**
 * The project rail (#240): projects and their durable agents, in the table pane on `#/p` routes.
 *
 * Every entry is a link to a stable route, so the browser's own keyboard, history and "open in a new
 * tab" work; up and down move between them. Every name and count is the daemon's
 * (`shared/projectViews.ts`): nothing here adds anything up.
 *
 * The pane is narrow by design and `#app.narrow` applies to it. No inline styles.
 */
import { formatRoute } from '../../shared/appRoutes';
import type { ConversationAvailability, ProjectCounts, ProjectView } from '../../shared/projectViews';
import type { WorkspaceSelection } from '../common/shellBus';

const AVAILABILITY: Record<ConversationAvailability, string> = {
  empty: 'No conversation',
  ready: 'Ready',
  busy: 'Working',
  'needs-you': 'Needs you',
  missing: 'Not found',
};

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** The counts worth saying; zeros say nothing. */
export function countsText(c: ProjectCounts): { text: string; needsYou: boolean }[] {
  return [
    ...(c.needsYou ? [{ text: `${c.needsYou} to decide`, needsYou: true }] : []),
    ...(c.runningWorkers ? [{ text: `${c.runningWorkers} running`, needsYou: false }] : []),
    ...(c.unknownWorkers ? [{ text: `${c.unknownWorkers} unknown`, needsYou: false }] : []),
    ...(c.activeWork ? [{ text: `${c.activeWork} open`, needsYou: false }] : []),
  ];
}

/** Where a project's name leads: straight to its default agent, else the project, which asks. */
export function projectHref(p: ProjectView): string {
  return formatRoute({ kind: 'projects', projectId: p.id, ...(p.defaultAgentId ? { agentId: p.defaultAgentId } : {}) });
}

function projectHtml(p: ProjectView, selected: WorkspaceSelection): string {
  const id = esc(p.id);
  const on = selected.projectId === p.id;
  const counts = countsText(p.counts)
    .map((c) => `<span class="pj-count${c.needsYou ? ' asks' : ''}">${esc(c.text)}</span>`)
    .join('');
  const countsLine = counts ? `<span class="pj-counts">${counts}</span>` : '';
  // With one agent the project and the agent are the same thing to the user: one row, the agent's.
  if (p.agents.length === 1) {
    const a = p.agents[0];
    const current = on && (!selected.agentId || selected.agentId === a.id);
    return `<li class="pj-project${on ? ' selected' : ''}"><div class="pj-agentrow"><a class="pj-agent pj-solo" href="${esc(formatRoute({ kind: 'projects', projectId: p.id, agentId: a.id }))}" data-pj="agent" data-project="${id}" data-id="${esc(a.id)}" data-fk="pja:${id}:${esc(a.id)}"${current ? ' aria-current="page"' : ''} title="${esc(`${p.label}: ${a.role}`)}"><span class="pj-agentname">${esc(a.name)}</span><span class="pj-avail av-${a.availability}">${esc(AVAILABILITY[a.availability])}</span></a></div>${countsLine}</li>`;
  }
  const agents = p.agents
    .map((a) => {
      const current = on && selected.agentId === a.id;
      const isDefault = p.defaultAgentId === a.id;
      const pin = `<button type="button" class="pj-default${isDefault ? ' on' : ''}" data-pj="default" data-project="${id}" data-id="${esc(a.id)}" data-fk="pjd:${id}:${esc(a.id)}" aria-pressed="${isDefault}" aria-label="${esc(isDefault ? `${a.name} opens with this project` : `Open ${a.name} with this project`)}" title="${esc(isDefault ? 'Opens with this project' : 'Open this agent with the project')}">${isDefault ? '★' : '☆'}</button>`;
      return `<li class="pj-agentrow"><a class="pj-agent" href="${esc(formatRoute({ kind: 'projects', projectId: p.id, agentId: a.id }))}" data-pj="agent" data-project="${id}" data-id="${esc(a.id)}" data-fk="pja:${id}:${esc(a.id)}"${current ? ' aria-current="page"' : ''} title="${esc(`${a.name}: ${a.role}`)}"><span class="pj-agentname">${esc(a.name)}</span><span class="pj-avail av-${a.availability}">${esc(AVAILABILITY[a.availability])}</span></a>${pin}</li>`;
    })
    .join('');
  // One pane at a time there is nothing beside the rail to say so.
  const ask = on && !selected.agentId && !p.defaultAgentId && agents ? '<p class="pj-note">Choose which agent opens here.</p>' : '';
  return `<li class="pj-project${on ? ' selected' : ''}">
${ask}<a class="pj-name" href="${esc(projectHref(p))}" data-pj="project" data-fk="pj:${id}"${on && !selected.agentId ? ' aria-current="page"' : ''}>${esc(p.label)}</a>${countsLine}
${agents ? `<ul class="pj-agents" aria-label="${esc(`${p.label} agents`)}">${agents}</ul>` : '<p class="pj-note">No agent here.</p>'}</li>`;
}

/** `projects` undefined: no snapshot yet. */
export function projectsHtml(projects: readonly ProjectView[] | undefined, selected: WorkspaceSelection): string {
  const body =
    projects === undefined
      ? '<p class="pj-note">Loading projects…</p>'
      : projects.length === 0
        ? '<p class="pj-note">No projects yet. A project appears when a durable agent is scoped to a folder.</p>'
        : `<ul class="pj-list">${projects.map((p) => projectHtml(p, selected)).join('')}</ul>`;
  const gone =
    selected.projectId && projects && !projects.some((p) => p.id === selected.projectId)
      ? '<p class="pj-note">That project is not in the list. It is listed while an agent is scoped to its folder.</p>'
      : '';
  return `<nav class="pj" aria-label="Projects">${gone}${body}<a class="pj-manage" href="#/agents" data-fk="pj:manage">Manage agents</a></nav>`;
}

/** Up, down, Home and End move between the rail's entries. True when the key was taken. */
export function railKey(root: HTMLElement, event: KeyboardEvent): boolean {
  if (event.metaKey || event.ctrlKey || event.altKey) return false;
  const target = event.target;
  if (!(target instanceof HTMLElement) || !target.closest('.pj')) return false;
  const items = [...root.querySelectorAll<HTMLElement>('.pj-name, .pj-agent, .pj-manage')];
  const at = items.indexOf(target.matches('.pj-default') ? (target.previousElementSibling as HTMLElement) : target);
  if (at < 0) return false;
  const to =
    event.key === 'ArrowDown' ? at + 1 : event.key === 'ArrowUp' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : undefined;
  if (to === undefined) return false;
  event.preventDefault();
  items[Math.min(Math.max(to, 0), items.length - 1)]?.focus();
  return true;
}
