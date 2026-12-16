/**
 * Installed skills, as the Skills view shows them: what Claude Code can run with
 * `/<name>` (or `/<plugin>:<name>` for a plugin's). Pure: the folder scan is
 * `src/node/skillScanner.ts`, the drawing is `webview/dashboard/skills.ts`.
 * No Node or DOM imports (`src/shared`).
 */

/** Where a skill comes from: the user's own folder, or an installed plugin. */
export type SkillSource = 'user' | 'plugin';

export interface SkillView {
  /** Unique across sources: `user:<name>` or `plugin:<plugin>:<name>`. */
  id: string;
  /** The skill's name from its front matter (the folder name when absent). */
  name: string;
  /** What the slash menu types: `/<name>`, or `/<plugin>:<name>` for a plugin's skill. */
  command: string;
  /** The front matter's `description`: when to use it. Empty when it has none. */
  description: string;
  source: SkillSource;
  /** The plugin's name, for `source: 'plugin'`. */
  plugin?: string;
}

/** The front matter's `name` and `description`, read from a SKILL.md. Anything else in it is ignored. */
export function parseSkillFrontmatter(text: string): { name?: string; description?: string } {
  const m = /^﻿?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!m) return {};
  const lines = m[1]!.split(/\r?\n/);
  const out: { name?: string; description?: string } = {};
  for (let i = 0; i < lines.length; i++) {
    const kv = /^(name|description):[ \t]*(.*)$/.exec(lines[i]!);
    if (!kv) continue;
    const key = kv[1] as 'name' | 'description';
    let value = kv[2]!.trim();
    // A block scalar (`>` or `|`): the indented lines that follow, folded into one.
    if (/^[>|][+-]?$/.test(value)) {
      const parts: string[] = [];
      while (i + 1 < lines.length && (/^[ \t]+\S/.test(lines[i + 1]!) || lines[i + 1]!.trim() === '')) {
        parts.push(lines[++i]!.trim());
      }
      value = parts.filter(Boolean).join(' ');
    } else if (/^(["']).*\1$/.test(value) && value.length >= 2) {
      value = value.slice(1, -1);
    }
    if (value) out[key] = value;
  }
  return out;
}

export function skillCommand(name: string, plugin?: string): string {
  return plugin ? `/${plugin}:${name}` : `/${name}`;
}

/** A skill as the view lists it, from where it was found and what its SKILL.md says. */
export function skillView(folder: string, text: string, plugin?: string): SkillView {
  const fm = parseSkillFrontmatter(text);
  const name = fm.name ?? folder;
  return {
    id: plugin ? `plugin:${plugin}:${name}` : `user:${name}`,
    name,
    command: skillCommand(name, plugin),
    description: fm.description ?? '',
    source: plugin ? 'plugin' : 'user',
    ...(plugin ? { plugin } : {}),
  };
}

/** What the view's filter chips choose: everything, the user's own, or one plugin. */
export type SkillFilter = { source: 'all' } | { source: 'user' } | { source: 'plugin'; plugin: string };

/** A skill matches when every word of `query` is in its name, plugin or description. */
export function matchesSkill(s: SkillView, query: string): boolean {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = `${s.name} ${s.plugin ?? ''} ${s.description}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

export function filterSkills(skills: readonly SkillView[], query: string, filter: SkillFilter): SkillView[] {
  const q = query.toLowerCase().trim();
  return skills
    .filter((s) => {
      if (filter.source === 'user' && s.source !== 'user') return false;
      if (filter.source === 'plugin' && s.plugin !== filter.plugin) return false;
      return matchesSkill(s, query);
    })
    .sort((a, b) => {
      // A name that starts with what was typed comes first, then alphabetical.
      const ap = q && a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bp = q && b.name.toLowerCase().startsWith(q) ? 0 : 1;
      return ap - bp || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    });
}

/** The filter chips, in order: All, Yours, then each plugin that has a skill, with how many each holds. */
export function skillChips(skills: readonly SkillView[]): { label: string; filter: SkillFilter; count: number }[] {
  const plugins = new Map<string, number>();
  let user = 0;
  for (const s of skills) {
    if (s.plugin) plugins.set(s.plugin, (plugins.get(s.plugin) ?? 0) + 1);
    else user++;
  }
  const chips: { label: string; filter: SkillFilter; count: number }[] = [{ label: 'All', filter: { source: 'all' }, count: skills.length }];
  if (user > 0) chips.push({ label: 'Yours', filter: { source: 'user' }, count: user });
  for (const [plugin, count] of [...plugins].sort((a, b) => a[0].localeCompare(b[0]))) {
    chips.push({ label: plugin, filter: { source: 'plugin', plugin }, count });
  }
  return chips;
}
