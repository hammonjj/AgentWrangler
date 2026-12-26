/**
 * The project workspace's frame around the conversation pane (#240): what covers it until it is
 * showing the selected agent, and the slot the work panel (#248) goes in.
 *
 * Covered, the pane is inert: nothing can be typed or sent into a conversation that is not the
 * one the route names.
 */
import type { WorkspaceCover } from '../../shared/appRoutes';

function words(cover: WorkspaceCover): { title: string; detail?: string; link?: { href: string; label: string } } {
  switch (cover.kind) {
    case 'loading':
      return { title: cover.agentName ? `Opening ${cover.agentName}…` : 'Loading…' };
    case 'no-selection':
      return { title: 'Select a project', detail: 'Its agent’s conversation opens here.' };
    case 'choose-agent':
      return { title: `${cover.label} has more than one agent`, detail: 'Choose the one that opens here. The star changes it later.' };
    case 'no-agents':
      return { title: `No agent works on ${cover.label}`, link: { href: '#/agents', label: 'Create one in Agents' } };
    case 'unknown-project':
      return { title: 'That project is not in the list', detail: 'A project is listed while an agent is scoped to its folder. A moved or renamed folder is a new project.' };
    case 'unknown-agent':
      return { title: 'That agent is not here any more', detail: 'It may have been deleted or archived.', link: { href: '#/agents', label: 'Manage agents' } };
  }
}

export function createWorkspaceFrame(workbench: HTMLElement): (cover: WorkspaceCover | undefined) => void {
  const pane = document.getElementById('wbConv');
  const conversation = document.getElementById('convApp');

  const panel = document.createElement('div');
  panel.id = 'wbCover';
  panel.className = 'aw-cover';
  panel.setAttribute('role', 'status');
  panel.hidden = true;
  pane?.appendChild(panel);

  // The work panel's place (#248): empty and hidden until something mounts there.
  const work = document.createElement('aside');
  work.id = 'wbWork';
  work.className = 'aw-work';
  work.setAttribute('aria-label', 'Work');
  work.hidden = true;
  workbench.appendChild(work);

  let drawn = '';
  return (cover) => {
    const signature = JSON.stringify(cover ?? null);
    if (signature === drawn) return;
    drawn = signature;
    panel.hidden = !cover;
    if (conversation) conversation.inert = !!cover;
    panel.replaceChildren();
    if (!cover) return;
    const { title, detail, link } = words(cover);
    const heading = document.createElement('p');
    heading.className = 'aw-cover-title';
    heading.textContent = title;
    panel.appendChild(heading);
    if (detail) {
      const p = document.createElement('p');
      p.textContent = detail;
      panel.appendChild(p);
    }
    if (link) {
      const a = document.createElement('a');
      a.href = link.href;
      a.textContent = link.label;
      panel.appendChild(a);
    }
  };
}
