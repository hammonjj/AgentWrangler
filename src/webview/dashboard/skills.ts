/**
 * The Skills view: every installed skill, one click from a conversation that starts with it.
 *
 * Layout, top to bottom: a heading with the count, a search box that has focus on arrival, filter
 * chips (All, Yours, one per plugin), and the list. Each row is one button: the command, where the
 * skill comes from, what it is for. Clicking a row, or pressing Enter in the search box (it takes
 * the first match), starts a conversation in the launcher's folder with the command typed in the
 * composer, ready to add arguments to and send. Skills are Claude Code's, so it is always a Claude
 * conversation.
 *
 * Rules it follows: the pane may be 300 px wide, so a row's description wraps and the narrow
 * styles hang off `#app.narrow`; no inline styles (CSP); every selector is scoped to `.skills`.
 * Typing redraws the list only, never the box, so the caret stays put.
 */
import { filterSkills, skillChips, type SkillFilter, type SkillView } from '../../shared/skills';
import type { DashboardToHost, HostToDashboard } from '../../shared/messages';

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export interface SkillsUiState {
  /** Undefined until the first scan answers. */
  skills?: SkillView[];
  error?: string;
  query: string;
  filter: SkillFilter;
}

export function newSkillsUiState(): SkillsUiState {
  return { query: '', filter: { source: 'all' } };
}

function sameFilter(a: SkillFilter, b: SkillFilter): boolean {
  return a.source === b.source && (a.source !== 'plugin' || (b.source === 'plugin' && a.plugin === b.plugin));
}

function rowHtml(s: SkillView): string {
  const origin = s.plugin ? `<span class="skill-origin plugin">${esc(s.plugin)}</span>` : '<span class="skill-origin">yours</span>';
  const desc = s.description ? `<span class="skill-desc">${esc(s.description)}</span>` : '<span class="skill-desc none">No description</span>';
  return `<li><button type="button" class="skill-row" data-skill="${esc(s.id)}" title="Start a conversation with ${esc(s.command)}">
    <span class="skill-head"><span class="skill-cmd">${esc(s.command)}</span>${origin}<span class="skill-go" aria-hidden="true">Use ▸</span></span>
    ${desc}
  </button></li>`;
}

function listHtml(ui: SkillsUiState): string {
  if (ui.error) return `<p class="skills-note err" role="alert">Could not read the skills: ${esc(ui.error)}</p>`;
  if (!ui.skills) return '<p class="skills-note">Looking for skills…</p>';
  if (ui.skills.length === 0) {
    return '<p class="skills-note">No skills installed. Skills live in <code>~/.claude/skills</code>, or come with a plugin.</p>';
  }
  const shown = filterSkills(ui.skills, ui.query, ui.filter);
  if (shown.length === 0) return `<p class="skills-note">No skill matches “${esc(ui.query)}”.</p>`;
  return `<ul class="skill-list">${shown.map(rowHtml).join('')}</ul>`;
}

function chipsHtml(ui: SkillsUiState): string {
  if (!ui.skills) return '';
  const chips = skillChips(ui.skills);
  // One source: the chips would only say "All".
  if (chips.length <= 2) return '';
  return `<div class="skill-chips" role="group" aria-label="Filter by source">${chips
    .map((c) => {
      const on = sameFilter(c.filter, ui.filter);
      const data = c.filter.source === 'plugin' ? ` data-skill-plugin="${esc(c.filter.plugin)}"` : '';
      return `<button type="button" class="skill-chip${on ? ' on' : ''}" aria-pressed="${on}" data-skill-filter="${c.filter.source}"${data}>${esc(c.label)}<span class="n">${c.count}</span></button>`;
    })
    .join('')}</div>`;
}

