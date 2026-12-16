/**
 * The Skills view: every installed skill, one click from a conversation that starts with it, and
 * one click from its text.
 *
 * Layout, top to bottom: a heading with the count, a search box that has focus on arrival, filter
 * chips (All, Yours, one per plugin), and the list. Each row is a button: the command, where the
 * skill comes from, what it is for. Clicking it, or pressing Enter in the search box (it takes the
 * first match), starts a conversation in the launcher's folder with the command typed in the
 * composer, ready to add arguments to and send. Skills are Claude Code's, so it is always a Claude
 * conversation. *Edit* beside a row opens that skill's SKILL.md in place, the way the Jobs view
 * opens a job: a text box with Save and Cancel. The whole file is the text, front matter included.
 *
 * Rules it follows: the pane may be 300 px wide, so a row's description wraps and the narrow
 * styles hang off `#app.narrow`; no inline styles (CSP); every selector is scoped to `.skills`.
 * Typing in the search box redraws the list only, never the box, so the caret stays put.
 */
import { filterSkills, parseSkillFrontmatter, skillChips, type SkillFilter, type SkillView } from '../../shared/skills';
import type { DashboardToHost, HostToDashboard } from '../../shared/messages';

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** The editor open on one skill. `text` is what the file held; `draft` is what is typed. */
interface SkillEdit {
  id: string;
  /** Undefined while the file is being read. */
  text?: string;
  draft: string;
  error?: string;
  /** The read or the save the editor is waiting on. */
  pending?: { kind: 'read' | 'save'; requestId: string };
}

export interface SkillsUiState {
  /** Undefined until the first scan answers. */
  skills?: SkillView[];
  error?: string;
  query: string;
  filter: SkillFilter;
  edit?: SkillEdit;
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
  return `<li class="skill-item"><button type="button" class="skill-row" data-skill="${esc(s.id)}" title="Start a conversation with ${esc(s.command)}">
    <span class="skill-head"><span class="skill-cmd">${esc(s.command)}</span>${origin}<span class="skill-go" aria-hidden="true">Use ▸</span></span>
    ${desc}
  </button><button type="button" class="skill-edit" data-skill-edit="${esc(s.id)}" aria-label="Edit ${esc(s.command)}" title="Edit ${esc(s.command)}">Edit</button></li>`;
}

/** Whether the typed text still opens with front matter that names the skill: without it Claude Code ignores the file. */
function frontMatterNote(draft: string): string {
  const fm = parseSkillFrontmatter(draft);
  if (fm.name && fm.description) return '';
  return '<p class="skill-warn">The text should open with <code>---</code>, a <code>name:</code> and a <code>description:</code> line, then <code>---</code>. Without them Claude Code may not load this skill.</p>';
}

function editorHtml(s: SkillView, e: SkillEdit): string {
  const busy = e.pending !== undefined;
  const loading = e.pending?.kind === 'read';
  const dirty = e.text !== undefined && e.draft !== e.text;
  const where = s.plugin
    ? `<p class="skill-note">Part of the <b>${esc(s.plugin)}</b> plugin. An update to the plugin replaces your changes.</p>`
    : '';
  return `<li class="skill-item editing"><form class="skill-editor" data-skill-form="${esc(s.id)}">
    <div class="skill-head"><span class="skill-cmd">${esc(s.command)}</span><span class="skill-edit-label">SKILL.md</span></div>
    ${where}
    <textarea class="skill-text" aria-label="SKILL.md of ${esc(s.command)}" spellcheck="false" rows="16" wrap="off"${busy || e.text === undefined ? ' disabled' : ''}>${esc(loading ? '' : e.draft)}</textarea>
    <div class="skill-warns">${loading ? '' : frontMatterNote(e.draft)}</div>
    ${e.error ? `<p class="skill-err" role="alert">${esc(e.error)}</p>` : ''}
    <div class="skill-actions">
      <button type="submit" class="sk-btn primary" data-fk="skill-save"${busy || !dirty ? ' disabled' : ''}>${e.pending?.kind === 'save' ? 'Saving…' : 'Save'}</button>
      <button type="button" class="sk-btn" data-skill-cancel${e.pending?.kind === 'save' ? ' disabled' : ''}>Cancel</button>
      <span class="skill-hint">${loading ? 'Reading…' : dirty ? 'Unsaved changes' : 'Ctrl/⌘+S saves, Esc closes'}</span>
    </div>
  </form></li>`;
}

