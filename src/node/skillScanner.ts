/**
 * Finds the skills Claude Code has installed: `<claude home>/skills/<name>/SKILL.md`
 * (the user's own) and `<plugin install path>/skills/<name>/SKILL.md` for each plugin
 * in `<claude home>/plugins/installed_plugins.json`. Reads only SKILL.md's front
 * matter; a folder with no readable SKILL.md is not a skill and is skipped.
 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { claudeHome } from '../claude/paths';
import { skillView, type SkillView } from '../shared/skills';

/** Front matter is at the top, so a skill's file is read to this many bytes at most. */
const READ_BYTES = 16 * 1024;

async function readHead(file: string): Promise<string | undefined> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(file, 'r');
    const buf = Buffer.alloc(READ_BYTES);
    const { bytesRead } = await handle.read(buf, 0, READ_BYTES, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return undefined;
  } finally {
    await handle?.close();
  }
}

async function scanSkillsDir(dir: string, plugin?: string): Promise<SkillView[]> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const found = await Promise.all(
    entries
      // A symlinked skill folder counts: users link skills in from a repo.
      .filter((e) => (e.isDirectory() || e.isSymbolicLink()) && !e.name.startsWith('.'))
      .map(async (e) => {
        const text = await readHead(path.join(dir, e.name, 'SKILL.md'));
        return text === undefined ? undefined : skillView(e.name, text, plugin);
      }),
  );
  return found.filter((s): s is SkillView => s !== undefined);
}

/** The installed plugins' names and folders. A plugin listed twice (two scopes) is read once. */
async function installedPlugins(home: string): Promise<{ name: string; installPath: string }[]> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(path.join(home, 'plugins', 'installed_plugins.json'), 'utf8'));
  } catch {
    return [];
  }
  const plugins = (parsed as { plugins?: unknown } | null)?.plugins;
  if (!plugins || typeof plugins !== 'object') return [];
  const out = new Map<string, string>();
  for (const [key, installs] of Object.entries(plugins as Record<string, unknown>)) {
    const name = key.split('@')[0] ?? '';
    if (!name || out.has(name) || !Array.isArray(installs)) continue;
    for (const install of installs) {
      const p = (install as { installPath?: unknown } | null)?.installPath;
      if (typeof p === 'string' && p) {
        out.set(name, p);
        break;
      }
    }
  }
  return [...out].map(([name, installPath]) => ({ name, installPath }));
}

/** Every installed skill, the user's own first. Never throws: an unreadable folder just has no skills. */
export async function scanSkills(home: string = claudeHome()): Promise<SkillView[]> {
  const plugins = await installedPlugins(home);
  const lists = await Promise.all([
    scanSkillsDir(path.join(home, 'skills')),
    ...plugins.map((p) => scanSkillsDir(path.join(p.installPath, 'skills'), p.name)),
  ]);
  return lists.flat();
}