export interface SkillsController {
  /** The whole view. */
  html(): string;
  /** Ask the host for a fresh scan. */
  load(): void;
  /** A `skills` answer. Returns whether the view should be redrawn. */
  receive(m: Extract<HostToDashboard, { type: 'skills' }>): boolean;
  /** Typing in the search box; true when the event was this view's. */
  input(event: Event): boolean;
  /** A click on a chip or a row; true when it was this view's. `redraw`: the chips changed. */
  click(target: HTMLElement): boolean;
  /** Enter in the search box starts the first match; true when it did. */
  keydown(event: KeyboardEvent): boolean;
  /** Put the cursor in the search box. */
  focusSearch(): void;
}

export function createSkillsController(
  app: HTMLElement,
  post: (m: DashboardToHost) => void,
  /** Start a conversation with `command` typed in the composer. */
  use: (command: string) => void,
  redraw: () => void,
): SkillsController {
  const ui = newSkillsUiState();

  const refreshList = (): void => {
    const list = app.querySelector<HTMLElement>('.skills-results');
    if (list) list.innerHTML = listHtml(ui);
    const count = app.querySelector<HTMLElement>('.skills-count');
    if (count && ui.skills) count.textContent = countText(ui);
  };

  const countText = (u: SkillsUiState): string => {
    const total = u.skills?.length ?? 0;
    const shown = u.skills ? filterSkills(u.skills, u.query, u.filter).length : 0;
    return shown === total ? `${total}` : `${shown} of ${total}`;
  };

  const find = (id: string): SkillView | undefined => ui.skills?.find((s) => s.id === id);

  return {
    html() {
      const count = ui.skills ? `<span class="skills-count">${countText(ui)}</span>` : '<span class="skills-count"></span>';
      return `<section class="skills" aria-labelledby="skillsTitle">
  <h2 id="skillsTitle" class="skills-title">Skills ${count}</h2>
  <input type="search" class="skills-search" id="skillsSearch" placeholder="Search skills — Enter starts the first" aria-label="Search skills" autocomplete="off" spellcheck="false" value="${esc(ui.query)}">
  ${chipsHtml(ui)}
  <div class="skills-results" aria-live="polite">${listHtml(ui)}</div>
</section>`;
    },
    load() {
      post({ type: 'listSkills' });
    },
    receive(m) {
      ui.skills = m.skills;
      ui.error = m.error;
      // A plugin that was filtered on is gone: back to All.
      if (ui.filter.source === 'plugin' && !m.skills.some((s) => s.plugin === (ui.filter as { plugin: string }).plugin)) ui.filter = { source: 'all' };
      return true;
    },
    input(event) {
      const t = event.target;
      if (!(t instanceof HTMLInputElement) || !t.classList.contains('skills-search')) return false;
      ui.query = t.value;
      refreshList();
      return true;
    },
    click(target) {
      const chip = target.closest<HTMLElement>('[data-skill-filter]');
      if (chip && app.contains(chip)) {
        const source = chip.dataset.skillFilter;
        ui.filter =
          source === 'plugin' && chip.dataset.skillPlugin
            ? { source: 'plugin', plugin: chip.dataset.skillPlugin }
            : source === 'user'
              ? { source: 'user' }
              : { source: 'all' };
        redraw();
        app.querySelector<HTMLElement>('.skills-search')?.focus();
        return true;
      }
      const row = target.closest<HTMLElement>('[data-skill]');
      if (row && app.contains(row)) {
        const s = find(row.dataset.skill ?? '');
        if (s) use(s.command);
        return true;
      }
      return false;
    },
    keydown(event) {
      const t = event.target;
      if (event.key !== 'Enter' || !(t instanceof HTMLInputElement) || !t.classList.contains('skills-search') || !ui.skills) return false;
      event.preventDefault();
      const first = filterSkills(ui.skills, ui.query, ui.filter)[0];
      if (first) use(first.command);
      return true;
    },
    focusSearch() {
      app.querySelector<HTMLInputElement>('.skills-search')?.focus();
    },
  };
}