function listHtml(ui: SkillsUiState): string {
  if (ui.error) return `<p class="skills-note err" role="alert">Could not read the skills: ${esc(ui.error)}</p>`;
  if (!ui.skills) return '<p class="skills-note">Looking for skills…</p>';
  if (ui.skills.length === 0) {
    return '<p class="skills-note">No skills installed. Skills live in <code>~/.claude/skills</code>, or come with a plugin.</p>';
  }
  const shown = filterSkills(ui.skills, ui.query, ui.filter);
  // The skill being edited stays on screen however the search changes.
  const editing = ui.edit ? ui.skills.find((s) => s.id === ui.edit!.id) : undefined;
  if (editing && !shown.some((s) => s.id === editing.id)) shown.unshift(editing);
  if (shown.length === 0) return `<p class="skills-note">No skill matches “${esc(ui.query)}”.</p>`;
  return `<ul class="skill-list">${shown.map((s) => (ui.edit && ui.edit.id === s.id ? editorHtml(s, ui.edit) : rowHtml(s))).join('')}</ul>`;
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
  /** A `skillText` or `skillSaved` answer. */
  result(m: Extract<HostToDashboard, { type: 'skillText' | 'skillSaved' }>): void;
  /** Typing in the search box or the editor; true when the event was this view's. */
  input(event: Event): boolean;
  /** A click on a chip, a row or an editor button; true when it was this view's. */
  click(target: HTMLElement): boolean;
  /** The editor's Save; true when the submit was this view's. */
  submit(event: Event): boolean;
  /** Enter in the search box starts the first match; Ctrl/⌘+S and Esc act on the editor. True when handled. */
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
  let nextRequest = 1;
  const requestId = (): string => `skill-${Date.now().toString(36)}-${nextRequest++}`;

  const countText = (u: SkillsUiState): string => {
    const total = u.skills?.length ?? 0;
    const shown = u.skills ? filterSkills(u.skills, u.query, u.filter).length : 0;
    return shown === total ? `${total}` : `${shown} of ${total}`;
  };

  const refreshList = (): void => {
    const list = app.querySelector<HTMLElement>('.skills-results');
    if (list) list.innerHTML = listHtml(ui);
    const count = app.querySelector<HTMLElement>('.skills-count');
    if (count && ui.skills) count.textContent = countText(ui);
  };

  const find = (id: string): SkillView | undefined => ui.skills?.find((s) => s.id === id);
  const dirty = (): boolean => ui.edit !== undefined && ui.edit.text !== undefined && ui.edit.draft !== ui.edit.text;

  /** Redraw the editor's own bits without replacing the textarea the caret is in. */
  const refreshEditorChrome = (): void => {
    const e = ui.edit;
    const form = app.querySelector<HTMLElement>('.skill-editor');
    if (!e || !form) return;
    const save = form.querySelector<HTMLButtonElement>('[data-fk="skill-save"]');
    if (save) save.disabled = e.pending !== undefined || !dirty();
    const hint = form.querySelector<HTMLElement>('.skill-hint');
    if (hint) hint.textContent = dirty() ? 'Unsaved changes' : 'Ctrl/⌘+S saves, Esc closes';
    const warns = form.querySelector<HTMLElement>('.skill-warns');
    if (warns) warns.innerHTML = frontMatterNote(e.draft);
  };

  const closeEditor = (): void => {
    ui.edit = undefined;
    refreshList();
  };

  /** Leaving unsaved text asks first. */
  const mayLeaveEditor = (): boolean => !dirty() || window.confirm('Discard your unsaved changes to this skill?');

  const save = (): void => {
    const e = ui.edit;
    if (!e || e.pending || !dirty()) return;
    const id = requestId();
    e.pending = { kind: 'save', requestId: id };
    e.error = undefined;
    refreshList();
    post({ type: 'saveSkill', id: e.id, text: e.draft, requestId: id });
  };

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
      // The skill being edited was renamed away or removed: the editor has nothing to save to.
      if (ui.edit && !m.skills.some((s) => s.id === ui.edit!.id) && ui.edit.pending?.kind !== 'save') ui.edit = undefined;
      return true;
    },
    result(m) {
      const e = ui.edit;
      if (!e || e.pending?.requestId !== m.requestId) return;
      if (m.type === 'skillText') {
        e.pending = undefined;
        if (m.error !== undefined || m.text === undefined) {
          // Nothing was read: the editor stays, locked, with the reason; Cancel closes it.
          e.error = m.error ?? 'Could not read the skill.';
          refreshList();
          return;
        }
        e.text = m.text;
        e.draft = m.text;
        refreshList();
        app.querySelector<HTMLTextAreaElement>('.skill-text')?.focus();
        return;
      }
      e.pending = undefined;
      if (m.error) {
        e.error = m.error;
        refreshList();
        return;
      }
      // Saved. The list the host sends next carries the new description.
      closeEditor();
    },
    input(event) {
      const t = event.target;
      if (t instanceof HTMLTextAreaElement && t.classList.contains('skill-text')) {
        if (ui.edit) {
          ui.edit.draft = t.value;
          refreshEditorChrome();
        }
        return true;
      }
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
      const edit = target.closest<HTMLElement>('[data-skill-edit]');
      if (edit && app.contains(edit)) {
        const id = edit.dataset.skillEdit ?? '';
        if (!find(id) || ui.edit?.id === id || !mayLeaveEditor()) return true;
        const rid = requestId();
        ui.edit = { id, draft: '', pending: { kind: 'read', requestId: rid } };
        refreshList();
        post({ type: 'readSkill', id, requestId: rid });
        return true;
      }
      if (target.closest('[data-skill-cancel]')) {
        if (mayLeaveEditor()) closeEditor();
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
    submit(event) {
      if (!(event.target instanceof HTMLFormElement) || !event.target.classList.contains('skill-editor')) return false;
      event.preventDefault();
      save();
      return true;
    },
    keydown(event) {
      const t = event.target;
      if (t instanceof HTMLTextAreaElement && t.classList.contains('skill-text')) {
        if ((event.key === 's' || event.key === 'S') && (event.metaKey || event.ctrlKey)) {
          event.preventDefault();
          save();
          return true;
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          if (ui.edit?.pending?.kind !== 'save' && mayLeaveEditor()) closeEditor();
          return true;
        }
        return false;
      }
      if (event.key !== 'Enter' || !(t instanceof HTMLInputElement) || !t.classList.contains('skills-search') || !ui.skills) return false;
      event.preventDefault();
      const first = filterSkills(ui.skills, ui.query, ui.filter)[0];
      if (first) use(first.command);
      return true;
    },
    focusSearch() {
      // Not while a skill is open for editing: the caret belongs to the text.
      if (ui.edit) return;
      app.querySelector<HTMLInputElement>('.skills-search')?.focus();
    },
  };
}
