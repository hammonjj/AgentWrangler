import { lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MAX_SKILL_BYTES, readSkillText, scanSkills, writeSkillText } from '../src/node/skillScanner';
import { filterSkills, parseSkillFrontmatter, skillChips, skillView, type SkillView } from '../src/shared/skills';

describe('parseSkillFrontmatter', () => {
  it('reads name and description', () => {
    expect(parseSkillFrontmatter('---\nname: pr\ndescription: Work the PRs\n---\n# body')).toEqual({ name: 'pr', description: 'Work the PRs' });
  });

  it('strips quotes and folds block scalars', () => {
    const text = '---\nname: "demo"\ndescription: >\n  First line\n  second line\nother: x\n---\n';
    expect(parseSkillFrontmatter(text)).toEqual({ name: 'demo', description: 'First line second line' });
  });

  it('copes with CRLF and no front matter', () => {
    expect(parseSkillFrontmatter('---\r\nname: a\r\n---\r\n')).toEqual({ name: 'a' });
    expect(parseSkillFrontmatter('# just a heading')).toEqual({});
  });
});

describe('skillView', () => {
  it('falls back to the folder name and builds the command', () => {
    expect(skillView('tidy', '# no front matter')).toMatchObject({ id: 'user:tidy', name: 'tidy', command: '/tidy', source: 'user', description: '' });
  });

  it("prefixes a plugin's command with the plugin", () => {
    expect(skillView('x', '---\nname: review\n---', 'caveman')).toMatchObject({ id: 'plugin:caveman:review', command: '/caveman:review', source: 'plugin', plugin: 'caveman' });
  });
});

const sample: SkillView[] = [
  skillView('pr', '---\nname: pr\ndescription: Work open pull requests\n---'),
  skillView('sweep', '---\nname: sweep\ndescription: Read-only rundown of PRs and email\n---'),
  skillView('x', '---\nname: caveman\ndescription: Terse mode\n---', 'caveman'),
  skillView('x', '---\nname: caveman-review\ndescription: Review a diff\n---', 'caveman'),
];

describe('filterSkills', () => {
  it('matches every word, in any field, and puts a name prefix first', () => {
    expect(filterSkills(sample, 'pr', { source: 'all' }).map((s) => s.name)).toEqual(['pr', 'sweep']);
    expect(filterSkills(sample, 'pull open', { source: 'all' }).map((s) => s.name)).toEqual(['pr']);
  });

  it('filters by source', () => {
    expect(filterSkills(sample, '', { source: 'user' }).map((s) => s.name)).toEqual(['pr', 'sweep']);
    expect(filterSkills(sample, '', { source: 'plugin', plugin: 'caveman' }).map((s) => s.name)).toEqual(['caveman', 'caveman-review']);
  });

  it('returns everything, sorted, for an empty query', () => {
    expect(filterSkills(sample, '  ', { source: 'all' }).map((s) => s.name)).toEqual(['caveman', 'caveman-review', 'pr', 'sweep']);
  });
});

describe('skillChips', () => {
  it('counts All, Yours and each plugin', () => {
    expect(skillChips(sample).map((c) => [c.label, c.count])).toEqual([['All', 4], ['Yours', 2], ['caveman', 2]]);
  });
});

describe('scanSkills', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(path.join(os.tmpdir(), 'aw-skills-'));
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  const skill = (dir: string, name: string, body: string): void => {
    mkdirSync(path.join(dir, name), { recursive: true });
    writeFileSync(path.join(dir, name, 'SKILL.md'), body);
  };

  it('finds user and plugin skills, and skips folders without a SKILL.md', async () => {
    skill(path.join(home, 'skills'), 'mine', '---\nname: mine\ndescription: Mine\n---');
    mkdirSync(path.join(home, 'skills', 'not-a-skill'), { recursive: true });
    const pluginDir = path.join(home, 'plugins', 'cache', 'p');
    skill(path.join(pluginDir, 'skills'), 'theirs', '---\nname: theirs\ndescription: Theirs\n---');
    mkdirSync(path.join(home, 'plugins'), { recursive: true });
    writeFileSync(
      path.join(home, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ version: 2, plugins: { 'p@market': [{ scope: 'user', installPath: pluginDir }] } }),
    );
    const found = await scanSkills(home);
    expect(found.map((s) => s.command)).toEqual(['/mine', '/p:theirs']);
  });

  it('reads and rewrites a skill by id, never by path', async () => {
    skill(path.join(home, 'skills'), 'mine', '---\nname: mine\ndescription: Old\n---\nbody');
    expect(await readSkillText('user:mine', home)).toContain('description: Old');
    await writeSkillText('user:mine', '---\nname: mine\ndescription: New\n---\nbody', home);
    expect((await scanSkills(home))[0]!.description).toBe('New');
    await expect(readSkillText('../../etc/passwd', home)).rejects.toThrow(/no longer installed/);
    await expect(writeSkillText('user:nope', 'x', home)).rejects.toThrow(/no longer installed/);
  });

  it('refuses empty and oversized text', async () => {
    skill(path.join(home, 'skills'), 'mine', '---\nname: mine\n---');
    await expect(writeSkillText('user:mine', '  \n', home)).rejects.toThrow(/empty/);
    await expect(writeSkillText('user:mine', 'x'.repeat(MAX_SKILL_BYTES + 1), home)).rejects.toThrow(/too large/);
  });

  it('keeps a symlinked skill a symlink when it is saved', async () => {
    const repo = path.join(home, 'repo', 'linked');
    mkdirSync(repo, { recursive: true });
    writeFileSync(path.join(repo, 'SKILL.md'), '---\nname: linked\n---');
    mkdirSync(path.join(home, 'skills'), { recursive: true });
    symlinkSync(repo, path.join(home, 'skills', 'linked'));
    await writeSkillText('user:linked', '---\nname: linked\ndescription: Edited\n---', home);
    expect(readFileSync(path.join(repo, 'SKILL.md'), 'utf8')).toContain('Edited');
    expect(lstatSync(path.join(home, 'skills', 'linked')).isSymbolicLink()).toBe(true);
  });

  it('returns nothing for an empty or missing home', async () => {
    expect(await scanSkills(home)).toEqual([]);
    expect(await scanSkills(path.join(home, 'nope'))).toEqual([]);
  });
});
